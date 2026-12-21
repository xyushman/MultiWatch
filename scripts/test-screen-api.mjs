// End-to-end check of the per-screen proxy API over HTTP: attach, same-video
// no-op, rotation on video change, shared-route isolation and localhost guard.
// Run with: node scripts/test-screen-api.mjs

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
const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'multiwatch-screen-api-'));
const poolFile = path.join(tmpDir, 'proxy-pool.json');
const stateFile = path.join(tmpDir, 'state.json');

// Two already-verified custom entries so attach has something to assign
// without talking to the network.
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
  settings: { activeId: null, autoHarvest: false, autoSwitch: true, warpForCustom: false },
  tor: { port: null, circuits: [], lastRaceAt: null, lastRace: null },
  harvest: { lastAt: null, lastResult: null },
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
    MULTIWATCH_BRIDGE_PORT: String(bridgePort),
    MULTIWATCH_SCREEN_BRIDGE_BASE: String(screenBase),
    MULTIWATCH_SCREEN_CHANGE_COOLDOWN_MS: '300',
    MULTIWATCH_POOL_FILE: poolFile,
    MULTIWATCH_DATA_FILE: stateFile,
    MULTIWATCH_PROXIFLY_URL: 'http://127.0.0.1:1/none.json',
    MULTIWATCH_MONOSANS_HTTP_URL: 'http://127.0.0.1:1/none.txt',
    MULTIWATCH_MONOSANS_SOCKS5_URL: 'http://127.0.0.1:1/none.txt',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let childLog = '';
child.stdout.on('data', (chunk) => { childLog += chunk.toString(); });
child.stderr.on('data', (chunk) => { childLog += chunk.toString(); });

const base = `http://127.0.0.1:${serverPort}`;

