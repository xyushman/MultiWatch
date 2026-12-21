// Self-contained proxy pool test: local mock SOCKS5 / SOCKS4 / HTTP CONNECT
// proxies, a local exit-IP echo target, and a stubbed free-proxy source.
// Run with: npm run test:proxy

import assert from 'node:assert/strict';
import net from 'node:net';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { promises as fs } from 'node:fs';
import { parseProxyLine, parseProxyText, probeThroughHops } from '../server/proxy-wire.js';

const sockets = new Set();
function listen(server) {
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve(server.address().port));
  });
}

async function closeServer(server) {
  await new Promise((resolve) => server.close(() => resolve()));
}

function createSocks5Server({ auth = false, exitAddress = null } = {}) {
  const server = net.createServer((client) => {
    client.on('error', () => {});
    let buffer = Buffer.alloc(0);
    let stage = 'greeting';

    const onData = (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      for (;;) {
        if (stage === 'greeting') {
          if (buffer.length < 2) return;
          const count = buffer[1];
          if (buffer.length < 2 + count) return;
          const methods = [...buffer.subarray(2, 2 + count)];
          buffer = buffer.subarray(2 + count);
          let chosen = -1;
          if (auth) chosen = methods.includes(0x02) ? 0x02 : 0xff;
          else if (methods.includes(0x00)) chosen = 0x00;
          else if (methods.includes(0x02)) chosen = 0x02;
          if (chosen === -1) {
            client.end(Buffer.from([0x05, 0xff]));
            return;
          }
          client.write(Buffer.from([0x05, chosen]));
          stage = chosen === 0x02 ? 'auth' : 'request';
          continue;
        }
        if (stage === 'auth') {
          if (buffer.length < 2) return;
          const ulen = buffer[1];
          if (buffer.length < 2 + ulen + 1) return;
          const plen = buffer[2 + ulen];
          if (buffer.length < 3 + ulen + plen) return;
          const user = buffer.subarray(2, 2 + ulen).toString('utf8');
          const pass = buffer.subarray(3 + ulen, 3 + ulen + plen).toString('utf8');
          buffer = buffer.subarray(3 + ulen + plen);
          if (!user || !pass) {
            client.end(Buffer.from([0x01, 0x01]));
            return;
          }
          client.write(Buffer.from([0x01, 0x00]));
          stage = 'request';
          continue;
        }
        if (stage === 'request') {
          if (buffer.length < 4) return;
          const atyp = buffer[3];
          let host;
          let offset;
          if (atyp === 0x01) {
            if (buffer.length < 10) return;
            host = [...buffer.subarray(4, 8)].join('.');
            offset = 8;
          } else if (atyp === 0x03) {
            const len = buffer[4];
            if (buffer.length < 7 + len) return;
            host = buffer.subarray(5, 5 + len).toString('utf8');
            offset = 5 + len;
          } else {
            client.destroy();
            return;
          }
          const port = buffer.readUInt16BE(offset);
          const rest = buffer.subarray(offset + 2);
          buffer = Buffer.alloc(0);
          stage = 'piping';
          client.off('data', onData);
          if (rest.length) client.unshift(rest);
          server.forwarded = (server.forwarded || 0) + 1;
          const target = net.connect({
            host,
            port,
            ...(exitAddress ? { localAddress: exitAddress } : {}),
          }, () => {
            client.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 0, 0, 0, 0, 0, 0]));
            client.pipe(target);
            target.pipe(client);
          });
          target.on('error', () => client.destroy());
          return;
        }
        return;
      }
    };

    client.on('data', onData);
  });
  return server;
}

function createSocks4Server() {
  const server = net.createServer((client) => {
    client.on('error', () => {});
    let buffer = Buffer.alloc(0);
    const onData = (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      if (buffer.length < 9) return;
      const port = buffer.readUInt16BE(2);
      const host = [...buffer.subarray(4, 8)].join('.');
      const userEnd = buffer.indexOf(0, 8);
      if (userEnd === -1) return;
      client.off('data', onData);
      const rest = buffer.subarray(userEnd + 1);
      if (rest.length) client.unshift(rest);
      server.forwarded = (server.forwarded || 0) + 1;
      const target = net.connect({ host, port }, () => {
        client.write(Buffer.from([0x00, 0x5a, 0, 0, 0, 0, 0, 0]));
        client.pipe(target);
        target.pipe(client);
      });
      target.on('error', () => client.destroy());
    };
    client.on('data', onData);
  });
  return server;
}

