// Remote admin authentication tests for the proxy pool API.
//
// Simulates a remote HTTPS deployment behind Fly/reverse proxy by sending a
// public Host header (loopback is only granted when the Host is loopback too).
// Covers: status, unauthenticated 401, login validation/rate limiting,
// HttpOnly/Secure/SameSite cookie, same-origin cookie access, cross-site
// cookie blocking, bearer access, logout revocation, and local loopback access.
//
// Run with: node scripts/test-auth-api.mjs

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { promises as fs } from 'node:fs';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, '..');
const TOKEN = 'test-admin-token-0123456789abcdef';

async function freePorts(count) {
  const servers = [];
  const ports = [];
  for (let i = 0; i < count; i++) {
    const server = net.createServer();
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    ports.push(server.address().port);
    servers.push(server);
  }
  await Promise.all(servers.map((s) => new Promise((resolve) => s.close(resolve))));
  return ports;
}

async function findScreenBase() {
  for (let attempt = 0; attempt < 80; attempt++) {
    const base = 20000 + Math.floor(Math.random() * 30000);
    const opened = [];
    let ok = true;
    for (let i = 0; i < 2; i++) {
      try {
        const server = net.createServer();
        await new Promise((resolve, reject) => {
          server.once('error', reject);
          server.listen(base + i, '127.0.0.1', resolve);
        });
        opened.push(server);
      } catch {
        ok = false;
        break;
      }
    }
    await Promise.all(opened.map((s) => new Promise((resolve) => s.close(resolve))));
    if (ok) return base;
  }
  throw new Error('no free screen bridge base port found');
}

const [serverPort, bridgePort] = await freePorts(2);
const screenBase = await findScreenBase();
const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'multiwatch-auth-api-'));
const poolFile = path.join(tmpDir, 'proxy-pool.json');
const stateFile = path.join(tmpDir, 'state.json');

const now = Date.now();
await fs.writeFile(poolFile, JSON.stringify({
  entries: [
    {
      id: 'px_one', origin: 'custom', protocol: 'http', host: '127.0.0.1', port: 41001,
      status: 'ok', latencyMs: 40, exitIp: '203.0.113.1', checkedAt: now, addedAt: now, warp: false,
    },
    {
      id: 'px_two', origin: 'custom', protocol: 'http', host: '127.0.0.1', port: 41002,
      status: 'ok', latencyMs: 80, exitIp: '203.0.113.2', checkedAt: now, addedAt: now, warp: false,
    },
  ],
  settings: { activeId: null, autoHarvest: false, warpForCustom: false, rotationMinutes: 0 },
  screens: {},
  screenSignals: {},
  updatedAt: now,
}, null, 2));