async function waitForHealth(timeoutMs = 10000) {
  const started = Date.now();
  for (;;) {
    try {
      const res = await fetch(`${base}/api/health`);
      if (res.ok) return;
    } catch { /* not up yet */ }
    if (Date.now() - started > timeoutMs) {
      throw new Error(`server did not become healthy:\n${childLog}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

async function call(method, pathName, body, headers = {}) {
  const response = await fetch(`${base}${pathName}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let json = null;
  try { json = await response.json(); } catch { /* non-JSON */ }
  return { status: response.status, json };
}

function rawRequest({ method = 'GET', path: reqPath = '/', headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === null || body === undefined ? null : Buffer.from(body);
    const finalHeaders = { ...headers };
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
        resolve({
          status: response.statusCode,
          headers: response.headers,
          text: Buffer.concat(chunks).toString('utf8'),
        });
      });
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

let failed = false;
try {
  await waitForHealth();

  // The pool auto-selects a shared wall route on load; per-screen ops must
  // never move it.
  let res = await call('GET', '/api/proxies');
  assert.equal(res.status, 200);
  const sharedBefore = res.json.activeId;
  assert.equal(sharedBefore, 'px_one');

  // 1. Attach screen 1: private bridge on base+0, proxy assigned, no rotation.
  res = await call('POST', '/api/proxies/screen/1/attach', { videoKey: 'yt:videoA' });
  assert.equal(res.status, 200, JSON.stringify(res.json));
  const attach = res.json.attach;
  assert.equal(attach.screen, 1);
  assert.equal(attach.rotated, false);
  assert.equal(attach.bridge.running, true, attach.bridge.error || 'screen bridge failed');
  assert.equal(attach.bridge.port, screenBase);
  const screen1Id = attach.assignment.id;
  assert.ok(screen1Id === 'px_one' || screen1Id === 'px_two');
  assert.equal(res.json.activeId, sharedBefore, 'attach must not touch the shared route');

  // 2. Attach screen 2: different bridge, different proxy.
  res = await call('POST', '/api/proxies/screen/2/attach', { videoKey: 'yt:videoB' });
  assert.equal(res.status, 200, JSON.stringify(res.json));
  assert.equal(res.json.attach.bridge.port, screenBase + 1);
  const screen2Id = res.json.attach.assignment.id;
  assert.notEqual(screen2Id, screen1Id, 'screens should start on different proxies');

  // 3. Same video key = no-op (reload/re-mount safety).
  res = await call('POST', '/api/proxies/screen/1/change', { videoKey: 'yt:videoA' });
  assert.equal(res.status, 200);
  assert.equal(res.json.change.rotated, false);
  assert.equal(res.json.change.reason, 'same-video');
  assert.equal(res.json.change.assignment.id, screen1Id);

  // 4. New video on screen 1 rotates only screen 1.
  res = await call('POST', '/api/proxies/screen/1/change', { videoKey: 'yt:videoC' });
  assert.equal(res.status, 200, JSON.stringify(res.json));
  assert.equal(res.json.change.rotated, true, res.json.change.reason);
  assert.notEqual(res.json.change.assignment.id, screen1Id);
  assert.equal(res.json.screens.list[1].id, screen2Id, 'screen 2 must not rotate');
  assert.equal(res.json.activeId, sharedBefore, 'shared wall route must not rotate');
  assert.equal(res.json.screens.list[0].signal.videoKey, 'yt:videoC');
  assert.equal(res.json.screens.list[0].signal.lastReason, 'video-change');

  // 5. Rapid second flip is rate-limited (cooldown), not re-rotated.
  res = await call('POST', '/api/proxies/screen/1/change', { videoKey: 'yt:videoD' });
  assert.equal(res.status, 200);
  assert.equal(res.json.change.rotated, false);
  assert.equal(res.json.change.reason, 'cooldown');

  // 6. After cooldown, the next video rotates again.
  await new Promise((resolve) => setTimeout(resolve, 400));
  const beforeCooldown = res.json.change.assignment.id;
  res = await call('POST', '/api/proxies/screen/1/change', { videoKey: 'yt:videoE' });
  assert.equal(res.json.change.rotated, true, res.json.change.reason);
  assert.notEqual(res.json.change.assignment.id, beforeCooldown);

  // 7. Validation and localhost/Host guard.
  res = await call('POST', '/api/proxies/screen/1/change', {});
  assert.equal(res.status, 400);
  res = await call('POST', '/api/proxies/screen/0/attach', {});
  assert.equal(res.status, 400);
  res = await call('POST', '/api/proxies/screen/61/attach', {});
  assert.equal(res.status, 400);
  res = await call('GET', '/api/proxies');
  assert.equal(res.status, 200);
  assert.equal(res.json.screens.list.length, 60);
  assert.equal(res.json.bridge.screenBridges[0].running, true);

  let raw = await rawRequest({ path: '/api/proxies', headers: { Host: 'evil.example' } });
  assert.equal(raw.status, 200, 'remote API access works without a token');
  raw = await rawRequest({
    path: '/api/proxies',
    headers: {
      Host: 'multiwatch.fly.dev',
      'X-Forwarded-Proto': 'https',
      Origin: 'https://multiwatch.fly.dev',
      'Sec-Fetch-Site': 'same-origin',
    },
  });
  assert.equal(raw.status, 200, 'same-origin remote browser must be accepted without a token');
  raw = await rawRequest({
    path: '/api/proxies',
    headers: {
      Host: 'multiwatch.fly.dev',
      'X-Forwarded-Proto': 'https',
      Origin: 'https://evil.example',
    },
  });
  assert.equal(raw.status, 403, 'cross-origin remote browser must be rejected');
  raw = await rawRequest({
    method: 'POST',
    path: '/api/proxies/rotate',
    headers: {
      Host: 'multiwatch.fly.dev',
      'X-Forwarded-Proto': 'https',
      Origin: 'https://evil.example',
      'Sec-Fetch-Site': 'cross-site',
      'Content-Type': 'application/json',
    },
    body: '{}',
  });
  assert.equal(raw.status, 403, 'cross-site remote mutations must be rejected');
  raw = await rawRequest({
    path: '/api/proxies',
    headers: { Host: `127.0.0.1:${serverPort}`, Origin: 'http://evil.example' },
  });
  assert.equal(raw.status, 403, 'non-loopback Origin must be rejected');
  raw = await rawRequest({
    path: '/api/proxies',
    headers: { Host: `127.0.0.1:${serverPort}`, 'X-Forwarded-For': '203.0.113.9' },
  });
  assert.equal(raw.status, 200, 'remote non-browser clients are allowed without a token');
  raw = await rawRequest({
    path: '/api/proxies',
    headers: { Host: `127.0.0.1:${serverPort}`, 'Sec-Fetch-Site': 'cross-site' },
  });
  assert.equal(raw.status, 403, 'cross-site browser requests must be rejected');
  raw = await rawRequest({
    path: '/api/proxies',
    headers: { Host: `127.0.0.1:${serverPort}`, Origin: 'http://127.0.0.1:8787' },
  });
  assert.equal(raw.status, 200, 'loopback origin must be accepted');

  // 8. Production HTTP hardening: JSON-only proxy bodies, body limits,
  //    generic API 404s, state persistence and security headers.
  raw = await rawRequest({
    method: 'POST',
    path: '/api/proxies/screen/2/rotate',
    headers: {
      Host: `127.0.0.1:${serverPort}`,
      Origin: `http://127.0.0.1:${serverPort}`,
      'Content-Type': 'text/plain',
    },
    body: '{}',
  });
  assert.equal(raw.status, 415, 'non-JSON proxy body must be rejected');
  raw = await rawRequest({
    method: 'POST',
    path: '/api/proxies/screen/2/rotate',
    headers: {
      Host: `127.0.0.1:${serverPort}`,
      'Content-Type': 'application/json',
    },
    body: '{',
  });
  assert.equal(raw.status, 400, 'invalid JSON must be 400');
  raw = await rawRequest({
    method: 'POST',
    path: '/api/proxies/screen/2/rotate',
    headers: {
      Host: `127.0.0.1:${serverPort}`,
      'Content-Type': 'application/json',
    },
    body: '{}',
  });
  assert.equal(raw.status, 200, raw.text);

  raw = await rawRequest({ path: '/api/health', headers: { Host: `127.0.0.1:${serverPort}` } });
  assert.equal(raw.status, 200);
  assert.deepEqual(JSON.parse(raw.text), { ok: true, backend: 'file' });
  assert.equal(raw.headers['x-content-type-options'], 'nosniff');
  assert.equal(raw.headers['x-frame-options'], 'SAMEORIGIN');
  assert.ok(raw.headers['referrer-policy']);

  raw = await rawRequest({ path: '/api/nope', headers: { Host: `127.0.0.1:${serverPort}` } });
  assert.equal(raw.status, 404);
  assert.equal(JSON.parse(raw.text).error, 'not found');
  raw = await rawRequest({ method: 'POST', path: '/', headers: { Host: `127.0.0.1:${serverPort}` } });
  assert.equal(raw.status, 405);
  raw = await rawRequest({ path: '/..%2fserver/index.js', headers: { Host: `127.0.0.1:${serverPort}` } });
  assert.equal(raw.status, 403, 'encoded traversal must be refused');
  raw = await rawRequest({ path: '/assets/does-not-exist-12345.js', headers: { Host: `127.0.0.1:${serverPort}` } });
  assert.equal(raw.status, 404, 'missing static asset must be a real 404');
  raw = await rawRequest({ path: '/a/b/c', headers: { Host: `127.0.0.1:${serverPort}` } });
  if (raw.status === 200) {
    assert.match(raw.headers['content-type'] || '', /text\/html/);
    assert.equal(raw.headers['x-content-type-options'], 'nosniff');
  } else {
    // Dist not built in this checkout; the SPA fallback reports 404 text.
    assert.equal(raw.status, 404);
  }

  const wall = { videos: ['yt:videoA'], layout: 'auto', screenCount: 1 };
  res = await call('PUT', '/api/state', wall);
  assert.equal(res.status, 200);
  assert.equal(res.json.videos[0], 'yt:videoA');
  res = await call('GET', '/api/state');
  assert.equal(res.status, 200);
  assert.equal(res.json.videos[0], 'yt:videoA');
  const savedState = JSON.parse(await fs.readFile(stateFile, 'utf8'));
  assert.equal(savedState.videos[0], 'yt:videoA');
  res = await call('PUT', '/api/state', ['not', 'an', 'object']);
  assert.equal(res.status, 400);
  raw = await rawRequest({
    method: 'PUT',
    path: '/api/state',
    headers: { Host: `127.0.0.1:${serverPort}`, 'Content-Type': 'application/json' },
    body: '{not json',
  });
  assert.equal(raw.status, 400);
  raw = await rawRequest({
    method: 'PUT',
    path: '/api/state',
    headers: { Host: `127.0.0.1:${serverPort}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ big: 'x'.repeat(70 * 1024) }),
  });
  assert.equal(raw.status, 413);

  console.log('screen proxy API tests passed: attach, per-screen bridge, video-change rotation, same-video no-op, cooldown, shared-route isolation, local guards, HTTP hardening, state persistence');
} catch (error) {
  failed = true;
  console.error(error);
  if (childLog) console.error('--- server log ---\n' + childLog);
  process.exitCode = 1;
} finally {
  try { child.kill('SIGTERM'); } catch { /* already gone */ }
  await new Promise((resolve) => setTimeout(resolve, 300));
  try { child.kill('SIGKILL'); } catch { /* already gone */ }
  await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
}
if (!failed) process.exit(0);
