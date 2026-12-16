'use strict';
// @ts-check

const crypto = require('crypto');
const {
  generateRegistrationOptions,
  verifyRegistrationResponse,
  generateAuthenticationOptions,
  verifyAuthenticationResponse,
} = require('@simplewebauthn/server');
const { modeKey, isRedisDisconnected } = require('../config/redis');
const { serializeWebAuthnCredential } = require('../models');

const CHALLENGE_TTL_SEC = 300;
const RP_NAME = 'NOC Global Operations Console';

function mfaChallengeKey(env, token) {
  return modeKey(env.DATA_MODE, 'mfa', 'chal', token);
}

function redisUnavailableError() {
  return Object.assign(new Error('MFA challenge store temporarily unavailable'), {
    status: 503,
    code: 'SERVICE_UNAVAILABLE',
  });
}

/**
 * Derive Relying Party ID and allowed origin(s) from env (`WEBAUTHN_RP_ID`, `WEBAUTHN_ORIGIN`, or `CORS_ORIGINS`).
 * @param {any} env
 * @returns {{ rpID: string, origins: string[] }}
 */
function resolveRpConfig(env) {
  const rawOrigins = String(process.env.WEBAUTHN_ORIGIN || env?.CORS_ORIGINS || 'https://localhost')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const origins = rawOrigins.length > 0 ? rawOrigins : ['https://localhost'];
  let rpID = String(process.env.WEBAUTHN_RP_ID || '').trim();
  if (!rpID) {
    try {
      rpID = new URL(origins[0]).hostname;
    } catch (_err) {
      rpID = 'localhost';
    }
  }
  return { rpID, origins };
}

async function storeChallenge(redis, env, payload) {
  if (!redis || isRedisDisconnected(redis)) {
    throw redisUnavailableError();
  }
  const token = crypto.randomBytes(24).toString('base64url');
  try {
    await redis.set(mfaChallengeKey(env, token), JSON.stringify(payload), 'EX', CHALLENGE_TTL_SEC);
    return token;
  } catch (_err) {
    throw redisUnavailableError();
  }
}

async function consumeChallenge(redis, env, token) {
  if (!redis || isRedisDisconnected(redis)) {
    throw redisUnavailableError();
  }
  if (!token || typeof token !== 'string' || token.length < 12) {
    throw Object.assign(new Error('Invalid or expired MFA challenge'), {
      status: 400,
      code: 'MFA_CHALLENGE_INVALID',
    });
  }
  const key = mfaChallengeKey(env, token);
  let raw = null;
  try {
    if (typeof redis.getdel === 'function') {
      raw = await redis.getdel(key);
    } else {
      raw = await redis.get(key);
      if (raw) await redis.del(key);
    }
  } catch (_err) {
    throw redisUnavailableError();
  }
  if (!raw) {
    throw Object.assign(new Error('MFA challenge expired or already used'), {
      status: 400,
      code: 'MFA_CHALLENGE_INVALID',
    });
  }
  return JSON.parse(raw);
}

/**
 * Determine honest MFA policy status for Settings `ST-18` (OQ-10, R-DATA-07, T-208 AC).
 * Returns `enforced: true` (`FIDO2 Enforced`) ONLY when `security.mfa_enforced` is enabled AND
 * at least one WebAuthn security key is enrolled in `WebAuthnCredentials`.
 * @param {{ models: any, mfaSetting: boolean }} opts
 */
async function getMfaPolicyStatus({ models, mfaSetting }) {
  let enrolledCount = 0;
  if (models?.WebAuthnCredential) {
    try {
      enrolledCount = await models.WebAuthnCredential.count();
    } catch (_err) {
      enrolledCount = 0;
    }
  }
  const enforced = Boolean(mfaSetting) && enrolledCount > 0;
  return {
    enforced,
    policy_enabled: Boolean(mfaSetting),
    enrolled_count: enrolledCount,
    label: enforced ? 'FIDO2 Enforced' : 'NOT ENFORCED',
  };
}

/**
 * Check whether a specific user must complete a FIDO2 WebAuthn assertion during login.
 * Requires `security.mfa_enforced = true` AND at least one enrolled credential for this user.
 * @param {{ models: any }} deps
 * @param {number} userId
 */
async function isMfaChallengeRequired({ models }, userId) {
  if (!models?.WebAuthnCredential || !models?.SystemSetting) return false;
  const settingRow = await models.SystemSetting.findByPk('security.mfa_enforced', { raw: true });
  if (!settingRow || !settingRow.value) return false;
  const count = await models.WebAuthnCredential.count({ where: { user_id: userId } });
  return count > 0;
}

/**
 * Start FIDO2 registration ceremony for an authenticated user.
 */
