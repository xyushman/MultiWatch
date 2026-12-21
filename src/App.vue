<template>
  <div class="app" :data-theme="theme">
    <AppHeader
      ref="headerEl"
      @share="handleShare"
      @clearAll="handleClearAll"
      @openScreens="screensOpen = true"
      @openSettings="settingsOpen = true"
    />
    <VideoGrid @focus-add="focusUrlInput" />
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
import { useVideosStore } from './stores/videos.js';

const { theme } = useTheme();
const { success, info } = useToast();
const store = useVideosStore();

const { init: initKeepAwake } = useKeepAwake();
const { init: initRotation, epoch: rotationEpoch } = useRotation();
const { init: initResume } = useResume();
const { init: initLoop, enabled: loopModeEnabled } = useLoopMode();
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

  // Dedicated `?screen=N` window: attach to this screen's proxy bridge, seed
  // its video key (no rotation on reload) and gate the iframe until the proxy
  // is assigned. A wall window without `?screen=` does nothing here.
  await initScreenProxy(store);

  // Share/follow the wall through the server. A share link, a screen window
  // or a loop-mode player is an explicit one-off view: it must not adopt - or
  // overwrite - the server's saved wall (otherwise a reload would replace the
  // single looping video with whatever wall the server still holds).
  const isolatedView = loadedFromUrl || loopModeEnabled.value || isScreenWindow.value;
  const adopted = await initCloudSync(store, {
    adopt: !isolatedView,
    push: !isolatedView,
  });

  // Count this wall start once. If something was added during load (which
  // already counted its own run), the total would have changed — don't add a
  // second count for the same start. Changing screens or rotating never counts.
  if ((store.mirrorSource || store.videos.length) && store.totalRuns === runsAtStart) {
    store.recordCurrentRun();
  }

  // First visit with nothing saved and nothing adopted: ask for a screen count.
  if (!isolatedView && !adopted && store.screenCount === null && !store.videos.length) {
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
  await clearRemote();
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