function createHttpProxyServer({ exitAddress = null } = {}) {
  const server = net.createServer((client) => {
    client.on('error', () => {});
    let buffer = Buffer.alloc(0);
    const onData = (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      const index = buffer.indexOf('\r\n\r\n');
      if (index === -1) {
        if (buffer.length > 16 * 1024) client.destroy();
        return;
      }
      const head = buffer.subarray(0, index).toString('latin1');
      const rest = buffer.subarray(index + 4);
      client.off('data', onData);
      const match = /^CONNECT\s+([^\s:]+):(\d+)\s+HTTP\/1\.\d/.exec(head);
      if (!match) {
        client.end('HTTP/1.1 405 Method Not Allowed\r\nContent-Length: 0\r\n\r\n');
        return;
      }
      const target = net.connect({
        host: match[1],
        port: Number(match[2]),
        ...(exitAddress ? { localAddress: exitAddress } : {}),
      }, () => {
        server.forwarded = (server.forwarded || 0) + 1;
        client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (rest.length) target.write(rest);
        client.pipe(target);
        target.pipe(client);
      });
      target.on('error', () => client.end('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n'));
    };
    client.on('data', onData);
  });
  return server;
}

function createTargetServer(seen) {
  return http.createServer((req, res) => {
    seen.push(`${req.method} ${req.url}`);
    // Mock proxies can bind an exit alias (127.0.0.11..19) so the echo reports
    // a distinct exit IP per proxy, like real proxies behind different hosts.
    const remote = String(req.socket.remoteAddress || '').replace(/^::ffff:/, '');
    const octet = Number(remote.split('.').pop());
    const ip = remote.startsWith('127.0.0.') && octet >= 11 && octet <= 19
      ? `203.0.113.${octet}`
      : '203.0.113.10';
    const body = JSON.stringify({ ip, path: req.url });
    res.writeHead(200, {
      'Content-Type': 'application/json',
      'Content-Length': Buffer.byteLength(body),
    });
    res.end(body);
  });
}

function listenHttp(server) {
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve(server.address().port));
  });
}

function waitFor(check, timeoutMs = 6000) {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const tick = async () => {
      try {
        const value = await check();
        if (value) return resolve(value);
      } catch (error) {
        return reject(error);
      }
      if (Date.now() - started > timeoutMs) return reject(new Error('waitFor timed out'));
      setTimeout(tick, 50);
    };
    tick();
  });
}

function httpViaBridge(bridgePort, absoluteUrl, hostHeader) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port: bridgePort,
      path: absoluteUrl,
      method: 'GET',
      headers: { Host: hostHeader, Connection: 'close' },
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.end();
  });
}

function connectViaBridge(bridgePort, targetHost, targetPort, requestPath) {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host: '127.0.0.1', port: bridgePort }, () => {
      socket.write(`CONNECT ${targetHost}:${targetPort} HTTP/1.1\r\nHost: ${targetHost}:${targetPort}\r\n\r\n`);
    });
    let stage = 'connect';
    let buffer = Buffer.alloc(0);
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error('bridge CONNECT timed out'));
    }, 5000);
    const settle = (fn, value) => {
      clearTimeout(timer);
      socket.destroy();
      fn(value);
    };
    socket.on('data', (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      if (stage === 'connect') {
        const index = buffer.indexOf('\r\n\r\n');
        if (index === -1) return;
        const head = buffer.subarray(0, index).toString('latin1');
        buffer = buffer.subarray(index + 4);
        if (!/^HTTP\/1\.1 200/.test(head)) {
          return settle(reject, new Error(`CONNECT failed: ${head.split('\r\n')[0]} ${buffer.toString('utf8').trim()}`));
        }
        stage = 'response';
        socket.write(`GET ${requestPath} HTTP/1.1\r\nHost: ${targetHost}:${targetPort}\r\nConnection: close\r\n\r\n`);
        return;
      }
      const headerEnd = buffer.indexOf('\r\n\r\n');
      if (headerEnd === -1) return;
      const head = buffer.subarray(0, headerEnd).toString('latin1');
      const body = buffer.subarray(headerEnd + 4);
      const lengthMatch = /content-length:\s*(\d+)/i.exec(head);
      const expected = lengthMatch ? Number(lengthMatch[1]) : null;
      if (expected !== null && body.length < expected) return;
      try {
        settle(resolve, JSON.parse(body.toString('utf8')));
      } catch (error) {
        settle(reject, error);
      }
    });
    socket.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
}

