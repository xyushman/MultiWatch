<template>
  <div
    class="video-panel"
    :class="[`video-panel--${video.type}`, { 'video-panel--soloed': isSoloed, 'video-panel--muted': video.muted && hasSolo }]"
    :style="panelStyle"
    role="region"
    :aria-label="`${video.label} video panel`"
  >
    <!-- Resize handle (top-left drag for sortable) -->
    <div class="video-panel__drag-handle" title="Drag to reorder">
      <svg width="12" height="12" viewBox="0 0 20 20" fill="currentColor" aria-hidden="true">
        <circle cx="7" cy="4" r="1.5"/><circle cx="13" cy="4" r="1.5"/>
        <circle cx="7" cy="10" r="1.5"/><circle cx="13" cy="10" r="1.5"/>
        <circle cx="7" cy="16" r="1.5"/><circle cx="13" cy="16" r="1.5"/>
      </svg>
    </div>

    <!-- Platform badge -->
    <div class="video-panel__badge" :style="{ '--platform-color': video.color }">
      {{ video.label }}
    </div>

    <!-- Local run counter (how often this source was started on this device) -->
    <div
      v-if="runCount > 0"
      class="video-panel__runs"
      :title="`Started ${runCount} time${runCount === 1 ? '' : 's'} on this device`"
    >
      &#9654; {{ runCount }}
    </div>

    <!-- Iframe (held back while this screen's proxy is being assigned/rotated) -->
    <div v-if="embedUrl && (proxyWaiting || playbackWaiting)" class="video-panel__embed video-panel__embed--proxy" role="status" aria-live="polite">
      <span>{{ proxyWaiting ? proxyWaitingLabel : 'Syncing background playback' }}</span>
    </div>
    <div v-else-if="embedUrl" class="video-panel__embed">
      <iframe
        ref="iframeEl"
        :key="iframeKey"
        :src="embedUrl"
        :title="`${video.label}: ${video.sourceId}`"
        allow="autoplay; fullscreen; picture-in-picture; clipboard-write; encrypted-media"
        allowfullscreen
        class="video-panel__iframe"
        loading="eager"
        @load="syncMute"
      />
    </div>
    <div v-else class="video-panel__embed video-panel__embed--missing">
      <span>Unsupported video link</span>
    </div>

    <!-- Controls overlay (shown on hover) -->
    <div class="video-panel__controls" aria-label="Video controls">
      <!-- Solo Audio -->
      <button
        class="panel-btn"
        :class="{ 'panel-btn--active': isSoloed }"
        :title="isSoloed ? 'Remove audio solo' : 'Solo audio (mute others)'"
        :aria-label="isSoloed ? 'Remove audio solo' : 'Solo audio (mute others)'"
        @click="$emit('solo', video.id)"
      >
        <svg v-if="!video.muted || isSoloed" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/>
          <path d="M19.07 4.93a10 10 0 0 1 0 14.14"/>
          <path d="M15.54 8.46a5 5 0 0 1 0 7.07"/>
        </svg>
        <svg v-else width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/>
          <line x1="23" y1="9" x2="17" y2="15"/><line x1="17" y1="9" x2="23" y2="15"/>
        </svg>
      </button>

      <!-- Reload -->
      <button
        class="panel-btn"
        title="Reload video"
        aria-label="Reload video"
        @click="reload"
      >
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <polyline points="23 4 23 10 17 10"/>
          <path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10"/>
        </svg>
      </button>

      <!-- Close -->
      <button
        class="panel-btn panel-btn--danger"
        title="Remove video"
        aria-label="Remove video"
        @click="$emit('remove', video.id)"
      >
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/>
        </svg>
      </button>
    </div>

    <!-- Muted overlay indicator -->
    <Transition name="fade">
      <div v-if="video.muted && hasSolo && !isSoloed" class="video-panel__muted-overlay" aria-hidden="true">
        <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
          <polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/>
          <line x1="23" y1="9" x2="17" y2="15"/><line x1="17" y1="9" x2="23" y2="15"/>
        </svg>
        <span>Muted</span>
      </div>
    </Transition>
  </div>
</template>

<script setup>
import { ref, computed, watch, onUnmounted } from 'vue';
import { useEmbedFactory } from '../composables/useEmbedFactory.js';
import { useRotation } from '../composables/useRotation.js';
import { useResume } from '../composables/useResume.js';
import { useLoopMode } from '../composables/useLoopMode.js';
import { useScreenProxy, videoKeyFor } from '../composables/useScreenProxy.js';
import {
  isManagedBackgroundView,
  isBackgroundViewWaiting,
  backgroundStartAt,
  backgroundEpochFor,
} from '../composables/useBackgroundSync.js';

const props = defineProps({
  video:   { type: Object, required: true },
  isSoloed:{ type: Boolean, default: false },
  hasSolo: { type: Boolean, default: false },
  runCount:{ type: Number, default: 0 },
  width:   { type: String,  default: null },
  height:  { type: String,  default: null },
  // 0-based position on the wall; maps this panel to background screen N+1.
  panelIndex: { type: Number, default: 0 },
});

defineEmits(['remove', 'solo']);

const { buildEmbedUrl } = useEmbedFactory();
const { epoch, rotateUrl } = useRotation();
const { resumeToken } = useResume();
const { enabled: loopEnabled, loopEpoch } = useLoopMode();
const { isScreenWindow, gateReady, activeKey, singleVideo, status: proxyStatus } = useScreenProxy();

const reloadKey = ref(0);
const iframeEl = ref(null);

// Server-side background playback: this panel is a live mirror of the
// background worker for its screen. The iframe opens at the worker's current
// position and is remounted (at the new position) when the worker replays
// after rotating its proxy. Closing the tab never touches the worker.
const managedView = computed(() => isManagedBackgroundView(props.panelIndex, props.video));
const playbackWaiting = computed(() => isBackgroundViewWaiting(props.panelIndex, props.video));

// Dedicated screen windows (`?screen=N`) wait for their proxy before mounting
// the iframe: attach on page open, and on a video change let the server rotate
// only this screen's proxy first. The new video is then loaded exactly once,
// through the new exit, so watch time / view counts are not spammed by a
// reload or a double player start. If the pool is unavailable the gate stays
// open and the video plays anyway.
const proxyWaiting = computed(() => {
  if (!isScreenWindow.value) return false;
  if (!gateReady.value) return true;
  if (!singleVideo.value) return false;
  const key = videoKeyFor(props.video);
  return Boolean(key) && key !== activeKey.value;
});
const proxyWaitingLabel = computed(() => {
  if (proxyStatus.value === 'attaching' || !gateReady.value) return 'Attaching proxy…';
  return 'Switching proxy…';
});

// YouTube always loads muted so autoplay is allowed. Solo audio then unmutes
// the chosen player through the iframe API instead of reloading (and restarting)
// the video. Twitch/Kick use the muted URL parameter, so they reload on solo.
function postYoutubeCommand(func, args = []) {
  if (props.video.type !== 'youtube') return;
  const win = iframeEl.value?.contentWindow;
  if (!win) return;
  try {
    win.postMessage(
      JSON.stringify({ event: 'command', func, args }),
      'https://www.youtube.com'
    );
  } catch { /* iframe not ready */ }
}

function syncMute() {
  postYoutubeCommand(props.video.muted ? 'mute' : 'unMute');
}

let muteTimer = null;
watch(
  () => props.video.muted,
  () => {
    syncMute();
    clearTimeout(muteTimer);
    muteTimer = setTimeout(syncMute, 400);
  }
);

let resumeTimer = null;
let resumeRetryTimer = null;
// Returning to the tab: ask the player to continue in place. Never re-create
// the iframe here — that restarts the video and looks like a page reload,
// which is what happens when switching desktops or apps.
watch(resumeToken, () => {
  clearTimeout(resumeTimer);
  clearTimeout(resumeRetryTimer);
  resumeTimer = setTimeout(() => {
    syncMute();
    postYoutubeCommand('playVideo');
  }, 250);
  resumeRetryTimer = setTimeout(() => {
    syncMute();
    postYoutubeCommand('playVideo');
  }, 1500);
});

onUnmounted(() => {
  clearTimeout(resumeTimer);
  clearTimeout(resumeRetryTimer);
  clearTimeout(muteTimer);
});

// Rotation changes the URL (proxy + cache-buster) *and* the key, so the player
// is fully re-created instead of just navigating. Loop mode also bumps its own
// epoch after every proxy switch so replay always starts a fresh player.
// A background mirror remounts when the server reports a new worker replay
// epoch (and when it first becomes managed).
const iframeKey = computed(() => {
  const bgEpoch = managedView.value
    ? backgroundEpochFor(props.panelIndex, props.video)
    : null;
  return [
    props.video.id,
    reloadKey.value,
    epoch.value,
    loopEpoch.value,
    loopEnabled.value ? 'loop' : 'native',
    managedView.value ? `bg:${bgEpoch}` : 'view',
  ].join(':');
});

// Built only when the iframe key changes (and once on mount). Keeping this out
// of a computed is deliberate: the background position updates every poll,
// and a reactive src would navigate the iframe every couple of seconds.
const embedUrl = ref('');

function buildPlayerUrl() {
  const startAt = backgroundStartAt(props.panelIndex, props.video, {
    workerFirst: loopEpoch.value === 0,
  });
  let url = rotateUrl(buildEmbedUrl(props.video));
  if (loopEnabled.value || managedView.value) {
    try {
      // Disable native YouTube looping: loop mode (worker or server-managed)
      // needs the real `ended` event to rotate the proxy and replay.
      const parsed = new URL(url, window.location.href);
      parsed.searchParams.delete('loop');
      parsed.searchParams.delete('playlist');
      parsed.searchParams.set(
        '_loop',
        managedView.value ? `bg-${backgroundEpochFor(props.panelIndex, props.video)}` : String(loopEpoch.value),
      );
      if (startAt > 0) parsed.searchParams.set('start', String(startAt));
      url = parsed.toString();
    } catch { /* keep the URL as-is */ }
  } else if (startAt > 0) {
    try {
      const parsed = new URL(url, window.location.href);
      parsed.searchParams.set('start', String(startAt));
      url = parsed.toString();
    } catch { /* keep the URL as-is */ }
  }
  return url;
}

watch(
  iframeKey,
  () => { embedUrl.value = buildPlayerUrl(); },
  { immediate: true },
);

const panelStyle = computed(() => {
  const s = {};
  if (props.width)  s.width  = props.width;
  if (props.height) s.height = props.height;
  return s;
});

function reload() {
  reloadKey.value++;
}
</script>

<style scoped>
.video-panel {
  position: relative;
  background: var(--panel-bg);
  border-radius: var(--radius-lg);
  overflow: hidden;
  border: 1px solid var(--border);
  transition: box-shadow var(--transition), border-color var(--transition), opacity var(--transition);
  display: flex;
  flex-direction: column;
  min-height: 200px;
}

.video-panel:hover {
  box-shadow: var(--shadow-md);
  border-color: var(--surface-hover);
}

.video-panel--soloed {
  border-color: var(--accent);
  box-shadow: 0 0 0 2px var(--accent-dim), var(--shadow-md);
}

.video-panel--muted {
  opacity: 0.65;
}

/* Drag handle */
.video-panel__drag-handle {
  position: absolute;
  top: 8px;
  left: 8px;
  z-index: 5;
  color: rgba(255,255,255,0.45);
  cursor: grab;
  padding: 4px;
  border-radius: var(--radius-sm);
  transition: color var(--transition), background-color var(--transition);
  opacity: 0;
}
.video-panel:hover .video-panel__drag-handle {
  opacity: 1;
}
.video-panel__drag-handle:hover {
  color: rgba(255,255,255,0.9);
  background: rgba(0,0,0,0.4);
}
.video-panel__drag-handle:active { cursor: grabbing; }

/* Platform badge */
.video-panel__badge {
  position: absolute;
  top: 8px;
  left: 32px;
  z-index: 5;
  background: rgba(0,0,0,0.6);
  color: var(--platform-color, #fff);
  font-size: 0.68rem;
  font-weight: 600;
  padding: 3px 8px;
  border-radius: 99px;
  letter-spacing: 0.04em;
  text-transform: uppercase;
  opacity: 0;
  transition: opacity var(--transition);
  pointer-events: none;
}
.video-panel:hover .video-panel__badge {
  opacity: 1;
}

/* Local run counter */
.video-panel__runs {
  position: absolute;
  bottom: 8px;
  right: 8px;
  z-index: 5;
  background: rgba(0,0,0,0.6);
  color: rgba(255,255,255,0.85);
  font-size: 0.68rem;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
  padding: 3px 8px;
  border-radius: 99px;
  pointer-events: none;
}

/* Embed */
.video-panel__embed {
  flex: 1;
  position: relative;
  width: 100%;
  padding-bottom: 56.25%; /* 16:9 */
  height: 0;
}

.video-panel__iframe {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  border: none;
  display: block;
}

.video-panel__embed--missing {
  display: flex;
  align-items: center;
  justify-content: center;
  padding-bottom: 0;
  height: 100%;
  min-height: 200px;
  color: var(--text-muted);
  font-size: 0.8rem;
}

/* Controls (shown on hover) */
.video-panel__controls {
  position: absolute;
  top: 8px;
  right: 8px;
  z-index: 10;
  display: flex;
  gap: 4px;
  opacity: 0;
  transition: opacity var(--transition);
}
.video-panel:hover .video-panel__controls {
  opacity: 1;
}

.panel-btn {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 30px;
  height: 30px;
  border-radius: var(--radius-md);
  background: rgba(0,0,0,0.65);
  border: 1px solid rgba(255,255,255,0.12);
  color: rgba(255,255,255,0.8);
  cursor: pointer;
  transition: background-color var(--transition), color var(--transition);
  backdrop-filter: blur(4px);
}
.panel-btn:hover { background: rgba(0,0,0,0.85); color: #fff; }

.panel-btn--active {
  background: var(--accent-dim);
  border-color: var(--accent);
  color: var(--accent);
}
.panel-btn--active:hover {
  background: rgba(124,92,252,0.3);
}

.panel-btn--danger:hover { background: rgba(255,85,85,0.7); color: #fff; }

/* Muted overlay */
.video-panel__muted-overlay {
  position: absolute;
  inset: 0;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 6px;
  background: rgba(0,0,0,0.45);
  color: rgba(255,255,255,0.7);
  font-size: 0.75rem;
  font-weight: 500;
  pointer-events: none;
  z-index: 4;
}

/* Soft full-panel placeholder while a screen proxy is being assigned. */
.video-panel__embed--proxy {
  background: #0b0b0e;
  color: rgba(255, 255, 255, 0.55);
  font-size: 0.8rem;
  letter-spacing: 0.02em;
  animation: proxy-wait 1.4s ease-in-out infinite;
}
@keyframes proxy-wait {
  0%, 100% { opacity: 0.75; }
  50% { opacity: 0.4; }
}

/* ── Mobile: always show controls ───────────────────────────────────────── */
@media (max-width: 768px) {
  .video-panel__controls { opacity: 1; }
  .video-panel__badge    { opacity: 1; }
  .video-panel__drag-handle { display: none; }
}
</style>
