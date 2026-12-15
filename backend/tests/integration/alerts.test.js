'use strict';

const http = require('http');
const net = require('net');
const request = require('supertest');
const { getEnv, resetEnvCache } = require('../../src/config/env');
const { getSequelize, closeSequelize } = require('../../src/config/database');
const { createRedisClient, closeRedis, modeKey } = require('../../src/config/redis');
const { getModels } = require('../../src/models');
const { hmacSha256Hex } = require('../../src/utils/crypto');
const authService = require('../../src/services/auth');
const {
  openAlert,
  resolveByDedupKey,
  sweepSlaEscalations,
  triggerRemediationWebhook,
  handleDeviceStatusTransition,
} = require('../../src/services/alerts');
const { assertSafeWebhookUrl, dispatchAlertNotification } = require('../../src/services/notifier');
const { createOutboxDispatcher } = require('../../src/queue/outbox');
const { createApp } = require('../../app');

/** Minimal RFC 5321 mock SMTP sink on loopback for testing real nodemailer delivery. */
function startMockSmtp() {
  const received = [];
  const server = net.createServer((sock) => {
    let inData = false;
    let buf = '';
    let msg = '';
    sock.write('220 mock-smtp.local ESMTP ready\r\n');
    sock.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      if (inData) {
        const endIdx = buf.indexOf('\r\n.\r\n');
        if (endIdx !== -1) {
          msg += buf.slice(0, endIdx);
          received.push(msg);
          msg = '';
          inData = false;
          buf = buf.slice(endIdx + 5);
          sock.write('250 2.0.0 OK queued\r\n');
        }
        return;
      }
      let nl;
      while ((nl = buf.indexOf('\r\n')) !== -1) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 2);
        const upper = line.toUpperCase();
        if (upper.startsWith('EHLO') || upper.startsWith('HELO')) sock.write('250 mock-smtp.local\r\n');
        else if (upper.startsWith('MAIL FROM') || upper.startsWith('RCPT TO')) sock.write('250 OK\r\n');
        else if (upper === 'DATA') {
          inData = true;
          sock.write('354 End data with <CR><LF>.<CR><LF>\r\n');
          break;
        } else if (upper === 'QUIT') {
          sock.write('221 Bye\r\n');
          sock.end();
        } else {
          sock.write('250 OK\r\n');
        }
      }
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({
        port: addr.port,
        received,
        close: () => new Promise((r) => server.close(r)),
      });
    });
  });
}

