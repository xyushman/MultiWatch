#!/usr/bin/env node
// Build the launch URL for Multiwatch 24/7 loop mode (single YouTube video).
//
// Usage:
//   node deploy/loop-url.mjs <youtube-url-or-id> [--proxies 15] [--retry 15] [--origin http://127.0.0.1:8787]
//
// Accepted inputs: watch?v=ID, youtu.be/ID, /shorts/ID, /live/ID, /embed/ID,
// /v/ID, a bare video ID, or a stored `yt:ID` token.
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ID_RE = /^[A-Za-z0-9_-]{6,20}$/;

function isHost(host, domain) {
  return host === domain || host.endsWith(`.${domain}`);
}

export function extractYouTubeId(input) {
  const raw = String(input || '').trim();
  if (!raw) return null;
  if (raw.startsWith('yt:')) {
    const token = raw.slice(3);
    return ID_RE.test(token) ? token : null;
  }
  if (ID_RE.test(raw)) return raw;

  let url;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  const host = url.hostname.toLowerCase();
  if (!isHost(host, 'youtube.com') && !isHost(host, 'youtube-nocookie.com') && host !== 'youtu.be') {
    return null;
  }

  if (host === 'youtu.be') {
    const id = url.pathname.split('/').filter(Boolean)[0];
    return ID_RE.test(id || '') ? id : null;
  }

  const v = url.searchParams.get('v');
  if (v && ID_RE.test(v)) return v;

  const match = url.pathname.match(/^\/(?:embed|shorts|live|v)\/([^/?#]+)/);
  if (match && ID_RE.test(match[1])) return match[1];
  return null;
}

function clampInt(value, min, max, fallback) {
  const n = Math.round(Number(value));
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

export function buildLoopUrl(video, options = {}) {
  const id = extractYouTubeId(video);
  if (!id) {
    throw new Error('Expected a YouTube URL or video ID (loop mode only supports a single YouTube video).');
  }
  const proxies = clampInt(options.proxies, 1, 25, 15);
  const retry = clampInt(options.retry, 5, 600, 15);
  const origin = String(options.origin || 'http://127.0.0.1:8787').replace(/\/+$/, '');
  const query = [
    `v=yt:${id}`,
    'screens=1',
    'mirror=0',
    'loop=1',
    `loopProxies=${proxies}`,
    `loopRetry=${retry}`,
  ].join('&');
  return `${origin}/?${query}`;
}

function usage() {
  console.log('Usage: node deploy/loop-url.mjs <youtube-url-or-id> [--proxies 1-25] [--retry 5-600] [--origin http://127.0.0.1:8787]');
}

function main(argv) {
  let video = '';
  const options = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') {
      usage();
      return 0;
    }
    if (arg === '--proxies' || arg === '--retry' || arg === '--origin') {
      const value = argv[i + 1];
      if (value === undefined) {
        console.error(`Missing value for ${arg}`);
        return 2;
      }
      i += 1;
      if (arg === '--proxies') options.proxies = value;
      else if (arg === '--retry') options.retry = value;
      else options.origin = value;
      continue;
    }
    if (arg.startsWith('--proxies=')) { options.proxies = arg.slice(10); continue; }
    if (arg.startsWith('--retry=')) { options.retry = arg.slice(8); continue; }
    if (arg.startsWith('--origin=')) { options.origin = arg.slice(9); continue; }
    if (arg.startsWith('-')) {
      console.error(`Unknown option: ${arg}`);
      return 2;
    }
    if (!video) video = arg;
    else {
      console.error(`Unexpected argument: ${arg}`);
      return 2;
    }
  }
  if (!video) {
    usage();
    return 2;
  }
  try {
    console.log(buildLoopUrl(video, options));
    return 0;
  } catch (err) {
    console.error(err.message);
    return 1;
  }
}

const invokedDirectly = process.argv[1]
  && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (invokedDirectly) {
  process.exitCode = main(process.argv.slice(2));
}
