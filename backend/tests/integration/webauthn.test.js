'use strict';

const crypto = require('crypto');
const path = require('path');
const { spawnSync } = require('child_process');
const request = require('supertest');
const { getEnv } = require('../../src/config/env');
const { getSequelize } = require('../../src/config/database');
const { getRedis } = require('../../src/config/redis');
const { getModels } = require('../../src/models');
const { createApp } = require('../../app');
const authService = require('../../src/services/auth');
const {
  resolveRpConfig,
  getMfaPolicyStatus,
  isMfaChallengeRequired,
  assertEnforcedAdminRemains,
  beginRegistration,
  beginAuthentication,
  finishRegistration,
  verifyAuthentication,
  deleteUserCredential,
  adminResetUserMfa,
} = require('../../src/services/webauthn');
const { parseResetMfaArgs, resetMfaByCli } = require('../../src/scripts/resetMfa');

// Minimal RFC 8949 CBOR encoder sufficient for WebAuthn COSE EC2 P-256 keys & attestation objects
function cborUint(major, val) {
  const m = major << 5;
  if (val < 24) return Buffer.from([m | val]);
  if (val < 256) return Buffer.from([m | 24, val]);
  const b = Buffer.alloc(3);
  b[0] = m | 25;
  b.writeUInt16BE(val, 1);
  return b;
}
function cborInt(n) {
  return n >= 0 ? cborUint(0, n) : cborUint(1, -1 - n);
}
function cborBytes(buf) {
  return Buffer.concat([cborUint(2, buf.length), buf]);
}
function cborText(str) {
  const b = Buffer.from(str, 'utf8');
  return Buffer.concat([cborUint(3, b.length), b]);
}
function cborMap(entries) {
  const parts = [cborUint(5, entries.length)];
  for (const [k, v] of entries) parts.push(k, v);
  return Buffer.concat(parts);
}

/**
 * Software ECDSA P-256 (ES256 / COSE alg -7) FIDO2 authenticator for end-to-end WebAuthn ceremony tests.
 */
function createSoftwareAuthenticator(rpId = 'localhost', origin = 'https://localhost') {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const jwk = publicKey.export({ format: 'jwk' });
  const x = Buffer.from(/** @type {string} */(jwk.x), 'base64url');
  const y = Buffer.from(/** @type {string} */(jwk.y), 'base64url');
  const credentialId = crypto.randomBytes(32);
  const credIdB64 = credentialId.toString('base64url');
  const rpIdHash = crypto.createHash('sha256').update(rpId).digest();

  const cosePublicKey = cborMap([
    [cborInt(1), cborInt(2)], // kty: EC2
    [cborInt(3), cborInt(-7)], // alg: ES256
    [cborInt(-1), cborInt(1)], // crv: P-256
    [cborInt(-2), cborBytes(x)],
    [cborInt(-3), cborBytes(y)],
  ]);

  function makeAttestation(challenge, opts = {}) {
    const clientData = Buffer.from(
      JSON.stringify({
        type: opts.type || 'webauthn.create',
        challenge,
        origin: opts.origin || origin,
        crossOrigin: false,
      }),
      'utf8'
    );
    const flags = Buffer.from([0x45]); // UP (0x01) | UV (0x04) | AT (0x40)
    const signCount = Buffer.alloc(4);
    signCount.writeUInt32BE(opts.initialCounter ?? 0, 0);
    const aaguid = Buffer.alloc(16, 0);
    const credIdLen = Buffer.alloc(2);
    credIdLen.writeUInt16BE(credentialId.length, 0);
    const useRpHash = opts.rpId ? crypto.createHash('sha256').update(opts.rpId).digest() : rpIdHash;
    const authData = Buffer.concat([useRpHash, flags, signCount, aaguid, credIdLen, credentialId, cosePublicKey]);
    const attObj = cborMap([
      [cborText('fmt'), cborText('none')],
      [cborText('attStmt'), cborMap([])],
      [cborText('authData'), cborBytes(authData)],
    ]);
    return {
      id: credIdB64,
      rawId: credIdB64,
      type: 'public-key',
      response: {
        clientDataJSON: clientData.toString('base64url'),
        attestationObject: opts.corruptAttestation ? 'AAAA_NOT_CBOR' : attObj.toString('base64url'),
        ...(opts.omitTransports ? {} : { transports: ['internal'] }),
      },
      clientExtensionResults: {},
    };
  }

  function makeAssertion(challenge, counter, opts = {}) {
    const clientData = Buffer.from(
      JSON.stringify({
        type: opts.type || 'webauthn.get',
        challenge,
        origin: opts.origin || origin,
        crossOrigin: false,
      }),
      'utf8'
    );
    const flags = Buffer.from([0x05]); // UP (0x01) | UV (0x04)
    const signCount = Buffer.alloc(4);
    signCount.writeUInt32BE(counter, 0);
    const useRpHash = opts.rpId ? crypto.createHash('sha256').update(opts.rpId).digest() : rpIdHash;
    const authData = Buffer.concat([useRpHash, flags, signCount]);
    const clientDataHash = crypto.createHash('sha256').update(clientData).digest();
    const signature = crypto.sign('sha256', Buffer.concat([authData, clientDataHash]), privateKey);
    if (opts.tamperSignature && signature.length > 4) {
      signature[signature.length - 1] ^= 0xff;
    }
    return {
      id: opts.credId || credIdB64,
      rawId: opts.credId || credIdB64,
      type: 'public-key',
      response: {
        clientDataJSON: clientData.toString('base64url'),
        authenticatorData: authData.toString('base64url'),
        signature: signature.toString('base64url'),
      },
      clientExtensionResults: {},
    };
  }

  return { credIdB64, makeAttestation, makeAssertion };
}