function openBridgeTunnel(bridgePort, targetHost, targetPort) {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host: '127.0.0.1', port: bridgePort }, () => {
      socket.write(`CONNECT ${targetHost}:${targetPort} HTTP/1.1\r\nHost: ${targetHost}:${targetPort}\r\n\r\n`);
    });
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error('bridge CONNECT timed out'));
    }, 5000);
    socket.once('data', (chunk) => {
      clearTimeout(timer);
      const head = chunk.toString('latin1');
      if (!/^HTTP\/1\.1 200/.test(head)) {
        socket.destroy();
        reject(new Error(`CONNECT failed: ${head.split('\r\n')[0]}`));
        return;
      }
      resolve(socket);
    });
    socket.once('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
}

// ── Start local mocks ────────────────────────────────────────────────────────

const seen = [];
const target = createTargetServer(seen);
const targetPort = await listenHttp(target);

const authSocks = createSocks5Server({ auth: true });
const authSocksPort = await listen(authSocks);
const noAuthSocks = createSocks5Server({ auth: false });
const noAuthSocksPort = await listen(noAuthSocks);
const torSocks = createSocks5Server({ auth: false });
const torSocksPort = await listen(torSocks);
const socks4Server = createSocks4Server();
const socks4Port = await listen(socks4Server);
const httpProxy = createHttpProxyServer();
const httpProxyPort = await listen(httpProxy);
const socks4Sockets = new Set();
socks4Server.on('connection', (socket) => {
  socks4Sockets.add(socket);
  socket.on('close', () => socks4Sockets.delete(socket));
});

const bridgeProbe = net.createServer();
const bridgePort = await listen(bridgeProbe);
await closeServer(bridgeProbe);

