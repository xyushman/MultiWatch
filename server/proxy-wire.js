// Low-level proxy protocol client for the Multiwatch proxy pool.
//
// Supports HTTP CONNECT proxies (plain or TLS-to-proxy), SOCKS5 (no-auth and
// RFC 1929 username/password), SOCKS4/4a, and ordered multi-hop chains such as
// Cloudflare WARP (:40000) -> custom proxy -> target. Also provides the HTTPS
// exit-IP probe used to verify entries and Tor circuits.
//
// No third-party dependencies: raw `net` / `tls` plus the built-in HTTP client.

import net from 'node:net';
import tls from 'node:tls';

const SCHEMES = new Map([
  ['http', 'http'],
  ['https', 'https'],
  ['socks', 'socks5'],
  ['socks5', 'socks5'],
  ['socks5h', 'socks5'],
  ['socks4', 'socks4'],
  ['socks4a', 'socks4'],
]);

const SOCKS5_REPLY = {
  0x01: 'general failure',
  0x02: 'connection not allowed',
  0x03: 'network unreachable',
  0x04: 'host unreachable',
  0x05: 'connection refused',
  0x06: 'TTL expired',
  0x07: 'command not supported',
  0x08: 'address type not supported',
};

function safeDecode(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function validPort(raw) {
  const text = String(raw ?? '').trim();
  if (!/^\d{1,5}$/.test(text)) return null;
  const port = Number(text);
  return port >= 1 && port <= 65535 ? port : null;
}

function normalizeScheme(raw) {
  return SCHEMES.get(String(raw || '').toLowerCase()) || null;
}

/**
 * Parses one proxy token.
 *
 * Accepted forms:
 *   scheme://[user:pass@]host:port   (http, https, socks5, socks5h, socks, socks4, socks4a)
 *   host:port                        (uses defaultScheme, default http)
 *   host:port:user:pass              (uses defaultScheme, default http)
 *   user:pass@host:port              (uses defaultScheme, default http)
 */
export function parseProxyLine(raw, { defaultScheme = 'http' } = {}) {
  if (typeof raw !== 'string') return { ok: false, reason: 'not text' };

  let value = raw.trim();
  if (!value) return { ok: false, reason: 'empty' };
  if (value.startsWith('#')) return { ok: false, reason: 'comment' };
  value = value.replace(/\s+#.*$/, '').trim();
  if (!value) return { ok: false, reason: 'comment' };
  if (/\s/.test(value)) return { ok: false, reason: 'unexpected whitespace' };

  const fallbackProtocol = normalizeScheme(defaultScheme) || 'http';

  // host:port:user:pass
  {
    const m = /^([^\s:/@]+):(\d{1,5}):([^\s:]+):([^\s]+)$/.exec(value);
    if (m) {
      const port = validPort(m[2]);
      if (!port) return { ok: false, reason: 'invalid port' };
      return {
        ok: true,
        proxy: {
          protocol: fallbackProtocol,
          host: m[1],
          port,
          username: safeDecode(m[3]),
          password: safeDecode(m[4]),
        },
      };
    }
  }

  let protocol = null;
  let rest = value;
  const schemeMatch = /^([a-z][a-z0-9+.-]*):\/\/(.+)$/i.exec(value);
  if (schemeMatch) {
    protocol = normalizeScheme(schemeMatch[1]);
    if (!protocol) return { ok: false, reason: `unsupported scheme "${schemeMatch[1]}"` };
    rest = schemeMatch[2];
  }

  let username = null;
  let password = null;
  const at = rest.lastIndexOf('@');
  if (at !== -1) {
    const cred = rest.slice(0, at);
    rest = rest.slice(at + 1);
    if (!cred) return { ok: false, reason: 'empty credentials' };
    const colon = cred.indexOf(':');
    const user = colon === -1 ? cred : cred.slice(0, colon);
    const pass = colon === -1 ? '' : cred.slice(colon + 1);
    if (!user) return { ok: false, reason: 'empty username' };
    username = safeDecode(user);
    password = safeDecode(pass);
  }

  if (!rest || /[/?#]/.test(rest)) return { ok: false, reason: 'expected host:port' };

  let host;
  let portText;
  if (rest.startsWith('[')) {
    const close = rest.indexOf(']');
    if (close === -1) return { ok: false, reason: 'malformed IPv6 host' };
    host = rest.slice(1, close);
    const tail = rest.slice(close + 1);
    if (!tail.startsWith(':')) return { ok: false, reason: 'missing port' };
    portText = tail.slice(1);
  } else {
    const colon = rest.lastIndexOf(':');
    if (colon === -1) return { ok: false, reason: 'missing port' };
    host = rest.slice(0, colon);
    portText = rest.slice(colon + 1);
  }

  host = host.trim();
  if (!host || /\s/.test(host)) return { ok: false, reason: 'bad host' };
  const port = validPort(portText);
  if (!port) return { ok: false, reason: 'invalid port' };

  return {
    ok: true,
    proxy: {
      protocol: protocol || fallbackProtocol,
      host,
      port,
      username,
      password,
    },
  };
}

/**
 * Parses a pasted block: one or more proxies per line, separated by newlines,
 * commas, semicolons or whitespace. `#` comments are ignored.
 */
export function parseProxyText(text, opts = {}) {
  const proxies = [];
  const skipped = [];
  const lines = String(text ?? '').split(/\r?\n/);

  for (const rawLine of lines) {
    let line = rawLine.trim();
    if (!line) continue;
    if (line.startsWith('#')) continue;
    line = line.replace(/\s+#.*$/, '').trim();
    if (!line) continue;

    for (const token of line.split(/[\s,;]+/).filter(Boolean)) {
      const parsed = parseProxyLine(token, opts);
      if (parsed.ok) proxies.push(parsed.proxy);
      else skipped.push({ value: token, reason: parsed.reason });
    }
  }

  return { proxies, skipped };
}

export function proxyKey(proxy) {
  const user = proxy.username ?? '';
  const auth = proxy.username !== null && proxy.username !== undefined ? `${user}:${proxy.password ?? ''}@` : '';
  return `${proxy.protocol}://${auth}${proxy.host}:${proxy.port}`;
}

// ── Buffered reader over a paused socket ────────────────────────────────────

class Reader {
  constructor(socket) {
    this.socket = socket;
    this.buf = Buffer.alloc(0);
    this.error = null;
    this.ended = false;
    this.notify = null;
    this.onError = (err) => {
      this.error = err;
      this.#wake();
    };
    this.onClose = () => {
      this.ended = true;
      this.#wake();
    };
    this.onReadable = () => this.#wake();
    socket.on('error', this.onError);
    socket.on('close', this.onClose);
    socket.on('readable', this.onReadable);
  }

  #wake() {
    const fn = this.notify;
    this.notify = null;
    fn?.();
  }

  #drain() {
    let chunk;
    while ((chunk = this.socket.read()) !== null) {
      this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
    }
  }

  async #need(timeoutMs) {
    if (this.error) throw this.error;
    this.#drain();
    if (this.buf.length || this.ended || this.socket.readableEnded) return;
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.notify = null;
        reject(new Error('proxy handshake timed out'));
      }, Math.max(1, timeoutMs));
      this.notify = () => {
        clearTimeout(timer);
        resolve();
      };
    });
    if (this.error) throw this.error;
    this.#drain();
  }

  async readExactly(n, timeoutMs) {
    while (this.buf.length < n) {
      if (this.ended || this.socket.readableEnded) {
        throw new Error('proxy closed the connection during handshake');
      }
      await this.#need(timeoutMs());
    }
    const out = Buffer.from(this.buf.subarray(0, n));
    this.buf = this.buf.subarray(n);
    return out;
  }

  async readUntil(marker, maxBytes, timeoutMs) {
    const token = Buffer.isBuffer(marker) ? marker : Buffer.from(marker, 'latin1');
    while (true) {
      const index = this.buf.indexOf(token);
      if (index !== -1) {
        const out = Buffer.from(this.buf.subarray(0, index));
        this.buf = this.buf.subarray(index + token.length);
        return out;
      }
      if (this.buf.length > maxBytes) throw new Error('proxy response header too large');
      if (this.ended || this.socket.readableEnded) {
        throw new Error('proxy closed the connection during handshake');
      }
      await this.#need(timeoutMs());
    }
  }

  detach() {
    this.socket.off('error', this.onError);
    this.socket.off('close', this.onClose);
    this.socket.off('readable', this.onReadable);
    this.#drain();
    if (this.buf.length) this.socket.unshift(this.buf);
    this.buf = Buffer.alloc(0);
  }
}

