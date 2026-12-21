import { getWorkerParams, isBackgroundWorkerPage } from './useBackgroundSync.js';
import { useLoopMode } from './useLoopMode.js';

/**
 * Heartbeat for a server-managed background worker page (`?bg=1`).
 *
 * Posts the YouTube player's live position, duration and state plus loop
 * phase/result to POST /api/playback/report. The server stores the position so
 * a tab opened later resumes from it, and watches the loop phase/result to
 * expose what the background screen is doing (and to remount clients after a
 * proxy rotation).
 */

const MAX_DETAIL = 240;

let started = false;
let timer = null;
let sending = false;
let storeRef = null;

function text(value, max = MAX_DETAIL) {
  return typeof value === 'string' ? value.slice(0, max) : null;
}

function finite(value, fallback = null) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

async function sendReport() {
  if (sending || !storeRef) return;
  const params = getWorkerParams();
  if (!params.worker) return;
  const video = storeRef.videos?.[0];
  if (!video?.type || !video?.sourceId) return;
  const loop = useLoopMode();
  const info = loop.playerInfo?.value || {};
  const result = loop.lastResult?.value;

  // The worker page may be resynced from the server's wall config, so read
  // the live params (session/screen) from the URL each tick just in case.
  const liveParams = getWorkerParams();
  const body = {
    screen: liveParams.screen,
    session: liveParams.session,
    videoKey: `${video.type}:${video.sourceId}`,
    currentTime: Math.max(0, finite(info.currentTime, 0)),
    duration: Math.max(0, finite(info.duration, 0)),
    playerState: Number.isInteger(info.playerState) ? info.playerState : null,
    phase: loop.phase?.value || 'waiting',
    detail: text(loop.detail?.value || ''),
    cycles: Math.max(0, Math.round(finite(loop.cycles?.value, 0))),
    lastResult: result && typeof result === 'object'
      ? {
          ok: result.ok === true,
          at: finite(result.at, Date.now()),
          error: text(result.error),
          exitIp: text(result.exitIp, 80),
          exitPlace: text(result.exitPlace, 80),
          activeTitle: text(result.activeTitle, 120),
          previousExitIp: text(result.previousExitIp, 80),
          verified: finite(result.verified, null),
          tested: finite(result.tested, null),
          elapsedMs: finite(result.elapsedMs, null),
        }
      : null,
  };

  sending = true;
  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 4000);
    try {
      const response = await fetch('/api/playback/report', {
        method: 'POST',
        cache: 'no-store',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      if (!response.ok) {
        // A stale worker (session replaced after a config change/restart) is
        // simply ignored; the server terminates it during reconciliation.
      }
    } finally {
      clearTimeout(timeout);
    }
  } catch {
    /* server briefly unavailable; the next tick retries */
  } finally {
    sending = false;
  }
}

export function initWorkerReporter(store) {
  if (!isBackgroundWorkerPage() || started) return started;
  started = true;
  storeRef = store;
  // The first report waits briefly for the iframe/player to boot; after that
  // one second is frequent enough for a reopened tab to land within ~1s.
  sendReport();
  timer = setInterval(() => { sendReport().catch(() => {}); }, 1000);
  return true;
}

export function stopWorkerReporter() {
  if (timer) clearInterval(timer);
  timer = null;
  started = false;
}
