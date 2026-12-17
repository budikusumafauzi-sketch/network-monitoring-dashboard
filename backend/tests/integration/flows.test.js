'use strict';

const dgram = require('dgram');
const path = require('path');
const dotenv = require('dotenv');

dotenv.config({ path: path.resolve(__dirname, '../../../.env') });

const { getEnv } = require('../../src/config/env');
const { getSequelize, closeSequelize } = require('../../src/config/database');
const { getModels } = require('../../src/models');
const {
  TemplateLruCache,
  decodeNetflowV5,
  decodeNetflowV9,
  decodeIpfix,
  decodeSflowV5,
  startFlowServer,
  ingestFlowBatch,
  getNetflowDiagnostics,
} = require('../../src/collectors/decoders');

function buildNetflowV5Packet({ srcIp = [10, 0, 1, 10], dstIp = [10, 0, 2, 20], bytes = 15000, packets = 10, srcPort = 44321, dstPort = 443, proto = 6, flags = 0x18, sampling = 1 } = {}) {
  const buf = Buffer.alloc(24 + 48);
  buf.writeUInt16BE(5, 0); // version
  buf.writeUInt16BE(1, 2); // count
  buf.writeUInt32BE(60000, 4); // sysUptime ms
  buf.writeUInt32BE(1796736000, 8); // unixSecs
  buf.writeUInt32BE(0, 12);
  buf.writeUInt32BE(101, 16); // seq
  buf.writeUInt16BE(sampling & 0x3fff, 22);

  const o = 24;
  Buffer.from(srcIp).copy(buf, o);
  Buffer.from(dstIp).copy(buf, o + 4);
  buf.writeUInt16BE(1, o + 12); // input ifIndex
  buf.writeUInt16BE(2, o + 14); // output ifIndex
  buf.writeUInt32BE(packets, o + 16);
  buf.writeUInt32BE(bytes, o + 20);
  buf.writeUInt32BE(55000, o + 24); // first
  buf.writeUInt32BE(59000, o + 28); // last
  buf.writeUInt16BE(srcPort, o + 32);
  buf.writeUInt16BE(dstPort, o + 34);
  buf[o + 37] = flags;
  buf[o + 38] = proto;
  return buf;
}

function buildNetflowV9TemplateAndData({ includeTemplate = true, templateId = 256, bytes = 24000, packets = 20 } = {}) {
  // Fields: 8 (srcIP4,4), 12 (dstIP4,4), 7 (srcPort,2), 11 (dstPort,2), 4 (proto,1), 1 (bytes,4), 2 (pkts,4) => 21B
  const tplFields = [
    [8, 4], [12, 4], [7, 2], [11, 2], [4, 1], [1, 4], [2, 4],
  ];
  const sets = [];
  if (includeTemplate) {
    const tSet = Buffer.alloc(4 + 4 + tplFields.length * 4);
    tSet.writeUInt16BE(0, 0); // Template FlowSet ID = 0
    tSet.writeUInt16BE(tSet.length, 2);
    tSet.writeUInt16BE(templateId, 4);
    tSet.writeUInt16BE(tplFields.length, 6);
    tplFields.forEach(([t, l], idx) => {
      tSet.writeUInt16BE(t, 8 + idx * 4);
      tSet.writeUInt16BE(l, 10 + idx * 4);
    });
    sets.push(tSet);
  }
  const dSet = Buffer.alloc(4 + 21 + 3); // 3 bytes padding to 4-byte boundary
  dSet.writeUInt16BE(templateId, 0);
  dSet.writeUInt16BE(dSet.length, 2);
  Buffer.from([192, 168, 10, 5]).copy(dSet, 4);
  Buffer.from([192, 168, 20, 9]).copy(dSet, 8);
  dSet.writeUInt16BE(51515, 12);
  dSet.writeUInt16BE(53, 14);
  dSet[16] = 17; // UDP
  dSet.writeUInt32BE(bytes, 17);
  dSet.writeUInt32BE(packets, 21);
  sets.push(dSet);

  const hdr = Buffer.alloc(20);
  hdr.writeUInt16BE(9, 0);
  hdr.writeUInt16BE(sets.length, 2);
  hdr.writeUInt32BE(120000, 4);
  hdr.writeUInt32BE(1796736010, 8);
  hdr.writeUInt32BE(7, 12);
  hdr.writeUInt32BE(42, 16); // sourceId
  return Buffer.concat([hdr, ...sets]);
}

