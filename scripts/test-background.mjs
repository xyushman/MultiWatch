// Background playback manager tests (no real browser or network needed).
//
// Covers per-screen worker spawn (profile + dedicated bridge port), URL flags,
// live position reports and playback-position extrapolation, crash respawn
// with resume position, per-screen add/remove without disturbing other
// screens, video/config changes restarting workers, replay epoch, persistence,
// environment bootstrap and disabled-server behaviour.
//
// Run with: npm run test:background

import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import os from 'node:os';
import path from 'node:path';
import { promises as fs } from 'node:fs';
import {
  createBackgroundManager,
  backgroundTestHelpers as bg,
} from '../server/background.js';

const FAKE_BROWSER = path.join(os.tmpdir(), 'fake-chromium-multiwatch');

class FakeChild extends EventEmitter {
  constructor(pid, cmd, args, options) {
    super();
    this.pid = pid;
    this.cmd = cmd;
    this.args = args;
    this.options = options;
    this.exitCode = null;
    this.signalCode = null;
    this.stderr = new EventEmitter();
    this.killedWith = null;
    this.exited = false;
  }

  kill(signal = 'SIGTERM') {
    this.killedWith = signal;
    if (this.exited) return false;
    this.exited = true;
    this.exitCode = 0;
    this.signalCode = signal;
    // Real child_process emits exit asynchronously; keep that shape.
    setTimeout(() => this.emit('exit', 0, signal), 0);
    return true;
  }

  crash(code = 1) {
    if (this.exited) return;
    this.exited = true;
    this.exitCode = code;
    this.emit('exit', code, null);
  }
}

function makeHarness({ env = {}, file, profileRoot, respawnDelayMs = 40, options = {} } = {}) {
  const spawns = [];
  let pid = 5000;
  const spawnProcess = (cmd, args, options) => {
    const urlArg = args.find((a) => a.startsWith('--app='));
    const url = new URL(urlArg ? urlArg.slice('--app='.length) : 'http://127.0.0.1/');
    const proxyArg = args.find((a) => a.startsWith('--proxy-server='));
    const userData = args.find((a) => a.startsWith('--user-data-dir='));
    const child = new FakeChild(pid++, cmd, args, options);
    spawns.push({
      cmd,
      args,
      options,
      child,
      url,
      screen: Number(url.searchParams.get('screen')),
      session: url.searchParams.get('bgSession'),
      proxy: proxyArg ? proxyArg.slice('--proxy-server='.length) : null,
      profile: userData ? userData.slice('--user-data-dir='.length) : null,
    });
    return child;
  };
  const manager = createBackgroundManager({
    env: {
      MULTIWATCH_BACKGROUND_FILE: file,
      MULTIWATCH_BACKGROUND_PROFILE_DIR: profileRoot,
      MULTIWATCH_CHROME: FAKE_BROWSER,
      ...env,
    },
    platform: 'linux',
    configFile: file,
    profileRoot,
    port: 18787,
    browserExists: (p) => p === FAKE_BROWSER,
    spawnProcess,
    killProcess: (_pid, signal, child) => {
      if (!child.exited) {
        child.exited = true;
        child.exitCode = 0;
        child.signalCode = signal || 'SIGTERM';
        setTimeout(() => child.emit('exit', 0, signal || 'SIGTERM'), 0);
      }
    },
    respawnDelayMs,
    killGraceMs: 30,
    quiet: true,
    ...options,
  });
  return { manager, spawns };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(check, message, timeoutMs = 800) {
  const started = Date.now();
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() - started > timeoutMs) throw new Error(`timed out waiting for ${message}`);
    await sleep(10);
  }
}