async function beginRegistration({ models, redis, env }, user) {
  const { rpID } = resolveRpConfig(env);
  const existing = await models.WebAuthnCredential.findAll({
    where: { user_id: user.id },
    raw: true,
  });
  const excludeCredentials = existing.map((c) => ({
    id: Buffer.from(c.credential_id).toString('base64url'),
    transports: Array.isArray(c.transports) ? c.transports : undefined,
  }));

  const options = await generateRegistrationOptions({
    rpName: RP_NAME,
    rpID,
    userName: user.email,
    userDisplayName: user.display_name || user.username,
    userID: new TextEncoder().encode(String(user.id)),
    attestationType: 'none',
    excludeCredentials,
    authenticatorSelection: {
      residentKey: 'preferred',
      userVerification: 'preferred',
    },
  });

  const challengeToken = await storeChallenge(redis, env, {
    kind: 'reg',
    userId: Number(user.id),
    challenge: options.challenge,
  });

  return { challenge_token: challengeToken, options };
}

/**
 * Verify FIDO2 attestation response and store the credential in `WebAuthnCredentials`.
 */
async function finishRegistration({ models, redis, env }, user, { challenge_token, response, label }, meta = {}) {
  const chal = await consumeChallenge(redis, env, challenge_token);
  if (chal.kind !== 'reg' || Number(chal.userId) !== Number(user.id)) {
    throw Object.assign(new Error('MFA registration challenge mismatch'), {
      status: 400,
      code: 'MFA_CHALLENGE_INVALID',
    });
  }

  const { rpID, origins } = resolveRpConfig(env);
  let verification;
  try {
    verification = await verifyRegistrationResponse({
      response,
      expectedChallenge: chal.challenge,
      expectedOrigin: origins,
      expectedRPID: rpID,
      requireUserVerification: false,
    });
  } catch (err) {
    throw Object.assign(new Error(err instanceof Error ? err.message : 'WebAuthn registration verification failed'), {
      status: 400,
      code: 'MFA_VERIFICATION_FAILED',
    });
  }

  if (!verification.verified || !verification.registrationInfo) {
    throw Object.assign(new Error('WebAuthn registration could not be verified'), {
      status: 400,
      code: 'MFA_VERIFICATION_FAILED',
    });
  }

  const { credential } = verification.registrationInfo;
  const credIdBuf = Buffer.from(credential.id, 'base64url');
  const pubKeyBuf = Buffer.from(credential.publicKey);
  const transports = Array.isArray(credential.transports)
    ? credential.transports
    : Array.isArray(response?.response?.transports)
      ? response.response.transports
      : [];
  const cleanLabel = String(label || 'FIDO2 Security Key').trim().slice(0, 120) || 'FIDO2 Security Key';
  const now = new Date();

  const saved = await models.sequelize.transaction(async (t) => {
    const row = await models.WebAuthnCredential.create(
      {
        user_id: user.id,
        credential_id: credIdBuf,
        public_key: pubKeyBuf,
        counter: Number(credential.counter || 0),
        transports,
        label: cleanLabel,
        created_at: now,
        last_used_at: null,
      },
      { transaction: t }
    );
    await models.AuditLog.create(
      {
        user_id: user.id,
        actor_label: user.username,
        action: 'auth.mfa.register',
        entity_type: 'webauthn_credential',
        entity_id: String(row.id),
        after_json: { label: cleanLabel, transports },
        ip: meta.ip ? String(meta.ip).slice(0, 45) : null,
        user_agent: meta.userAgent ? String(meta.userAgent).slice(0, 255) : null,
        request_id: meta.requestId ? String(meta.requestId).slice(0, 64) : null,
        created_at: now,
      },
      { transaction: t }
    );
    return row;
  });

  return serializeWebAuthnCredential(saved);
}

/**
 * Start FIDO2 authentication ceremony for a user whose password succeeded under enforced MFA.
 */
async function beginAuthentication({ models, redis, env }, user) {
  const { rpID } = resolveRpConfig(env);
  const creds = await models.WebAuthnCredential.findAll({
    where: { user_id: user.id },
    raw: true,
  });
  if (creds.length === 0) {
    throw Object.assign(new Error('No FIDO2 credentials enrolled for this user'), {
      status: 400,
      code: 'MFA_NOT_ENROLLED',
    });
  }

  const allowCredentials = creds.map((c) => ({
    id: Buffer.from(c.credential_id).toString('base64url'),
    transports: Array.isArray(c.transports) ? c.transports : undefined,
  }));

  const options = await generateAuthenticationOptions({
    rpID,
    allowCredentials,
    userVerification: 'preferred',
  });

  const challengeToken = await storeChallenge(redis, env, {
    kind: 'auth',
    userId: Number(user.id),
    challenge: options.challenge,
  });

  return { challenge_token: challengeToken, options };
}

/**
 * Verify FIDO2 assertion response, enforce monotonic counter anti-replay, and return the authenticated user.
 */