// ── Socket helpers ──────────────────────────────────────────────────────────

function writeAll(socket, buffer) {
  return new Promise((resolve, reject) => {
    if (socket.destroyed) {
      reject(new Error('socket closed'));
      return;
    }
    socket.write(buffer, (err) => (err ? reject(err) : resolve()));
  });
}

function tcpConnect(host, port, timeoutMs) {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host, port });
    socket.setNoDelay?.(true);
    let settled = false;
    const fail = (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      reject(err);
    };
    const timer = setTimeout(() => fail(new Error(`connect ${host}:${port} timed out`)), Math.max(1, timeoutMs));
    socket.once('error', fail);
    socket.once('connect', () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.removeListener('error', fail);
      socket.on('error', () => {});
      resolve(socket);
    });
  });
}

function tlsUpgrade(socket, servername, timeoutMs, { rejectUnauthorized = false } = {}) {
  return new Promise((resolve, reject) => {
    const options = { socket, rejectUnauthorized, ALPNProtocols: ['http/1.1'] };
    if (servername && !net.isIP(servername)) options.servername = servername;
    const tlsSocket = tls.connect(options);
    let settled = false;
    const fail = (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      tlsSocket.destroy();
      reject(err);
    };
    const timer = setTimeout(() => fail(new Error('TLS handshake timed out')), Math.max(1, timeoutMs));
    tlsSocket.once('error', fail);
    tlsSocket.once('secureConnect', () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      tlsSocket.removeListener('error', fail);
      tlsSocket.on('error', () => {});
      resolve(tlsSocket);
    });
  });
}