// Windows can reserve arbitrary port ranges (Hyper-V/WinNAT), so probe for a
// base where the first screen bridge ports are actually bindable.
async function findFreeScreenBase(count = 2) {
  for (let attempt = 0; attempt < 80; attempt++) {
    const base = 20000 + Math.floor(Math.random() * 30000);
    const opened = [];
    let ok = true;
    for (let i = 0; i < count; i++) {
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
    await Promise.all(opened.map((server) => new Promise((resolve) => server.close(resolve))));
    if (ok) return base;
  }
  throw new Error('no free screen bridge port base found');
}
const screenBridgeBase = await findFreeScreenBase(9);
const exitProxies = [];

const poolFile = path.join(os.tmpdir(), `multiwatch-pool-test-${process.pid}.json`);
await fs.rm(poolFile, { force: true });

process.env.MULTIWATCH_PROBE_HOST = '127.0.0.1';
process.env.MULTIWATCH_PROBE_HTTP_PORT = String(targetPort);
process.env.MULTIWATCH_PROBE_HTTPS = '0';
process.env.MULTIWATCH_WARP_PORT = String(noAuthSocksPort);
process.env.MULTIWATCH_TOR_PORTS = String(torSocksPort);
process.env.MULTIWATCH_BRIDGE_PORT = String(bridgePort);
process.env.MULTIWATCH_SCREEN_BRIDGE_BASE = String(screenBridgeBase);
process.env.MULTIWATCH_POOL_FILE = poolFile;
process.env.MULTIWATCH_SCREEN_CHANGE_COOLDOWN_MS = '250';
process.env.MULTIWATCH_ALLOW_PRIVATE_FREE = '1';

const realFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const url = String(typeof input === 'string' ? input : input?.url || input);
  if (url.startsWith('https://ipwho.is/')) {
    const ip = decodeURIComponent(url.slice('https://ipwho.is/'.length));
    const body = JSON.stringify({
      success: true,
      country_code: ip.endsWith('.10') ? 'DE' : 'NL',
      city: ip.endsWith('.10') ? 'Berlin' : 'Amsterdam',
    });
    return new Response(body, { status: 200, headers: { 'Content-Type': 'application/json' } });
  }
  if (url.includes('monosans')) {
    return new Response('', { status: 200, headers: { 'Content-Type': 'text/plain' } });
  }
  if (url.includes('proxifly')) {
    const list = [
      {
        proxy: `socks5://127.0.0.1:${authSocksPort}`,
        protocol: 'socks5',
        ip: '127.0.0.1',
        port: authSocksPort,
        https: false,
        anonymity: 'elite',
        score: 5,
        geolocation: { country: 'DE', city: 'Berlin' },
      },
      {
        proxy: `socks5://127.0.0.1:${noAuthSocksPort}`,
        protocol: 'socks5',
        ip: '127.0.0.1',
        port: noAuthSocksPort,
        https: false,
        anonymity: 'elite',
        score: 4,
        geolocation: { country: 'NL', city: 'Amsterdam' },
      },
      {
        proxy: `http://127.0.0.1:${httpProxyPort}`,
        protocol: 'http',
        ip: '127.0.0.1',
        port: httpProxyPort,
        https: false,
        anonymity: 'elite',
        score: 3,
        geolocation: { country: 'US', city: 'Dallas' },
      },
      {
        proxy: `socks5://127.0.0.1:${noAuthSocksPort}`,
        protocol: 'socks5',
        ip: '127.0.0.1',
        port: noAuthSocksPort,
        https: false,
        anonymity: 'transparent',
        score: 1,
        geolocation: { country: 'XX' },
      },
    ];
    return new Response(JSON.stringify(list), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }
  return realFetch(input, init);
};

let bridgeStarted = false;

try {
  // ── 1. Parsers ────────────────────────────────────────────────────────────
  {
    const a = parseProxyLine('socks5://user:pass@127.0.0.1:1080');
    assert.equal(a.ok, true);
    assert.deepEqual(a.proxy, { protocol: 'socks5', host: '127.0.0.1', port: 1080, username: 'user', password: 'pass' });

    const b = parseProxyLine('203.0.113.7:8080:alice:s3cret');
    assert.equal(b.ok, true);
    assert.deepEqual(b.proxy, { protocol: 'http', host: '203.0.113.7', port: 8080, username: 'alice', password: 's3cret' });

    const c = parseProxyLine('https://proxy.example.com:443');
    assert.equal(c.ok, true);
    assert.equal(c.proxy.protocol, 'https');
    assert.equal(c.proxy.username, null);

    const d = parseProxyLine('user:pass@2001:db8::1:9050', { defaultScheme: 'socks5' });
    assert.equal(d.ok, true);
    assert.equal(d.proxy.host, '2001:db8::1');
    assert.equal(d.proxy.port, 9050);
    assert.equal(d.proxy.protocol, 'socks5');

    const bad = parseProxyText('ftp://1.2.3.4:21\n# comment\nproxies.example.com');
    assert.equal(bad.proxies.length, 0);
    assert.equal(bad.skipped.length, 2);

    const multi = parseProxyText('socks5://1.2.3.4:1080, http://5.6.7.8:3128\n9.9.9.9:8000:u:p');
    assert.equal(multi.proxies.length, 3);
  }

  // ── 2. Wire protocols ────────────────────────────────────────────────────
  {
    const viaAuthSocks = await probeThroughHops([
      { protocol: 'socks5', host: '127.0.0.1', port: authSocksPort, username: 'u', password: 'p' },
    ], { timeoutMs: 4000 });
    assert.equal(viaAuthSocks.exitIp, '203.0.113.10');
    assert.ok(authSocks.forwarded >= 1, 'auth SOCKS5 must carry the probe');

    const viaChain = await probeThroughHops([
      { protocol: 'socks5', host: '127.0.0.1', port: noAuthSocksPort, username: null, password: null },
      { protocol: 'socks5', host: '127.0.0.1', port: authSocksPort, username: 'u2', password: 'p2' },
    ], { timeoutMs: 4000 });
    assert.equal(viaChain.exitIp, '203.0.113.10');
    assert.ok(noAuthSocks.forwarded >= 1, 'first SOCKS5 hop must carry the probe');
    assert.ok(authSocks.forwarded >= 2, 'second SOCKS5 hop must carry the probe');

    const viaSocks4 = await probeThroughHops([
      { protocol: 'socks4', host: '127.0.0.1', port: socks4Port, username: null, password: null },
    ], { timeoutMs: 4000 });
    assert.equal(viaSocks4.exitIp, '203.0.113.10');
    assert.ok(socks4Server.forwarded >= 1, 'SOCKS4 must carry the probe');

    const viaHttp = await probeThroughHops([
      { protocol: 'http', host: '127.0.0.1', port: httpProxyPort, username: null, password: null },
    ], { timeoutMs: 4000 });
    assert.equal(viaHttp.exitIp, '203.0.113.10');
    assert.ok(httpProxy.forwarded >= 1, 'HTTP CONNECT must carry the probe');

    await assert.rejects(
      probeThroughHops([
        { protocol: 'socks5', host: '127.0.0.1', port: authSocksPort, username: null, password: null },
      ], { timeoutMs: 3000 }),
    );
  }

  // ── 3. Pool: add, verify, bridge, WARP, Tor, auto-switch, harvest ───────
  const pool = await import('../server/proxy-pool.js');

  const paste = [
    `socks5://user:pass@127.0.0.1:${authSocksPort}`,
    `socks4://127.0.0.1:${socks4Port}`,
    `http://127.0.0.1:${httpProxyPort}`,
  ].join('\n');
  const added = await pool.addProxies(paste, { wait: true });
  assert.equal(added.added.length, 3);
  assert.equal(added.skipped.length, 0);

  let snap = await pool.getSnapshot();
  assert.equal(snap.entries.length, 3);
  for (const entry of snap.entries) {
    assert.equal(entry.status, 'ok', `${entry.title}: ${entry.error}`);
    assert.equal(entry.exitIp, '203.0.113.10');
    assert.ok(typeof entry.latencyMs === 'number');
  }
  assert.ok(snap.activeId && snap.activeId !== 'direct' && snap.activeId !== 'tor');

  const bridge = await pool.startBridge();
  bridgeStarted = true;
  assert.equal(bridge.running, true, bridge.error || 'bridge did not start');

  // Plain HTTP proxy forwarding through the bridge (active custom entry).
  const plain = await httpViaBridge(bridgePort, `http://127.0.0.1:${targetPort}/bridge-plain`, `127.0.0.1:${targetPort}`);
  assert.equal(plain.status, 200);
  assert.equal(JSON.parse(plain.body).ip, '203.0.113.10');
  assert.ok(seen.includes('GET /bridge-plain'));

  // CONNECT tunnel through the bridge.
  const tunneled = await connectViaBridge(bridgePort, '127.0.0.1', targetPort, '/bridge-connect');
  assert.equal(tunneled.ip, '203.0.113.10');
  assert.ok(seen.includes('GET /bridge-connect'));

  // WARP -> custom chain for every custom entry.
  await pool.updateSettings({ warpForCustom: true });
  await waitFor(async () => {
    const current = await pool.getSnapshot();
    return current.verifying === 0
      && current.entries.every((e) => e.warp && e.status === 'ok');
  });
  snap = await pool.getSnapshot();
  assert.ok(snap.entries.every((e) => e.warp));

  const warpTunnel = await connectViaBridge(bridgePort, '127.0.0.1', targetPort, '/warp-chain');
  assert.equal(warpTunnel.ip, '203.0.113.10');
  assert.ok(seen.includes('GET /warp-chain'));

  // Tor race + stream-isolated circuit through the bridge.
  const race = await pool.raceTorCircuits({ count: 4, timeoutMs: 5000 });
  assert.equal(race.ok, 4);
  assert.equal(race.requested, 4);
  snap = await pool.getSnapshot();
  assert.equal(snap.tor.circuits.length, 4);
  assert.equal(snap.tor.available, true);

  await pool.selectEgress('tor');
  const viaTor = await connectViaBridge(bridgePort, '127.0.0.1', targetPort, '/tor-circuit');
  assert.equal(viaTor.ip, '203.0.113.10');
  assert.ok(seen.includes('GET /tor-circuit'));

  // Auto-switch: kill the active SOCKS4 proxy, bridge response fails, active moves.
  const socks4Entry = snap.entries.find((e) => e.protocol === 'socks4');
  await pool.selectEgress(socks4Entry.id);
  for (const socket of socks4Sockets) socket.destroy();
  await closeServer(socks4Server);

  const failed1 = await httpViaBridge(bridgePort, `http://127.0.0.1:${targetPort}/dead-1`, `127.0.0.1:${targetPort}`);
  assert.equal(failed1.status, 502);
  snap = await pool.getSnapshot();
  assert.notEqual(snap.activeId, socks4Entry.id);
  let dead = snap.entries.find((e) => e.id === socks4Entry.id);
  assert.equal(dead.failCount, 1);
  assert.ok(dead.error);
  assert.equal(dead.status, 'ok');

  await pool.selectEgress(socks4Entry.id);
  const failed2 = await httpViaBridge(bridgePort, `http://127.0.0.1:${targetPort}/dead-2`, `127.0.0.1:${targetPort}`);
  assert.equal(failed2.status, 502);
  snap = await pool.getSnapshot();
  dead = snap.entries.find((e) => e.id === socks4Entry.id);
  assert.equal(dead.status, 'dead');
  assert.equal(dead.failCount, 2);
  assert.notEqual(snap.activeId, socks4Entry.id);

  // Rotation moves to another usable entry.
  const before = snap.activeId;
  const rotated = await pool.rotateEgress('manual');
  assert.notEqual(rotated.activeId, before);
  assert.ok(rotated.entries.some((e) => e.id === rotated.activeId && e.status === 'ok'));

  // Auto-harvest from the stubbed free list: one auth-required candidate fails,
  // one transparent candidate is ignored, two working candidates are added.
  const harvested = await pool.harvestNow('manual', { limit: 5, maxCandidates: 10 });
  assert.equal(harvested.tested, 3);
  assert.equal(harvested.verified, 2);
  assert.equal(harvested.added, 2);
  snap = await pool.getSnapshot();
  let freeEntries = snap.entries.filter((e) => e.origin === 'free');
  assert.equal(freeEntries.length, 2);
  assert.ok(freeEntries.every((e) => e.status === 'ok' && e.exitIp === '203.0.113.10'));

  // Loop-mode cycle: verify 2 fresh live proxies, replace the auto-free pool
  // and switch to a different endpoint than the one that was active.
  const previousFree = freeEntries[0];
  await pool.selectEgress(previousFree.id);
  const cycle = await pool.cycleProxies({ count: 2 });
  assert.equal(cycle.ok, true, cycle.error || 'cycle failed');
  assert.equal(cycle.verified, 2);
  assert.equal(cycle.replaced, 2);
  snap = await pool.getSnapshot();
  freeEntries = snap.entries.filter((e) => e.origin === 'free');
  assert.equal(freeEntries.length, 2);
  assert.ok(freeEntries.every((e) => e.status === 'ok' && e.exitIp === '203.0.113.10'));
  assert.ok(!freeEntries.some((e) => e.id === previousFree.id), 'old auto-free entries are replaced');
  const cycleActive = snap.entries.find((e) => e.id === snap.activeId);
  assert.ok(cycleActive, 'cycle selects an active entry');
  assert.ok(
    `${cycleActive.host}:${cycleActive.port}` !== `${previousFree.host}:${previousFree.port}`,
    'cycle switches away from the previous endpoint',
  );

  // Cycle must not touch custom entries.
  assert.equal(snap.entries.filter((e) => e.origin === 'custom').length, 3);

  // ── 4. Per-screen proxies + client signaling ─────────────────────────────
  snap = await pool.getSnapshot();
  assert.equal(snap.screens.list.length, 60);
  assert.equal(snap.screens.assigned, 0);
  const sharedBefore = snap.activeId;

  // Attach screen 1 (index 0): starts its own bridge, assigns a proxy, seeds
  // the video key without rotating.
  const a0 = await pool.attachScreen(0, { videoKey: 'yt:aaa' });
  assert.equal(a0.screen, 1);
  assert.equal(a0.index, 0);
  assert.equal(a0.bridge.running, true, a0.bridge.error || 'screen bridge did not start');
  assert.equal(a0.bridge.port, screenBridgeBase);
  assert.equal(a0.rotated, false);
  assert.ok(a0.assignment.id && a0.assignment.id !== 'direct' && a0.assignment.id !== 'tor');
  const screen0Id = a0.assignment.id;

  // Re-attaching (page reload) must not rotate or reassign.
  const a0again = await pool.attachScreen(0, { videoKey: 'yt:aaa' });
  assert.equal(a0again.assignment.id, screen0Id);

  // Screen 2 gets its own entry and its own bridge port.
  const a1 = await pool.attachScreen(1, { videoKey: 'yt:bbb' });
  assert.equal(a1.bridge.running, true, a1.bridge.error || 'screen 2 bridge did not start');
  assert.equal(a1.bridge.port, screenBridgeBase + 1);
  assert.ok(a1.assignment.id);
  assert.notEqual(a1.assignment.id, screen0Id, 'screens must not share a proxy entry');

  snap = await pool.getSnapshot();
  assert.equal(snap.screens.assigned, 2);
  assert.equal(snap.screens.list[0].id, screen0Id);
  assert.equal(snap.screens.list[1].id, a1.assignment.id);
  assert.equal(snap.bridge.screenBridges[0].running, true);
  assert.equal(snap.bridge.screenBridges[1].running, true);

  // Traffic through each screen's own bridge reaches the target.
  const via0 = await connectViaBridge(a0.bridge.port, '127.0.0.1', targetPort, '/screen-0');
  assert.equal(via0.ip, '203.0.113.10');
  const via1 = await connectViaBridge(a1.bridge.port, '127.0.0.1', targetPort, '/screen-1');
  assert.equal(via1.ip, '203.0.113.10');
  assert.ok(seen.includes('GET /screen-0') && seen.includes('GET /screen-1'));

  // Same videoKey is a no-op (no rotation, no re-mount spam).
  let change = await pool.signalScreenVideoChange(0, { videoKey: 'yt:aaa' });
  assert.equal(change.rotated, false);
  assert.equal(change.reason, 'same-video');
  assert.equal(change.assignment.id, screen0Id);

  // A new video on screen 1 rotates only screen 1's proxy and leaves the
  // shared wall route and the other screen alone.
  change = await pool.signalScreenVideoChange(0, { videoKey: 'yt:new' });
  assert.equal(change.rotated, true, change.reason);
  assert.equal(change.changed, true);
  assert.notEqual(change.assignment.id, screen0Id);
  snap = await pool.getSnapshot();
  assert.equal(snap.activeId, sharedBefore, 'shared wall route must not move');
  assert.equal(snap.screens.list[1].id, a1.assignment.id, 'screen 2 must not rotate');
  assert.equal(snap.screens.list[0].signal.videoKey, 'yt:new');
  assert.equal(snap.screens.list[0].signal.lastReason, 'video-change');
  assert.ok(snap.screens.list[0].signal.lastRotateAt);
  assert.ok(snap.screenLog.some((entry) => entry.screen === 1 && entry.reason === 'video-change'));

  // Duplicate signal for the same new key is a no-op.
  const duplicate = await pool.signalScreenVideoChange(0, { videoKey: 'yt:new' });
  assert.equal(duplicate.rotated, false);
  assert.equal(duplicate.reason, 'same-video');
  assert.equal(duplicate.assignment.id, change.assignment.id);

  // Rapid flip right after a rotation hits the cooldown (reload loops can't
  // churn proxies / views).
  const rapid = await pool.signalScreenVideoChange(0, { videoKey: 'yt:aaa' });
  assert.equal(rapid.rotated, false);
  assert.equal(rapid.reason, 'cooldown');
  assert.equal(rapid.assignment.id, change.assignment.id);

  // Rotating a screen drops that screen's open tunnels (so the next request
  // opens a fresh connection through the new proxy) without touching others.
  const held0 = await openBridgeTunnel(a1.bridge.port, '127.0.0.1', targetPort);
  const heldClosed = new Promise((resolve) => held0.once('close', () => resolve(true)));
  const change1 = await pool.signalScreenVideoChange(1, { videoKey: 'yt:ccc' });
  assert.equal(change1.rotated, true, change1.reason);
  assert.notEqual(change1.assignment.id, a1.assignment.id);
  const cut = await Promise.race([
    heldClosed,
    new Promise((resolve) => setTimeout(() => resolve(false), 2000)),
  ]);
  assert.equal(cut, true, 'screen rotation must drop the old screen tunnels');

  // Selecting a screen route directly and switching it to direct works.
  snap = await pool.selectScreenEgress(0, 'direct');
  assert.equal(snap.screens.list[0].kind, 'direct');
  const directVia = await connectViaBridge(a0.bridge.port, '127.0.0.1', targetPort, '/screen-direct');
  assert.equal(directVia.ip, '203.0.113.10');
  assert.ok(seen.includes('GET /screen-direct'));
  // Moving off an explicit direct route is not allowed by rotation (it stays
  // pinned until selected again). Wait out the change cooldown first.
  await new Promise((resolve) => setTimeout(resolve, 300));
  const pinned = await pool.signalScreenVideoChange(0, { videoKey: 'yt:bbb' });
  assert.equal(pinned.rotated, false);
  assert.equal(pinned.reason, 'fixed-route');
  snap = await pool.getSnapshot();
  assert.equal(snap.screens.list[0].kind, 'direct');

  // A window reopened with a video the server has not seen yet keeps the old
  // key on attach (so the client's change signal rotates) instead of silently
  // skipping the rotation.
  const reopened = await pool.attachScreen(0, { videoKey: 'yt:changed-while-closed' });
  assert.equal(reopened.pendingChange, true);
  assert.equal(reopened.videoKey, 'yt:bbb');
  assert.equal(reopened.rotated, false);

  // Persistence: pool file holds entries + settings + per-screen state.
  await pool.flushPool();
  const saved = JSON.parse(await fs.readFile(poolFile, 'utf8'));
  assert.equal(saved.entries.length, snap.entries.length);
  assert.equal(saved.settings.warpForCustom, true);
  assert.equal(saved.settings.autoHarvest, true);
  assert.equal(saved.screens['1'], snap.screens.list[1].id);
  assert.equal(saved.screens['0'], 'direct');
  assert.equal(saved.screenSignals['0'].videoKey, 'yt:bbb');

  // Remove one entry.
  const removedId = freeEntries[0].id;
  assert.equal(await pool.removeEntry(removedId), true);
  assert.equal(await pool.removeEntry(removedId), false);
  snap = await pool.getSnapshot();
  assert.equal(snap.entries.length, 4);

  // ── 5. Nine screens, nine distinct proxies AND nine distinct exit IPs ────
  for (let i = 0; i < 9; i += 1) await pool.selectScreenEgress(i, null);
  const exitLines = [];
  for (let i = 0; i < 9; i += 1) {
    const exitAddress = `127.0.0.${11 + i}`;
    const proxy = i % 2 === 0
      ? createSocks5Server({ exitAddress })
      : createHttpProxyServer({ exitAddress });
    exitProxies.push(proxy);
    const port = await listen(proxy);
    exitLines.push(i % 2 === 0
      ? `socks5://127.0.0.1:${port}`
      : `http://127.0.0.1:${port}`);
  }
  const addedExits = await pool.addProxies(exitLines.join('\n'), { wait: true });
  assert.equal(addedExits.added.length, 9);
  assert.equal(addedExits.skipped.length, 0);

  const attached = [];
  for (let i = 0; i < 9; i += 1) {
    const a = await pool.attachScreen(i, { videoKey: `yt:multi-${i}` });
    assert.equal(a.bridge.running, true, a.bridge.error || `screen ${i + 1} bridge did not start`);
    assert.equal(a.bridge.port, screenBridgeBase + i);
    attached.push(a);
  }
  const ids = attached.map((a) => a.assignment.id);
  const exits = attached.map((a) => a.assignment.exitIp);
  assert.equal(ids.length, 9);
  assert.equal(new Set(ids).size, 9, `nine screens must use nine distinct proxies: ${ids.join(',')}`);
  assert.equal(new Set(exits).size, 9, `nine screens must exit from nine distinct IPs: ${exits.join(',')}`);
  for (let i = 0; i < 9; i += 1) {
    assert.ok(exits[i], `screen ${i + 1} has no exit IP`);
    const via = await connectViaBridge(attached[i].bridge.port, '127.0.0.1', targetPort, `/nine-${i}`);
    assert.equal(via.ip, exits[i], `screen ${i + 1} traffic must exit via its assigned proxy`);
  }

  // The combined pool holds 10 working exit IPs (the old shared exit plus the
  // nine new ones); all nine screens stick to distinct assignments.
  const snapAfterNine = await pool.getSnapshot();
  assert.equal(snapAfterNine.screens.assigned, 9);
  assert.equal(new Set(snapAfterNine.entries.filter((e) => e.status === 'ok').map((e) => e.exitIp)).size, 10);

  console.log('proxy pool tests passed: 3 custom entries, WARP chain, 4 Tor circuits, auto-switch, harvest, per-screen bridges + rotation guard, 9 screens -> 9 distinct proxies/exits, persistence');
} finally {
  if (bridgeStarted) await poolStop();
  globalThis.fetch = realFetch;
  for (const socket of sockets) socket.destroy();
  await Promise.all([
    closeServer(target),
    closeServer(authSocks),
    closeServer(noAuthSocks),
    closeServer(torSocks),
    closeServer(httpProxy),
    closeServer(socks4Server).catch(() => {}),
    ...exitProxies.map((server) => closeServer(server)),
  ]);
  await fs.rm(poolFile, { force: true });
}

async function poolStop() {
  const pool = await import('../server/proxy-pool.js');
  await pool.stopBridge();
  await pool.flushPool();
}