const child = spawn(process.execPath, ['server/index.js'], {
  cwd: root,
  env: {
    ...process.env,
    PORT: String(serverPort),
    HOST: '127.0.0.1',
    MULTIWATCH_ADMIN_TOKEN: TOKEN,
    MULTIWATCH_BRIDGE_PORT: String(bridgePort),
    MULTIWATCH_SCREEN_BRIDGE_BASE: String(screenBase),
    MULTIWATCH_POOL_FILE: poolFile,
    MULTIWATCH_DATA_FILE: stateFile,
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});

let childLog = '';
child.stdout.on('data', (chunk) => { childLog += chunk; });
child.stderr.on('data', (chunk) => { childLog += chunk; });

const base = `http://127.0.0.1:${serverPort}`;
const PUBLIC_HOST = 'multiwatch.fly.dev';
const PUBLIC_ORIGIN = `https://${PUBLIC_HOST}`;

async function waitForHealth() {
  for (let i = 0; i < 80; i++) {
    try {
      const res = await fetch(`${base}/api/health`);
      if (res.ok) return;
    } catch { /* not up yet */ }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error('server did not become healthy');
}

function rawRequest({ method = 'GET', path: reqPath = '/', headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === null || body === undefined ? null : Buffer.from(body);
    const finalHeaders = {};
    for (const [key, value] of Object.entries(headers)) {
      if (value !== undefined && value !== null) finalHeaders[key] = value;
    }
    if (payload && finalHeaders['Content-Length'] === undefined && finalHeaders['content-length'] === undefined) {
      finalHeaders['Content-Length'] = payload.length;
    }
    const req = http.request({
      host: '127.0.0.1',
      port: serverPort,
      path: reqPath,
      method,
      headers: finalHeaders,
    }, (response) => {
      const chunks = [];
      response.on('data', (chunk) => chunks.push(chunk));
      response.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch { /* non-JSON */ }
        resolve({ status: response.statusCode, headers: response.headers, text, json });
      });
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

function publicHeaders(extra = {}) {
  return {
    Host: PUBLIC_HOST,
    'X-Forwarded-Proto': 'https',
    Origin: PUBLIC_ORIGIN,
    ...extra,
  };
}

function cookiePair(res) {
  const raw = res.headers['set-cookie'];
  const list = Array.isArray(raw) ? raw : raw ? [raw] : [];
  const found = list.find((c) => c.startsWith('mw_admin='));
  if (!found) return null;
  return { raw: found, header: found.split(';')[0] };
}

let failed = false;
try {
  await waitForHealth();

  // 1. Status endpoint: configured, not signed in for a remote host.
  let res = await rawRequest({ path: '/api/auth/status', headers: publicHeaders({ Origin: undefined }) });
  assert.equal(res.status, 200, res.text);
  assert.equal(res.json.configured, true);
  assert.equal(res.json.authenticated, false);
  assert.equal(res.json.local, false);
  assert.equal(res.json.access, false);

  // Loopback status reports local access.
  res = await rawRequest({ path: '/api/auth/status', headers: { Host: `127.0.0.1:${serverPort}` } });
  assert.equal(res.status, 200);
  assert.equal(res.json.local, true);
  assert.equal(res.json.access, true);

  // 2. Unauthenticated remote proxy pool request -> 401 (not a 500/404).
  res = await rawRequest({ path: '/api/proxies', headers: { Host: PUBLIC_HOST, 'X-Forwarded-Proto': 'https' } });
  assert.equal(res.status, 401, res.text);
  assert.equal(res.json.code, 'admin_required');
  res = await rawRequest({ path: '/api/playback', headers: { Host: PUBLIC_HOST, 'X-Forwarded-Proto': 'https' } });
  assert.equal(res.status, 401, res.text);
  assert.equal(res.json.code, 'admin_required');
  res = await rawRequest({
    method: 'POST',
    path: '/api/proxies/rotate',
    headers: { Host: PUBLIC_HOST, 'Content-Type': 'application/json' },
    body: '{}',
  });
  assert.equal(res.status, 401);

  // 3. Login rejects a cross-site Origin even with the right token.
  res = await rawRequest({
    method: 'POST',
    path: '/api/auth/login',
    headers: publicHeaders({ Origin: 'https://evil.example', 'Content-Type': 'application/json' }),
    body: JSON.stringify({ token: TOKEN }),
  });
  assert.equal(res.status, 403, res.text);
  assert.equal(res.json.code, 'cross_site_blocked');
  assert.equal(cookiePair(res), null);

  // Login requires JSON for a body.
  res = await rawRequest({
    method: 'POST',
    path: '/api/auth/login',
    headers: publicHeaders({ 'Content-Type': 'text/plain' }),
    body: JSON.stringify({ token: TOKEN }),
  });
  assert.equal(res.status, 415);

  // Wrong token -> 401, no cookie.
  res = await rawRequest({
    method: 'POST',
    path: '/api/auth/login',
    headers: publicHeaders({ 'Content-Type': 'application/json', 'X-Forwarded-For': '198.51.100.7' }),
    body: JSON.stringify({ token: 'wrong-token-0123456789' }),
  });
  assert.equal(res.status, 401, res.text);
  assert.equal(res.json.code, 'invalid_token');
  assert.equal(cookiePair(res), null);

  // 4. Correct token -> 200 + Secure HttpOnly SameSite=Strict cookie.
  res = await rawRequest({
    method: 'POST',
    path: '/api/auth/login',
    headers: publicHeaders({ 'Content-Type': 'application/json', 'Sec-Fetch-Site': 'same-origin' }),
    body: JSON.stringify({ token: TOKEN }),
  });
  assert.equal(res.status, 200, res.text);
  assert.equal(res.json.authenticated, true);
  const cookie = cookiePair(res);
  assert.ok(cookie, 'login must set the admin cookie');
  assert.match(cookie.raw, /HttpOnly/);
  assert.match(cookie.raw, /SameSite=Strict/);
  assert.match(cookie.raw, /Secure/);
  assert.match(cookie.raw, /Path=\/api/);
  assert.ok(cookie.raw.includes('Max-Age=43200'));

  // 5. Cookie works from same-origin browser requests.
  res = await rawRequest({
    path: '/api/proxies',
    headers: publicHeaders({
      Cookie: cookie.header,
      'Sec-Fetch-Site': 'same-origin',
    }),
  });
  assert.equal(res.status, 200, res.text);
  assert.equal(res.json.available, true);
  assert.equal(res.json.activeId, 'px_one');

  // A signed-in session also works from API clients with just the cookie.
  res = await rawRequest({
    path: '/api/proxies',
    headers: { Host: PUBLIC_HOST, Cookie: cookie.header },
  });
  assert.equal(res.status, 200, res.text);

  // 6. Session cookie is refused for a cross-site page (CSRF).
  res = await rawRequest({
    method: 'POST',
    path: '/api/proxies/rotate',
    headers: {
      Host: PUBLIC_HOST,
      Cookie: cookie.header,
      Origin: 'https://evil.example',
      'Content-Type': 'application/json',
    },
    body: '{}',
  });
  assert.equal(res.status, 403, res.text);
  assert.equal(res.json.code, 'cross_site_blocked');
  res = await rawRequest({
    path: '/api/proxies',
    headers: {
      Host: PUBLIC_HOST,
      Cookie: cookie.header,
      'Sec-Fetch-Site': 'cross-site',
    },
  });
  assert.equal(res.status, 403, res.text);

  // 7. Per-screen API works with the admin session too.
  res = await rawRequest({
    method: 'POST',
    path: '/api/proxies/screen/1/attach',
    headers: publicHeaders({
      Cookie: cookie.header,
      'Sec-Fetch-Site': 'same-origin',
      'Content-Type': 'application/json',
    }),
    body: JSON.stringify({ videoKey: 'yt:videoA' }),
  });
  assert.equal(res.status, 200, res.text);
  assert.equal(res.json.attach.screen, 1);

  // 8. Bearer token access for API clients; wrong bearer -> 401.
  res = await rawRequest({
    path: '/api/proxies',
    headers: { Host: PUBLIC_HOST, Authorization: `Bearer ${TOKEN}` },
  });
  assert.equal(res.status, 200, res.text);
  res = await rawRequest({
    path: '/api/playback',
    headers: { Host: PUBLIC_HOST, Authorization: `Bearer ${TOKEN}` },
  });
  assert.equal(res.status, 200, res.text);
  assert.equal(typeof res.json.enabled, 'boolean');
  res = await rawRequest({
    path: '/api/proxies',
    headers: {
      Host: PUBLIC_HOST,
      Authorization: 'Bearer wrong-token-0123456789',
      'X-Forwarded-For': '198.51.100.8',
    },
  });
  assert.equal(res.status, 401, res.text);
  assert.equal(res.json.code, 'invalid_token');

  // 9. Logout revokes the session immediately.
  res = await rawRequest({
    method: 'POST',
    path: '/api/auth/logout',
    headers: { Host: PUBLIC_HOST, 'X-Forwarded-Proto': 'https', Cookie: cookie.header, Origin: PUBLIC_ORIGIN },
  });
  assert.equal(res.status, 200, res.text);
  const cleared = cookiePair(res);
  assert.ok(cleared, 'logout must clear the cookie');
  assert.match(cleared.raw, /Max-Age=0/);
  res = await rawRequest({
    path: '/api/proxies',
    headers: { Host: PUBLIC_HOST, Cookie: cookie.header },
  });
  assert.equal(res.status, 401, res.text);

  // 10. Failed logins are rate-limited (8 per client IP / window).
  let lastStatus = 0;
  let lastRetryAfter = null;
  for (let i = 0; i < 9; i++) {
    res = await rawRequest({
      method: 'POST',
      path: '/api/auth/login',
      headers: publicHeaders({
        'Content-Type': 'application/json',
        'X-Forwarded-For': '198.51.100.99',
      }),
      body: JSON.stringify({ token: `bad-token-${i}-0123456789` }),
    });
    lastStatus = res.status;
    lastRetryAfter = res.headers['retry-after'] || null;
    if (i < 8) assert.equal(res.status, 401, `attempt ${i + 1}: ${res.text}`);
  }
  assert.equal(lastStatus, 429, '9th failed login must be rate limited');
  assert.ok(lastRetryAfter, '429 must include Retry-After');
  assert.equal(res.json.code, 'rate_limited');

  // 11. Loopback access still works with no cookie, even with a token configured.
  res = await rawRequest({ path: '/api/proxies', headers: { Host: `127.0.0.1:${serverPort}` } });
  assert.equal(res.status, 200, res.text);
  res = await rawRequest({
    method: 'POST',
    path: '/api/proxies/rotate',
    headers: { Host: `127.0.0.1:${serverPort}`, 'Content-Type': 'application/json' },
    body: '{}',
  });
  assert.equal(res.status, 200, res.text);

  // 12. Auth routing edges.
  res = await rawRequest({ path: '/api/auth/nope', headers: { Host: PUBLIC_HOST } });
  assert.equal(res.status, 404);
  res = await rawRequest({ method: 'POST', path: '/api/auth/status', headers: { Host: PUBLIC_HOST } });
  assert.equal(res.status, 405);
  res = await rawRequest({ method: 'GET', path: '/api/auth/login', headers: { Host: PUBLIC_HOST } });
  assert.equal(res.status, 405);

  console.log('admin auth API tests passed: status, 401 gate, login, Secure HttpOnly SameSite cookie, same-origin session, CSRF block, per-screen API, bearer, logout revocation, rate limit, loopback');
} catch (error) {
  failed = true;
  console.error(error);
  if (childLog) console.error('--- server log ---\n' + childLog);
  process.exitCode = 1;
} finally {
  try { child.kill('SIGTERM'); } catch { /* already gone */ }
  await new Promise((resolve) => setTimeout(resolve, 400));
  try { child.kill('SIGKILL'); } catch { /* already gone */ }
  await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
}
if (!failed) process.exit(0);
