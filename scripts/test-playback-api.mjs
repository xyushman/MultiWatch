// HTTP-level tests for the /api/playback background playback endpoints.
//
// Covers: open remote same-origin access when no admin token is configured,
// cross-site/CSRF blocking, JSON content-type enforcement, body validation
// (video/screens/proxies/retry/secondenabled), replay epoch bumps, worker report
// authorization, method handling, and config persistence to background.json.
//
// Run with: npm run test:playback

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
    const probe = net.createServer();
    try {
      await new Promise((resolve, reject) => {
        probe.once('error', reject);
        probe.listen(base, '127.0.0.1', resolve);
      });
      await new Promise((resolve) => probe.close(resolve));
      return base;
    } catch {
      try { probe.close(); } catch { /* ignore */ }
    }
  }
  throw new Error('no free screen bridge base port found');
}

const [serverPort, bridgePort] = await freePorts(2);
const screenBase = await findScreenBase();
const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'multiwatch-playback-api-'));
const poolFile = path.join(tmpDir, 'proxy-pool.json');
const stateFile = path.join(tmpDir, 'state.json');
const backgroundFile = path.join(tmpDir, 'background.json');
const profileDir = path.join(tmpDir, 'profiles');

const server = spawn(process.execPath, ['server/index.js'], {
  cwd: root,
  env: {
    ...process.env,
    PORT: String(serverPort),
    HOST: '127.0.0.1',
    MULTIWATCH_ADMIN_TOKEN: '',
    MW_VIDEO: '',
    MW_BACKGROUND_SCREENS: '',
    MW_KIOSK: '1',
    MULTIWATCH_CHROME: path.join(tmpDir, 'missing-chrome'),
    MULTIWATCH_BRIDGE_PORT: String(bridgePort),
    MULTIWATCH_SCREEN_BRIDGE_BASE: String(screenBase),
    MULTIWATCH_POOL_FILE: poolFile,
    MULTIWATCH_DATA_FILE: stateFile,
    MULTIWATCH_BACKGROUND_FILE: backgroundFile,
    MULTIWATCH_BACKGROUND_PROFILE_DIR: profileDir,
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});

let log = '';
server.stdout.on('data', (chunk) => { log += chunk; });
server.stderr.on('data', (chunk) => { log += chunk; });

const base = `http://127.0.0.1:${serverPort}`;
const PUBLIC_HOST = 'multiwatch.fly.dev';
const PUBLIC_ORIGIN = `https://${PUBLIC_HOST}`;

async function waitForHealth() {
  for (let i = 0; i < 80; i++) {
    try {
      const res = await fetch(`${base}/api/health`);
      if (res.ok) return;
    } catch { /* not yet */ }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error('server did not become healthy');
}

function request({ method = 'GET', path: reqPath = '/', headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === null || body === undefined ? null : Buffer.from(body);
    const finalHeaders = { ...headers };
    if (payload && finalHeaders['Content-Length'] === undefined) {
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

function jsonPost(pathname, payload, headers = {}) {
  return request({
    method: 'POST',
    path: pathname,
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(payload),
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

let failed = false;
try {
  await waitForHealth();

  // 1. Initial snapshot on loopback.
  let res = await request({ path: '/api/playback' });
  assert.equal(res.status, 200, res.text);
  assert.equal(res.json.enabled, false);
  assert.equal(res.json.video, null);
  assert.equal(res.json.supported, true);
  assert.equal(res.json.replayEpoch, 0);
  assert.equal(res.json.browser.available, false);
  assert.match(res.json.browser.error, /MULTIWATCH_CHROME not found/);
  assert.deepEqual(res.json.workers, []);

  // 2. Remote same-origin access is open when no admin token is configured.
  res = await request({ path: '/api/playback', headers: { Host: PUBLIC_HOST, 'X-Forwarded-Proto': 'https' } });
  assert.equal(res.status, 200, res.text);
  assert.equal(res.json.enabled, false);

  // Cross-site requests are blocked by the CSRF guard.
  res = await request({
    method: 'POST',
    path: '/api/playback/config',
    headers: {
      Host: PUBLIC_HOST,
      'X-Forwarded-Proto': 'https',
      Origin: 'https://evil.example',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ enabled: false }),
  });
  assert.equal(res.status, 403, res.text);
  assert.equal(res.json.code, 'cross_site_blocked');
  res = await request({
    path: '/api/playback',
    headers: { Host: PUBLIC_HOST, 'X-Forwarded-Proto': 'https', 'Sec-Fetch-Site': 'cross-site' },
  });
  assert.equal(res.status, 403, res.text);

  // 3. Body and content-type hardening.
  res = await request({
    method: 'POST',
    path: '/api/playback/config',
    headers: { 'Content-Type': 'text/plain' },
    body: '{"enabled":false}',
  });
  assert.equal(res.status, 415, res.text);
  res = await request({
    method: 'POST',
    path: '/api/playback/config',
    headers: { 'Content-Type': 'application/json' },
    body: '{bad json',
  });
  assert.equal(res.status, 400, res.text);
  res = await jsonPost('/api/playback/config', ['not', 'an', 'object']);
  assert.equal(res.status, 400, res.text);

  // 4. Config validation.
  res = await jsonPost('/api/playback/config', { enabled: true });
  assert.equal(res.status, 400, res.text);
  assert.match(res.json.error, /video is required/);
  res = await jsonPost('/api/playback/config', { enabled: 'yes' });
  assert.equal(res.status, 400, res.text);
  res = await jsonPost('/api/playback/config', { screens: 0 });
  assert.equal(res.status, 400, res.text);
  res = await jsonPost('/api/playback/config', { proxyCount: 99 });
  assert.equal(res.status, 400, res.text);
  res = await jsonPost('/api/playback/config', { retrySeconds: 1 });
  assert.equal(res.status, 400, res.text);

  // 5. Enabling with a video bumps the replay epoch once and persists config.
  res = await jsonPost('/api/playback/config', {
    enabled: true,
    video: 'https://www.youtube.com/watch?v=jNQXAC9IVRw',
    screens: 2,
    proxyCount: 3,
    retrySeconds: 15,
  }, publicHeaders({ 'Sec-Fetch-Site': 'same-origin' }));
  assert.equal(res.status, 200, res.text);
  assert.equal(res.json.enabled, true);
  assert.equal(res.json.video.key, 'youtube:jNQXAC9IVRw');
  assert.equal(res.json.screens, 2);
  assert.equal(res.json.proxyCount, 3);
  assert.equal(res.json.retrySeconds, 15);
  assert.equal(res.json.replayEpoch, 1);
  assert.deepEqual(res.json.workers, []);

  res = await request({ path: '/api/playback' });
  assert.equal(res.status, 200, res.text);
  assert.equal(res.json.enabled, true);
  assert.equal(res.json.replayEpoch, 1);
  assert.equal(res.json.video.sourceId, 'jNQXAC9IVRw');

  // 6. Replay endpoint bumps the epoch and validates its screen argument.
  res = await jsonPost('/api/playback/replay', {});
  assert.equal(res.status, 200, res.text);
  assert.equal(res.json.replayEpoch, 2);
  res = await jsonPost('/api/playback/replay', { screen: 1 });
  assert.equal(res.status, 200, res.text);
  assert.equal(res.json.replayEpoch, 2, 'per-screen replay leaves the global epoch alone');
  res = await jsonPost('/api/playback/replay', { screen: 99 });
  assert.equal(res.status, 400, res.text);
  res = await request({ path: '/api/playback/replay' });
  assert.equal(res.status, 405, res.text);
  assert.equal(res.headers.allow, 'POST');

  // 7. Worker reports are rejected without a matching worker session.
  res = await jsonPost('/api/playback/report', { screen: 0, session: 'x' });
  assert.equal(res.status, 400, res.text);
  res = await jsonPost('/api/playback/report', { screen: 1, session: 'unknown-session' });
  assert.equal(res.status, 403, res.text);
  res = await request({ path: '/api/playback/report' });
  assert.equal(res.status, 405, res.text);

  // 8. Method and path edges.
  res = await request({ method: 'GET', path: '/api/playback/config' });
  assert.equal(res.status, 405, res.text);
  res = await jsonPost('/api/playback/nope', {});
  assert.equal(res.status, 404, res.text);

  // 9. Disabling keeps the video config, bumps the epoch and saves the file.
  res = await jsonPost('/api/playback/config', { enabled: false });
  assert.equal(res.status, 200, res.text);
  assert.equal(res.json.enabled, false);
  assert.equal(res.json.video.key, 'youtube:jNQXAC9IVRw');
  assert.equal(res.json.screens, 2);
  assert.equal(res.json.replayEpoch, 3);

  let saved = null;
  for (let i = 0; i < 30 && !saved; i++) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    try {
      const parsed = JSON.parse(await fs.readFile(backgroundFile, 'utf8'));
      if (parsed?.config?.video?.key === 'youtube:jNQXAC9IVRw') saved = parsed;
    } catch { /* not written yet */ }
  }
  assert.ok(saved, 'background.json must persist the background config');
  assert.equal(saved.version, 1);
  assert.equal(saved.config.enabled, false);
  assert.equal(saved.config.screens, 2);
  assert.equal(saved.config.video.key, 'youtube:jNQXAC9IVRw');

  console.log('playback API tests passed: open same-origin access, CSRF block, JSON/body validation, config/replay/report endpoints, persistence');
} catch (error) {
  failed = true;
  console.error(error);
  if (log) console.error('--- server log ---\n' + log);
  process.exitCode = 1;
} finally {
  try { server.kill('SIGTERM'); } catch { /* already gone */ }
  await new Promise((resolve) => setTimeout(resolve, 400));
  try { server.kill('SIGKILL'); } catch { /* already gone */ }
  await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
}
if (!failed) process.exit(0);