describe('T-208 FIDO2 MFA (WebAuthn) ceremonies, ST-18 honest status, and replay protection', () => {
  const baseEnv = getEnv();
  const env = { ...baseEnv, COOKIE_SECURE: false, LOG_LEVEL: 'error', CORS_ORIGINS: 'https://localhost', RATE_LIMIT_LOGIN_MAX: 50 };
  const sequelize = getSequelize(env);
  const models = getModels(sequelize);
  const redis = getRedis(env);
  const app = createApp({ env, models, redis });

  const suffix = `${Date.now()}-${Math.floor(Math.random() * 10000)}`;
  const password = 'Fido2StrongPass!2026#';
  let testUser;
  let origMfaSetting;

  beforeAll(async () => {
    const rlKeys = await redis.keys(`${env.DATA_MODE}:rl:*`);
    if (rlKeys.length) await redis.del(...rlKeys);

    const existing = await models.SystemSetting.findByPk('security.mfa_enforced', { raw: true });
    origMfaSetting = existing ? existing.value : false;

    testUser = await models.User.create({
      username: `fido_${suffix}`,
      email: `fido_${suffix}@example.test`,
      password_hash: await authService.hashPassword(password),
      role: 'admin',
      display_name: 'FIDO2 Security Tester',
      is_active: true,
    });
  });

  afterAll(async () => {
    try {
      await models.SystemSetting.upsert({
        setting_key: 'security.mfa_enforced',
        value: origMfaSetting,
        schema_version: 1,
        updated_at: new Date(),
      });
      if (testUser) {
        await models.WebAuthnCredential.destroy({ where: { user_id: testUser.id } });
        await models.RefreshToken.destroy({ where: { user_id: testUser.id } });
        await testUser.destroy();
      }
      const cacheKeys = await redis.keys(`${env.DATA_MODE}:cache:*`);
      if (cacheKeys.length) await redis.del(...cacheKeys);
    } catch (_err) {
      // ignore cleanup errors
    }
  });

  test('completes full FIDO2 registration, honest ST-18 policy transitions, enforced login assertion, counter replay rejection, and revocation', async () => {
    const authn = createSoftwareAuthenticator('localhost', 'https://localhost');

    // Clear any leftover credentials so we test clean zero-enrolled state first
    await models.WebAuthnCredential.destroy({ where: {} });

    // 1. T-fix-13: enabling security.mfa_enforced with 0 enrolled keys for acting admin MUST be refused (409)
    const login0 = await request(app).post('/api/auth/login').send({ email: testUser.email, password });
    expect(login0.status).toBe(200);
    expect(login0.body.access_token).toBeTruthy();
    const token = login0.body.access_token;

    const putOnBlocked = await request(app)
      .put('/api/v1/settings')
      .set('Authorization', `Bearer ${token}`)
      .send({ 'security.mfa_enforced': true });
    expect(putOnBlocked.status).toBe(409);
    expect(putOnBlocked.body.code).toBe('MFA_ENROLLMENT_REQUIRED');

    // Honest ST-18 check even if DB setting were true with 0 keys (OQ-10)
    const honestZero = await getMfaPolicyStatus({ models, mfaSetting: true });
    expect(honestZero.enforced).toBe(false);
    expect(honestZero.enrolled_count).toBe(0);
    expect(honestZero.label).toBe('NOT ENFORCED');

    const stZero = await request(app).get('/api/v1/settings').set('Authorization', `Bearer ${token}`);
    expect(stZero.status).toBe(200);
    expect(stZero.body.mfa.enforced).toBe(false);
    expect(stZero.body.mfa.enrolled_count).toBe(0);
    expect(stZero.body.mfa.label).toBe('NOT ENFORCED');

    // 2. Register real ES256 WebAuthn security key
    const regOpts = await request(app)
      .post('/api/auth/mfa/register/options')
      .set('Authorization', `Bearer ${token}`);
    expect(regOpts.status).toBe(200);
    expect(regOpts.body.challenge_token).toBeTruthy();
    expect(regOpts.body.options.challenge).toBeTruthy();

    const attestation = authn.makeAttestation(regOpts.body.options.challenge);
    const regVerify = await request(app)
      .post('/api/auth/mfa/register/verify')
      .set('Authorization', `Bearer ${token}`)
      .send({
        challenge_token: regOpts.body.challenge_token,
        label: 'YubiKey 5C Lab',
        response: attestation,
      });
    expect(regVerify.status).toBe(201);
    expect(regVerify.body.credential.label).toBe('YubiKey 5C Lab');
    expect(regVerify.body.credential.public_key).toBeUndefined();
    const credId = regVerify.body.credential.id;

    // List enrolled credentials (never exposes raw public_key)
    const listRes = await request(app).get('/api/auth/mfa/credentials').set('Authorization', `Bearer ${token}`);
    expect(listRes.status).toBe(200);
    expect(listRes.body.items).toHaveLength(1);
    expect(listRes.body.items[0].public_key).toBeUndefined();

    // 3. Now that acting admin has an enrolled key, enabling security.mfa_enforced succeeds (200) -> ST-18 `FIDO2 Enforced`
    const putOn = await request(app)
      .put('/api/v1/settings')
      .set('Authorization', `Bearer ${token}`)
      .send({ 'security.mfa_enforced': true });
    expect(putOn.status).toBe(200);

    const stEnforced = await request(app).get('/api/v1/settings').set('Authorization', `Bearer ${token}`);
    expect(stEnforced.status).toBe(200);
    expect(stEnforced.body.mfa.enforced).toBe(true);
    expect(stEnforced.body.mfa.enrolled_count).toBe(1);
    expect(stEnforced.body.mfa.label).toBe('FIDO2 Enforced');

    // Policy disabled even with enrolled key -> ST-18 MUST report `NOT ENFORCED`
    const putOff = await request(app)
      .put('/api/v1/settings')
      .set('Authorization', `Bearer ${token}`)
      .send({ 'security.mfa_enforced': false });
    expect(putOff.status).toBe(200);
    const stDisabled = await request(app).get('/api/v1/settings').set('Authorization', `Bearer ${token}`);
    expect(stDisabled.body.mfa.enforced).toBe(false);
    expect(stDisabled.body.mfa.label).toBe('NOT ENFORCED');

    // Re-enable MFA enforcement and prove login requires WebAuthn assertion (no token issued yet!)
    const putOn2 = await request(app)
      .put('/api/v1/settings')
      .set('Authorization', `Bearer ${token}`)
      .send({ 'security.mfa_enforced': true });
    expect(putOn2.status).toBe(200);
    const loginStep1 = await request(app).post('/api/auth/login').send({ email: testUser.email, password });
    expect(loginStep1.status).toBe(200);
    expect(loginStep1.body.mfa_required).toBe(true);
    expect(loginStep1.body.access_token).toBeUndefined();
    expect(loginStep1.headers['set-cookie']).toBeUndefined();

    // 4. Complete FIDO2 assertion with signCount=1 -> receives access_token + HttpOnly refresh cookie
    const assertion1 = authn.makeAssertion(loginStep1.body.options.challenge, 1);
    const loginStep2 = await request(app)
      .post('/api/auth/mfa/authenticate/verify')
      .send({
        challenge_token: loginStep1.body.challenge_token,
        response: assertion1,
      });
    expect(loginStep2.status).toBe(200);
    expect(loginStep2.body.access_token).toBeTruthy();
    expect(loginStep2.headers['set-cookie']).toBeTruthy();
    expect(loginStep2.body.user.email).toBe(testUser.email);

    // 5. Challenge replay MUST fail 400 (single-use challenge consumed)
    const replayChallenge = await request(app)
      .post('/api/auth/mfa/authenticate/verify')
      .send({
        challenge_token: loginStep1.body.challenge_token,
        response: assertion1,
      });
    expect(replayChallenge.status).toBe(400);

    // 6. Cloned authenticator counter replay (signCount=1 <= stored counter 1) MUST fail 401
    const loginReplay = await request(app).post('/api/auth/login').send({ email: testUser.email, password });
    expect(loginReplay.body.mfa_required).toBe(true);
    const staleCounterAssertion = authn.makeAssertion(loginReplay.body.options.challenge, 1);
    const counterReject = await request(app)
      .post('/api/auth/mfa/authenticate/verify')
      .send({
        challenge_token: loginReplay.body.challenge_token,
        response: staleCounterAssertion,
      });
    expect(counterReject.status).toBe(401);

    // 7. T-fix-13: deleting the last enrolled admin credential while MFA enforcement is active MUST be refused (409)
    const delBlocked = await request(app)
      .delete(`/api/auth/mfa/credentials/${credId}`)
      .set('Authorization', `Bearer ${loginStep2.body.access_token}`);
    expect(delBlocked.status).toBe(409);
    expect(delBlocked.body.code).toBe('MFA_LOCKOUT_PREVENTED');

    // Disable enforcement first, then self-deletion succeeds -> ST-18 flips to NOT ENFORCED
    await request(app)
      .put('/api/v1/settings')
      .set('Authorization', `Bearer ${loginStep2.body.access_token}`)
      .send({ 'security.mfa_enforced': false })
      .expect(200);

    const delRes = await request(app)
      .delete(`/api/auth/mfa/credentials/${credId}`)
      .set('Authorization', `Bearer ${loginStep2.body.access_token}`);
    expect(delRes.status).toBe(200);
    expect(delRes.body.deleted).toBe(true);

    const stAfterDel = await request(app)
      .get('/api/v1/settings')
      .set('Authorization', `Bearer ${loginStep2.body.access_token}`);
    expect(stAfterDel.body.mfa.enforced).toBe(false);
    expect(stAfterDel.body.mfa.label).toBe('NOT ENFORCED');
  });

  test('T-fix-13 MFA lockout safety: peer-admin recovery, last-admin demotion guard, and audited server-side CLI admin:reset-mfa', async () => {
    const passwordHash = await authService.hashPassword(password);
    const peerEmail = `fido2_peer_${Date.now()}@noc.test`;
    const peerAdmin = await models.User.create({
      username: `fido2_peer_${Date.now()}`,
      email: peerEmail,
      password_hash: passwordHash,
      role: 'admin',
      display_name: 'FIDO2 Peer Admin',
      is_active: true,
    });

    try {
      await models.WebAuthnCredential.destroy({ where: {} });
      await models.SystemSetting.upsert({
        setting_key: 'security.mfa_enforced',
        value: false,
        schema_version: 1,
        updated_at: new Date(),
      });
      const cacheKeys = await redis.keys(`${env.DATA_MODE}:cache:*`);
      if (cacheKeys.length) await redis.del(...cacheKeys);

      // Both admins log in and enroll separate ES256 keys
      const login1 = await request(app).post('/api/auth/login').send({ email: testUser.email, password }).expect(200);
      const login2 = await request(app).post('/api/auth/login').send({ email: peerAdmin.email, password }).expect(200);
      const tok1 = login1.body.access_token;
      const tok2 = login2.body.access_token;

      const authn1 = createSoftwareAuthenticator('localhost', 'https://localhost');
      const authn2 = createSoftwareAuthenticator('localhost', 'https://localhost');

      const reg1 = await request(app).post('/api/auth/mfa/register/options').set('Authorization', `Bearer ${tok1}`).expect(200);
      await request(app)
        .post('/api/auth/mfa/register/verify')
        .set('Authorization', `Bearer ${tok1}`)
        .send({ challenge_token: reg1.body.challenge_token, label: 'Admin1 Key', response: authn1.makeAttestation(reg1.body.options.challenge) })
        .expect(201);

      const reg2 = await request(app).post('/api/auth/mfa/register/options').set('Authorization', `Bearer ${tok2}`).expect(200);
      await request(app)
        .post('/api/auth/mfa/register/verify')
        .set('Authorization', `Bearer ${tok2}`)
        .send({ challenge_token: reg2.body.challenge_token, label: 'Admin2 Key', response: authn2.makeAttestation(reg2.body.options.challenge) })
        .expect(201);

      // Enable MFA enforcement (acting admin has enrolled key -> 200)
      await request(app)
        .put('/api/v1/settings')
        .set('Authorization', `Bearer ${tok1}`)
        .send({ 'security.mfa_enforced': true })
        .expect(200);

      // Peer-admin recovery: Admin 2 resets Admin 1's lost key (Admin 2 still remains enrolled -> 200 + AuditLog)
      const peerReset = await request(app)
        .delete(`/api/v1/users/${testUser.id}/mfa-credentials?reason=lost-yubikey`)
        .set('Authorization', `Bearer ${tok2}`);
      expect(peerReset.status).toBe(200);
      expect(peerReset.body.removed_count).toBe(1);

      const peerAudit = await models.AuditLog.findOne({
        where: { action: 'auth.mfa.admin_reset', entity_id: String(testUser.id) },
        order: [['id', 'DESC']],
      });
      expect(peerAudit).not.toBeNull();
      expect(peerAudit.after_json.reason).toBe('lost-yubikey');

      // Admin 1 can log in with password again to re-enroll a replacement key
      const recoveredLogin = await request(app).post('/api/auth/login').send({ email: testUser.email, password });
      expect(recoveredLogin.status).toBe(200);
      expect(recoveredLogin.body.access_token).toBeTruthy();

      // Now Admin 2 is the LAST enrolled active admin while enforced -> resetting or demoting Admin 2 MUST fail 409
      const lockoutReset = await request(app)
        .delete(`/api/v1/users/${peerAdmin.id}/mfa-credentials`)
        .set('Authorization', `Bearer ${recoveredLogin.body.access_token}`);
      expect(lockoutReset.status).toBe(409);
      expect(lockoutReset.body.code).toBe('MFA_LOCKOUT_PREVENTED');

      const lockoutDemote = await request(app)
        .patch(`/api/v1/users/${peerAdmin.id}`)
        .set('Authorization', `Bearer ${recoveredLogin.body.access_token}`)
        .send({ role: 'operator' });
      expect(lockoutDemote.status).toBe(409);
      expect(lockoutDemote.body.code).toBe('MFA_LOCKOUT_PREVENTED');

      // Server-side CLI arg parser check
      const parsed = parseResetMfaArgs(['--email', 'Test@Example.com', '--disable-enforcement', '--reason', 'INC-99']);
      expect(parsed).toEqual({ email: 'test@example.com', disableEnforcement: true, reason: 'INC-99' });

      // Server-side CLI without --disable-enforcement refuses locking out last enrolled admin
      await expect(
        resetMfaByCli({ models, redis, env }, { email: peerAdmin.email, disableEnforcement: false, reason: 'INC-100' })
      ).rejects.toMatchObject({ code: 'MFA_LOCKOUT_PREVENTED' });

      // Real subprocess execution of `node src/scripts/resetMfa.js --email ... --disable-enforcement`
      const cliRun = spawnSync(
        process.execPath,
        [
          path.resolve(__dirname, '..', '..', 'src', 'scripts', 'resetMfa.js'),
          '--email',
          peerAdmin.email,
          '--disable-enforcement',
          '--reason',
          'INC-42 lost hardware token',
        ],
        {
          cwd: path.resolve(__dirname, '..', '..'),
          env: process.env,
          encoding: 'utf8',
        }
      );
      expect(cliRun.status).toBe(0);
      const cliOut = JSON.parse(cliRun.stdout.trim().split('\n').pop());
      expect(cliOut.removed_count).toBe(1);
      expect(cliOut.enforcement_disabled).toBe(true);

      // Verify immutable CLI AuditLog + valid policy checksum + Admin 2 can now log in directly
      const cliAudit = await models.AuditLog.findOne({
        where: { action: 'auth.mfa.cli_reset', entity_id: String(peerAdmin.id) },
        order: [['id', 'DESC']],
      });
      expect(cliAudit).not.toBeNull();
      expect(cliAudit.actor_label).toBe('cli:admin:reset-mfa');
      expect(cliAudit.after_json.reason).toBe('INC-42 lost hardware token');

      const peerLoginAfterCli = await request(app).post('/api/auth/login').send({ email: peerAdmin.email, password });
      expect(peerLoginAfterCli.status).toBe(200);
      expect(peerLoginAfterCli.body.access_token).toBeTruthy();

      const stAfterCli = await request(app)
        .get('/api/v1/settings')
        .set('Authorization', `Bearer ${peerLoginAfterCli.body.access_token}`);
      expect(stAfterCli.status).toBe(200);
      expect(stAfterCli.body.mfa.enforced).toBe(false);
      expect(stAfterCli.body.integrity.verified).toBe(true);
    } finally {
      await models.WebAuthnCredential.destroy({ where: { user_id: peerAdmin.id } });
      await models.RefreshToken.destroy({ where: { user_id: peerAdmin.id } });
      await peerAdmin.destroy();
    }
  });

  test('T-fix-15: covers WebAuthn service & controller error paths (RP fallback, Redis 503, invalid challenge/attestation/assertion, 404)', async () => {
    // 1. resolveRpConfig branches (invalid URL fallback & explicit WEBAUTHN_RP_ID)
    const origRp = process.env.WEBAUTHN_RP_ID;
    const origOrigin = process.env.WEBAUTHN_ORIGIN;
    try {
      delete process.env.WEBAUTHN_RP_ID;
      process.env.WEBAUTHN_ORIGIN = 'not-a-valid-url';
      expect(resolveRpConfig(env).rpID).toBe('localhost');
      process.env.WEBAUTHN_RP_ID = 'noc.example.internal';
      process.env.WEBAUTHN_ORIGIN = 'https://noc.example.internal';
      expect(resolveRpConfig(env)).toEqual({ rpID: 'noc.example.internal', origins: ['https://noc.example.internal'] });
    } finally {
      if (origRp === undefined) delete process.env.WEBAUTHN_RP_ID;
      else process.env.WEBAUTHN_RP_ID = origRp;
      if (origOrigin === undefined) delete process.env.WEBAUTHN_ORIGIN;
      else process.env.WEBAUTHN_ORIGIN = origOrigin;
    }

    // 2. beginAuthentication when user has 0 enrolled credentials -> 400 MFA_NOT_ENROLLED
    await models.WebAuthnCredential.destroy({ where: { user_id: testUser.id } });
    await expect(beginAuthentication({ models, redis, env }, testUser)).rejects.toMatchObject({
      status: 400,
      code: 'MFA_NOT_ENROLLED',
    });

    // 3. Redis-down / throwing Redis on challenge store/consume -> 503 SERVICE_UNAVAILABLE
    await expect(
      finishRegistration({ models, redis: { status: 'end' }, env }, testUser, { challenge_token: 'short', response: {} })
    ).rejects.toMatchObject({ status: 503 });
    await expect(
      verifyAuthentication({ models, redis: { status: 'end' }, env }, { challenge_token: 'valid-length-token-1234', response: {} })
    ).rejects.toMatchObject({ status: 503 });
    await expect(
      finishRegistration(
        { models, redis: { status: 'ready', getdel: async () => { throw new Error('boom'); } }, env },
        testUser,
        { challenge_token: 'valid-length-token-1234', response: {} }
      )
    ).rejects.toMatchObject({ status: 503 });

    // 4. Short / expired / mismatched challenge tokens & invalid attestation / assertion payloads
    await expect(
      finishRegistration({ models, redis, env }, testUser, { challenge_token: 'too-short', response: {} })
    ).rejects.toMatchObject({ status: 400, code: 'MFA_CHALLENGE_INVALID' });

    const rlKeys = await redis.keys(`${env.DATA_MODE}:rl:login:*`);
    if (rlKeys.length) await redis.del(...rlKeys);
    const loginRes = await request(app).post('/api/auth/login').send({ email: testUser.email, password }).expect(200);
    const token = loginRes.body.access_token;

    // Start registration, then try to feed its challenge to verifyAuthentication (kind mismatch -> 400)
    const regOpts = await request(app).post('/api/auth/mfa/register/options').set('Authorization', `Bearer ${token}`).expect(200);
    const mismatchAuth = await request(app)
      .post('/api/auth/mfa/authenticate/verify')
      .send({ challenge_token: regOpts.body.challenge_token, response: { id: 'abc' } });
    expect(mismatchAuth.status).toBe(400);

    // Invalid attestation payload -> 400 MFA_VERIFICATION_FAILED
    const regOpts2 = await request(app).post('/api/auth/mfa/register/options').set('Authorization', `Bearer ${token}`).expect(200);
    const badAttest = await request(app)
      .post('/api/auth/mfa/register/verify')
      .set('Authorization', `Bearer ${token}`)
      .send({ challenge_token: regOpts2.body.challenge_token, response: { id: 'bad', rawId: 'bad', type: 'public-key', response: {} } });
    expect(badAttest.status).toBe(400);

    // Delete nonexistent credential & admin reset nonexistent user -> 404
    const del404 = await request(app).delete('/api/auth/mfa/credentials/9999999').set('Authorization', `Bearer ${token}`);
    expect(del404.status).toBe(404);
    await expect(deleteUserCredential({ models }, testUser, 9999999)).rejects.toMatchObject({ status: 404 });
    await expect(adminResetUserMfa({ models }, 9999999, testUser)).rejects.toMatchObject({ status: 404 });
  });

  test('T-fix-19: rejects expired/reused challenges, wrong origin/rpID, counter regression, malformed attestation/assertion, and covers auth controller error paths >= 85%', async () => {
    const rlKeys = await redis.keys(`${env.DATA_MODE}:rl:*`);
    if (rlKeys.length) await redis.del(...rlKeys);

    await models.WebAuthnCredential.destroy({ where: { user_id: testUser.id } });
    await models.SystemSetting.upsert({
      setting_key: 'security.mfa_enforced',
      value: false,
      schema_version: 1,
      updated_at: new Date(),
    });

    const loginRes = await request(app).post('/api/auth/login').send({ email: testUser.email, password }).expect(200);
    const token = loginRes.body.access_token;
    const authn = createSoftwareAuthenticator('localhost', 'https://localhost');

    // 1. Expired registration challenge (evicted from Redis before verify) -> 400 MFA_CHALLENGE_INVALID
    const expRegOpts = await request(app).post('/api/auth/mfa/register/options').set('Authorization', `Bearer ${token}`).expect(200);
    await redis.del(`${env.DATA_MODE}:mfa:chal:${expRegOpts.body.challenge_token}`);
    const expRegRes = await request(app)
      .post('/api/auth/mfa/register/verify')
      .set('Authorization', `Bearer ${token}`)
      .send({
        challenge_token: expRegOpts.body.challenge_token,
        response: authn.makeAttestation(expRegOpts.body.options.challenge),
      });
    expect(expRegRes.status).toBe(400);
    expect(expRegRes.body.code).toBe('MFA_CHALLENGE_INVALID');

    // 2. Wrong origin during registration -> 400 MFA_VERIFICATION_FAILED
    const wrongOrigReg = await request(app).post('/api/auth/mfa/register/options').set('Authorization', `Bearer ${token}`).expect(200);
    const wrongOrigRes = await request(app)
      .post('/api/auth/mfa/register/verify')
      .set('Authorization', `Bearer ${token}`)
      .send({
        challenge_token: wrongOrigReg.body.challenge_token,
        response: authn.makeAttestation(wrongOrigReg.body.options.challenge, { origin: 'https://evil.attacker.test' }),
      });
    expect(wrongOrigRes.status).toBe(400);
    expect(wrongOrigRes.body.code).toBe('MFA_VERIFICATION_FAILED');

    // 3. Wrong rpID during registration -> 400 MFA_VERIFICATION_FAILED
    const wrongRpReg = await request(app).post('/api/auth/mfa/register/options').set('Authorization', `Bearer ${token}`).expect(200);
    const wrongRpRes = await request(app)
      .post('/api/auth/mfa/register/verify')
      .set('Authorization', `Bearer ${token}`)
      .send({
        challenge_token: wrongRpReg.body.challenge_token,
        response: authn.makeAttestation(wrongRpReg.body.options.challenge, { rpId: 'evil.example' }),
      });
    expect(wrongRpRes.status).toBe(400);
    expect(wrongRpRes.body.code).toBe('MFA_VERIFICATION_FAILED');

    // 4. Malformed CBOR attestationObject & wrong clientData type -> 400 MFA_VERIFICATION_FAILED
    const badCborReg = await request(app).post('/api/auth/mfa/register/options').set('Authorization', `Bearer ${token}`).expect(200);
    const badCborRes = await request(app)
      .post('/api/auth/mfa/register/verify')
      .set('Authorization', `Bearer ${token}`)
      .send({
        challenge_token: badCborReg.body.challenge_token,
        response: authn.makeAttestation(badCborReg.body.options.challenge, { corruptAttestation: true }),
      });
    expect(badCborRes.status).toBe(400);

    const badTypeReg = await request(app).post('/api/auth/mfa/register/options').set('Authorization', `Bearer ${token}`).expect(200);
    const badTypeRes = await request(app)
      .post('/api/auth/mfa/register/verify')
      .set('Authorization', `Bearer ${token}`)
      .send({
        challenge_token: badTypeReg.body.challenge_token,
        response: authn.makeAttestation(badTypeReg.body.options.challenge, { type: 'webauthn.get' }),
      });
    expect(badTypeRes.status).toBe(400);

    // 5. Cross-user registration challenge hijacking -> 400 MFA_CHALLENGE_INVALID
    const hijackReg = await request(app).post('/api/auth/mfa/register/options').set('Authorization', `Bearer ${token}`).expect(200);
    await expect(
      finishRegistration(
        { models, redis, env },
        { ...testUser.toJSON(), id: Number(testUser.id) + 99999 },
        { challenge_token: hijackReg.body.challenge_token, response: authn.makeAttestation(hijackReg.body.options.challenge) }
      )
    ).rejects.toMatchObject({ status: 400, code: 'MFA_CHALLENGE_INVALID' });

    // 6. Register legitimately (with blank label -> defaults to 'FIDO2 Security Key' & omitted transports -> [])
    // and verify registration challenge reuse fails 400
    const goodReg = await beginRegistration(
      { models, redis, env },
      { id: testUser.id, email: testUser.email, username: testUser.username, display_name: '' }
    );
    const enrolled = await finishRegistration(
      { models, redis, env },
      testUser,
      {
        challenge_token: goodReg.challenge_token,
        label: '   ',
        response: authn.makeAttestation(goodReg.options.challenge, { omitTransports: true }),
      },
      { ip: '127.0.0.1', userAgent: 'vitest-fido2', requestId: 'req-reg-1' }
    );
    expect(enrolled.label).toBe('FIDO2 Security Key');
    expect(enrolled.transports).toEqual([]);

    await expect(
      finishRegistration(
        { models, redis, env },
        testUser,
        { challenge_token: goodReg.challenge_token, response: authn.makeAttestation(goodReg.options.challenge) }
      )
    ).rejects.toMatchObject({ status: 400, code: 'MFA_CHALLENGE_INVALID' });

    // Enable MFA enforcement so login triggers real WebAuthn auth challenges
    await request(app)
      .put('/api/v1/settings')
      .set('Authorization', `Bearer ${token}`)
      .send({ 'security.mfa_enforced': true })
      .expect(200);

    // 7. Stateless zero-counter passkey assertion (stored=0, new=0) succeeds, then counter=5 succeeds
    const zeroChal = await beginAuthentication({ models, redis, env }, testUser);
    const zeroOk = await verifyAuthentication(
      { models, redis, env },
      { challenge_token: zeroChal.challenge_token, response: authn.makeAssertion(zeroChal.options.challenge, 0) },
      { ip: '127.0.0.1', userAgent: 'vitest-fido2', requestId: 'req-auth-0' }
    );
    expect(zeroOk.user.id).toBe(testUser.id);

    const step5 = await request(app).post('/api/auth/login').send({ email: testUser.email, password }).expect(200);
    await request(app)
      .post('/api/auth/mfa/authenticate/verify')
      .send({ challenge_token: step5.body.challenge_token, response: authn.makeAssertion(step5.body.options.challenge, 5) })
      .expect(200);

    // 8. Counter regression (newCounter=3 < storedCounter=5) -> 401
    const regStep = await request(app).post('/api/auth/login').send({ email: testUser.email, password }).expect(200);
    const regFail = await request(app)
      .post('/api/auth/mfa/authenticate/verify')
      .send({ challenge_token: regStep.body.challenge_token, response: authn.makeAssertion(regStep.body.options.challenge, 3) });
    expect(regFail.status).toBe(401);

    // 9. Wrong origin on authentication assertion -> 401
    const origStep = await request(app).post('/api/auth/login').send({ email: testUser.email, password }).expect(200);
    const origFail = await request(app)
      .post('/api/auth/mfa/authenticate/verify')
      .send({
        challenge_token: origStep.body.challenge_token,
        response: authn.makeAssertion(origStep.body.options.challenge, 6, { origin: 'https://phish.example.test' }),
      });
    expect(origFail.status).toBe(401);

    // 10. Wrong rpID on authentication assertion -> 401
    const rpStep = await request(app).post('/api/auth/login').send({ email: testUser.email, password }).expect(200);
    const rpFail = await request(app)
      .post('/api/auth/mfa/authenticate/verify')
      .send({
        challenge_token: rpStep.body.challenge_token,
        response: authn.makeAssertion(rpStep.body.options.challenge, 6, { rpId: 'phish.example.test' }),
      });
    expect(rpFail.status).toBe(401);

    // 11. Tampered signature -> 401
    const sigStep = await request(app).post('/api/auth/login').send({ email: testUser.email, password }).expect(200);
    const sigFail = await request(app)
      .post('/api/auth/mfa/authenticate/verify')
      .send({
        challenge_token: sigStep.body.challenge_token,
        response: authn.makeAssertion(sigStep.body.options.challenge, 6, { tamperSignature: true }),
      });
    expect(sigFail.status).toBe(401);

    // 12. Missing credential id (400) & unknown credential id (401)
    const missIdStep = await beginAuthentication({ models, redis, env }, testUser);
    await expect(
      verifyAuthentication({ models, redis, env }, { challenge_token: missIdStep.challenge_token, response: {} })
    ).rejects.toMatchObject({ status: 400, code: 'MFA_VERIFICATION_FAILED' });

    const unkIdStep = await beginAuthentication({ models, redis, env }, testUser);
    await expect(
      verifyAuthentication(
        { models, redis, env },
        {
          challenge_token: unkIdStep.challenge_token,
          response: authn.makeAssertion(unkIdStep.options.challenge, 6, {
            credId: crypto.randomBytes(24).toString('base64url'),
          }),
        }
      )
    ).rejects.toMatchObject({ status: 401, code: 'MFA_VERIFICATION_FAILED' });

    // 13. Expired auth challenge -> 400 MFA_CHALLENGE_INVALID
    const expAuth = await beginAuthentication({ models, redis, env }, testUser);
    await redis.del(`${env.DATA_MODE}:mfa:chal:${expAuth.challenge_token}`);
    await expect(
      verifyAuthentication({ models, redis, env }, { challenge_token: expAuth.challenge_token, response: authn.makeAssertion(expAuth.options.challenge, 6) })
    ).rejects.toMatchObject({ status: 400, code: 'MFA_CHALLENGE_INVALID' });

    // 14. Deactivated user attempting MFA verify -> 401 INVALID_CREDENTIALS
    const deactUser = await models.User.create({
      username: `fido_deact_${Date.now()}`,
      email: `fido_deact_${Date.now()}@example.test`,
      password_hash: await authService.hashPassword(password),
      role: 'operator',
      display_name: 'Deactivated User',
      is_active: true,
    });
    try {
      const dLogin = await request(app).post('/api/auth/login').send({ email: deactUser.email, password }).expect(200);
      const dToken = dLogin.body.access_token;
      const dReg = await beginRegistration({ models, redis, env }, deactUser);
      const dAuthn = createSoftwareAuthenticator('localhost', 'https://localhost');
      await finishRegistration(
        { models, redis, env },
        deactUser,
        { challenge_token: dReg.challenge_token, response: dAuthn.makeAttestation(dReg.options.challenge) }
      );
      const dChal = await beginAuthentication({ models, redis, env }, deactUser);
      await deactUser.update({ is_active: false });

      // verifyAuthentication rejects inactive user (401)
      await expect(
        verifyAuthentication(
          { models, redis, env },
          { challenge_token: dChal.challenge_token, response: dAuthn.makeAssertion(dChal.options.challenge, 1) }
        )
      ).rejects.toMatchObject({ status: 401, code: 'INVALID_CREDENTIALS' });

      // controllers/auth.js `me` rejects deactivated user (401) & `logout` without CSRF rejects (403)
      const meDeact = await request(app).get('/api/auth/me').set('Authorization', `Bearer ${dToken}`);
      expect(meDeact.status).toBe(401);

      const logoutNoCsrf = await request(app).post('/api/auth/logout');
      expect(logoutNoCsrf.status).toBe(403);
      expect(logoutNoCsrf.body.code).toBe('CSRF_REQUIRED');

      // adminResetUserMfa with minimal actor & no meta covers default actor_label & null metadata branches
      const resetRes = await adminResetUserMfa({ models }, deactUser.id);
      expect(resetRes.removed_count).toBe(1);
    } finally {
      await models.WebAuthnCredential.destroy({ where: { user_id: deactUser.id } });
      await models.RefreshToken.destroy({ where: { user_id: deactUser.id } });
      await deactUser.destroy();
    }

    // 15. Redis storeChallenge errors (disconnected & set throws), get+del fallback, getMfaPolicyStatus DB error,
    // isMfaChallengeRequired missing models, resolveRpConfig blank CORS, assertEnforcedAdminRemains 0 admins
    await expect(beginRegistration({ models, redis: { status: 'end' }, env }, testUser)).rejects.toMatchObject({ status: 503 });
    await expect(
      beginRegistration({ models, redis: { status: 'ready', set: async () => { throw new Error('EIO'); } }, env }, testUser)
    ).rejects.toMatchObject({ status: 503 });

    // Legacy redis client without getdel -> exercises get + del fallback branch
    const memStore = new Map();
    const legacyRedis = {
      status: 'ready',
      set: async (k, v) => { memStore.set(k, v); },
      get: async (k) => memStore.get(k) || null,
      del: async (k) => { memStore.delete(k); },
    };
    const legReg = await beginRegistration({ models, redis: legacyRedis, env }, testUser);
    expect(memStore.size).toBe(1);
    await expect(
      finishRegistration({ models, redis: legacyRedis, env }, testUser, { challenge_token: legReg.challenge_token, response: {} })
    ).rejects.toMatchObject({ status: 400 });
    expect(memStore.size).toBe(0);

    const errStatus = await getMfaPolicyStatus({
      models: { WebAuthnCredential: { count: async () => { throw new Error('db err'); } } },
      mfaSetting: true,
    });
    expect(errStatus).toEqual({ enforced: false, policy_enabled: true, enrolled_count: 0, label: 'NOT ENFORCED' });
    expect(await isMfaChallengeRequired({ models: {} }, testUser.id)).toBe(false);

    const origOrigin = process.env.WEBAUTHN_ORIGIN;
    const origRp = process.env.WEBAUTHN_RP_ID;
    try {
      delete process.env.WEBAUTHN_ORIGIN;
      delete process.env.WEBAUTHN_RP_ID;
      expect(resolveRpConfig({ CORS_ORIGINS: ' , ' })).toEqual({ rpID: 'localhost', origins: ['https://localhost'] });
    } finally {
      if (origOrigin !== undefined) process.env.WEBAUTHN_ORIGIN = origOrigin;
      if (origRp !== undefined) process.env.WEBAUTHN_RP_ID = origRp;
    }

    // assertEnforcedAdminRemains missing models (no-op) & zero active admins remaining -> 409
    await expect(assertEnforcedAdminRemains({ models: {} })).resolves.toBeUndefined();
    await expect(
      assertEnforcedAdminRemains({
        models: {
          SystemSetting: { findByPk: async () => ({ value: true }) },
          User: { findAll: async () => [{ id: 1 }] },
          WebAuthnCredential: { findAll: async () => [] },
        },
        excludeUserId: 1,
      })
    ).rejects.toMatchObject({ status: 409, code: 'MFA_LOCKOUT_PREVENTED' });

    // 16. controllers/auth.js error branches: mfaRegisterOptions when Redis down (503) & mfaListCredentials DB error (500)
    const downApp = createApp({ env, models, redis: { status: 'end', ping: async () => { throw new Error('down'); } } });
    const regOpts503 = await request(downApp).post('/api/auth/mfa/register/options').set('Authorization', `Bearer ${token}`);
    expect(regOpts503.status).toBe(503);

    const brokenCredApp = createApp({
      env,
      redis,
      models: {
        ...models,
        WebAuthnCredential: {
          ...models.WebAuthnCredential,
          findAll: async () => { throw new Error('simulated db error'); },
        },
      },
    });
    const list500 = await request(brokenCredApp).get('/api/auth/mfa/credentials').set('Authorization', `Bearer ${token}`);
    expect(list500.status).toBe(500);

    // Cleanup: disable MFA enforcement & delete key with metadata populated
    await request(app)
      .put('/api/v1/settings')
      .set('Authorization', `Bearer ${token}`)
      .send({ 'security.mfa_enforced': false })
      .expect(200);
    await deleteUserCredential(
      { models },
      testUser,
      enrolled.id,
      { ip: '127.0.0.1', userAgent: 'vitest-fido2', requestId: 'req-del-1' }
    );
  });
});
