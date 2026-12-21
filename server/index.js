// Standalone server: serves the built SPA, the /api/state sync endpoint and
// the local proxy pool API + bridge (/api/proxies).
//
// Used by:
//   * `npm run serve` on your own machine
//   * the Docker image (kiosk loop mode or web-only mode)
//   * Railway (connect the repo, build `npm run build`, start `npm run serve`)
//   * scripts/start-multiwatch.ps1 -ProxyPool (spawns this server for the bridge)
//
// Vercel does not use this file; it uses api/state.js instead.
//
// The proxy pool API stores proxy credentials and forwards traffic. Access is
// allowed from:
//   * loopback (same machine / container / local browser), or
//   * a same-origin remote browser (CSRF-checked via Origin /
//     Sec-Fetch-Site), when no admin token is configured, or
//   * a remote admin who signs in with MULTIWATCH_ADMIN_TOKEN
//     (POST /api/auth/login -> HttpOnly SameSite=Strict session cookie), or
//     presents the token as `Authorization: Bearer <token>`.
// Remote management is open by default; setting MULTIWATCH_ADMIN_TOKEN locks
// /api/proxies* behind that token. Loopback requests are checked for a
// loopback Host and loopback browser Origin. All proxy mutations require JSON
// bodies so cross-origin forms cannot fire them.

import { createServer } from 'node:http';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readState, writeState, backend } from './store.js';
import { handleProxyApi } from './proxy-api.js';
import { handlePlaybackApi } from './playback-api.js';
import { createBackgroundManager } from './background.js';
import {
  startBridge,
  stopBridge,
  flushPool,
  getScreenBridgePort,
  startScreenBridge,
  cycleScreenEgress,
} from './proxy-pool.js';
import { createAdminAuth, MIN_ADMIN_TOKEN_LENGTH } from './auth.js';

const PORT = Number(process.env.PORT || 8787);
const HOST = process.env.HOST || '0.0.0.0';
const BODY_LIMIT_BYTES = 64 * 1024;
// Optional remote admin token for /api/proxies. Leave unset for open
// same-origin remote access.
const ADMIN_TOKEN = String(process.env.MULTIWATCH_ADMIN_TOKEN || '').trim();
// Opt-in for the Docker case where the browser runs on the host and reaches the
// container through a loopback-only published port: the container then sees
// the Docker bridge gateway (a private address), not 127.0.0.1. Loopback Host,
// Origin and no-forwarded checks still apply, so this is only safe when the
// container port itself is published to loopback/trusted hosts only.
const TRUST_PRIVATE_PEERS = /^(1|true|yes|on)$/i.test(process.env.MULTIWATCH_TRUST_PRIVATE_PEERS || '');
const here = path.dirname(fileURLToPath(import.meta.url));
const DIST = path.join(here, '..', 'dist');

if (!Number.isInteger(PORT) || PORT < 1 || PORT > 65535) {
  console.error(`[multiwatch] invalid PORT: ${process.env.PORT}`);
  process.exit(1);
}
if (ADMIN_TOKEN && ADMIN_TOKEN.length < MIN_ADMIN_TOKEN_LENGTH) {
  console.error(`[multiwatch] MULTIWATCH_ADMIN_TOKEN must be at least ${MIN_ADMIN_TOKEN_LENGTH} characters`);
  process.exit(1);
}
const auth = createAdminAuth({ token: ADMIN_TOKEN });
// Server-side background playback: keeps every screen playing (and rotating
// its proxy on video end) without any client tab or window attached.
const background = createBackgroundManager({
  port: PORT,
  bridgePortFor: (index) => getScreenBridgePort(index),
  prepareWorker: (index) => startScreenBridge(index),
  // Stall fallback: if a worker page stops advancing for too long, rotate
  // that screen's proxy through the pool before respawning the worker.
  cycleScreen: (index, count) => cycleScreenEgress(index, { count }),
  // Keep the shared wall state (/api/state, and therefore /api/cloud) aligned
  // with what the background workers are actually playing. A browser opening
  // the app on any device adopts this wall and attaches to the live workers.
  syncSharedState: async (cfg) => {
    const id = cfg.video.sourceId;
    await writeState({
      source: {
        type: 'youtube',
        sourceId: id,
        subtype: null,
        rawUrl: `https://www.youtube.com/watch?v=${id}`,
        label: 'YouTube',
        color: '#ff0000',
      },
      screenCount: cfg.screens,
      layout: 'auto',
      mirrorMode: true,
    });
  },
});

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.map': 'application/json; charset=utf-8',
};

