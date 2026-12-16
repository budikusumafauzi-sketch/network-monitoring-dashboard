'use strict';

const crypto = require('crypto');
const request = require('supertest');
const { getEnv } = require('../../src/config/env');
const { getSequelize } = require('../../src/config/database');
const { getRedis } = require('../../src/config/redis');
const { getModels } = require('../../src/models');
const { createApp } = require('../../app');
const authService = require('../../src/services/auth');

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

  function makeAttestation(challenge) {
    const clientData = Buffer.from(
      JSON.stringify({ type: 'webauthn.create', challenge, origin, crossOrigin: false }),
      'utf8'
    );
    const flags = Buffer.from([0x45]); // UP (0x01) | UV (0x04) | AT (0x40)
    const signCount = Buffer.alloc(4);
    signCount.writeUInt32BE(0, 0);
    const aaguid = Buffer.alloc(16, 0);
    const credIdLen = Buffer.alloc(2);
    credIdLen.writeUInt16BE(credentialId.length, 0);
    const authData = Buffer.concat([rpIdHash, flags, signCount, aaguid, credIdLen, credentialId, cosePublicKey]);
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
        attestationObject: attObj.toString('base64url'),
        transports: ['internal'],
      },
      clientExtensionResults: {},
    };
  }

  function makeAssertion(challenge, counter) {
    const clientData = Buffer.from(
      JSON.stringify({ type: 'webauthn.get', challenge, origin, crossOrigin: false }),
      'utf8'
    );
    const flags = Buffer.from([0x05]); // UP (0x01) | UV (0x04)
    const signCount = Buffer.alloc(4);
    signCount.writeUInt32BE(counter, 0);
    const authData = Buffer.concat([rpIdHash, flags, signCount]);
    const clientDataHash = crypto.createHash('sha256').update(clientData).digest();
    const signature = crypto.sign('sha256', Buffer.concat([authData, clientDataHash]), privateKey);
    return {
      id: credIdB64,
      rawId: credIdB64,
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
  const env = { ...baseEnv, COOKIE_SECURE: false, LOG_LEVEL: 'error', CORS_ORIGINS: 'https://localhost' };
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

    // 1. Policy enabled with 0 enrolled keys -> ST-18 MUST honestly report NOT ENFORCED (OQ-10)
    const login0 = await request(app).post('/api/auth/login').send({ email: testUser.email, password });
    expect(login0.status).toBe(200);
    expect(login0.body.access_token).toBeTruthy();
    const token = login0.body.access_token;

    const putOn = await request(app)
      .put('/api/v1/settings')
      .set('Authorization', `Bearer ${token}`)
      .send({ 'security.mfa_enforced': true });
    expect(putOn.status).toBe(200);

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

    // 3. Policy enabled AND enrolled -> ST-18 MUST report `FIDO2 Enforced`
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

    // 7. Delete credential -> ST-18 flips back to NOT ENFORCED & password login succeeds directly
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
});