function buildIpfixPacket({ templateId = 300, bytes = 987654n, packets = 800n } = {}) {
  // Include an enterprise IE (0x8000 | 99, len 4, enterprise 9) to prove RFC 7011 enterprise skipping!
  const tSet = Buffer.alloc(4 + 4 + 5 * 4 + 8);
  tSet.writeUInt16BE(2, 0); // IPFIX Template Set ID = 2
  tSet.writeUInt16BE(tSet.length, 2);
  tSet.writeUInt16BE(templateId, 4);
  tSet.writeUInt16BE(6, 6); // 5 standard + 1 enterprise
  let o = 8;
  for (const [id, len] of [[8, 4], [12, 4], [4, 1], [1, 8], [2, 8]]) {
    tSet.writeUInt16BE(id, o);
    tSet.writeUInt16BE(len, o + 2);
    o += 4;
  }
  tSet.writeUInt16BE(0x8000 | 99, o);
  tSet.writeUInt16BE(4, o + 2);
  tSet.writeUInt32BE(9, o + 4);

  const recLen = 4 + 4 + 1 + 8 + 8 + 4; // 29B
  const dSet = Buffer.alloc(4 + recLen + 3);
  dSet.writeUInt16BE(templateId, 0);
  dSet.writeUInt16BE(dSet.length, 2);
  Buffer.from([172, 16, 1, 1]).copy(dSet, 4);
  Buffer.from([172, 16, 2, 2]).copy(dSet, 8);
  dSet[12] = 6;
  dSet.writeBigUInt64BE(bytes, 13);
  dSet.writeBigUInt64BE(packets, 21);
  dSet.writeUInt32BE(0xdeadbeef, 29);

  const hdr = Buffer.alloc(16);
  hdr.writeUInt16BE(10, 0);
  hdr.writeUInt16BE(16 + tSet.length + dSet.length, 2);
  hdr.writeUInt32BE(1796736020, 4);
  hdr.writeUInt32BE(1, 8);
  hdr.writeUInt32BE(99, 12); // observationDomainId
  return Buffer.concat([hdr, tSet, dSet]);
}

function buildSflowV5Packet({ samplingRate = 1000, frameLen = 1500 } = {}) {
  // Ethernet (14) + 802.1Q VLAN (4) + IPv4 (20) + TCP (20) = 58 bytes raw packet header
  const eth = Buffer.alloc(58);
  eth.writeUInt16BE(0x8100, 12); // VLAN tag
  eth.writeUInt16BE(10, 14); // VLAN 10
  eth.writeUInt16BE(0x0800, 16); // IPv4
  const ipOff = 18;
  eth[ipOff] = 0x45; // IPv4, IHL=5 (20B)
  eth[ipOff + 9] = 6; // TCP
  Buffer.from([10, 10, 0, 5]).copy(eth, ipOff + 12);
  Buffer.from([10, 20, 0, 8]).copy(eth, ipOff + 16);
  const tcpOff = ipOff + 20;
  eth.writeUInt16BE(12345, tcpOff);
  eth.writeUInt16BE(8443, tcpOff + 2);
  eth[tcpOff + 13] = 0x02; // SYN

  // Raw packet header record (format=1)
  const recBody = Buffer.alloc(16 + 60); // 4-byte padded
  recBody.writeUInt32BE(1, 0); // Ethernet
  recBody.writeUInt32BE(frameLen, 4);
  recBody.writeUInt32BE(4, 8); // stripped FCS
  recBody.writeUInt32BE(eth.length, 12);
  eth.copy(recBody, 16);
  const recHdr = Buffer.alloc(8);
  recHdr.writeUInt32BE(1, 0);
  recHdr.writeUInt32BE(recBody.length, 4);

  // FLOW_SAMPLE (format=1)
  const smpBody = Buffer.alloc(32);
  smpBody.writeUInt32BE(1, 0); // seq
  smpBody.writeUInt32BE(1, 4); // sourceId
  smpBody.writeUInt32BE(samplingRate, 8);
  smpBody.writeUInt32BE(samplingRate, 12);
  smpBody.writeUInt32BE(0, 16);
  smpBody.writeUInt32BE(3, 20); // input ifIndex
  smpBody.writeUInt32BE(4, 24); // output ifIndex
  smpBody.writeUInt32BE(1, 28); // numRecords
  const smpPayload = Buffer.concat([smpBody, recHdr, recBody]);
  const smpHdr = Buffer.alloc(8);
  smpHdr.writeUInt32BE(1, 0); // enterprise 0, format 1
  smpHdr.writeUInt32BE(smpPayload.length, 4);

  // Datagram header (IPv4 agent)
  const dg = Buffer.alloc(28);
  dg.writeUInt32BE(5, 0); // sFlow v5
  dg.writeUInt32BE(1, 4); // IPv4
  Buffer.from([127, 0, 0, 1]).copy(dg, 8);
  dg.writeUInt32BE(0, 12); // subAgentId
  dg.writeUInt32BE(55, 16); // seq
  dg.writeUInt32BE(99999, 20); // uptime
  dg.writeUInt32BE(1, 24); // numSamples
  return Buffer.concat([dg, smpHdr, smpPayload]);
}