// ── Proxy handshakes ────────────────────────────────────────────────────────

function formatHostPort(host, port) {
  const h = net.isIPv6(host) ? `[${host}]` : host;
  return `${h}:${port}`;
}

function ipv6ToBuffer(input) {
  let ip = String(input);
  if (ip.includes('.')) {
    const index = ip.lastIndexOf(':');
    const v4 = ip.slice(index + 1).split('.').map(Number);
    ip = `${ip.slice(0, index + 1)}${((v4[0] << 8) | v4[1]).toString(16)}:${((v4[2] << 8) | v4[3]).toString(16)}`;
  }
  const hasGap = ip.includes('::');
  const [left, right] = ip.split('::');
  const l = left ? left.split(':').filter((p) => p !== '') : [];
  const r = right ? right.split(':').filter((p) => p !== '') : [];
  const missing = 8 - (l.length + r.length);
  const parts = [...l, ...Array(hasGap ? Math.max(0, missing) : 0).fill('0'), ...r];
  while (parts.length < 8) parts.push('0');
  const buf = Buffer.alloc(16);
  for (let i = 0; i < 8; i++) {
    buf.writeUInt16BE(parseInt(parts[i] || '0', 16) || 0, i * 2);
  }
  return buf;
}

async function socks5Handshake(reader, target, hop, timeoutFor) {
  const socket = reader.socket;
  const hasAuth = hop.username !== null && hop.username !== undefined;
  const method = hasAuth ? 0x02 : 0x00;
  await writeAll(socket, Buffer.from([0x05, 0x01, method]));

  const greeting = await reader.readExactly(2, timeoutFor);
  if (greeting[0] !== 0x05) throw new Error('SOCKS5: not a SOCKS5 proxy');
  if (greeting[1] === 0xff) throw new Error('SOCKS5: proxy rejected the authentication method');
  if (greeting[1] !== method) throw new Error(`SOCKS5: unexpected auth method ${greeting[1]}`);

  if (method === 0x02) {
    const user = Buffer.from(String(hop.username), 'utf8');
    const pass = Buffer.from(String(hop.password ?? ''), 'utf8');
    if (user.length > 255 || pass.length > 255) throw new Error('SOCKS5: credentials too long');
    const packet = Buffer.concat([
      Buffer.from([0x01, user.length]),
      user,
      Buffer.from([pass.length]),
      pass,
    ]);
    await writeAll(socket, packet);
    const authReply = await reader.readExactly(2, timeoutFor);
    if (authReply[0] !== 0x01 || authReply[1] !== 0x00) throw new Error('SOCKS5: authentication failed');
  }

  const host = String(target.host);
  const port = Number(target.port);
  let addr;
  const ipType = net.isIP(host);
  if (ipType === 4) {
    addr = Buffer.from([0x01, ...host.split('.').map(Number)]);
  } else if (ipType === 6) {
    addr = Buffer.concat([Buffer.from([0x04]), ipv6ToBuffer(host)]);
  } else {
    const name = Buffer.from(host, 'utf8');
    if (name.length > 255) throw new Error('SOCKS5: hostname too long');
    addr = Buffer.concat([Buffer.from([0x03, name.length]), name]);
  }
  const portBuf = Buffer.alloc(2);
  portBuf.writeUInt16BE(port, 0);
  await writeAll(socket, Buffer.concat([Buffer.from([0x05, 0x01, 0x00]), addr, portBuf]));

  const head = await reader.readExactly(4, timeoutFor);
  if (head[0] !== 0x05) throw new Error('SOCKS5: malformed reply');
  if (head[1] !== 0x00) {
    throw new Error(`SOCKS5: ${SOCKS5_REPLY[head[1]] || `reply code ${head[1]}`}`);
  }
  let addrLen;
  if (head[3] === 0x01) addrLen = 4;
  else if (head[3] === 0x04) addrLen = 16;
  else if (head[3] === 0x03) {
    const len = await reader.readExactly(1, timeoutFor);
    addrLen = len[0];
  } else {
    throw new Error('SOCKS5: malformed reply address');
  }
  await reader.readExactly(addrLen + 2, timeoutFor);
}

