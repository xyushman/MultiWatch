// Admin authentication for the proxy pool API (optional gate).
//
// When MULTIWATCH_ADMIN_TOKEN is configured, a non-loopback request can manage
// the pool only by:
//   * presenting the token as Authorization: Bearer <token>, or
//   * signing in (POST /api/auth/login) and receiving a session cookie.
//
// Loopback is always allowed. When no token is configured, remote same-origin
// browser access is allowed directly and this module only reports status.
//
// The token is never stored in plaintext on the wire after login: sessions are
// random 256-bit values kept in memory with an expiry, and the cookie is
// HttpOnly + SameSite=Strict (+ Secure when the request arrived over HTTPS).
// Sign-out and restarts revoke sessions immediately.

import crypto from 'node:crypto';

export const ADMIN_COOKIE = 'mw_admin';
export const ADMIN_COOKIE_PATH = '/api';
export const MIN_ADMIN_TOKEN_LENGTH = 16;

const DEFAULT_SESSION_TTL_MS = 12 * 60 * 60 * 1000;
const DEFAULT_FAILURE_WINDOW_MS = 5 * 60 * 1000;
const DEFAULT_MAX_FAILURES = 8;
const DEFAULT_MAX_GLOBAL_FAILURES = 80;
const DEFAULT_MAX_SESSIONS = 64;

function parseCookies(req) {
  const header = String(req.headers?.cookie || '');
  const out = {};
  if (!header) return out;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    const name = part.slice(0, eq).trim();
    let value = part.slice(eq + 1).trim();
    if (value.startsWith('"') && value.endsWith('"')) value = value.slice(1, -1);
    try {
      out[name] = decodeURIComponent(value);
    } catch {
      out[name] = value;
    }
  }
  return out;
}

function sha256(value) {
  return crypto.createHash('sha256').update(String(value), 'utf8').digest();
}

/**
 * @param {object} options
 * @param {string} [options.token] MULTIWATCH_ADMIN_TOKEN (empty = remote management open).
 */
export function createAdminAuth({
  token = '',
  sessionTtlMs = DEFAULT_SESSION_TTL_MS,
  failureWindowMs = DEFAULT_FAILURE_WINDOW_MS,
  maxFailures = DEFAULT_MAX_FAILURES,
  maxGlobalFailures = DEFAULT_MAX_GLOBAL_FAILURES,
  maxSessions = DEFAULT_MAX_SESSIONS,
} = {}) {
  const adminToken = typeof token === 'string' ? token.trim() : '';
  const configured = adminToken.length > 0;
  const sessions = new Map(); // sessionId -> expiresAt
  const failures = new Map(); // bucket key -> { count, resetAt }

  function verifyToken(supplied) {
    if (!configured || typeof supplied !== 'string' || supplied.length === 0) return false;
    const expected = sha256(adminToken);
    const actual = sha256(supplied);
    return crypto.timingSafeEqual(expected, actual);
  }

  function pruneSessions(now = Date.now()) {
    for (const [id, expiresAt] of sessions) {
      if (expiresAt <= now) sessions.delete(id);
    }
  }

  function sessionIdFromRequest(req) {
    const cookies = parseCookies(req);
    return typeof cookies[ADMIN_COOKIE] === 'string' ? cookies[ADMIN_COOKIE] : '';
  }

  function hasSession(req) {
    if (!configured) return false;
    const id = sessionIdFromRequest(req);
    if (!id) return false;
    const expiresAt = sessions.get(id);
    if (!expiresAt) return false;
    if (expiresAt <= Date.now()) {
      sessions.delete(id);
      return false;
    }
    return true;
  }

  function cookieHeader(value, { secure = false, maxAgeSeconds = 0 } = {}) {
    const parts = [
      `${ADMIN_COOKIE}=${value}`,
      `Path=${ADMIN_COOKIE_PATH}`,
      'HttpOnly',
      'SameSite=Strict',
      `Max-Age=${Math.max(0, Math.floor(maxAgeSeconds))}`,
    ];
    if (secure) parts.push('Secure');
    return parts.join('; ');
  }

  function createSession(req, { secure = false } = {}) {
    if (!configured) return null;
    const now = Date.now();
    pruneSessions(now);
    while (sessions.size >= maxSessions) {
      const oldest = sessions.keys().next().value;
      if (oldest === undefined) break;
      sessions.delete(oldest);
    }
    const id = crypto.randomBytes(32).toString('hex');
    sessions.set(id, now + sessionTtlMs);
    return cookieHeader(id, { secure, maxAgeSeconds: sessionTtlMs / 1000 });
  }

  function destroySession(req, { secure = false } = {}) {
    const id = sessionIdFromRequest(req);
    if (id) sessions.delete(id);
    return cookieHeader('', { secure, maxAgeSeconds: 0 });
  }

  // ------- login throttling (per client IP and app-wide) ----------------

  function clientKey(req) {
    // Fly sets Fly-Client-IP at the edge. Behind a generic reverse proxy the
    // right-most X-Forwarded-For entry is the one appended by the proxy in
    // front of us (left entries may be client-supplied).
    const flyClient = String(req.headers?.['fly-client-ip'] || '').trim();
    if (flyClient) return flyClient;
    const chain = String(req.headers?.['x-forwarded-for'] || '')
      .split(',')
      .map((part) => part.trim())
      .filter(Boolean);
    if (chain.length) return chain[chain.length - 1];
    return req.socket?.remoteAddress || 'unknown';
  }

  function pruneFailures(now = Date.now()) {
    for (const [key, entry] of failures) {
      if (entry.resetAt <= now) failures.delete(key);
    }
  }

  function bucketBlocked(key, limit, now) {
    const entry = failures.get(key);
    if (!entry) return { blocked: false, retryAfterSeconds: 0 };
    if (entry.resetAt <= now) {
      failures.delete(key);
      return { blocked: false, retryAfterSeconds: 0 };
    }
    if (entry.count < limit) return { blocked: false, retryAfterSeconds: 0 };
    return {
      blocked: true,
      retryAfterSeconds: Math.max(1, Math.ceil((entry.resetAt - now) / 1000)),
    };
  }

  function loginBlock(req) {
    const now = Date.now();
    const ip = clientKey(req);
    const perClient = bucketBlocked(`ip:${ip}`, maxFailures, now);
    const global = bucketBlocked('*', maxGlobalFailures, now);
    const blocked = perClient.blocked || global.blocked;
    return {
      blocked,
      retryAfterSeconds: Math.max(perClient.retryAfterSeconds, global.retryAfterSeconds),
    };
  }

  function recordFailure(req) {
    const now = Date.now();
    if (failures.size > 4096) pruneFailures(now);
    const bump = (key) => {
      const entry = failures.get(key);
      if (!entry || entry.resetAt <= now) {
        failures.set(key, { count: 1, resetAt: now + failureWindowMs });
      } else {
        entry.count += 1;
      }
    };
    bump(`ip:${clientKey(req)}`);
    bump('*');
  }

  function clearFailures(req) {
    failures.delete(`ip:${clientKey(req)}`);
  }

  return {
    configured,
    verifyToken,
    hasSession,
    createSession,
    destroySession,
    loginBlock,
    recordFailure,
    clearFailures,
  };
}