const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'X-Frame-Options': 'SAMEORIGIN',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
};

function applySecurityHeaders(res) {
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
    res.setHeader(name, value);
  }
}

function sendJson(res, status, payload) {
  if (res.writableEnded) return;
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

function httpError(statusCode, message) {
  const error = new Error(message);
  error.statusCode = statusCode;
  return error;
}

function readBody(req, limitBytes = BODY_LIMIT_BYTES) {
  return new Promise((resolve, reject) => {
    let size = 0;
    let settled = false;
    const chunks = [];

    const fail = (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    };

    req.on('data', (chunk) => {
      if (settled) return;
      size += chunk.length;
      if (size > limitBytes) {
        // Drain the rest so the 413 response can still be written, then stop.
        req.resume();
        fail(httpError(413, 'request body too large'));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw) return resolve(null);
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(httpError(400, 'body is not valid JSON'));
      }
    });
    req.on('aborted', () => fail(httpError(400, 'request aborted')));
    req.on('error', (err) => fail(err));
  });
}

function decodePathname(pathname) {
  try {
    const decoded = decodeURIComponent(pathname);
    if (decoded.includes('\0')) return null;
    return decoded;
  } catch {
    return null;
  }
}

async function serveStatic(req, res, pathname) {
  const decoded = decodePathname(pathname);
  if (decoded === null) return sendJson(res, 400, { error: 'bad path' });

  // Resolve inside DIST and refuse anything that escapes it.
  const safePath = decoded === '/' ? '/index.html' : decoded;
  const distRoot = path.resolve(DIST);
  const target = path.resolve(distRoot, `.${safePath}`);
  const relative = path.relative(distRoot, target);
  if (relative.startsWith('..') || path.isAbsolute(relative)) {
    return sendJson(res, 403, { error: 'forbidden' });
  }

  let filePath = target;
  let found = true;
  try {
    const stat = await fs.stat(filePath);
    if (stat.isDirectory()) filePath = path.join(filePath, 'index.html');
  } catch {
    found = false;
    // Unknown extension-less paths are client-side routes: serve the SPA
    // entry. Missing assets/files stay a real 404 instead of HTML.
    filePath = path.join(DIST, 'index.html');
  }

  if (!found && path.extname(safePath) !== '') {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not found.');
    return;
  }

  let data;
  try {
    data = await fs.readFile(filePath);
  } catch {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not found. Run `npm run build` first.');
    return;
  }

  const ext = path.extname(filePath).toLowerCase();
  const immutable = filePath.includes(`${path.sep}assets${path.sep}`);
  res.writeHead(200, {
    'Content-Type': MIME[ext] || 'application/octet-stream',
    'Cache-Control': immutable ? 'public, max-age=31536000, immutable' : 'no-cache',
    'Content-Length': data.length,
  });
  // HEAD must not send a body.
  res.end(req.method === 'HEAD' ? undefined : data);
}

function isLoopbackHostname(hostname) {
  const host = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (host === 'localhost' || host === '::1') return true;
  // 127.0.0.0/8 is all loopback.
  return /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host)
    && host.split('.').every((part) => Number(part) >= 0 && Number(part) <= 255);
}

function hostnameFromHostHeader(hostHeader) {
  const host = String(hostHeader || '').toLowerCase();
  if (!host) return '';
  if (host.startsWith('[')) {
    const end = host.indexOf(']');
    return end === -1 ? host : host.slice(1, end);
  }
  return host.replace(/:\d+$/, '');
}