async function socks4Handshake(reader, target, hop, timeoutFor) {
  const socket = reader.socket;
  const portBuf = Buffer.alloc(2);
  portBuf.writeUInt16BE(Number(target.port), 0);
  const userId = Buffer.from(String(hop.username ?? ''), 'utf8');

  let packet;
  if (net.isIPv4(target.host)) {
    packet = Buffer.concat([
      Buffer.from([0x04, 0x01]),
      portBuf,
      Buffer.from(target.host.split('.').map(Number)),
      userId,
      Buffer.from([0x00]),
    ]);
  } else {
    packet = Buffer.concat([
      Buffer.from([0x04, 0x01]),
      portBuf,
      Buffer.from([0x00, 0x00, 0x00, 0x01]),
      userId,
      Buffer.from([0x00]),
      Buffer.from(String(target.host), 'utf8'),
      Buffer.from([0x00]),
    ]);
  }
  await writeAll(socket, packet);

  const reply = await reader.readExactly(8, timeoutFor);
  if (reply[0] !== 0x00 && reply[0] !== 0x04) throw new Error('SOCKS4: not a SOCKS4 proxy');
  if (reply[1] !== 0x5a) throw new Error(`SOCKS4: request rejected (${reply[1]})`);
}

async function httpConnectHandshake(reader, target, hop, timeoutFor) {
  const socket = reader.socket;
  const hostPort = formatHostPort(target.host, target.port);
  const lines = [
    `CONNECT ${hostPort} HTTP/1.1`,
    `Host: ${hostPort}`,
    'Proxy-Connection: keep-alive',
  ];
  if (hop.username !== null && hop.username !== undefined) {
    const token = Buffer.from(`${hop.username}:${hop.password ?? ''}`, 'utf8').toString('base64');
    lines.push(`Proxy-Authorization: Basic ${token}`);
  }
  lines.push('', '');
  await writeAll(socket, Buffer.from(lines.join('\r\n'), 'latin1'));

  const head = await reader.readUntil('\r\n\r\n', 16 * 1024, timeoutFor);
  const statusLine = head.toString('latin1').split('\r\n')[0] || '';
  const match = /^HTTP\/\d(?:\.\d)?\s+(\d{3})/.exec(statusLine);
  if (!match) throw new Error('HTTP proxy: malformed CONNECT reply');
  const code = Number(match[1]);
  if (code === 407) throw new Error('HTTP proxy: authentication required (407)');
  if (code < 200 || code > 299) throw new Error(`HTTP proxy: CONNECT failed (${code})`);
}