describe('T-108 NetFlow v5/v9, IPFIX, and sFlow v5 pure-JS collector (ADR-08, P-08)', () => {
  let env;
  let sequelize;
  let models;
  let testDev;

  beforeAll(async () => {
    env = getEnv({ ...process.env, DATA_MODE: 'demo' });
    sequelize = getSequelize(env);
    models = getModels(sequelize);
    await models.Device.destroy({ where: { ip_address: '127.0.0.1' } });
    testDev = await models.Device.create({
      name: `t108-flow-rtr-${Date.now()}`,
      ip_address: '127.0.0.1',
      device_type: 'router',
      is_monitored: true,
      discovery_source: 'manual',
    });
  });

  afterAll(async () => {
    if (testDev) {
      await models.TrafficFlow.destroy({ where: { exporter_device_id: testDev.id } });
      await models.Device.destroy({ where: { id: testDev.id } });
    }
    await closeSequelize();
  });

  it('decodes NetFlow v5, NetFlow v9, IPFIX (incl. enterprise IE), sFlow v5 (VLAN+scaled), and enforces LRU cap', () => {
    // NetFlow v5 with 1:4 sampling
    const v5 = decodeNetflowV5(buildNetflowV5Packet({ bytes: 1000, packets: 5, sampling: 4 }));
    expect(v5.flows).toHaveLength(1);
    expect(v5.flows[0]).toMatchObject({
      flow_type: 'netflow_v5',
      src_ip: '10.0.1.10',
      dst_ip: '10.0.2.20',
      src_port: 44321,
      dst_port: 443,
      protocol: 6,
      tcp_flags: 0x18,
      bytes: 4000,
      packets: 20,
      sampling_rate: 4,
    });

    // NetFlow v9: data BEFORE template -> noTemplate counted
    const cache = new TemplateLruCache({ maxEntries: 2, ttlMs: 60000 });
    const v9Miss = decodeNetflowV9(buildNetflowV9TemplateAndData({ includeTemplate: false }), '127.0.0.1', cache);
    expect(v9Miss.noTemplate).toBe(1);
    expect(v9Miss.flows).toHaveLength(0);

    // NetFlow v9: template + data -> learned & decoded
    const v9Hit = decodeNetflowV9(buildNetflowV9TemplateAndData({ includeTemplate: true, bytes: 24000, packets: 20 }), '127.0.0.1', cache);
    expect(v9Hit.templatesLearned).toBe(1);
    expect(v9Hit.flows).toHaveLength(1);
    expect(v9Hit.flows[0]).toMatchObject({
      flow_type: 'netflow_v9',
      src_ip: '192.168.10.5',
      dst_ip: '192.168.20.9',
      src_port: 51515,
      dst_port: 53,
      protocol: 17,
      bytes: 24000,
      packets: 20,
    });

    // IPFIX with enterprise IE
    const ipfix = decodeIpfix(buildIpfixPacket({ bytes: 987654n, packets: 800n }), '127.0.0.1', cache);
    expect(ipfix.templatesLearned).toBe(1);
    expect(ipfix.flows[0]).toMatchObject({
      flow_type: 'ipfix',
      src_ip: '172.16.1.1',
      dst_ip: '172.16.2.2',
      protocol: 6,
      bytes: 987654,
      packets: 800,
    });

    // LRU cap=2 eviction verified
    cache.set('x|1|999', [{ type: 8, length: 4 }]);
    expect(cache.size).toBe(2);
    expect(cache.evictions).toBe(1);

    // sFlow v5 (802.1Q VLAN tag + IPv4 + TCP, scaled by 1000)
    const sf = decodeSflowV5(buildSflowV5Packet({ samplingRate: 1000, frameLen: 1500 }));
    expect(sf.flows).toHaveLength(1);
    expect(sf.flows[0]).toMatchObject({
      flow_type: 'sflow',
      src_ip: '10.10.0.5',
      dst_ip: '10.20.0.8',
      src_port: 12345,
      dst_port: 8443,
      protocol: 6,
      tcp_flags: 0x02,
      bytes: 1_500_000,
      packets: 1000,
      input_if_index: 3,
      output_if_index: 4,
      sampling_rate: 1000,
    });
  });

  it('ingests real UDP v5/v9/IPFIX/sFlow into TrafficFlows idempotently, rejects unknown exporters, and serves diagnostics', async () => {
    const devMap = new Map([['127.0.0.1', { id: testDev.id, name: testDev.name }]]);
    const loggedEvents = [];
    const mockLog = {
      info: (obj) => loggedEvents.push({ level: 'info', ...obj }),
      warn: (obj) => loggedEvents.push({ level: 'warn', ...obj }),
    };
    const srv = await startFlowServer({
      netflowPort: 0,
      ipfixPort: 0,
      sflowPort: 0,
      host: '127.0.0.1',
      flushMs: 50,
      log: mockLog,
      isKnownExporter: (ip) => devMap.has(ip),
      onBatch: async (batch) => {
        await ingestFlowBatch({ sequelize, models, batch, deviceByIp: devMap });
      },
    });
    for (const src of ['netflow', 'ipfix', 'sflow']) {
      expect(srv.udpRecvBuffers[src].requestedBytes).toBe(4 * 1024 * 1024);
      expect(srv.udpRecvBuffers[src].grantedBytes).toBeGreaterThan(0);
      expect(typeof srv.udpRecvBuffers[src].shortfall).toBe('boolean');
    }
    expect(loggedEvents.filter((e) => e.event === 'udp_recv_buffer_configured' || e.event === 'udp_recv_buffer_shortfall')).toHaveLength(3);
    const sender = dgram.createSocket('udp4');
    const send = (buf, port) =>
      new Promise((res, rej) => sender.send(buf, port, '127.0.0.1', (e) => (e ? rej(e) : res())));

    try {
      await send(buildNetflowV9TemplateAndData({ includeTemplate: false, templateId: 404 }), srv.ports.netflow); // no_template
      await send(buildNetflowV5Packet({ bytes: 50000, packets: 40 }), srv.ports.netflow);
      await send(buildNetflowV9TemplateAndData({ includeTemplate: true, bytes: 60000, packets: 50 }), srv.ports.netflow);
      await send(buildIpfixPacket({ bytes: 70000n, packets: 60n }), srv.ports.ipfix);
      await send(buildSflowV5Packet({ samplingRate: 500, frameLen: 1000 }), srv.ports.sflow);
      await send(Buffer.from('bad'), srv.ports.netflow); // parse error

      await new Promise((r) => setTimeout(r, 250));
      await srv.flushOnce();

      const st = srv.stats();
      expect(st.noTemplate).toBe(1);
      expect(st.parseErrors).toBe(1);
      expect(st.flowsAccepted).toBe(4);

      const dbRows = await models.TrafficFlow.findAll({ where: { exporter_device_id: testDev.id }, raw: true });
      expect(dbRows).toHaveLength(4);
      expect(dbRows.map((r) => r.flow_type).sort()).toEqual(['ipfix', 'netflow_v5', 'netflow_v9', 'sflow']);

      // Re-ingesting identical v5 flow batch is ignored by unique dedup_hash
      const dupRes = await ingestFlowBatch({
        sequelize,
        models,
        batch: [{ ...decodeNetflowV5(buildNetflowV5Packet({ bytes: 50000, packets: 40 })).flows[0], exporter_ip: '127.0.0.1' }],
        deviceByIp: devMap,
      });
      expect(dupRes.inserted).toBe(0);

      // Diagnostics payload (`TP-15` drawer)
      const diag = await getNetflowDiagnostics({ sequelize, models, env, deviceId: testDev.id, hours: 2 });
      expect(diag.items).toHaveLength(4);
      expect(diag.top_talkers[0].total_bytes).toBe(500_000); // sFlow scaled 500 * 1000
    } finally {
      await srv.close();
    }

    // Unknown exporter rejected (R-DATA-13)
    const denySrv = await startFlowServer({
      netflowPort: 0,
      host: '127.0.0.1',
      isKnownExporter: () => false,
      onBatch: () => {},
    });
    try {
      await send(buildNetflowV5Packet(), denySrv.ports.netflow);
      await new Promise((r) => setTimeout(r, 80));
      expect(denySrv.stats().droppedUnknownExporter).toBe(1);
      expect(denySrv.stats().flowsAccepted).toBe(0);
    } finally {
      await new Promise((r) => sender.close(r));
      await denySrv.close();
    }
  });
});
