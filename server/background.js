// Server-side background playback manager.
//
// The browser tabs are not the playback authority. When background playback is
// enabled, this manager runs one headless Chromium worker per screen inside the
// server/container. Each worker:
//   * uses its own profile directory and local proxy bridge port
//     (8900 + screen - 1), so every screen has a distinct proxy/exit;
//   * loads the app with `?bg=1&bgSession=...&screen=N&loop=1`, which lets the
//     normal page boot code gate the iframe behind that screen's proxy, play
//     the video, detect the real `ended` event and run that screen's proxy
//     cycle/replay loop;
//   * reports currentTime / playerState / loop phase to POST
//     /api/playback/report so any tab opened later can attach at the live
//     position instead of starting from zero.
//
// Closing every client tab/window never touches these workers. If a worker
// exits it is restarted with backoff and resumes from the last reported
// position so a crash or Machine restart does not reset playback.

import { spawn } from 'node:child_process';
import { existsSync, promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { extractYouTubeId } from '../deploy/loop-url.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const MAX_SCREENS = 60;
const MIN_RETRY_SECONDS = 5;
const MAX_RETRY_SECONDS = 600;
const MAX_PROXY_COUNT = 25;
const WORKER_PHASES = new Set([
  'idle', 'waiting', 'cycling', 'retrying', 'unsupported', 'attached', 'starting',
]);
const RESUME_ELAPSED_CAP_SECONDS = 60;
const SNAPSHOT_ELAPSED_CAP_SECONDS = 20;

function httpError(statusCode, message) {
  const err = new Error(message);
  err.statusCode = statusCode;
  return err;
}

function clampInt(value, min, max) {
  const n = Math.round(Number(value));
  if (!Number.isFinite(n)) return null;
  return Math.min(max, Math.max(min, n));
}

function requireInt(value, min, max, name) {
  const n = typeof value === 'number' ? value : Number(value);
  if (value === '' || value === null || value === undefined || !Number.isInteger(n) || n < min || n > max) {
    throw httpError(400, `${name} must be an integer ${min}..${max}`);
  }
  return n;
}

function defaultConfig() {
  return {
    enabled: false,
    video: null, // { type: 'youtube', sourceId, key: 'youtube:<id>' }
    screens: 1,
    proxyCount: 15,
    retrySeconds: 15,
  };
}

function normalizeVideoInput(input) {
  if (input === null || input === undefined || input === '') return null;
  let raw = '';
  if (typeof input === 'string') {
    raw = input.trim();
  } else if (typeof input === 'object' && !Array.isArray(input)) {
    if (input.type && input.type !== 'youtube') {
      throw httpError(400, 'Background playback supports YouTube videos only.');
    }
    const candidate = input.sourceId || input.videoId || input.key || input.url || input.id || '';
    raw = typeof candidate === 'string' ? candidate.trim() : '';
  } else {
    throw httpError(400, 'video must be a YouTube URL/ID or { type: "youtube", sourceId }.');
  }
  if (!raw) return null;
  if (raw.startsWith('youtube:')) raw = raw.slice('youtube:'.length);
  const id = extractYouTubeId(raw);
  if (!id) {
    throw httpError(400, 'video must be a YouTube URL/ID or { type: "youtube", sourceId }.');
  }
  return { type: 'youtube', sourceId: id, key: `youtube:${id}` };
}

function configFromFile(raw) {
  const cfg = defaultConfig();
  if (!raw || typeof raw !== 'object') return cfg;
  const source = raw.config && typeof raw.config === 'object' ? raw.config : raw;
  if (typeof source.enabled === 'boolean') cfg.enabled = source.enabled;
  try {
    cfg.video = normalizeVideoInput(source.video);
  } catch {
    cfg.video = null;
  }
  const screens = clampInt(source.screens, 1, MAX_SCREENS);
  if (screens !== null) cfg.screens = screens;
  const proxies = clampInt(source.proxyCount, 1, MAX_PROXY_COUNT);
  if (proxies !== null) cfg.proxyCount = proxies;
  const retry = clampInt(source.retrySeconds, MIN_RETRY_SECONDS, MAX_RETRY_SECONDS);
  if (retry !== null) cfg.retrySeconds = retry;
  if (!cfg.video) cfg.enabled = false;
  return cfg;
}

function parseWatchUrlVideo(value) {
  try {
    const url = new URL(String(value));
    const v = url.searchParams.get('v');
    if (!v) return null;
    return normalizeVideoInput(v);
  } catch {
    return null;
  }
}

function envNumber(env, names, min, max, fallback) {
  for (const name of names) {
    if (env[name] === undefined || env[name] === '') continue;
    const n = clampInt(env[name], min, max);
    if (n !== null) return n;
  }
  return fallback;
}

function executableCandidates(env, platform) {
  const list = [];
  const add = (p) => { if (p) list.push(p); };
  if (env.MULTIWATCH_CHROME) add(env.MULTIWATCH_CHROME);
  if (platform === 'win32') {
    const roots = [
      env['ProgramFiles'],
      env['ProgramFiles(x86)'],
      env.LOCALAPPDATA ? path.join(env.LOCALAPPDATA, 'Google') : null,
      env.LOCALAPPDATA ? path.join(env.LOCALAPPDATA, 'Chromium') : null,
      env.LOCALAPPDATA ? path.join(env.LOCALAPPDATA, 'Microsoft') : null,
    ].filter(Boolean);
    for (const root of roots) {
      add(path.join(root, 'Google', 'Chrome', 'Application', 'chrome.exe'));
      add(path.join(root, 'Chromium', 'Application', 'chrome.exe'));
      add(path.join(root, 'Microsoft', 'Edge', 'Application', 'msedge.exe'));
      add(path.join(root, 'Application', 'chrome.exe'));
    }
    add('C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe');
    add('C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe');
    add('C:\\Program Files\\Chromium\\Application\\chrome.exe');
  } else if (platform === 'darwin') {
    add('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome');
    add('/Applications/Chromium.app/Contents/MacOS/Chromium');
    add('/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge');
  } else {
    add('/usr/bin/chromium');
    add('/usr/bin/chromium-browser');
    add('/usr/bin/google-chrome');
    add('/usr/bin/google-chrome-stable');
    add('/usr/bin/microsoft-edge');
    add('/snap/bin/chromium');
  }
  return list;
}

function detectBrowser(env, platform, exists = existsSync) {
  // An explicit MULTIWATCH_CHROME is authoritative: if it is missing, fail
  // with a clear error instead of silently picking a different browser.
  if (env.MULTIWATCH_CHROME) {
    const explicit = env.MULTIWATCH_CHROME;
    try {
      if (exists(explicit)) {
        return { available: true, path: explicit, name: path.basename(explicit), error: null };
      }
    } catch { /* not present */ }
    return {
      available: false,
      path: null,
      name: null,
      error: `MULTIWATCH_CHROME not found: ${explicit}`,
    };
  }
  const candidates = executableCandidates(env, platform);
  for (const candidate of candidates) {
    try {
      if (exists(candidate)) {
        return { available: true, path: candidate, name: path.basename(candidate), error: null };
      }
    } catch { /* keep looking */ }
  }
  return {
    available: false,
    path: null,
    name: null,
    error: 'No Chromium/Chrome executable found on the server. Install Chromium or set MULTIWATCH_CHROME.',
  };
}

export function buildWorkerArgs({
  screenIndex,
  url,
  profileDir,
  port,
  bridgePort = 8900 + screenIndex,
  noSandbox = false,
  headless = true,
}) {
  const args = [
    `--user-data-dir=${profileDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-timer-throttling',
    '--disable-backgrounding-occluded-windows',
    '--disable-renderer-backgrounding',
    '--disable-background-media-suspend',
    '--disable-features=CalculateNativeWinOcclusion,WebContentsOcclusion,MemorySaverModeSavings,HighEfficiencyModeAvailable,AutomaticTabDiscarding,IntensiveWakeUpThrottling,UseEcoQoSForBackgroundProcess',
    '--autoplay-policy=no-user-gesture-required',
    '--mute-audio',
    '--window-size=1280,720',
    '--window-position=0,0',
    '--hide-scrollbars',
    '--password-store=basic',
    '--disable-dev-shm-usage',
    '--proxy-server=http://127.0.0.1:' + bridgePort,
    `--app=${url}`,
  ];
  if (headless) args.push('--headless=new');
  if (noSandbox) args.push('--no-sandbox');
  // Keep the reference so callers can inspect the chosen bridge when debugging.
  args.bridgePort = bridgePort;
  args.port = port;
  return args;
}

function sanitizePhase(value) {
  return typeof value === 'string' && WORKER_PHASES.has(value) ? value : 'waiting';
}

function finiteNumber(value, fallback = null) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function sanitizeResult(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const out = {
    ok: value.ok === true,
    at: finiteNumber(value.at, null),
  };
  const strFields = ['error', 'exitIp', 'exitPlace', 'activeTitle', 'previousExitIp'];
  for (const key of strFields) {
    if (typeof value[key] === 'string' && value[key]) out[key] = value[key].slice(0, 160);
  }
  const numFields = ['verified', 'tested', 'elapsedMs'];
  for (const key of numFields) {
    const n = finiteNumber(value[key], null);
    if (n !== null) out[key] = n;
  }
  return out;
}

function sanitizeReport(body) {
  const currentTime = Math.max(0, finiteNumber(body.currentTime, 0));
  const rawDuration = finiteNumber(body.duration, 0);
  const duration = rawDuration && rawDuration > 0 ? Math.min(rawDuration, 24 * 60 * 60) : 0;
  const rawState = finiteNumber(body.playerState, -1);
  const playerState = Number.isInteger(rawState) && rawState >= -1 && rawState <= 5 ? rawState : null;
  const currentTimeClamped = Math.min(
    currentTime,
    duration > 0 ? duration : 24 * 60 * 60,
  );
  return {
    currentTime: Math.round(currentTimeClamped * 1000) / 1000,
    duration: duration ? Math.round(duration * 1000) / 1000 : 0,
    playerState,
    phase: sanitizePhase(body.phase),
    detail: typeof body.detail === 'string' ? body.detail.slice(0, 300) : '',
    cycles: Math.max(0, Math.round(finiteNumber(body.cycles, 0))),
    lastResult: sanitizeResult(body.lastResult),
    error: typeof body.error === 'string' ? body.error.slice(0, 300) : null,
  };
}

function playbackPosition(playback, now, capSeconds) {
  if (!playback) return null;
  let position = finiteNumber(playback.currentTime, 0) || 0;
  const elapsed = Math.max(0, (now - (finiteNumber(playback.at, now) || now)) / 1000);
  const playing = playback.playerState === 1
    && playback.phase !== 'cycling'
    && playback.phase !== 'retrying';
  if (playing) position += Math.min(capSeconds, elapsed);
  if (playback.duration > 0) position = Math.min(position, playback.duration);
  return Math.round(position * 1000) / 1000;
}

function describeWorkerState(worker) {
  const pb = worker.playback;
  if (!pb) return worker.lastError ? 'error' : 'starting';
  if (pb.phase === 'cycling') return 'cycling';
  if (pb.phase === 'retrying') return 'retrying';
  if (pb.phase === 'unsupported') return 'unsupported';
  if (pb.playerState === 1) return 'playing';
  if (pb.playerState === 2) return 'paused';
  if (pb.playerState === 0) return 'ended';
  if (pb.playerState === 3) return 'buffering';
  return 'waiting';
}

/**
 * Create a background playback manager. Tests can inject `spawnProcess`,
 * `browserExists`, `platform`, `env`, temp paths and a short `respawnDelayMs`.
 */
export function createBackgroundManager(options = {}) {
  const env = options.env || process.env;
  const platform = options.platform || process.platform;
  const spawnProcess = options.spawnProcess
    || ((cmd, args, opts) => spawn(cmd, args, opts));
  const browserExists = options.browserExists || existsSync;
  const killProcess = options.killProcess || ((pid, signal) => process.kill(pid, signal));
  const configFile = options.configFile
    || env.MULTIWATCH_BACKGROUND_FILE
    || path.join(here, '..', 'data', 'background.json');
  const profileRoot = options.profileRoot
    || env.MULTIWATCH_BACKGROUND_PROFILE_DIR
    || path.join(env.MW_PROFILE_DIR || path.join(os.tmpdir(), 'multiwatch-kiosk'), 'background');
  const disabledByEnv = env.MULTIWATCH_BACKGROUND === '0' || env.MW_KIOSK === '0';
  const respawnBaseMs = options.respawnDelayMs ?? Math.max(250, finiteNumber(env.MULTIWATCH_BACKGROUND_RESPAWN_MS, 2000));
  const lockRetryMs = options.lockRetryMs ?? 250;
  const killGraceMs = options.killGraceMs ?? 3000;
  const bridgePortFor = options.bridgePortFor
    || ((index) => 8900 + index);
  const syncSharedState = options.syncSharedState || null;
  const prepareWorker = options.prepareWorker || null;
  // Optional hook from index.js: rotate one screen's proxy through the pool
  // when the server-side stall watchdog detects frozen playback.
  const cycleScreen = options.cycleScreen || null;
  const stallMs = options.stallMs != null
    ? Math.max(10, finiteNumber(options.stallMs, 90_000))
    : Math.max(5000, finiteNumber(env.MULTIWATCH_STALL_MS, 90_000));

  let port = finiteNumber(options.port, finiteNumber(env.PORT, 8787)) || 8787;
  let config = defaultConfig();
  let replayEpoch = 0;
  // Per-screen replay counters. A completed proxy cycle on one screen must only
  // remount that screen's mirrored panel; the global replayEpoch is reserved
  // for video/config changes that restart every worker.
  const screenEpochs = new Map();
  let resume = {};
  let browser = { available: false, path: null, name: null, error: null };
  let lastError = null;
  let updatedAt = null;
  let initialized = false;
  let initPromise = null;
  let stopped = false;
  let fingerprint = '';
  let saveTimer = null;
  let saveChain = Promise.resolve();
  let reconcileChain = Promise.resolve();
  const workers = new Map(); // index -> worker record

  function screenEpochFor(index) {
    return screenEpochs.get(index) || 0;
  }

  function bumpScreenEpoch(index) {
    screenEpochs.set(index, screenEpochFor(index) + 1);
    updatedAt = new Date().toISOString();
  }

  // Chromium writes SingletonLock/Socket/Cookie into its user-data dir. When
  // the container is recreated on a new host (panel hosts often change the
  // hostname) the lock points at a hostname/PID that no longer exists, so
  // Chromium refuses to start with exit code 21 (PROFILE_IN_USE) forever.
  // The manager owns these profiles and kills the previous child before a
  // respawn, so stale locks are always safe to remove.
  const PROFILE_LOCK_FILES = ['SingletonLock', 'SingletonSocket', 'SingletonCookie'];
  async function clearProfileLocks(profileDir) {
    for (const name of PROFILE_LOCK_FILES) {
      try {
        await fs.rm(path.join(profileDir, name), { force: true });
      } catch { /* best effort: Chromium will rewrite it */ }
    }
  }

  function log(...args) {
    if (options.quiet) return;
    console.log('[multiwatch:bg]', ...args);
  }

  function currentFingerprint() {
    if (!config.video) return '';
    return [
      config.video.key,
      config.proxyCount,
      config.retrySeconds,
      browser.path || '',
      bridgePortFor(0),
    ].join('|');
  }

  async function notifySharedState() {
    if (!syncSharedState || !config.enabled || !config.video) return;
    try {
      await syncSharedState({
        enabled: true,
        video: { ...config.video },
        screens: config.screens,
        proxyCount: config.proxyCount,
        retrySeconds: config.retrySeconds,
      });
    } catch (err) {
      log('shared wall state sync failed:', err?.message || err);
    }
  }

  function desiredWorkerCount() {
    if (disabledByEnv || stopped) return 0;
    if (!config.enabled || !config.video || !browser.available) return 0;
    return config.screens;
  }

  async function saveNow() {
    const payload = {
      version: 1,
      config,
      replayEpoch,
      resume,
      updatedAt: new Date().toISOString(),
    };
    const serialized = JSON.stringify(payload, null, 2);
    await fs.mkdir(path.dirname(configFile), { recursive: true });
    const temp = `${configFile}.${process.pid}.tmp`;
    await fs.writeFile(temp, serialized, 'utf8');
    await fs.rename(temp, configFile);
  }

  function saveSoon() {
    if (saveTimer) return;
    saveTimer = setTimeout(() => {
      saveTimer = null;
      saveChain = saveChain.then(saveNow).catch((err) => {
        log('could not save background state:', err?.message || err);
      });
    }, 800);
    saveTimer.unref?.();
  }

  function flushSave() {
    if (saveTimer) {
      clearTimeout(saveTimer);
      saveTimer = null;
      saveChain = saveChain.then(saveNow).catch((err) => {
        log('could not save background state:', err?.message || err);
      });
    }
    return saveChain;
  }

  function loadStoredState(raw) {
    if (!raw || typeof raw !== 'object') {
      config = defaultConfig();
      replayEpoch = 0;
      resume = {};
      return;
    }
    config = configFromFile(raw);
    replayEpoch = Math.max(0, Math.round(finiteNumber(raw.replayEpoch, 0)));
    resume = {};
    if (raw.resume && typeof raw.resume === 'object') {
      for (const [key, item] of Object.entries(raw.resume)) {
        if (!item || typeof item !== 'object') continue;
        const currentTime = Math.max(0, finiteNumber(item.currentTime, 0));
        const at = finiteNumber(item.at, 0) || 0;
        const playerState = finiteNumber(item.playerState, null);
        const duration = Math.max(0, finiteNumber(item.duration, 0));
        resume[key] = {
          videoKey: typeof item.videoKey === 'string' ? item.videoKey : '',
          currentTime,
          at,
          playerState,
          duration,
        };
      }
    }
  }

  function applyEnvBootConfig(hasStoredConfig) {
    if (disabledByEnv) {
      config.enabled = false;
      return;
    }
    const envVideoRaw = env.MW_VIDEO || env.MULTIWATCH_VIDEO || '';
    let envVideo = null;
    if (envVideoRaw) {
      try {
        envVideo = normalizeVideoInput(envVideoRaw);
      } catch (err) {
        lastError = err.message;
      }
    } else if (env.MW_WATCH_URL) {
      envVideo = parseWatchUrlVideo(env.MW_WATCH_URL);
    }
    if (!envVideo) return;
    // Env boot config seeds the first run and replaces the video when the
    // operator changes MW_VIDEO. Otherwise a previously saved config (screen
    // count, enable/disable, retry timing) stays authoritative across restarts.
    if (hasStoredConfig && config.video?.key === envVideo.key) return;
    config.video = envVideo;
    config.enabled = true;
    config.screens = envNumber(
      env,
      ['MW_BACKGROUND_SCREENS', 'MW_SCREENS', 'MULTIWATCH_SCREENS'],
      1,
      MAX_SCREENS,
      1,
    );
    config.proxyCount = envNumber(env, ['MW_PROXIES', 'MW_BACKGROUND_PROXIES'], 1, MAX_PROXY_COUNT, 15);
    config.retrySeconds = envNumber(env, ['MW_RETRY', 'MW_BACKGROUND_RETRY'], MIN_RETRY_SECONDS, MAX_RETRY_SECONDS, 15);
  }

  function workerUrl(index, session) {
    const resumeAt = resumeAtFor(index);
    const params = new URLSearchParams();
    params.set('v', `yt:${config.video.sourceId}`);
    params.set('screens', '1');
    params.set('mirror', '0');
    params.set('screen', String(index + 1));
    params.set('bg', '1');
    params.set('bgSession', session);
    params.set('screenMode', 'cycle');
    params.set('loop', '1');
    params.set('loopProxies', String(config.proxyCount));
    params.set('loopRetry', String(config.retrySeconds));
    if (resumeAt > 0) params.set('resumeAt', String(resumeAt));
    const origin = String(env.MULTIWATCH_BACKGROUND_ORIGIN || `http://127.0.0.1:${port}`).replace(/\/+$/, '');
    return `${origin}/?${params.toString()}`;
  }

  function resumeAtFor(index) {
    if (!config.video) return 0;
    const item = resume[String(index)];
    if (!item || item.videoKey !== config.video.key) return 0;
    let position = item.currentTime || 0;
    if (item.playerState === 1) {
      position += Math.min(
        RESUME_ELAPSED_CAP_SECONDS,
        Math.max(0, (Date.now() - (item.at || Date.now())) / 1000),
      );
    }
    if (item.duration > 0) {
      if (position >= item.duration - 2) return 0;
      position = Math.min(position, item.duration - 1);
    }
    if (position < 2) return 0;
    return Math.floor(position);
  }

  function killChild(child) {
    if (!child) return;
    try {
      if (platform !== 'win32' && child.pid) {
        // Each worker is its own process group; kill Chromium's helpers too.
        try {
          killProcess(-child.pid, 'SIGTERM');
        } catch {
          child.kill?.('SIGTERM');
        }
      } else {
        child.kill?.();
      }
    } catch { /* already gone */ }
    const hard = setTimeout(() => {
      try {
        if (child.exitCode !== null && child.exitCode !== undefined) return;
        if (platform !== 'win32' && child.pid) {
          try { killProcess(-child.pid, 'SIGKILL'); return; } catch { /* fall through */ }
        }
        child.kill?.('SIGKILL');
      } catch { /* already gone */ }
    }, killGraceMs);
    hard.unref?.();
  }

  function clearWorkerTimer(worker) {
    if (worker?.retryTimer) {
      clearTimeout(worker.retryTimer);
      worker.retryTimer = null;
    }
  }

  function stopWorker(index) {
    const worker = workers.get(index);
    if (!worker) return;
    worker.intentional = true;
    clearWorkerTimer(worker);
    workers.delete(index);
    killChild(worker.child);
  }

  function stopAllWorkers() {
    for (const index of [...workers.keys()]) stopWorker(index);
  }

  function onWorkerExit(index, child, code, signal) {
    const worker = workers.get(index);
    if (!worker || worker.child !== child) return; // intentional stop already removed it
    if (worker.intentional) return;
    worker.child = null;
    worker.lastExitCode = code;
    worker.lastSignal = signal || null;
    worker.status = 'crashed';
    worker.lastError = `browser exited (${code ?? signal ?? 'unknown'})`;
    workers.set(index, worker);
    log(`screen ${index + 1} browser exited (${code ?? signal ?? 'unknown'}); restarting`);
    if (code === 21) {
      // PROFILE_IN_USE: the profile still carries a lock from a previous
      // container/hostname. Clear it and retry quickly instead of backing off.
      worker.lastError = 'browser profile was locked by a previous run (exit 21); clearing lock and retrying';
      clearProfileLocks(path.join(profileRoot, `screen-${index + 1}`))
        .catch(() => {})
        .finally(() => scheduleRespawn(index, worker, { delayMs: lockRetryMs }));
      return;
    }
    scheduleRespawn(index, worker);
  }

  function scheduleRespawn(index, worker, { delayMs = null } = {}) {
    if (stopped) return;
    clearWorkerTimer(worker);
    const delay = delayMs != null
      ? Math.max(0, delayMs)
      : Math.min(30000, respawnBaseMs * Math.max(1, 2 ** Math.min(4, worker.restarts || 0)));
    worker.backoffMs = delay;
    worker.retryTimer = setTimeout(() => {
      worker.retryTimer = null;
      if (stopped) return;
      const desired = desiredWorkerCount();
      if (index >= desired || currentFingerprint() !== fingerprint) return;
      const current = workers.get(index);
      if (!current || current.child) return;
      spawnWorker(index, { isRespawn: true });
    }, delay);
    worker.retryTimer.unref?.();
    workers.set(index, worker);
  }

  async function spawnWorker(index, { isRespawn = false } = {}) {
    if (stopped || !config.video || !browser.available) return;
    if (!config.enabled || index >= config.screens) return;
    const previous = workers.get(index);
    if (previous?.child) return;
    const session = randomBytes(12).toString('hex');
    const profileDir = path.join(profileRoot, `screen-${index + 1}`);
    try {
      await fs.mkdir(profileDir, { recursive: true });
      await clearProfileLocks(profileDir);
    } catch (err) {
      workers.set(index, {
        index,
        screen: index + 1,
        child: null,
        session: null,
        startedAt: null,
        restarts: previous?.restarts || 0,
        stallCount: previous?.stallCount || 0,
        status: 'error',
        lastError: `cannot create profile directory: ${err.message}`,
        playback: null,
        lastReportAt: null,
        intentional: false,
        retryTimer: null,
      });
      return;
    }
    if (stopped || !config.enabled || !config.video || index >= config.screens) return;
    if (currentFingerprint() !== fingerprint) return;

    const url = workerUrl(index, session);
    const noSandbox = env.MW_NO_SANDBOX === '1'
      || env.MULTIWATCH_NO_SANDBOX === '1'
      || (platform !== 'win32' && typeof process.getuid === 'function' && process.getuid() === 0);
    const args = buildWorkerArgs({
      screenIndex: index,
      url,
      profileDir,
      port,
      bridgePort: bridgePortFor(index),
      noSandbox,
      headless: env.MW_BACKGROUND_HEADED !== '1',
    });
    const worker = {
      index,
      screen: index + 1,
      child: null,
      session,
      url,
      profileDir,
      startedAt: Date.now(),
      restarts: previous?.restarts || 0,
      status: 'starting',
      lastError: null,
      playback: null,
      lastReportAt: null,
      lastExitCode: null,
      lastSignal: null,
      intentional: false,
      retryTimer: null,
      stderrTail: [],
      progressTime: 0,
      progressAt: Date.now(),
      stallRecovering: false,
      stallCount: previous?.stallCount || 0,
    };
    workers.set(index, worker);

    // The browser's --proxy-server points at this screen's dedicated bridge,
    // so the bridge has to be listening before Chromium opens anything.
    if (prepareWorker) {
      try {
        await prepareWorker(index);
      } catch (err) {
        worker.status = 'error';
        worker.lastError = `screen bridge not ready: ${err?.message || err}`;
        scheduleRespawn(index, worker);
        return;
      }
      // Config/worker may have changed while the async bridge was starting.
      if (stopped || !config.enabled || !config.video || index >= config.screens) return;
      if (currentFingerprint() !== fingerprint) return;
      if (workers.get(index) !== worker || worker.child) return;
    }

    let child;
    try {
      child = spawnProcess(browser.path, args, {
        env: {
          ...env,
          MULTIWATCH_WORKER_SCREEN: String(index + 1),
        },
        stdio: ['ignore', 'ignore', 'pipe'],
        detached: platform !== 'win32',
        windowsHide: true,
        shell: platform === 'win32' && /\.(cmd|bat)$/i.test(browser.path || ''),
      });
    } catch (err) {
      worker.status = 'error';
      worker.lastError = `could not start browser: ${err?.message || err}`;
      scheduleRespawn(index, worker);
      return;
    }
    if (isRespawn) worker.restarts += 1;
    worker.child = child;
    worker.status = 'running';
    if (child.stderr?.on) {
      child.stderr.on('data', (chunk) => {
        const text = String(chunk).trim();
        if (!text) return;
        worker.stderrTail.push(text.slice(-400));
        if (worker.stderrTail.length > 4) worker.stderrTail.shift();
      });
    }
    child.on?.('error', (err) => {
      worker.lastError = `browser error: ${err?.message || err}`;
    });
    child.on?.('exit', (code, signal) => onWorkerExit(index, child, code, signal));
    log(`screen ${index + 1} browser started (pid ${child.pid ?? '?'}, bridge ${bridgePortFor(index)})`);
  }

  async function applyConfigToWorkers() {
    const nextFingerprint = currentFingerprint();
    const desired = desiredWorkerCount();
    const changed = nextFingerprint !== fingerprint;

    if (!desired) {
      stopAllWorkers();
      fingerprint = nextFingerprint;
      return;
    }

    if (changed) {
      stopAllWorkers();
      fingerprint = nextFingerprint;
      for (let i = 0; i < desired; i++) await spawnWorker(i);
      return;
    }

    // Same config: only add/remove the screens that changed.
    for (const index of [...workers.keys()]) {
      if (index >= desired) stopWorker(index);
    }
    for (let i = 0; i < desired; i++) {
      const worker = workers.get(i);
      if (!worker || (!worker.child && !worker.retryTimer)) {
        await spawnWorker(i, { isRespawn: Boolean(worker) });
      }
    }
  }

  function reconcile() {
    const run = reconcileChain.catch(() => {}).then(async () => {
      if (!initialized) return;
      await applyConfigToWorkers();
    });
    reconcileChain = run.catch((err) => {
      lastError = err?.message || String(err);
      log('reconcile failed:', lastError);
    });
    return run;
  }

  function snapshotSync(now = Date.now()) {
    const workerList = [];
    const desired = desiredWorkerCount();
    for (let i = 0; i < config.screens; i++) {
      const worker = workers.get(i);
      if (!worker) {
        if (i < desired) {
          workerList.push({
            screen: i + 1,
            index: i,
            state: 'starting',
            position: null,
            running: false,
            screenEpoch: screenEpochFor(i),
          });
        }
        continue;
      }
      const playback = worker.playback;
      const position = playbackPosition(playback, now, SNAPSHOT_ELAPSED_CAP_SECONDS);
      workerList.push({
        screen: i + 1,
        index: i,
        state: describeWorkerState(worker),
        running: Boolean(worker.child),
        pid: worker.child?.pid ?? null,
        startedAt: worker.startedAt,
        restarts: worker.restarts || 0,
        stallCount: worker.stallCount || 0,
        screenEpoch: screenEpochFor(i),
        reportAgeMs: worker.lastReportAt ? Math.max(0, now - worker.lastReportAt) : null,
        position,
        playback: playback ? {
          ...playback,
          position,
        } : null,
        error: worker.lastError || null,
      });
    }

    return {
      supported: !disabledByEnv,
      enabled: Boolean(config.enabled),
      configured: Boolean(config.video),
      video: config.video ? { ...config.video } : null,
      screens: config.screens,
      proxyCount: config.proxyCount,
      retrySeconds: config.retrySeconds,
      browser: {
        available: browser.available,
        name: browser.name || null,
        disabled: disabledByEnv,
        error: browser.error || null,
      },
      workers: workerList,
      replayEpoch,
      error: lastError || browser.error || null,
      updatedAt,
      now,
    };
  }

  async function ensureReady() {
    if (initPromise) await initPromise;
  }

  async function init(initOptions = {}) {
    if (initialized) return snapshotSync();
    if (initPromise) {
      await initPromise;
      return snapshotSync();
    }
    port = finiteNumber(initOptions.port, port) || port;
    initPromise = (async () => {
      let hasStoredConfig = false;
      try {
        const raw = await fs.readFile(configFile, 'utf8');
        const parsed = JSON.parse(raw);
        loadStoredState(parsed);
        hasStoredConfig = Boolean(parsed && typeof parsed === 'object' && parsed.config);
      } catch {
        config = defaultConfig();
        replayEpoch = 0;
        resume = {};
      }
      applyEnvBootConfig(hasStoredConfig);
      browser = disabledByEnv
        ? {
            available: false,
            path: null,
            name: null,
            error: 'Background playback disabled by MW_KIOSK=0 or MULTIWATCH_BACKGROUND=0.',
          }
        : detectBrowser(env, platform, browserExists);
      if (!browser.available) lastError = browser.error;
      if (disabledByEnv) config.enabled = false;
      updatedAt = new Date().toISOString();
      initialized = true;
      fingerprint = currentFingerprint();
      await reconcile();
      if (config.enabled && config.video) await notifySharedState();
      await flushSave();
      if (options.saveOnInit || env.MW_VIDEO) {
        try { await saveNow(); } catch (err) { log('save failed:', err?.message || err); }
      }
    })();
    await initPromise;
    return snapshotSync();
  }

  async function snapshot() {
    await ensureReady();
    return snapshotSync();
  }

  async function updateConfig(patch = {}) {
    await ensureReady();
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
      throw httpError(400, 'body must be a JSON object');
    }
    if (disabledByEnv) {
      throw httpError(503, 'Background playback is disabled on this server (MW_KIOSK=0 or MULTIWATCH_BACKGROUND=0).');
    }
    const next = { ...config };
    const enabledBefore = config.enabled;
    let videoChanged = false;

    if (Object.prototype.hasOwnProperty.call(patch, 'video')) {
      const video = normalizeVideoInput(patch.video);
      if ((video?.key || null) !== (config.video?.key || null)) videoChanged = true;
      next.video = video;
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'screens')) {
      next.screens = requireInt(patch.screens, 1, MAX_SCREENS, 'screens');
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'proxyCount')) {
      next.proxyCount = requireInt(patch.proxyCount, 1, MAX_PROXY_COUNT, 'proxyCount');
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'retrySeconds')) {
      next.retrySeconds = requireInt(
        patch.retrySeconds,
        MIN_RETRY_SECONDS,
        MAX_RETRY_SECONDS,
        'retrySeconds',
      );
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'enabled')) {
      if (typeof patch.enabled !== 'boolean') throw httpError(400, 'enabled must be a boolean');
      next.enabled = patch.enabled;
    }
    if (next.enabled && !next.video) {
      throw httpError(400, 'video is required to enable background playback.');
    }

    // A new video resets the saved positions; toggling background playback
    // also changes the replay epoch so open tabs remount into the mirrored
    // view (or back to normal local playback) at once.
    if (videoChanged || next.enabled !== enabledBefore) {
      if (videoChanged) {
        resume = {};
        screenEpochs.clear();
      }
      replayEpoch += 1;
    }
    config = next;
    updatedAt = new Date().toISOString();
    lastError = browser.available ? null : (browser.error || null);
    saveSoon();
    await reconcile();
    await notifySharedState();
    return snapshot();
  }

  // Server-side stall watchdog: a worker page can stay alive and keep posting
  // heartbeats while its player is frozen on a dead proxy (playerState -1/3,
  // currentTime stuck). When progress stops for `stallMs`, rotate the screen's
  // proxy through the pool and respawn the worker so it reloads through the
  // new bridge route. The page's own stall watchdog normally reacts first
  // (30s); this is the fallback when the page itself is wedged.
  function trackProgress(worker, pb, now) {
    const active = pb.phase === 'waiting' && pb.playerState !== 0;
    if (!active) {
      worker.progressTime = pb.currentTime;
      worker.progressAt = now;
      return;
    }
    const moved = pb.currentTime > (worker.progressTime || 0) + 0.25
      || pb.currentTime < (worker.progressTime || 0) - 1;
    if (moved || !worker.progressAt) {
      worker.progressTime = pb.currentTime;
      worker.progressAt = now;
      return;
    }
    if (worker.stallRecovering) return;
    if (now - worker.progressAt < stallMs) return;
    recoverStalledWorker(worker, pb);
  }

  function recoverStalledWorker(worker, pb) {
    const index = worker.index;
    worker.stallRecovering = true;
    worker.stallCount = (worker.stallCount || 0) + 1;
    log(`screen ${index + 1} playback stalled at ${pb.currentTime}s; rotating proxy and restarting worker`);
    (async () => {
      if (cycleScreen) {
        try {
          await cycleScreen(index, config.proxyCount);
        } catch (err) {
          log(`screen ${index + 1} stall cycle failed: ${err?.message || err}`);
        }
      }
      const current = workers.get(index);
      if (!current || current !== worker || stopped) return;
      clearWorkerTimer(worker);
      const oldChild = worker.child;
      if (oldChild) {
        // Detach before killing so onWorkerExit does not schedule a second
        // respawn; this path owns the restart.
        worker.child = null;
        worker.intentional = true;
        killChild(oldChild);
      }
      worker.playback = null;
      worker.lastReportAt = null;
      worker.progressTime = 0;
      worker.progressAt = 0;
      worker.session = null;
      scheduleRespawn(index, worker, { delayMs: Math.min(respawnBaseMs, 1500) });
    })().catch((err) => {
      log(`screen ${index + 1} stall recovery failed: ${err?.message || err}`);
    }).finally(() => {
      worker.stallRecovering = false;
    });
  }

  async function report(body = {}) {
    await ensureReady();
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      throw httpError(400, 'body must be a JSON object');
    }
    const screenNumber = Number(body.screen);
    if (!Number.isInteger(screenNumber) || screenNumber < 1 || screenNumber > MAX_SCREENS) {
      throw httpError(400, 'screen must be an integer 1..60');
    }
    const session = typeof body.session === 'string' ? body.session : '';
    const index = screenNumber - 1;
    const worker = workers.get(index);
    if (!worker || worker.session !== session) {
      throw httpError(403, 'unknown background worker session');
    }
    if (!config.enabled || !config.video) {
      throw httpError(409, 'background playback is not active');
    }
    if (typeof body.videoKey === 'string' && body.videoKey && body.videoKey !== config.video.key) {
      throw httpError(409, 'worker video does not match background config');
    }
    const now = Date.now();
    const pb = sanitizeReport(body);
    pb.at = now;
    const previous = worker.playback;
    // When a worker finishes a proxy cycle (successful cycle count grows), bump
    // the replay epoch so already-open mirror tabs remount at the worker's new
    // live position while the worker keeps running. Retry failures (which do
    // not increment cycles) keep the epoch steady so client mirrors are not
    // remounted just because a proxy attempt failed.
    // A completed proxy cycle only remounts that screen's mirrored panel; the
    // global epoch stays put so other screens keep playing without a reload.
    const cycleCompleted = Boolean(previous && pb.cycles > (previous.cycles || 0));
    if (cycleCompleted) bumpScreenEpoch(index);
    worker.playback = pb;
    worker.lastReportAt = now;
    worker.lastError = null;
    if (worker.status !== 'running') worker.status = 'running';
    trackProgress(worker, pb, now);
    resume[String(index)] = {
      videoKey: config.video.key,
      currentTime: pb.currentTime,
      at: now,
      playerState: pb.playerState,
      duration: pb.duration,
    };
    saveSoon();
    return {
      ok: true,
      replayEpoch,
      screenEpoch: screenEpochFor(index),
      serverTime: now,
      screens: config.screens,
      videoKey: config.video.key,
    };
  }

  async function requestReplay({ screen = null } = {}) {
    await ensureReady();
    if (screen !== null && screen !== undefined) {
      const n = Number(screen);
      if (!Number.isInteger(n) || n < 1 || n > config.screens) {
        throw httpError(400, `screen must be an integer 1..${config.screens}`);
      }
      bumpScreenEpoch(n - 1);
    } else {
      replayEpoch += 1;
      updatedAt = new Date().toISOString();
    }
    saveSoon();
    return snapshot();
  }

  async function stop() {
    stopped = true;
    initialized = false;
    stopAllWorkers();
    if (saveTimer) {
      clearTimeout(saveTimer);
      saveTimer = null;
    }
    try {
      await saveChain;
    } catch { /* nothing to flush */ }
  }

  return {
    init,
    snapshot,
    updateConfig,
    report,
    requestReplay,
    flushSave,
    stop,
    // Test/diagnostic helpers.
    _internals: {
      getConfig: () => ({ ...config }),
      getWorkers: () => workers,
      getBrowser: () => browser,
      currentFingerprint,
    },
  };
}

export const backgroundTestHelpers = {
  normalizeVideoInput,
  configFromFile,
  sanitizeReport,
  playbackPosition,
  describeWorkerState,
  buildWorkerArgs,
  detectBrowser,
};