/**
 * Opens a socket to `targetHost:targetPort` through an ordered chain of hops.
 * Each hop is { protocol, host, port, username?, password? }; `protocol` is
 * one of http, https, socks5, socks4. The first hop is dialed directly; every
 * later hop is reached through the previous hop's tunnel.
 *
 * Resolves with a paused socket ready for piping; caller owns and must destroy it.
 */
export async function openChain(hops, targetHost, targetPort, { timeoutMs = 8000 } = {}) {
  if (!Array.isArray(hops) || hops.length === 0) throw new Error('no proxy hops');
  const deadline = Date.now() + Math.max(1, timeoutMs);
  const left = () => Math.max(1, deadline - Date.now());

  let socket = null;
  let reader = null;
  try {
    for (let i = 0; i < hops.length; i++) {
      const hop = hops[i];
      if (i === 0) {
        socket = await tcpConnect(hop.host, hop.port, left());
      }
      if (hop.protocol === 'https') {
        socket = await tlsUpgrade(socket, hop.host, left());
      }
      const next = i + 1 < hops.length
        ? { host: hops[i + 1].host, port: hops[i + 1].port }
        : { host: targetHost, port: targetPort };
      reader = new Reader(socket);
      if (hop.protocol === 'socks5') await socks5Handshake(reader, next, hop, left);
      else if (hop.protocol === 'socks4') await socks4Handshake(reader, next, hop, left);
      else if (hop.protocol === 'http' || hop.protocol === 'https') {
        await httpConnectHandshake(reader, next, hop, left);
      } else {
        throw new Error(`unsupported proxy protocol: ${hop.protocol}`);
      }
      reader.detach();
      reader = null;
    }
    return socket;
  } catch (err) {
    try {
      reader?.detach?.();
    } catch { /* socket already dead */ }
    try {
      socket?.destroy();
    } catch { /* already closed */ }
    throw err;
  }
}

// ── Probe ───────────────────────────────────────────────────────────────────

function probeTarget() {
  return {
    host: process.env.MULTIWATCH_PROBE_HOST || 'checkip.amazonaws.com',
    path: process.env.MULTIWATCH_PROBE_PATH || '/',
    httpsPort: Number(process.env.MULTIWATCH_PROBE_HTTPS_PORT || 443),
    httpPort: Number(process.env.MULTIWATCH_PROBE_HTTP_PORT || 80),
    allowHttps: process.env.MULTIWATCH_PROBE_HTTPS !== '0',
  };
}

function extractIp(body) {
  const text = String(body ?? '').trim();
  if (!text) return null;
  try {
    const data = JSON.parse(text);
    if (data && typeof data === 'object') {
      const raw = data.ip || data.query || data.origin || data.address;
      if (raw) {
        const first = String(raw).split(',')[0].trim().replace(/^::ffff:/i, '');
        if (net.isIP(first)) return first;
      }
    }
  } catch { /* plain text response */ }
  if (net.isIP(text)) return text;
  const match = text.match(/\b(?:\d{1,3}\.){3}\d{1,3}\b/);
  return match ? match[0] : null;
}