function isPrivatePeerAddress(address) {
  const raw = String(address || '').toLowerCase().replace(/^::ffff:/, '');
  const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(raw);
  if (ipv4) {
    const [a, b] = [Number(ipv4[1]), Number(ipv4[2])];
    if (a === 10) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    return false;
  }
  return /^(fc|fd)[0-9a-f]{2}:/.test(raw);
}

// The proxy pool stores credentials and opens tunnels, so only accept
// requests that both come from loopback and carry a loopback Host header
// (the Host check blocks DNS-rebinding pages from reaching 127.0.0.1).
// Browser requests from a non-loopback page are rejected via Origin /
// Sec-Fetch-Site, and forwarded requests are rejected so a reverse proxy in
// front of the container cannot accidentally expose the pool.
function isLocalRequest(req) {
  const address = req.socket.remoteAddress || '';
  const fromLoopback = address === '127.0.0.1'
    || address === '::1'
    || address === '::ffff:127.0.0.1'
    || isLoopbackHostname(address);
  const fromTrustedGateway = !fromLoopback
    && TRUST_PRIVATE_PEERS
    && isPrivatePeerAddress(address);
  if (!fromLoopback && !fromTrustedGateway) return false;

  if (!isLoopbackHostname(hostnameFromHostHeader(req.headers.host))) return false;

  if (req.headers['x-forwarded-for']
    || req.headers['x-forwarded-host']
    || req.headers['x-forwarded-proto']
    || req.headers['x-real-ip']
    || req.headers.forwarded) {
    return false;
  }

  const origin = req.headers.origin;
  if (origin) {
    let parsed;
    try {
      parsed = new URL(String(origin));
    } catch {
      return false;
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    if (!isLoopbackHostname(parsed.hostname)) return false;
  }

  const site = String(req.headers['sec-fetch-site'] || '').toLowerCase();
  if (site && site !== 'same-origin' && site !== 'none') return false;

  return true;
}

function hasRequestBody(req) {
  if (req.headers['transfer-encoding']) return true;
  const length = Number(req.headers['content-length'] || 0);
  return Number.isFinite(length) && length > 0;
}

function isJsonContentType(req) {
  const raw = String(req.headers['content-type'] || '');
  const type = raw.split(';')[0].trim().toLowerCase();
  return type === 'application/json' || (type.startsWith('application/') && type.endsWith('+json'));
}

function firstHeader(value) {
  return String(value || '').split(',')[0].trim();
}

function isSecureRequest(req) {
  if (req.socket?.encrypted) return true;
  return firstHeader(req.headers['x-forwarded-proto']).toLowerCase() === 'https';
}

function bearerFrom(req) {
  const match = /^Bearer\s+(.+)$/i.exec(String(req.headers.authorization || '').trim());
  return match ? match[1].trim() : null;
}

// Compare a browser Origin against the Host the request was addressed to.
// Behind Fly / a reverse proxy the app sees the public Host (and possibly
// X-Forwarded-Host / X-Forwarded-Proto), not 127.0.0.1. A mismatched Origin
// (or cross-site Sec-Fetch-Site) means a page on another site is driving the
// browser.
function normalizeAuthority(value, protocol) {
  let host = String(value || '').trim().toLowerCase();
  if (!host) return '';
  if (protocol === 'https:' && host.endsWith(':443')) host = host.slice(0, -4);
  if (protocol === 'http:' && host.endsWith(':80')) host = host.slice(0, -3);
  return host;
}

function originMatchesRequest(req, origin) {
  let parsed;
  try {
    parsed = new URL(String(origin));
  } catch {
    return false;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
  const forwardedProto = firstHeader(req.headers['x-forwarded-proto']).toLowerCase();
  const expectedProto = forwardedProto === 'https' || forwardedProto === 'http'
    ? `${forwardedProto}:`
    : req.socket?.encrypted ? 'https:' : 'http:';
  if (parsed.protocol !== expectedProto) return false;

  const originHost = normalizeAuthority(parsed.host, parsed.protocol);
  for (const raw of [req.headers.host, firstHeader(req.headers['x-forwarded-host'])]) {
    const host = normalizeAuthority(raw, expectedProto);
    if (host && host === originHost) return true;
  }
  return false;
}

function sessionRequestAllowed(req) {
  const site = String(req.headers['sec-fetch-site'] || '').toLowerCase();
  if (site && site !== 'same-origin' && site !== 'none') return false;
  const origin = req.headers.origin;
  if (origin && !originMatchesRequest(req, origin)) return false;
  return true;
}

function authSnapshot(req) {
  const local = isLocalRequest(req);
  const bearer = bearerFrom(req);
  const bearerOk = bearer !== null && auth.verifyToken(bearer);
  const session = auth.hasSession(req);
  const authenticated = bearerOk || session;
  return {
    configured: auth.configured,
    authenticated,
    local,
    access: local || authenticated || !auth.configured,
  };
}

function authorizeProxyRequest(req, res) {
  // 1. Loopback (same machine / container browser) — always allowed.
  if (isLocalRequest(req)) return true;

  // 2. No admin token configured: remote management is open, but browsers
  //    must still be same-origin (blocks cross-site pages from driving the
  //    pool via a visitor's browser).
  if (!auth.configured) {
    if (!sessionRequestAllowed(req)) {
      sendJson(res, 403, { error: 'cross-site request blocked', code: 'cross_site_blocked' });
      return false;
    }
    return true;
  }

  // 3. API clients may present the admin token directly.
  const bearer = bearerFrom(req);
  if (bearer !== null) {
    if (auth.verifyToken(bearer)) return true;
    const block = auth.loginBlock(req);
    if (block.blocked) {
      res.setHeader('Retry-After', String(block.retryAfterSeconds));
      sendJson(res, 429, { error: 'too many failed admin attempts; try again later', code: 'rate_limited' });
      return false;
    }
    auth.recordFailure(req);
    sendJson(res, 401, { error: 'invalid admin token', code: 'invalid_token' });
    return false;
  }

  // 4. Signed-in admin browser session (HttpOnly SameSite=Strict cookie).
  if (auth.hasSession(req)) {
    if (!sessionRequestAllowed(req)) {
      sendJson(res, 403, { error: 'cross-site request blocked', code: 'cross_site_blocked' });
      return false;
    }
    return true;
  }

  sendJson(res, 401, { error: 'admin sign-in required to manage the proxy pool', code: 'admin_required' });
  return false;
}

async function handleAuthApi(req, res, pathname) {
  if (pathname === '/api/auth/status') {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.setHeader('Allow', 'GET, HEAD');
      sendJson(res, 405, { error: 'method not allowed' });
      return true;
    }
    sendJson(res, 200, authSnapshot(req));
    return true;
  }

  if (pathname === '/api/auth/login') {
    if (req.method !== 'POST') {
      res.setHeader('Allow', 'POST');
      sendJson(res, 405, { error: 'method not allowed' });
      return true;
    }
    if (!auth.configured) {
      sendJson(res, 403, {
        error: 'remote admin is not configured on this server (set MULTIWATCH_ADMIN_TOKEN)',
        code: 'admin_not_configured',
      });
      return true;
    }
    if (!sessionRequestAllowed(req)) {
      sendJson(res, 403, { error: 'cross-site request blocked', code: 'cross_site_blocked' });
      return true;
    }
    if (hasRequestBody(req) && !isJsonContentType(req)) {
      sendJson(res, 415, { error: 'Content-Type must be application/json' });
      return true;
    }
    const block = auth.loginBlock(req);
    if (block.blocked) {
      res.setHeader('Retry-After', String(block.retryAfterSeconds));
      sendJson(res, 429, {
        error: 'too many failed sign-in attempts; try again later',
        code: 'rate_limited',
        retryAfterSeconds: block.retryAfterSeconds,
      });
      return true;
    }
    const body = await readBody(req);
    if (!body || typeof body !== 'object' || Array.isArray(body) || typeof body.token !== 'string' || !body.token) {
      sendJson(res, 400, { error: 'token is required', code: 'token_required' });
      return true;
    }
    if (!auth.verifyToken(body.token.trim())) {
      auth.recordFailure(req);
      sendJson(res, 401, { error: 'invalid admin token', code: 'invalid_token' });
      return true;
    }
    auth.clearFailures(req);
    res.setHeader('Set-Cookie', auth.createSession(req, { secure: isSecureRequest(req) }));
    sendJson(res, 200, {
      configured: true,
      authenticated: true,
      local: isLocalRequest(req),
      access: true,
    });
    return true;
  }

  if (pathname === '/api/auth/logout') {
    if (req.method !== 'POST') {
      res.setHeader('Allow', 'POST');
      sendJson(res, 405, { error: 'method not allowed' });
      return true;
    }
    if (!sessionRequestAllowed(req)) {
      sendJson(res, 403, { error: 'cross-site request blocked', code: 'cross_site_blocked' });
      return true;
    }
    res.setHeader('Set-Cookie', auth.destroySession(req, { secure: isSecureRequest(req) }));
    sendJson(res, 200, { ok: true, authenticated: false, access: isLocalRequest(req) || !auth.configured });
    return true;
  }

  return false;
}

const server = createServer(async (req, res) => {
  applySecurityHeaders(res);

  try {
    let url;
    try {
      url = new URL(req.url || '/', 'http://localhost');
    } catch {
      return sendJson(res, 400, { error: 'bad request' });
    }
    const { pathname } = url;

    if (pathname === '/api/auth' || pathname.startsWith('/api/auth/')) {
      if (await handleAuthApi(req, res, pathname)) return;
      return sendJson(res, 404, { error: 'not found' });
    }

    if (pathname === '/api/playback' || pathname.startsWith('/api/playback/')) {
      if (!authorizeProxyRequest(req, res)) return;
      if ((req.method === 'POST' || req.method === 'PUT')
        && hasRequestBody(req)
        && !isJsonContentType(req)) {
        return sendJson(res, 415, { error: 'Content-Type must be application/json' });
      }
      return await handlePlaybackApi(req, res, url, { manager: background, sendJson, readBody });
    }

    if (pathname === '/api/proxies' || pathname.startsWith('/api/proxies/')) {
      if (!authorizeProxyRequest(req, res)) return;
      if ((req.method === 'POST' || req.method === 'PUT')
        && hasRequestBody(req)
        && !isJsonContentType(req)) {
        return sendJson(res, 415, { error: 'Content-Type must be application/json' });
      }
      return await handleProxyApi(req, res, url, { sendJson, readBody });
    }

    if (pathname === '/api/state') {
      if (req.method === 'GET') {
        const state = await readState();
        return sendJson(res, 200, state ?? { empty: true });
      }
      if (req.method === 'PUT' || req.method === 'POST') {
        if (hasRequestBody(req) && Number(req.headers['content-length'] || 0) > BODY_LIMIT_BYTES) {
          return sendJson(res, 413, { error: 'request body too large' });
        }
        const body = await readBody(req);
        if (!body || typeof body !== 'object' || Array.isArray(body)) {
          return sendJson(res, 400, { error: 'body must be a JSON object' });
        }
        const saved = await writeState(body);
        return sendJson(res, 200, saved);
      }
      res.setHeader('Allow', 'GET, PUT, POST');
      return sendJson(res, 405, { error: 'method not allowed' });
    }

    if (pathname === '/api/health') {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        res.setHeader('Allow', 'GET, HEAD');
        return sendJson(res, 405, { error: 'method not allowed' });
      }
      return sendJson(res, 200, { ok: true, backend });
    }

    if (pathname === '/api' || pathname.startsWith('/api/')) {
      return sendJson(res, 404, { error: 'not found' });
    }

    if (req.method !== 'GET' && req.method !== 'HEAD') {
      return sendJson(res, 405, { error: 'method not allowed' });
    }

    return await serveStatic(req, res, pathname);
  } catch (error) {
    const status = Number.isInteger(error?.statusCode) ? error.statusCode : 500;
    if (status >= 500) {
      console.error('[multiwatch] request failed:', error);
    }
    if (res.headersSent) {
      try { res.destroy(); } catch { /* already closed */ }
      return;
    }
    const message = status >= 500 ? 'internal server error' : String(error?.message || error);
    return sendJson(res, status, { error: message });
  }
});