async function main() {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'mw-bg-test-'));
  const file = path.join(tmp, 'background.json');
  const profileRoot = path.join(tmp, 'profiles');

  // ---- Pure helpers -------------------------------------------------------
  assert.deepEqual(bg.normalizeVideoInput('https://www.youtube.com/watch?v=jNQXAC9IVRw'), {
    type: 'youtube',
    sourceId: 'jNQXAC9IVRw',
    key: 'youtube:jNQXAC9IVRw',
  });
  assert.deepEqual(bg.normalizeVideoInput('yt:jNQXAC9IVRw')?.sourceId, 'jNQXAC9IVRw');
  assert.throws(() => bg.normalizeVideoInput('https://twitch.tv/example'), /YouTube/);
  const args = bg.buildWorkerArgs({
    screenIndex: 2,
    url: 'http://127.0.0.1:8787/?bg=1',
    profileDir: '/tmp/profile-3',
    port: 8787,
    noSandbox: true,
    headless: true,
  });
  assert.ok(args.includes('--proxy-server=http://127.0.0.1:8902'));
  assert.ok(args.includes('--user-data-dir=/tmp/profile-3'));
  assert.ok(args.includes('--headless=new'));
  assert.ok(args.includes('--no-sandbox'));
  assert.ok(args.includes('--app=http://127.0.0.1:8787/?bg=1'));
  assert.equal(args.bridgePort, 8902);
  const cleanArgs = bg.buildWorkerArgs({
    screenIndex: 0, url: 'http://x/', profileDir: '/p', port: 1,
  });
  assert.ok(cleanArgs.includes('--proxy-server=http://127.0.0.1:8900'));
  assert.ok(!cleanArgs.includes('--no-sandbox'));

  const now = 100000;
  const playing = { currentTime: 10, at: now - 5000, playerState: 1, phase: 'waiting', duration: 300 };
  assert.equal(bg.playbackPosition(playing, now, 20), 15);
  assert.equal(bg.playbackPosition(playing, now + 60000, 60), 70);
  assert.equal(
    bg.playbackPosition({ ...playing, playerState: 2 }, now, 20),
    10,
    'paused playback does not advance',
  );
  assert.equal(
    bg.playbackPosition({ ...playing, phase: 'cycling' }, now, 20),
    10,
    'cycling playback does not advance',
  );
  assert.equal(bg.playbackPosition({ ...playing, duration: 12 }, now, 20), 12, 'clamped to duration');
  const sanitized = bg.sanitizeReport({
    currentTime: 35.1234, duration: 300, playerState: 1, phase: 'waiting',
    detail: 'x'.repeat(500), cycles: 2.6,
    lastResult: { ok: true, verified: 5, exitIp: '203.0.113.5', activeTitle: 'Free SOCKS5', at: 123 },
  });
  assert.equal(sanitized.currentTime, 35.123);
  assert.equal(sanitized.detail.length, 300);
  assert.equal(sanitized.cycles, 3);
  assert.equal(bg.sanitizeReport({ phase: 'hacked', playerState: 99 }).phase, 'waiting');
  assert.equal(bg.sanitizeReport({ playerState: 99 }).playerState, null);
  assert.equal(bg.describeWorkerState({ playback: { phase: 'waiting', playerState: 1 } }), 'playing');
  assert.equal(bg.describeWorkerState({ playback: { phase: 'cycling', playerState: 0 } }), 'cycling');
  assert.equal(bg.describeWorkerState({ playback: null }), 'starting');

  // ---- Boot disabled, then enable 3 screens ------------------------------
  const h = makeHarness({ file, profileRoot, options: { lockRetryMs: 10 } });
  const boot = await h.manager.init({ port: 18787 });
  assert.equal(boot.enabled, false);
  assert.equal(boot.browser.available, true);
  assert.equal(h.spawns.length, 0);

  // Stale Chromium singleton locks from a previous container/hostname must be
  // removed before every spawn, otherwise Chromium exits 21 (PROFILE_IN_USE).
  const staleLocks = ['SingletonLock', 'SingletonSocket', 'SingletonCookie'];
  for (let i = 1; i <= 3; i++) {
    const dir = path.join(profileRoot, `screen-${i}`);
    await fs.mkdir(dir, { recursive: true });
    for (const name of staleLocks) await fs.writeFile(path.join(dir, name), 'old-host-1234');
  }

  const enabled = await h.manager.updateConfig({
    enabled: true,
    video: 'jNQXAC9IVRw',
    screens: 3,
    proxyCount: 5,
    retrySeconds: 20,
  });
  assert.equal(enabled.enabled, true);
  assert.equal(enabled.video.key, 'youtube:jNQXAC9IVRw');
  assert.equal(h.spawns.length, 3, 'one worker per screen');
  assert.deepEqual(h.spawns.map((s) => s.screen), [1, 2, 3]);
  assert.deepEqual(h.spawns.map((s) => s.proxy), [
    'http://127.0.0.1:8900',
    'http://127.0.0.1:8901',
    'http://127.0.0.1:8902',
  ]);
  assert.equal(new Set(h.spawns.map((s) => s.session)).size, 3);
  for (const s of h.spawns) {
    assert.equal(s.url.searchParams.get('bg'), '1');
    assert.equal(s.url.searchParams.get('v'), 'yt:jNQXAC9IVRw');
    assert.equal(s.url.searchParams.get('screens'), '1');
    assert.equal(s.url.searchParams.get('mirror'), '0');
    assert.equal(s.url.searchParams.get('loop'), '1');
    assert.equal(s.url.searchParams.get('loopProxies'), '5');
    assert.equal(s.url.searchParams.get('loopRetry'), '20');
    assert.equal(s.url.searchParams.get('resumeAt'), null);
    assert.match(s.profile, new RegExp(`screen-${s.screen}$`));
    assert.equal(s.cmd, FAKE_BROWSER);
    assert.equal(s.options.detached, true);
    assert.ok(s.args.includes('--disable-background-timer-throttling'));
    assert.ok(s.args.includes('--autoplay-policy=no-user-gesture-required'));
    assert.ok(s.args.includes('--headless=new'));
  }
  assert.equal(enabled.workers.length, 3);
  assert.equal(enabled.workers.filter((w) => w.running).length, 3);
  for (let i = 1; i <= 3; i++) {
    const dir = path.join(profileRoot, `screen-${i}`);
    for (const name of staleLocks) {
      await assert.rejects(
        () => fs.access(path.join(dir, name)),
        `stale ${name} should be removed for screen ${i}`,
      );
    }
  }
  await h.manager.flushSave();
  assert.equal(bg.configFromFile(JSON.parse(await fs.readFile(file, 'utf8'))).screens, 3);

  // Report live positions for each screen.
  for (const [i, t] of [[0, 35.4], [1, 100.2], [2, 12.8]]) {
    const spawn = h.spawns[i];
    const res = await h.manager.report({
      screen: spawn.screen,
      session: spawn.session,
      videoKey: 'youtube:jNQXAC9IVRw',
      currentTime: t,
      duration: 300,
      playerState: 1,
      phase: 'waiting',
      cycles: 1,
      lastResult: { ok: true, verified: 5, exitIp: `203.0.113.${i + 1}`, activeTitle: 'Free' },
    });
    assert.equal(res.ok, true);
  }
  let snap = await h.manager.snapshot();
  assert.deepEqual(snap.workers.map((w) => w.state), ['playing', 'playing', 'playing']);
  assert.ok(Math.abs(snap.workers[0].position - 35.4) < 1, 'first screen position reported');
  assert.ok(snap.workers[0].playback.position >= 35.4);
  assert.equal(snap.workers[1].playback.cycles, 1);
  assert.equal(snap.workers[1].playback.lastResult.exitIp, '203.0.113.2');
  assert.equal(snap.replayEpoch, 1, 'first cycle reports do not bump the global replay epoch');
  assert.deepEqual(snap.workers.map((w) => w.screenEpoch), [0, 0, 0]);

  // A failed proxy cycle retry must not remount client mirrors; a completed
  // cycle (cycles increases) bumps only that screen's replay epoch.
  const failedRetry = await h.manager.report({
    screen: 1,
    session: h.spawns[0].session,
    videoKey: 'youtube:jNQXAC9IVRw',
    currentTime: 12,
    duration: 300,
    playerState: 0,
    phase: 'retrying',
    cycles: 1,
    lastResult: { ok: false, error: 'no usable proxy', at: Date.now() },
  });
  assert.equal(failedRetry.replayEpoch, 1, 'failed retry keeps the replay epoch');
  assert.equal(failedRetry.screenEpoch, 0, 'failed retry keeps the screen epoch');
  const cycleAt = Date.now();
  const completedCycle = await h.manager.report({
    screen: 1,
    session: h.spawns[0].session,
    videoKey: 'youtube:jNQXAC9IVRw',
    currentTime: 0,
    duration: 300,
    playerState: 0,
    phase: 'waiting',
    cycles: 2,
    lastResult: { ok: true, exitIp: '203.0.113.9', activeTitle: 'Free HTTP', at: cycleAt },
  });
  assert.equal(completedCycle.replayEpoch, 1, 'a screen cycle does not bump the global epoch');
  assert.equal(completedCycle.screenEpoch, 1, 'completed cycle bumps that screen epoch');
  const afterCycle = await h.manager.snapshot();
  assert.deepEqual(afterCycle.workers.map((w) => w.screenEpoch), [1, 0, 0]);
  assert.equal(afterCycle.replayEpoch, 1, 'other screens keep the same global epoch');
  // Replayed player plays again for a while before the crash below.
  await h.manager.report({
    screen: 1,
    session: h.spawns[0].session,
    videoKey: 'youtube:jNQXAC9IVRw',
    currentTime: 36.2,
    duration: 300,
    playerState: 2,
    phase: 'waiting',
    cycles: 2,
    lastResult: { ok: true, exitIp: '203.0.113.9', activeTitle: 'Free HTTP', at: cycleAt },
  });

  await assert.rejects(
    () => h.manager.report({ screen: 1, session: 'wrong-session', currentTime: 1 }),
    (err) => err.statusCode === 403,
  );
  await assert.rejects(
    () => h.manager.report({ screen: 1, session: h.spawns[0].session, videoKey: 'youtube:other' }),
    (err) => err.statusCode === 409,
  );
  await assert.rejects(
    () => h.manager.report({ screen: 99, session: 'x' }),
    (err) => err.statusCode === 400,
  );

  // Replay bump (remount that screen's clients) without restarting workers.
  const replayed = await h.manager.requestReplay({ screen: 1 });
  assert.equal(replayed.replayEpoch, 1);
  assert.equal(replayed.workers[0].screenEpoch, 2, 'requestReplay(screen) bumps only that screen');
  assert.equal(replayed.workers[1].screenEpoch, 0);
  const replayedAll = await h.manager.requestReplay();
  assert.equal(replayedAll.replayEpoch, 2, 'global requestReplay bumps the global epoch');
  assert.equal(replayedAll.workers[0].screenEpoch, 2);
  assert.equal(h.spawns.length, 3, 'replay does not restart the browser');
  await h.manager.flushSave();

  // ---- Crash of screen 1 respawns at its reported position -----------------
  h.spawns[0].child.crash(1);
  await waitFor(() => h.spawns.length === 4, 'respawn after crash');
  const respawn = h.spawns[3];
  assert.equal(respawn.screen, 1);
  assert.equal(respawn.proxy, 'http://127.0.0.1:8900');
  assert.equal(respawn.profile, h.spawns[0].profile);
  const resumeAt = Number(respawn.url.searchParams.get('resumeAt'));
  assert.ok(resumeAt >= 35 && resumeAt <= 38, `respawn should resume near 35s, got ${resumeAt}`);
  assert.notEqual(respawn.session, h.spawns[0].session);
  // The old session is no longer accepted.
  await assert.rejects(
    () => h.manager.report({ screen: 1, session: h.spawns[0].session, currentTime: 1 }),
    (err) => err.statusCode === 403,
  );

  // Screen 2/3 browser exit is also restarted, at their positions.
  h.spawns[1].child.crash(137);
  await waitFor(() => h.spawns.length === 5, 'respawn screen 2');
  assert.equal(h.spawns[4].screen, 2);
  const resume2 = Number(h.spawns[4].url.searchParams.get('resumeAt'));
  assert.ok(resume2 >= 100 && resume2 <= 104, `screen 2 resume near 100s, got ${resume2}`);

  // ---- Video change restarts all screens from 0 and bumps replay epoch -----
  const changed = await h.manager.updateConfig({ video: 'https://youtu.be/dQw4w9WgXcQ' });
  assert.equal(changed.video.key, 'youtube:dQw4w9WgXcQ');
  assert.equal(changed.replayEpoch, 3, 'video change bumps replay epoch');
  assert.deepEqual(changed.workers.map((w) => w.screenEpoch), [0, 0, 0], 'video change resets screen epochs');
  const videoSpawns = h.spawns.slice(5, 8);
  assert.equal(videoSpawns.length, 3, 'all three screens restarted for a new video');
  for (const s of videoSpawns) {
    assert.equal(s.url.searchParams.get('v'), 'yt:dQw4w9WgXcQ');
    assert.equal(s.url.searchParams.get('resumeAt'), null, 'new video starts from 0');
  }
  assert.equal(new Set(videoSpawns.map((s) => s.screen)).size, 3);

  // Report new video position then change proxies/retry: same video keeps
  // the saved position when workers are recreated.
  for (const s of videoSpawns) {
    await h.manager.report({
      screen: s.screen,
      session: s.session,
      videoKey: 'youtube:dQw4w9WgXcQ',
      currentTime: 20 + s.screen,
      duration: 200,
      playerState: 2,
      phase: 'waiting',
    });
  }
  const tuned = await h.manager.updateConfig({ proxyCount: 9, retrySeconds: 30 });
  assert.equal(tuned.proxyCount, 9);
  const tunedSpawns = h.spawns.slice(8, 11);
  assert.equal(tunedSpawns.length, 3, 'proxy tuning restarts workers with new URL');
  for (const s of tunedSpawns) {
    assert.equal(s.url.searchParams.get('loopProxies'), '9');
    assert.equal(s.url.searchParams.get('loopRetry'), '30');
    assert.equal(Number(s.url.searchParams.get('resumeAt')), 20 + s.screen);
    assert.equal(s.url.searchParams.get('screen'), String(s.screen));
  }
  assert.equal(tuned.replayEpoch, 3, 'same-video tuning does not bump replay epoch');

  // ---- Adding/removing a screen leaves the other screens running -----------
  const shrunk = await h.manager.updateConfig({ screens: 2 });
  assert.equal(shrunk.workers.length, 2);
  assert.equal(h.spawns.length, 11, 'shrinking screens does not restart remaining workers');
  const keptChildren = [shrunk.workers[0].running, shrunk.workers[1].running];
  assert.deepEqual(keptChildren, [true, true]);
  assert.equal(
    h.manager._internals.getWorkers().has(2),
    false,
    'screen 3 worker was stopped and removed',
  );
  assert.equal(h.spawns[10].child.exited, true, 'screen 3 browser process was terminated');
  assert.equal(h.spawns[10].child.signalCode, 'SIGTERM');

  const grown = await h.manager.updateConfig({ screens: 3 });
  assert.equal(grown.workers.length, 3);
  assert.equal(h.spawns.length, 12, 'growing screens only starts the missing screen');
  assert.equal(h.spawns[11].screen, 3);
  assert.equal(Number(h.spawns[11].url.searchParams.get('resumeAt')), 23);

  // ---- Persistence: a new manager restores config, epoch and position ------
  await h.manager.updateConfig({ video: 'abcdefghijk' });
  // Re-fetch workers to get the sessions spawned for the final video.
  const finalSpawns = h.spawns.slice(12, 15);
  assert.equal(finalSpawns.length, 3);
  for (const s of finalSpawns) {
    await h.manager.report({
      screen: s.screen,
      session: s.session,
      videoKey: 'youtube:abcdefghijk',
      currentTime: 40 + s.screen,
      duration: 120,
      playerState: 2,
      phase: 'waiting',
    });
  }
  const beforeStop = await h.manager.snapshot();
  const epochBefore = beforeStop.replayEpoch;
  await h.manager.flushSave();
  const saved = JSON.parse(await fs.readFile(file, 'utf8'));
  assert.equal(saved.config.video.sourceId, 'abcdefghijk');
  assert.equal(saved.config.screens, 3);
  assert.equal(saved.resume['0'].currentTime, 41);
  assert.equal(saved.replayEpoch, epochBefore);
  await h.manager.stop();
  assert.equal(h.manager._internals.getWorkers().size, 0);

  const h2 = makeHarness({ file, profileRoot, env: {} });
  const restored = await h2.manager.init({ port: 18787 });
  assert.equal(restored.enabled, true);
  assert.equal(restored.video.sourceId, 'abcdefghijk');
  assert.equal(restored.screens, 3);
  assert.equal(restored.replayEpoch, epochBefore);
  assert.equal(h2.spawns.length, 3, 'restored background config starts its workers');
  assert.deepEqual(h2.spawns.map((s) => Number(s.url.searchParams.get('resumeAt'))), [41, 42, 43]);
  await h2.manager.stop();

  // ---- Environment bootstrap (Docker / Fly MW_VIDEO) -----------------------
  const envFile = path.join(tmp, 'env-background.json');
  const envProfile = path.join(tmp, 'env-profiles');
  const hEnv = makeHarness({
    file: envFile,
    profileRoot: envProfile,
    env: {
      MW_VIDEO: 'https://youtu.be/jNQXAC9IVRw',
      MW_BACKGROUND_SCREENS: '4',
      MW_PROXIES: '7',
      MW_RETRY: '25',
    },
  });
  const envSnap = await hEnv.manager.init({ port: 18787 });
  assert.equal(envSnap.enabled, true);
  assert.equal(envSnap.video.sourceId, 'jNQXAC9IVRw');
  assert.equal(envSnap.screens, 4);
  assert.equal(envSnap.proxyCount, 7);
  assert.equal(envSnap.retrySeconds, 25);
  assert.equal(hEnv.spawns.length, 4);
  assert.ok(hEnv.spawns.every((s) => s.url.searchParams.get('loopProxies') === '7'));
  assert.deepEqual(hEnv.spawns.map((s) => s.proxy), [
    'http://127.0.0.1:8900',
    'http://127.0.0.1:8901',
    'http://127.0.0.1:8902',
    'http://127.0.0.1:8903',
  ]);
  // A later API disable persists across restart without MW_VIDEO re-enabling.
  await hEnv.manager.updateConfig({ enabled: false });
  await hEnv.manager.flushSave();
  await hEnv.manager.stop();
  const hEnv2 = makeHarness({
    file: envFile,
    profileRoot: envProfile,
    env: { MW_VIDEO: 'https://youtu.be/jNQXAC9IVRw', MW_BACKGROUND_SCREENS: '4' },
  });
  const envSnap2 = await hEnv2.manager.init({ port: 18787 });
  assert.equal(envSnap2.enabled, false, 'saved disabled state survives MW_VIDEO restart');
  assert.equal(envSnap2.screens, 4);
  assert.equal(hEnv2.spawns.length, 0);
  // Changing MW_VIDEO re-enables with the new video.
  await hEnv2.manager.stop();
  const envFile3 = path.join(tmp, 'env-background-3.json');
  await fs.writeFile(envFile3, JSON.stringify(saved));
  const hEnv3 = makeHarness({
    file: envFile3,
    profileRoot: envProfile,
    env: { MW_VIDEO: 'https://youtu.be/zzzzzzzzzzz', MW_BACKGROUND_SCREENS: '2' },
  });
  const envSnap3 = await hEnv3.manager.init({ port: 18787 });
  assert.equal(envSnap3.video.sourceId, 'zzzzzzzzzzz');
  assert.equal(envSnap3.enabled, true);
  assert.equal(envSnap3.screens, 2);
  assert.equal(hEnv3.spawns.length, 2);
  await hEnv3.manager.stop();

  // ---- Stall watchdog: frozen playback rotates proxy and respawns ----------
  // A dead proxy can leave the worker alive and reporting a frozen currentTime
  // (playerState -1/3). The server watchdog must rotate the screen's proxy and
  // restart the worker instead of reporting "waiting" forever.
  const stallCalls = [];
  const hStall = makeHarness({
    file: path.join(tmp, 'stall.json'),
    profileRoot: path.join(tmp, 'stall-profiles'),
    options: {
      stallMs: 40,
      cycleScreen: async (index, count) => {
        stallCalls.push({ index, count });
        return { ok: true };
      },
    },
  });
  await hStall.manager.init();
  await hStall.manager.updateConfig({
    enabled: true,
    video: 'jNQXAC9IVRw',
    screens: 1,
    proxyCount: 7,
    retrySeconds: 15,
  });
  const stalledSpawn = hStall.spawns[0];
  const stallBase = {
    screen: 1,
    session: stalledSpawn.session,
    videoKey: 'youtube:jNQXAC9IVRw',
    duration: 300,
    phase: 'waiting',
  };
  // Advancing currentTime is healthy playback: no recovery even past stallMs.
  await hStall.manager.report({ ...stallBase, currentTime: 10, playerState: 1 });
  await sleep(60);
  await hStall.manager.report({ ...stallBase, currentTime: 11, playerState: 1 });
  assert.equal(stallCalls.length, 0, 'advancing playback is not treated as a stall');
  // Frozen at 11s with playerState -1 (unstarted/frozen) across the window.
  await sleep(60);
  await hStall.manager.report({ ...stallBase, currentTime: 11, playerState: -1 });
  await waitFor(() => stallCalls.length === 1, 'stall cycle call');
  assert.deepEqual(stallCalls[0], { index: 0, count: 7 });
  await waitFor(() => hStall.spawns.length === 2, 'respawn after stall');
  const stallRespawn = hStall.spawns[1];
  assert.equal(stallRespawn.screen, 1);
  assert.notEqual(stallRespawn.session, stalledSpawn.session);
  const snapStall = await hStall.manager.snapshot();
  assert.equal(snapStall.workers[0].stallCount, 1);
  // A cycling/retrying worker is not stalled; its phase resets the timer.
  const stallSession2 = stallRespawn.session;
  await hStall.manager.report({
    screen: 1,
    session: stallSession2,
    videoKey: 'youtube:jNQXAC9IVRw',
    currentTime: 5,
    duration: 300,
    playerState: 0,
    phase: 'cycling',
  });
  await sleep(60);
  await hStall.manager.report({
    screen: 1,
    session: stallSession2,
    videoKey: 'youtube:jNQXAC9IVRw',
    currentTime: 5,
    duration: 300,
    playerState: 0,
    phase: 'cycling',
  });
  assert.equal(stallCalls.length, 1, 'cycling phase is not treated as a stall');
  await hStall.manager.stop();

  // ---- Exit 21 (stale profile lock) clears the lock and retries quickly -----
  const hLock = makeHarness({
    file: path.join(tmp, 'lock.json'),
    profileRoot: path.join(tmp, 'lock-profiles'),
    options: { lockRetryMs: 10, respawnDelayMs: 5000 },
  });
  await hLock.manager.init();
  await hLock.manager.updateConfig({ enabled: true, video: 'jNQXAC9IVRw', screens: 1 });
  const lockDir = path.join(tmp, 'lock-profiles', 'screen-1');
  await fs.writeFile(path.join(lockDir, 'SingletonLock'), 'other-host-999');
  hLock.spawns[0].child.crash(21);
  await waitFor(() => hLock.spawns.length === 2, 'fast respawn after exit 21');
  assert.equal(hLock.spawns[1].screen, 1);
  await assert.rejects(
    () => fs.access(path.join(lockDir, 'SingletonLock')),
    'exit 21 clears the stale singleton lock before retrying',
  );
  const lockSnap = await hLock.manager.snapshot();
  assert.equal(lockSnap.workers[0].running, true);
  assert.equal(lockSnap.workers[0].state, 'starting');
  await hLock.manager.stop();

  // ---- Disabled server ------------------------------------------------------
  const hOff = makeHarness({
    file: path.join(tmp, 'off.json'),
    profileRoot: path.join(tmp, 'off-profiles'),
    env: { MW_KIOSK: '0' },
  });
  const offSnap = await hOff.manager.init();
  assert.equal(offSnap.browser.disabled, true);
  assert.equal(offSnap.supported, false);
  await assert.rejects(
    () => hOff.manager.updateConfig({ enabled: true, video: 'jNQXAC9IVRw' }),
    (err) => err.statusCode === 503,
  );
  await hOff.manager.stop();

  // Validation errors.
  const hBad = makeHarness({
    file: path.join(tmp, 'bad.json'),
    profileRoot: path.join(tmp, 'bad-profiles'),
  });
  await hBad.manager.init();
  await assert.rejects(() => hBad.manager.updateConfig({ enabled: true }), /video is required/);
  await assert.rejects(
    () => hBad.manager.updateConfig({ video: 'https://twitch.tv/foo' }),
    /YouTube/,
  );
  await assert.rejects(() => hBad.manager.updateConfig({ screens: 0 }), /screens/);
  await assert.rejects(() => hBad.manager.updateConfig({ proxyCount: 99 }), /proxyCount/);
  await assert.rejects(() => hBad.manager.updateConfig({ retrySeconds: 1 }), /retrySeconds/);
  await assert.rejects(() => hBad.manager.updateConfig({ enabled: 'yes' }), /enabled/);
  await hBad.manager.stop();

  console.log('background playback manager tests passed');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