async function verifyAuthentication({ models, redis, env }, { challenge_token, response }, meta = {}) {
  const chal = await consumeChallenge(redis, env, challenge_token);
  if (chal.kind !== 'auth' || !chal.userId) {
    throw Object.assign(new Error('MFA authentication challenge mismatch'), {
      status: 400,
      code: 'MFA_CHALLENGE_INVALID',
    });
  }

  const user = await models.User.findByPk(Number(chal.userId));
  if (!user || !user.is_active) {
    throw Object.assign(new Error('Invalid credentials'), { status: 401, code: 'INVALID_CREDENTIALS' });
  }

  const presentedId = response && typeof response.id === 'string' ? response.id : '';
  if (!presentedId) {
    throw Object.assign(new Error('Missing WebAuthn credential id'), { status: 400, code: 'MFA_VERIFICATION_FAILED' });
  }

  const credRow = await models.WebAuthnCredential.findOne({
    where: {
      user_id: user.id,
      credential_id: Buffer.from(presentedId, 'base64url'),
    },
  });
  if (!credRow) {
    throw Object.assign(new Error('Unknown FIDO2 credential'), { status: 401, code: 'MFA_VERIFICATION_FAILED' });
  }

  const { rpID, origins } = resolveRpConfig(env);
  const storedCounter = Number(credRow.counter || 0);
  let verification;
  try {
    verification = await verifyAuthenticationResponse({
      response,
      expectedChallenge: chal.challenge,
      expectedOrigin: origins,
      expectedRPID: rpID,
      requireUserVerification: false,
      credential: {
        id: presentedId,
        publicKey: new Uint8Array(credRow.public_key),
        counter: storedCounter,
        transports: Array.isArray(credRow.transports) ? credRow.transports : undefined,
      },
    });
  } catch (err) {
    throw Object.assign(new Error(err instanceof Error ? err.message : 'WebAuthn authentication failed'), {
      status: 401,
      code: 'MFA_VERIFICATION_FAILED',
    });
  }

  if (!verification.verified || !verification.authenticationInfo) {
    throw Object.assign(new Error('WebAuthn assertion rejected'), { status: 401, code: 'MFA_VERIFICATION_FAILED' });
  }

  const newCounter = Number(verification.authenticationInfo.newCounter || 0);
  if ((storedCounter > 0 || newCounter > 0) && newCounter <= storedCounter) {
    throw Object.assign(new Error('Authenticator counter replay detected'), {
      status: 401,
      code: 'MFA_COUNTER_REPLAY',
    });
  }

  const now = new Date();
  await models.sequelize.transaction(async (t) => {
    await credRow.update({ counter: newCounter, last_used_at: now }, { transaction: t });
    await models.AuditLog.create(
      {
        user_id: user.id,
        actor_label: user.username,
        action: 'auth.mfa.verify',
        entity_type: 'webauthn_credential',
        entity_id: String(credRow.id),
        after_json: { counter: newCounter },
        ip: meta.ip ? String(meta.ip).slice(0, 45) : null,
        user_agent: meta.userAgent ? String(meta.userAgent).slice(0, 255) : null,
        request_id: meta.requestId ? String(meta.requestId).slice(0, 64) : null,
        created_at: now,
      },
      { transaction: t }
    );
  });

  return { user, credential: serializeWebAuthnCredential(credRow) };
}

async function listUserCredentials({ models }, userId) {
  const rows = await models.WebAuthnCredential.findAll({
    where: { user_id: userId },
    order: [['created_at', 'DESC']],
  });
  return rows.map(serializeWebAuthnCredential);
}

async function deleteUserCredential({ models }, user, credId, meta = {}) {
  const row = await models.WebAuthnCredential.findOne({
    where: { id: credId, user_id: user.id },
  });
  if (!row) {
    throw Object.assign(new Error('Security key not found'), { status: 404, code: 'NOT_FOUND' });
  }
  const snap = serializeWebAuthnCredential(row);
  await models.sequelize.transaction(async (t) => {
    await row.destroy({ transaction: t });
    await models.AuditLog.create(
      {
        user_id: user.id,
        actor_label: user.username,
        action: 'auth.mfa.delete',
        entity_type: 'webauthn_credential',
        entity_id: String(credId),
        before_json: snap,
        ip: meta.ip ? String(meta.ip).slice(0, 45) : null,
        user_agent: meta.userAgent ? String(meta.userAgent).slice(0, 255) : null,
        request_id: meta.requestId ? String(meta.requestId).slice(0, 64) : null,
        created_at: new Date(),
      },
      { transaction: t }
    );
  });
  return { deleted: true, id: Number(credId) };
}

module.exports = {
  resolveRpConfig,
  getMfaPolicyStatus,
  isMfaChallengeRequired,
  beginRegistration,
  finishRegistration,
  beginAuthentication,
  verifyAuthentication,
  listUserCredentials,
  deleteUserCredential,
};
