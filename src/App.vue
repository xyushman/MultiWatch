<template>
  <div class="app" :data-theme="theme">
    <AppHeader
      ref="headerEl"
      @share="handleShare"
      @clearAll="handleClearAll"
      @openScreens="screensOpen = true"
      @openSettings="settingsOpen = true"
    />
    <VideoGrid v-if="wallReady" @focus-add="focusUrlInput" />
    <ScreenSetup
      :open="screensOpen"
      :first-run="firstRun"
      @close="screensOpen = false"
    />
    <AppSettings
      :open="settingsOpen"
      @close="settingsOpen = false"
      @openProxyPool="handleOpenProxyPool"
    />
    <ProxyPoolModal :open="proxyPoolOpen" @close="proxyPoolOpen = false" />
    <LoopStatus />
    <BackgroundStatus />
    <ScreenProxyStatus />
    <ToastNotification />
  </div>
</template>

<script setup>
import { computed, onMounted, ref, watch } from 'vue';
import AppHeader from './components/AppHeader.vue';
import VideoGrid from './components/VideoGrid.vue';
import ScreenSetup from './components/ScreenSetup.vue';
import AppSettings from './components/AppSettings.vue';
import ProxyPoolModal from './components/ProxyPoolModal.vue';
import LoopStatus from './components/LoopStatus.vue';
import BackgroundStatus from './components/BackgroundStatus.vue';
import ScreenProxyStatus from './components/ScreenProxyStatus.vue';
import ToastNotification from './components/ToastNotification.vue';
import { useTheme } from './composables/useTheme.js';
import { useToast } from './composables/useToast.js';
import { useKeepAwake } from './composables/useKeepAwake.js';
import { useRotation } from './composables/useRotation.js';
import { useResume } from './composables/useResume.js';
import { useLoopMode } from './composables/useLoopMode.js';
import { useCloudSync } from './composables/useCloudSync.js';
import { useScreenProxy } from './composables/useScreenProxy.js';
import {
  initBackgroundSync,
  useBackgroundSync,
  adoptBackgroundVideo,
  syncBackgroundForStore,
  disableBackgroundPlayback,
} from './composables/useBackgroundSync.js';
import { initWorkerReporter } from './composables/useWorkerReporter.js';
import { useVideosStore } from './stores/videos.js';

const { theme } = useTheme();
const { success, info } = useToast();
const store = useVideosStore();

const { init: initKeepAwake } = useKeepAwake();
const { init: initRotation, epoch: rotationEpoch } = useRotation();
const { init: initResume } = useResume();
const { init: initLoop, enabled: loopModeEnabled, setEnabled: setLoopEnabled } = useLoopMode();
const { init: initCloudSync, clearRemote } = useCloudSync();
const {
  isScreenWindow,
  singleVideo,
  init: initScreenProxy,
  rotateNow: rotateScreenProxyNow,
} = useScreenProxy();

// In a dedicated `?screen=N` window every proxy signal is per screen: the
// rotation timer moves only that screen's proxy and video changes are handled
// by useScreenProxy (POST /api/proxies/screen/N/change). The shared wall-route
// rotation below is only for the normal multi-panel wall.
const headerEl = ref(null);
const screensOpen = ref(false);
const settingsOpen = ref(false);
const proxyPoolOpen = ref(false);
// The wall stays unmounted until the first background-playback snapshot is
// known, so a reopened tab builds its iframes once at the live position
// instead of starting at 0 and then remounting.
const wallReady = ref(false);
let appBooted = false;
let syncingBackground = false;

// While loop mode is on, the server workers must follow the wall: replacing
// or removing the video, switching mirror mode, and changing the screen count
// reach /api/playback/config right away instead of waiting for the video to
// end or a page reload. A wall that is no longer a valid single-video loop
// stops the background workers.
let bgConfigTimer = null;
watch(
  () => [
    store.videos.map((v) => `${v.type}:${v.sourceId}`).join(','),
    store.screenCount,
    store.mirrorMode,
  ].join('|'),
  () => {
    if (!appBooted || isScreenWindow.value || !loopModeEnabled.value) return;
    if (useBackgroundSync().workerParams.worker) return;
    if (bgConfigTimer) clearTimeout(bgConfigTimer);
    bgConfigTimer = setTimeout(async () => {
      bgConfigTimer = null;
      if (syncingBackground) return;
      const list = store.videos || [];
      const count = Math.max(1, Math.round(Number(store.screenCount) || 1));
      const single = list.length === 1 && list[0].type === 'youtube';
      const mirrored = store.mirrorMode
        && list.length > 0
        && list.length === count
        && list.every((v) => v.type === 'youtube' && v.sourceId === list[0].sourceId);
      syncingBackground = true;
      try {
        if (!single && !mirrored) {
          await disableBackgroundPlayback();
          return;
        }
        const loop = useLoopMode();
        await syncBackgroundForStore(store, {
          enabled: true,
          proxyCount: loop.proxyCount.value,
          retrySeconds: loop.retrySeconds.value,
        }, { adopt: false });
      } catch { /* transient network error; next poll/sync retries */ }
      finally {
        syncingBackground = false;
      }
    }, 500);
  },
);