describe('integration: Alert engine (20-tx race), outbox, notifier (HTTP HMAC + SMTP), SSRF & RBAC (T-103)', () => {
  let env;
  let sequelize;
  let redis;
  let models;
  let app;
  let adminToken;
  let operatorToken;
  let triageToken;
  let userToken;
  let operatorUser;
  let testDevice;
  let mockHttp;
  let mockSmtp;
  const httpHits = [];
  const tag = `t103_${Date.now()}`;
  const cleanup = { userIds: [], channelIds: [], ruleIds: [], deviceIds: [] };

  beforeAll(async () => {
    resetEnvCache();
    env = { ...getEnv(), WEBHOOK_ALLOWED_HOSTS: '127.0.0.1', RATE_LIMIT_LOGIN_MAX: 200 };
    sequelize = getSequelize(env);
    models = getModels(sequelize);
    redis = createRedisClient(env);

    // Local mock HTTP receiver
    mockHttp = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => {
        body += c;
      });
      req.on('end', () => {
        httpHits.push({ url: req.url, headers: req.headers, body });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('{"ok":true}');
      });
    });
    await new Promise((r) => mockHttp.listen(0, '127.0.0.1', r));
    mockSmtp = await startMockSmtp();
    env.SMTP_HOST = '127.0.0.1';
    env.SMTP_PORT = mockSmtp.port;
    env.SMTP_FROM = 'alerts@noc.test';

    app = createApp({ env, models, redis, notifierOpts: { allowHttpForAllowlisted: true } });

    const hash = await authService.hashPassword('StrongT103!Pass2026');
    for (const role of ['admin', 'operator', 'triage', 'user']) {
      const u = await models.User.create({
        username: `${tag}_${role}`,
        email: `${tag}_${role}@example.test`,
        password_hash: hash,
        role,
        display_name: `T103 ${role}`,
      });
      cleanup.userIds.push(u.id);
      if (role === 'operator') operatorUser = u;
      const lr = await request(app)
        .post('/api/auth/login')
        .send({ email: u.email, password: 'StrongT103!Pass2026' });
      if (role === 'admin') adminToken = lr.body.access_token;
      if (role === 'operator') operatorToken = lr.body.access_token;
      if (role === 'triage') triageToken = lr.body.access_token;
      if (role === 'user') userToken = lr.body.access_token;
    }

    testDevice = await models.Device.create({
      name: `AlertTarget_${tag}`,
      ip_address: '10.234.1.10',
      device_type: 'router',
      discovery_source: 'manual',
    });
    cleanup.deviceIds.push(testDevice.id);
  });

  afterAll(async () => {
    if (cleanup.deviceIds.length) {
      await models.Alert.destroy({ where: { device_id: cleanup.deviceIds } });
      await models.Device.destroy({ where: { id: cleanup.deviceIds } });
    }
    if (cleanup.channelIds.length) {
      await models.NotificationChannel.destroy({ where: { id: cleanup.channelIds } });
    }
    if (cleanup.ruleIds.length) {
      await models.AlertRule.destroy({ where: { id: cleanup.ruleIds } });
    }
    if (cleanup.userIds.length) {
      await models.RefreshToken.destroy({ where: { user_id: cleanup.userIds } });
      await models.User.destroy({ where: { id: cleanup.userIds } });
    }
    await redis.del(modeKey(env.DATA_MODE, 'flap', `race:${tag}`)).catch(() => {});
    if (mockHttp) await new Promise((r) => mockHttp.close(r));
    if (mockSmtp) await mockSmtp.close();
    await closeRedis(redis);
    await closeSequelize();
    resetEnvCache();
  });

  it('produces exactly 1 open alert with occurrence_count=20 under 20 concurrent transactions (no deadlock, P-10)', async () => {
    const dedupKey = `race:${tag}`;
    const calls = Array.from({ length: 20 }, () =>
      openAlert(
        { models, redis, env },
        {
          device_id: testDevice.id,
          severity: 'critical',
          priority: 'P1',
          title: 'Concurrent probe failure',
          message: 'Simulated 20-worker race',
          dedup_key: dedupKey,
          bypassFlap: true,
        }
      )
    );
    const results = await Promise.all(calls);
    expect(results.filter((r) => r.created).length).toBe(1);

    const openRows = await models.Alert.findAll({ where: { active_key: dedupKey } });
    expect(openRows).toHaveLength(1);
    expect(openRows[0].occurrence_count).toBe(20);

    // Verify transactional OutboxEvent row exists and gets published (by local dispatcher or live worker-1)
    const outboxRow = await models.OutboxEvent.findOne({
      where: { aggregate_type: 'alert', aggregate_id: String(openRows[0].id), event_type: 'alert.created' },
    });
    expect(outboxRow).not.toBeNull();
    const disp = createOutboxDispatcher({
      sequelize,
      handlers: { 'alert.created': async () => {} },
    });
    await disp.processOnce();
    await outboxRow.reload();
    expect(outboxRow.status).toBe('published');

    // Resolve -> flap damping suppresses immediate reopen within window
    const resolved = await resolveByDedupKey({ models, redis, env }, dedupKey, 'Ping recovered');
    expect(resolved.status).toBe('resolved');

    const flapped = await openAlert(
      { models, redis, env },
      {
        device_id: testDevice.id,
        severity: 'critical',
        title: 'Flap test',
        message: 'Rapid reopen',
        dedup_key: dedupKey,
      }
    );
    expect(flapped.suppressed).toBe(true);
    expect(await models.Alert.count({ where: { active_key: dedupKey } })).toBe(0);
  }, 30000);

  it('blocks private/metadata/http webhook URLs unless allowlisted (SSRF R-SEC-17), signs HMAC, and delivers idempotently + via mock SMTP', async () => {
    await expect(assertSafeWebhookUrl('http://hooks.example.com/x')).rejects.toMatchObject({ code: 'SSRF_BLOCKED' });
    await expect(assertSafeWebhookUrl('https://169.254.169.254/latest/meta-data')).rejects.toMatchObject({ code: 'SSRF_BLOCKED' });
    await expect(assertSafeWebhookUrl('https://10.0.0.1/hook')).rejects.toMatchObject({ code: 'SSRF_BLOCKED' });
    await expect(assertSafeWebhookUrl('https://127.0.0.1/hook')).rejects.toMatchObject({ code: 'SSRF_BLOCKED' });
    await expect(
      assertSafeWebhookUrl('https://evil.example/hook', {
        lookup: async () => [{ address: '192.168.1.5' }],
      })
    ).rejects.toMatchObject({ code: 'SSRF_BLOCKED' });

    const port = mockHttp.address().port;
    const secret = 'HmacSigningSecret#2026';

    // Create webhook channel targeting allowlisted 127.0.0.1
    const chRes = await request(app)
      .post('/api/v1/channels')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        type: 'webhook',
        name: `wh_${tag}`,
        display_target: `127.0.0.1:${port}/hook`,
        severities: ['critical', 'warning'],
        config: { url: `http://127.0.0.1:${port}/hook`, secret },
      });
    expect(chRes.status).toBe(201);
    expect(JSON.stringify(chRes.body)).not.toContain(secret);
    const whId = chRes.body.channel.id;
    cleanup.channelIds.push(whId);

    // Create email channel targeting mock SMTP sink
    const emRes = await request(app)
      .post('/api/v1/channels')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        type: 'email',
        name: `em_${tag}`,
        display_target: 'oncall@noc.test',
        severities: ['critical'],
        config: { recipients: ['oncall@noc.test'] },
      });
    expect(emRes.status).toBe(201);
    const emId = emRes.body.channel.id;
    cleanup.channelIds.push(emId);

    // Open an alert and dispatch twice with SAME delivery_key -> sent ONCE (idempotent!)
    const opened = await openAlert(
      { models, redis, env },
      {
        device_id: testDevice.id,
        severity: 'critical',
        priority: 'P1',
        title: 'Webhook test alert',
        message: 'Down check',
        dedup_key: `ntf:${tag}`,
        bypassFlap: true,
      }
    );
    const dKey = `deliv-${tag}-1`;
    const hitsBefore = httpHits.length;
    const d1 = await dispatchAlertNotification({
      models,
      env,
      alert: opened.alert,
      channelId: whId,
      kind: 'detected',
      deliveryKey: dKey,
      allowHttpForAllowlisted: true,
    });
    const d2 = await dispatchAlertNotification({
      models,
      env,
      alert: opened.alert,
      channelId: whId,
      kind: 'detected',
      deliveryKey: dKey,
      allowHttpForAllowlisted: true,
    });
    expect(d1.ok).toBe(true);
    expect(d2.deduplicated).toBe(true);
    expect(httpHits.length - hitsBefore).toBe(1);

    // Verify HMAC-SHA256 signature matches exact request body
    const lastHit = httpHits.at(-1);
    expect(lastHit.headers['x-noc-signature']).toBe(`sha256=${hmacSha256Hex(secret, lastHit.body)}`);

    // Email channel delivers to real mock SMTP sink
    const eRes = await dispatchAlertNotification({
      models,
      env,
      alert: opened.alert,
      channelId: emId,
      kind: 'detected',
      deliveryKey: `smtp-${tag}-1`,
    });
    expect(eRes.ok).toBe(true);
    expect(mockSmtp.received.length).toBeGreaterThanOrEqual(1);
    expect(mockSmtp.received.at(-1)).toContain('Webhook test alert');

    // Auto-remediation is strictly default OFF (R-SEC-19)
    const rem = await triggerRemediationWebhook({ models, env }, opened.alert);
    expect(rem.dispatched).toBe(false);
    expect(rem.reason).toBe('disabled_by_default');
  });

  it('enforces RBAC (Triage cannot resolve/assign; User read-only), SLA sweep, Active/History view & AlertRules CRUD', async () => {
    const pastDue = new Date(Date.now() - 60000);
    const opened = await openAlert(
      { models, redis, env },
      {
        device_id: testDevice.id,
        severity: 'warning',
        priority: 'P2',
        title: 'High latency warning',
        message: 'RTT above threshold',
        dedup_key: `rbac:${tag}`,
        sla_due_at: pastDue,
        bypassFlap: true,
      }
    );
    const id = opened.alert.id;

    // Auto SLA escalation sweep flags overdue alert
    const sw = await sweepSlaEscalations({ models, redis, env });
    expect(sw.escalated).toBeGreaterThanOrEqual(1);

    // User cannot ack/escalate/assign/resolve
    expect((await request(app).post(`/api/v1/alerts/${id}/ack`).set('Authorization', `Bearer ${userToken}`).send({})).status).toBe(403);

    // Triage CAN ack & escalate, MUST NOT assign/resolve/ack-warnings
    expect((await request(app).post(`/api/v1/alerts/${id}/ack`).set('Authorization', `Bearer ${triageToken}`).send({ note: 'Checking' })).status).toBe(200);
    expect((await request(app).post(`/api/v1/alerts/${id}/escalate`).set('Authorization', `Bearer ${triageToken}`).send({})).status).toBe(200);
    expect((await request(app).post(`/api/v1/alerts/${id}/assign`).set('Authorization', `Bearer ${triageToken}`).send({ assigned_to: operatorUser.id })).status).toBe(403);
    expect((await request(app).post(`/api/v1/alerts/${id}/resolve`).set('Authorization', `Bearer ${triageToken}`).send({})).status).toBe(403);
    expect((await request(app).post('/api/v1/alerts/ack-warnings').set('Authorization', `Bearer ${triageToken}`)).status).toBe(403);

    // Operator CAN assign & resolve
    expect((await request(app).post(`/api/v1/alerts/${id}/assign`).set('Authorization', `Bearer ${operatorToken}`).send({ assigned_to: operatorUser.id })).status).toBe(200);
    expect((await request(app).post(`/api/v1/alerts/${id}/resolve`).set('Authorization', `Bearer ${operatorToken}`).send({ note: 'Cleared' })).status).toBe(200);

    // Timeline complete (detected, escalated[sla], acknowledged, escalated[manual], assigned, resolved)
    const det = await request(app).get(`/api/v1/alerts/${id}`).set('Authorization', `Bearer ${userToken}`);
    expect(det.status).toBe(200);
    const types = det.body.timeline.map((e) => e.event_type);
    expect(types).toEqual(expect.arrayContaining(['detected', 'acknowledged', 'escalated', 'assigned', 'resolved']));

    // Active/History toggle (UA-13)
    const hist = await request(app).get(`/api/v1/alerts?view=history&q=ALT-${id}`).set('Authorization', `Bearer ${userToken}`);
    expect(hist.status).toBe(200);
    expect(hist.body.items.map((a) => a.id)).toEqual([id]);

    const sum = await request(app).get('/api/v1/alerts/summary').set('Authorization', `Bearer ${userToken}`);
    expect(sum.status).toBe(200);
    expect(sum.body.counts).toHaveProperty('critical');

    // AlertRules CRUD (admin write, user read)
    const ruleDeny = await request(app)
      .post('/api/v1/alert-rules')
      .set('Authorization', `Bearer ${operatorToken}`)
      .send({ name: `r_${tag}`, rule_type: 'cpu_high', params: { threshold_pct: 90 } });
    expect(ruleDeny.status).toBe(403);

    const ruleOk = await request(app)
      .post('/api/v1/alert-rules')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ name: `r_${tag}`, rule_type: 'cpu_high', severity: 'warning', priority: 'P2', params: { threshold_pct: 90 } });
    expect(ruleOk.status).toBe(201);
    cleanup.ruleIds.push(ruleOk.body.rule.id);

    const ruleList = await request(app).get('/api/v1/alert-rules').set('Authorization', `Bearer ${userToken}`);
    expect(ruleList.status).toBe(200);
    expect(ruleList.body.items.length).toBeGreaterThanOrEqual(1);

    // Duplicate rule name returns 409, update & delete work for admin
    const ruleDup = await request(app)
      .post('/api/v1/alert-rules')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ name: `r_${tag}`, rule_type: 'cpu_high', params: { threshold_pct: 90 } });
    expect(ruleDup.status).toBe(409);

    const ruleUpd = await request(app)
      .put(`/api/v1/alert-rules/${ruleOk.body.rule.id}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ is_enabled: false, params: { threshold_pct: 95 } });
    expect(ruleUpd.status).toBe(200);
    expect(ruleUpd.body.rule.is_enabled).toBe(false);

    const ruleDel = await request(app)
      .delete(`/api/v1/alert-rules/${ruleOk.body.rule.id}`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(ruleDel.status).toBe(200);
    expect(ruleDel.body.deleted).toBe(true);
    cleanup.ruleIds.pop();

    // Assignees endpoint (UA-9) + Operator bulk Ack Warnings (AL-04) + ICMP->Alert bridge
    const assignees = await request(app).get('/api/v1/alerts/assignees').set('Authorization', `Bearer ${userToken}`);
    expect(assignees.status).toBe(200);
    expect(assignees.body.items.length).toBeGreaterThanOrEqual(1);

    const warnBulk = await openAlert(
      { models, redis, env },
      {
        device_id: testDevice.id,
        severity: 'warning',
        priority: 'P2',
        title: 'Bulk ack target warning',
        message: 'Warning pending bulk ack',
        dedup_key: `bulk-warn:${tag}`,
        bypassFlap: true,
      }
    );
    const bulkAck = await request(app).post('/api/v1/alerts/ack-warnings').set('Authorization', `Bearer ${operatorToken}`);
    expect(bulkAck.status).toBe(200);
    expect(bulkAck.body.ids).toContain(warnBulk.alert.id);
    await resolveByDedupKey({ models, redis, env }, `bulk-warn:${tag}`, 'Cleanup after bulk ack');

    const downEvt = await handleDeviceStatusTransition(
      { models, redis, env },
      {
        device: testDevice,
        probe: { packet_loss_pct: 100, probes_sent: 3, probes_lost: 3, error_code: 'ERR_TIMEOUT' },
        wentDown: true,
        recovered: false,
      }
    );
    expect(downEvt && downEvt.alert && downEvt.alert.status).toBe('open');
    const recEvt = await handleDeviceStatusTransition(
      { models, redis, env },
      {
        device: testDevice,
        probe: { latency_ms: 4.2, packet_loss_pct: 0, probes_sent: 3, probes_lost: 0 },
        wentDown: false,
        recovered: true,
      }
    );
    expect(recEvt && recEvt.status).toBe('resolved');
    expect(
      await handleDeviceStatusTransition({ models, redis, env }, { device: testDevice, probe: {}, wentDown: false, recovered: false })
    ).toBeNull();
  });
});
