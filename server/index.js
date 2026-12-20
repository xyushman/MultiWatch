// Standalone server: serves the built SPA, the /api/state sync endpoint and
// the local proxy pool API + bridge (/api/proxies).
//
// Used by:
//   * `npm run serve` on your own machine
//   * Railway (connect the repo, build `npm run build`, start `npm run serve`)
//   * scripts/start-multiwatch.ps1 -ProxyPool (spawns this server for the bridge)
//
// Vercel does not use this file; it uses api/state.js instead.
//
// The proxy pool API is localhost-only: it stores proxy credentials and
// forwards traffic, so it must never be exposed on a public host.

import { createServer } from 'node:http';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readState, writeState, backend } from './store.js';
import { handleProxyApi } from './proxy-api.js';
import { startBridge, stopBridge, flushPool } from './proxy-pool.js';

const PORT = Number(process.env.PORT || 8787);
// Bind loopback on single-host/VPS installs (HOST=127.0.0.1); default keeps
// PaaS deployments (Railway) reachable on the injected public interface.
const HOST = process.env.HOST || '0.0.0.0';
const here = path.dirname(fileURLToPath(import.meta.url));
const DIST = path.join(here, '..', 'dist');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
};

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

function readBody(req, limitBytes = 64 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limitBytes) {
        reject(new Error('request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw) return resolve(null);
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error('body is not valid JSON'));
      }
    });
    req.on('error', reject);
  });
}

async function serveStatic(req, res, pathname) {
  // Resolve inside DIST and refuse anything that escapes it.
  const safePath = pathname === '/' ? '/index.html' : pathname;
  const distRoot = path.resolve(DIST);
  const target = path.resolve(distRoot, `.${safePath}`);
  const relative = path.relative(distRoot, target);
  if (relative.startsWith('..') || path.isAbsolute(relative)) {
    return sendJson(res, 403, { error: 'forbidden' });
  }

  let filePath = target;
  try {
    const stat = await fs.stat(filePath);
    if (stat.isDirectory()) filePath = path.join(filePath, 'index.html');
  } catch {
    // Unknown path: fall back to the SPA entry point.
    filePath = path.join(DIST, 'index.html');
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

// The proxy pool stores credentials and opens tunnels, so only accept
// requests that both come from loopback and carry a loopback Host header
// (the Host check blocks DNS-rebinding pages from reaching 127.0.0.1).
function isLocalRequest(req) {
  const address = req.socket.remoteAddress || '';
  const fromLoopback = address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1';
  if (!fromLoopback) return false;
  const host = String(req.headers.host || '').toLowerCase();
  const hostname = host.replace(/:\d+$/, '').replace(/^\[|\]$/g, '');
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1';
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
  const { pathname } = url;

  try {
    if (pathname === '/api/proxies' || pathname.startsWith('/api/proxies/')) {
      if (!isLocalRequest(req)) {
        return sendJson(res, 403, { error: 'proxy pool is managed from localhost only' });
      }
      return await handleProxyApi(req, res, url, { sendJson, readBody });
    }

    if (pathname === '/api/state') {
      if (req.method === 'GET') {
        const state = await readState();
        return sendJson(res, 200, state ?? { empty: true });
      }
      if (req.method === 'PUT' || req.method === 'POST') {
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
      return sendJson(res, 200, { ok: true, backend });
    }

    if (req.method !== 'GET' && req.method !== 'HEAD') {
      return sendJson(res, 405, { error: 'method not allowed' });
    }

    return serveStatic(req, res, pathname);
  } catch (error) {
    return sendJson(res, 500, { error: String(error?.message || error) });
  }
});

server.listen(PORT, HOST, () => {
  console.log(`Multiwatch on http://${HOST === '127.0.0.1' || HOST === '::1' ? HOST : 'localhost'}:${PORT}  (state backend: ${backend})`);
  startBridge().then((info) => {
    if (info.running) {
      console.log(`Proxy bridge on ${info.url}  (POST /api/proxies/harvest to fill the pool)`);
    } else {
      console.log(`Proxy bridge not started: ${info.error || 'unknown error'}`);
    }
  }).catch((error) => {
    console.log(`Proxy bridge not started: ${error?.message || error}`);
  });
});

async function shutdown(signal) {
  process.exitCode = 0;
  try {
    await stopBridge();
  } catch { /* already closed */ }
  try {
    await flushPool();
  } catch { /* nothing to write */ }
  console.log(`Multiwatch stopped (${signal}).`);
  process.exit(0);
}
process.once('SIGINT', () => { shutdown('SIGINT'); });
process.once('SIGTERM', () => { shutdown('SIGTERM'); });