// When the operator starts loop mode on the wall, hand playback to the
// server's background workers (video + screens + proxy settings). When loop
// mode is switched off, stop the workers so they do not keep playing behind
// the cleared/static wall. Dedicated screen windows and worker pages never
// drive this; only the main wall owns the background config.
watch(loopModeEnabled, async (on) => {
  if (!appBooted || syncingBackground || isScreenWindow.value) return;
  if (useBackgroundSync().workerParams.worker) return;
  syncingBackground = true;
  try {
    if (on) {
      const loop = useLoopMode();
      await syncBackgroundForStore(store, {
        enabled: true,
        proxyCount: loop.proxyCount.value,
        retrySeconds: loop.retrySeconds.value,
      });
    } else {
      await disableBackgroundPlayback();
    }
  } finally {
    syncingBackground = false;
  }
});

// Each stream rotation also advances the local proxy pool when its server is
// running (static deployments have no /api/proxies; that failure stays silent).
// A screen window with a single video must not rotate on a timer: that would
// restart the player (and spam watch time). Only a video change rotates there.
watch(rotationEpoch, (epoch) => {
  if (!epoch) return;
  if (isScreenWindow.value) {
    if (singleVideo.value) return;
    rotateScreenProxyNow('rotation');
    return;
  }
  rotatePoolForRotation();
});

// Each new pasted URL is another wall change; advance the pool egress too so
// a fresh exit is used. Static deployments have no /api/proxies; stays silent.
// Screen windows get this per screen from useScreenProxy instead.
let previousSource = store.mirrorSource;
watch(
  () => store.mirrorSource,
  (next, prev) => {
    const before = prev ?? previousSource;
    previousSource = next;
    if (!next || !before || next === before) return;
    if (isScreenWindow.value) return;
    rotatePoolForRotation();
  },
);

async function rotatePoolForRotation() {
  try {
    const res = await fetch('/api/proxies/rotate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ reason: 'rotation' }),
    });
    if (!res.ok) return;
    const data = await res.json();
    if (data?.active?.title) info(`Proxy pool rotated to ${data.active.title}.`);
  } catch { /* no local pool */ }
}

function handleOpenProxyPool() {
  settingsOpen.value = false;
  proxyPoolOpen.value = true;
}

const firstRun = computed(
  () => store.screenCount === null && store.videos.length === 0
);