// Keep slow or idle clients from occupying sockets indefinitely.
server.headersTimeout = 20_000;
server.requestTimeout = 30_000;
server.keepAliveTimeout = 5_000;
server.maxHeadersCount = 100;
server.on('clientError', (error, socket) => {
  if (socket.writable && !socket.destroyed) {
    socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
  } else {
    try { socket.destroy(); } catch { /* already closed */ }
  }
});

server.on('error', (error) => {
  console.error(`[multiwatch] server error on ${HOST}:${PORT}: ${error?.message || error}`);
  process.exit(1);
});

server.listen(PORT, HOST, () => {
  console.log(`Multiwatch on http://${HOST === '127.0.0.1' || HOST === '::1' ? HOST : 'localhost'}:${PORT}  (state backend: ${backend})`);
  console.log(auth.configured
    ? 'Proxy pool admin: local or MULTIWATCH_ADMIN_TOKEN sign-in (POST /api/auth/login)'
    : 'Proxy pool: open to same-origin clients (set MULTIWATCH_ADMIN_TOKEN to restrict remote management)');
  startBridge().then((info) => {
    if (info.running) {
      console.log(`Proxy bridge on ${info.url}  (POST /api/proxies/harvest to fill the pool)`);
    } else {
      console.log(`Proxy bridge not started: ${info.error || 'unknown error'}`);
    }
  }).catch((error) => {
    console.log(`Proxy bridge not started: ${error?.message || error}`);
  });
  background.init({ port: PORT }).then((snap) => {
    if (snap.browser?.disabled) return;
    if (snap.enabled && snap.configured && snap.browser?.available) {
      console.log(`Background playback: ${snap.screens} screen(s) on ${snap.video?.sourceId || 'video'} (${snap.browser.name || 'browser'})`);
    } else if (snap.enabled && snap.configured && !snap.browser?.available) {
      console.log(`Background playback unavailable: ${snap.error}`);
    }
  }).catch((error) => {
    console.log(`Background playback not started: ${error?.message || error}`);
  });
});