function httpGetOverSocket(socket, { host, port, path, timeoutMs }) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let buffer = Buffer.alloc(0);
    const chunks = [];

    const cleanup = () => {
      clearTimeout(timer);
      socket.off('data', onData);
      socket.off('end', onEnd);
      socket.off('close', onEnd);
      socket.off('error', onError);
    };
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      cleanup();
      fn(value);
    };
    const onError = (err) => finish(reject, err);
    const onData = (chunk) => {
      buffer = buffer.length ? Buffer.concat([buffer, chunk]) : chunk;
      if (buffer.length > 64 * 1024) {
        finish(reject, new Error('probe response too large'));
        return;
      }
      chunks.push(chunk);
    };
    const onEnd = () => {
      if (settled) return;
      const raw = Buffer.concat(chunks);
      if (!raw.length) {
        finish(reject, new Error('proxy closed the probe connection without a response'));
        return;
      }
      const index = raw.indexOf('\r\n\r\n');
      if (index === -1) {
        finish(reject, new Error('probe response was malformed'));
        return;
      }
      const head = raw.subarray(0, index).toString('latin1');
      const match = /^HTTP\/\d(?:\.\d)?\s+(\d{3})/.exec(head.split('\r\n')[0] || '');
      if (!match) {
        finish(reject, new Error('probe response status line was malformed'));
        return;
      }
      let body = raw.subarray(index + 4);
      const lengthMatch = /^content-length:\s*(\d+)\s*$/im.exec(head);
      if (lengthMatch) body = body.subarray(0, Number(lengthMatch[1]));
      let text = body.toString('utf8');
      if (/^transfer-encoding:\s*chunked/im.test(head)) text = decodeChunked(text);
      finish(resolve, { statusCode: Number(match[1]), body: text });
    };

    const timer = setTimeout(() => {
      finish(reject, new Error('probe request timed out'));
    }, Math.max(1, timeoutMs));

    const hostHeader = port === 80 || port === 443 ? host : `${host}:${port}`;
    const request = [
      `GET ${path || '/'} HTTP/1.1`,
      `Host: ${hostHeader}`,
      'Connection: close',
      'Accept: application/json, text/plain, */*',
      'User-Agent: MultiwatchProxyPool/1.0',
      '',
      '',
    ].join('\r\n');

    socket.on('data', onData);
    socket.on('end', onEnd);
    socket.on('close', onEnd);
    socket.on('error', onError);
    try {
      socket.write(request, 'latin1');
      socket.resume?.();
    } catch (err) {
      finish(reject, err);
    }
  });
}

function decodeChunked(text) {
  let out = '';
  let index = 0;
  while (index < text.length) {
    const lineEnd = text.indexOf('\r\n', index);
    if (lineEnd === -1) break;
    const size = parseInt(text.slice(index, lineEnd).split(';')[0].trim(), 16);
    if (!Number.isFinite(size) || size <= 0) break;
    const start = lineEnd + 2;
    out += text.slice(start, start + size);
    index = start + size + 2;
  }
  return out;
}

/**
 * Opens a fresh chain to `host:443` and completes a real, certificate-validated
 * TLS handshake for `host`. Free proxies often inject their own certificate to
 * rewrite HTTPS (Google/YouTube especially); such a proxy passes a plain
 * exit-IP probe but makes browsers fail every HTTPS request with
 * ERR_CERT_AUTHORITY_INVALID. Rejecting it here keeps those proxies out of the
 * pool before they are assigned to a bridge.
 */
async function verifyOriginTls(hops, host, timeoutMs, port = 443) {
  let socket = null;
  let tlsSocket = null;
  try {
    socket = await openChain(hops, host, port, { timeoutMs });
    tlsSocket = await new Promise((resolve, reject) => {
      const options = { socket, rejectUnauthorized: true, ALPNProtocols: ['http/1.1'] };
      if (host && !net.isIP(host)) options.servername = host;
      const secure = tls.connect(options);
      let settled = false;
      const finish = (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (err) {
          secure.destroy();
          reject(err);
        } else {
          resolve(secure);
        }
      };
      const timer = setTimeout(() => finish(new Error(`TLS check timed out`)), Math.max(1, timeoutMs));
      secure.once('secureConnect', () => finish(null));
      secure.once('error', finish);
    });
  } catch (err) {
    const message = String(err && err.message ? err.message : err);
    const wrapped = new Error(`TLS certificate rejected for ${host}: ${message}`);
    wrapped.code = 'EPROXY_TLS';
    throw wrapped;
  } finally {
    try {
      tlsSocket?.destroy();
    } catch { /* already closed */ }
    if (socket && socket !== tlsSocket) {
      try {
        socket.destroy();
      } catch { /* already closed */ }
    }
  }
}