onMounted(async () => {
  initKeepAwake();
  initRotation();
  initResume();

  // Remember the run total before anything loads, so a restored wall (saved
  // session, share link, or cloud state) is counted exactly once instead of
  // once per load path. addVideo() counts an explicit paste itself.
  const runsAtStart = store.totalRuns;

  // Prefer URL params over localStorage
  const loadedFromUrl = store.loadFromUrl();
  if (loadedFromUrl) {
    info(`Loaded ${store.videos.length} video${store.videos.length === 1 ? '' : 's'} from shared link.`);
  }

  // Existing sessions from before screen counts existed: assume one slot per video.
  if (store.screenCount === null && store.videos.length) {
    store.setScreenCount(Math.max(1, store.videos.length));
  }

  // Mirror mode with a remembered source but an older screen count: make sure
  // the whole wall is filled on load. Skip the rebuild (and the iframe
  // remount) when the saved wall already matches the configured count.
  if (store.mirrorMode && store.mirrorSource) {
    const target = store.screenCount ?? 12;
    if (store.videos.length !== target || store.screenCount === null) {
      store.setScreenCount(target);
    }
  }

  // Loop mode (24/7): watch the single video's player for its end event.
  initLoop(store);

  // Background playback: a normal tab loads the server snapshot (bounded wait)
  // so its panels can open at the workers' current positions; a background
  // worker page starts its position reporter. Serverless/offline degrades to
  // the previous purely client-side behaviour.
  const bg = useBackgroundSync();
  await initBackgroundSync(store);
  wallReady.value = true;

  if (bg.workerParams.worker) {
    initWorkerReporter(store);
    // The worker page gates its own iframe behind screen N's dedicated proxy
    // bridge and seeds its video key without rotating on a reload.
    await initScreenProxy(store);
    return;
  }

  // A normal visit (reopened tab, another device, empty localStorage) adopts
  // the wall the server's background workers are actually playing. An explicit
  // share link without loop mode stays the wall that link asked for.
  const explicitWall = loadedFromUrl && !loopModeEnabled.value;
  let bgAdopted = false;
  if (bg.enabled.value && !explicitWall) bgAdopted = adoptBackgroundVideo(store);

  // Dedicated `?screen=N` window: attach to this screen's proxy bridge, seed
  // its video key (no rotation on reload) and gate the iframe until the proxy
  // is assigned. A wall window without `?screen=` is a no-op here.
  await initScreenProxy(store);

  // Share/follow the wall through the server. A share link, a screen window
  // or a loop-mode player is an explicit view: it must not adopt - or
  // overwrite - the server's saved wall. A background-managed visit is owned
  // by the background config instead, so the stale shared wall must not
  // replace the workers' wall either.
  const bgManagedView = bg.enabled.value && !explicitWall;
  const isolatedView = loadedFromUrl || loopModeEnabled.value || isScreenWindow.value || bgManagedView;
  const adopted = await initCloudSync(store, {
    adopt: !isolatedView,
    push: !isolatedView,
  });

  // Cloud sync may have replaced the local wall; keep mirroring the workers.
  if (bgManagedView && adoptBackgroundVideo(store)) bgAdopted = true;

  // Loop mode enabled on the wall (saved setting or URL `loop=1`): make the
  // server's background workers own the same video/screens/proxy settings so
  // closing this tab does not stop playback and every screen rotates on end.
  if (loopModeEnabled.value && !isScreenWindow.value) {
    const loop = useLoopMode();
    syncingBackground = true;
    try {
      await syncBackgroundForStore(store, {
        enabled: true,
        proxyCount: loop.proxyCount.value,
        retrySeconds: loop.retrySeconds.value,
      });
    } finally {
      syncingBackground = false;
    }
    if (bg.enabled.value && adoptBackgroundVideo(store)) bgAdopted = true;
  }
  appBooted = true;

  // Count this wall start once. If something was added during load (which
  // already counted its own run), the total would have changed — don't add a
  // second count for the same start. Changing screens or rotating never counts.
  if ((store.mirrorSource || store.videos.length) && store.totalRuns === runsAtStart) {
    store.recordCurrentRun();
  }

  // First visit with nothing saved and nothing adopted: ask for a screen count.
  if (!isolatedView && !adopted && !bgAdopted && store.screenCount === null && !store.videos.length) {
    screensOpen.value = true;
  }
});

function focusUrlInput() {
  headerEl.value?.focusInput();
}

async function handleShare() {
  if (!store.videos.length) {
    info('Add some videos first before sharing.');
    return;
  }
  const url = store.encodeToUrl();
  try {
    await navigator.clipboard.writeText(url);
    success('Shareable link copied to clipboard!');
  } catch {
    // Fallback for browsers that deny clipboard access
    prompt('Copy this shareable link:', url);
  }
}

async function handleClearAll() {
  if (!store.videos.length) return;
  const count = store.videos.length;
  store.clearAll();
  // A dedicated screen window or a background worker page is a viewer, not
  // the owner of the server wall: clearing it never stops background playback
  // or wipes the shared wall for other tabs.
  const viewerOnly = isScreenWindow.value || useBackgroundSync().workerParams.worker;
  if (!viewerOnly) {
    try { await clearRemote(); } catch { /* offline */ }
    try { await disableBackgroundPlayback(); } catch { /* no playback API */ }
    setLoopEnabled(false);
  }
  info(`Removed ${count} video${count === 1 ? '' : 's'}.`);
}
</script>

<style scoped>
.app {
  display: flex;
  flex-direction: column;
  min-height: 100dvh;
}
</style>