let shuttingDown = false;

async function shutdown(signal, exitCode = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  process.exitCode = exitCode;

  // Hard stop so an orchestrator's SIGKILL is never the thing that ends us.
  const force = setTimeout(() => process.exit(exitCode), 8000);

  await new Promise((resolve) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      resolve();
    };
    try {
      server.close(done);
    } catch {
      done();
    }
    server.closeIdleConnections?.();
    const kill = setTimeout(() => server.closeAllConnections?.(), 500);
    kill.unref?.();
    const fallback = setTimeout(done, 2500);
    fallback.unref?.();
  });

  try {
    await background.stop();
  } catch { /* already closed */ }
  try {
    await stopBridge();
  } catch { /* already closed */ }
  try {
    await flushPool();
  } catch { /* nothing to write */ }

  clearTimeout(force);
  console.log(`Multiwatch stopped (${signal}).`);
  process.exit(exitCode);
}

function fatal(kind, error) {
  if (shuttingDown) {
    console.error(`[multiwatch] ${kind} during shutdown:`, error);
    return;
  }
  // Panel hosts (Altare/Heliactyl/Pterodactyl) leave a crashed container
  // Stopped instead of restarting it. A stray rejection/exception in a timer
  // or proxy callback must not take down the 24/7 player, so log and keep
  // serving; real startup failures still exit through server.on('error').
  console.error(`[multiwatch] ${kind} (continuing):`, error);
}

process.on('SIGINT', () => { shutdown('SIGINT', 0); });
process.on('SIGTERM', () => { shutdown('SIGTERM', 0); });
process.on('uncaughtException', (error) => fatal('uncaughtException', error));
process.on('unhandledRejection', (reason) => fatal('unhandledRejection', reason));