/**
 * Requests the exit-IP echo service through the given hop chain.
 * Tries HTTPS first (CONNECT / SOCKS5 to :443), falls back to HTTP.
 * When `verifyTlsHost` is set, the HTTPS probe validates the certificate
 * chain for that host through the same proxy and rejects proxies that
 * intercept/rewrite TLS (`EPROXY_TLS`), instead of silently falling back.
 * Returns { exitIp, latencyMs } or throws.
 */
export async function probeThroughHops(hops, { timeoutMs = 9000, verifyTlsHost = null } = {}) {
  const target = probeTarget();
  const started = Date.now();
  const deadline = started + Math.max(1, timeoutMs);
  const attempts = [];
  if (target.allowHttps) attempts.push({ tls: true, port: target.httpsPort });
  attempts.push({ tls: false, port: target.httpPort });
  // Tests point the probe at a local HTTP mock; there is no real origin to
  // validate in that setup. Production probes always validate the real origin.
  const tlsCheckEnabled = Boolean(verifyTlsHost)
    && target.allowHttps
    && process.env.MULTIWATCH_PROBE_HTTPS !== '0'
    && !process.env.MULTIWATCH_PROBE_HTTPS_PORT;

  let lastError = null;
  let tlsChecked = false;
  for (const attempt of attempts) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    let socket = null;
    let reqSocket = null;
    try {
      socket = await openChain(hops, target.host, attempt.port, { timeoutMs: Math.min(remaining, timeoutMs) });
      reqSocket = socket;
      if (attempt.tls) {
        reqSocket = await tlsUpgrade(socket, target.host, Math.max(1, deadline - Date.now()), { rejectUnauthorized: true });
      }
      if (tlsCheckEnabled && !tlsChecked) {
        await verifyOriginTls(hops, verifyTlsHost, Math.max(1, deadline - Date.now()));
        tlsChecked = true;
      }
      const res = await httpGetOverSocket(reqSocket, {
        host: target.host,
        port: attempt.port,
        path: target.path,
        timeoutMs: Math.max(1, deadline - Date.now()),
      });
      if (res.statusCode < 200 || res.statusCode >= 300) {
        throw new Error(`probe HTTP ${res.statusCode}`);
      }
      const exitIp = extractIp(res.body);
      if (!exitIp) throw new Error('probe returned no IP address');
      return { exitIp, latencyMs: Date.now() - started };
    } catch (err) {
      if (err && err.code === 'EPROXY_TLS') {
        lastError = err;
        break;
      }
      lastError = err;
    } finally {
      try {
        reqSocket?.destroy();
      } catch { /* already closed */ }
      if (socket && socket !== reqSocket) {
        try {
          socket.destroy();
        } catch { /* already closed */ }
      }
    }
  }
  throw lastError || new Error('probe failed');
}

/**
 * Cheap SOCKS5 greeting check used to detect local Tor / Cloudflare WARP.
 * Returns true when `host:port` answers as a SOCKS5 server.
 */
export function socks5PortProbe(port, host = '127.0.0.1', timeoutMs = 700) {
  return new Promise((resolve) => {
    let settled = false;
    const socket = net.connect({ host, port });
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(ok);
    };
    const timer = setTimeout(() => finish(false), Math.max(1, timeoutMs));
    socket.on('error', () => finish(false));
    socket.on('connect', () => {
      try {
        socket.write(Buffer.from([0x05, 0x01, 0x00]));
      } catch {
        finish(false);
      }
    });
    socket.on('data', (chunk) => {
      finish(chunk.length >= 2 && chunk[0] === 0x05 && chunk[1] !== 0xff);
    });
    socket.on('close', () => finish(false));
  });
}
