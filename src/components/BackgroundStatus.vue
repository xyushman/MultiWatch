<template>
  <div
    v-if="visible"
    class="bg-status"
    :class="[`bg-status--${overall}`, { 'bg-status--expanded': expanded }]"
    role="status"
    aria-live="polite"
  >
    <button class="bg-status__pill" type="button" @click="expanded = !expanded">
      <span class="bg-status__dot" aria-hidden="true" />
      <span class="bg-status__label">{{ summary }}</span>
    </button>

    <div v-if="expanded" class="bg-status__panel">
      <p class="bg-status__detail">{{ detail }}</p>
      <p v-if="snapshotError" class="bg-status__error">{{ snapshotError }}</p>
      <ul class="bg-status__screens">
        <li v-for="w in workers" :key="w.screen" class="bg-status__screen" :class="`is-${w.state}`">
          <span class="bg-status__screen-id">Screen {{ w.screen }}</span>
          <span class="bg-status__screen-state">{{ w.state }}</span>
          <span class="bg-status__screen-meta">
            {{ clock(w.position) }}
            <template v-if="w.playback?.duration"> / {{ clock(w.playback.duration) }}</template>
            · cycle {{ w.playback?.cycles || 0 }}
            <template v-if="w.playback?.lastResult?.exitIp"> · exit {{ w.playback.lastResult.exitIp }}</template>
          </span>
          <span v-if="w.error || w.playback?.error" class="bg-status__screen-error">
            {{ w.error || w.playback?.error }}
          </span>
        </li>
      </ul>
      <p class="bg-status__hint">
        Server-side workers play through this screen's own proxy and keep going when every tab is closed.
        Opening the app attaches at their live position. Each screen rotates its proxy when its video ends.
      </p>
      <div v-if="!viewerOnly" class="bg-status__actions">
        <button type="button" class="bg-status__button" :disabled="stopping" @click="stop">
          {{ stopping ? 'Stopping…' : 'Stop background playback' }}
        </button>
      </div>
    </div>
  </div>
</template>

<script setup>
import { computed, ref } from 'vue';
import { useBackgroundSync } from '../composables/useBackgroundSync.js';
import { useLoopMode } from '../composables/useLoopMode.js';
import { useScreenProxy } from '../composables/useScreenProxy.js';

const expanded = ref(false);
const stopping = ref(false);

const { enabled, video, screens, snapshot, isWorker, lastError } = useBackgroundSync();
const { isScreenWindow } = useScreenProxy();
const { setEnabled: setLoopEnabled } = useLoopMode();

const workers = computed(() => (Array.isArray(screens.value) ? screens.value : []));
const viewerOnly = computed(() => isWorker || isScreenWindow.value);
const visible = computed(() => !isWorker && enabled.value && Boolean(video.value?.sourceId));
const snapshotError = computed(() => snapshot.value?.error || lastError.value || null);

const overall = computed(() => {
  const list = workers.value;
  if (!list.length) return 'starting';
  if (list.some((w) => w.state === 'cycling' || w.state === 'retrying')) return 'cycling';
  if (list.some((w) => w.state === 'playing')) return 'playing';
  if (list.every((w) => w.state === 'error')) return 'error';
  return 'starting';
});

const summary = computed(() => {
  const count = workers.value.length || snapshot.value?.screens || 1;
  const verb = overall.value === 'cycling' ? 'rotating proxies'
    : overall.value === 'error' ? 'needs attention'
      : overall.value === 'playing' ? 'playing' : 'starting';
  return `Background · ${count} screen${count === 1 ? '' : 's'} ${verb}`;
});

const detail = computed(() => {
  const v = video.value;
  const label = v?.sourceId ? `youtube:${v.sourceId}` : 'video';
  if (overall.value === 'cycling') {
    return `Background ${label} is between plays: verifying fresh proxies and rotating this screen's egress before replaying.`;
  }
  if (overall.value === 'playing') {
    return `Background ${label} plays server-side with no tab open. Tabs opened now resume at the reported positions.`;
  }
  if (snapshotError.value) return snapshotError.value;
  if (overall.value === 'error') {
    const reason = workers.value.find((w) => w.error)?.error || workers.value[0]?.error;
    return `Background ${label} workers failed to start${reason ? `: ${reason}` : ''}. Open the browser console on the server container for details.`;
  }
  return `Background ${label} workers are starting.`;
});

function clock(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return '0:00';
  const total = Math.floor(n);
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
}

async function stop() {
  if (stopping.value) return;
  stopping.value = true;
  try {
    const res = await fetch('/api/playback/config', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ enabled: false }),
    });
    if (res.ok) setLoopEnabled(false);
  } catch { /* offline: nothing to stop */ }
  finally { stopping.value = false; }
}
</script>

<style scoped>
.bg-status {
  position: fixed;
  left: 14px;
  bottom: 62px;
  z-index: 61;
  font-size: 0.74rem;
  color: #e6e8ef;
}
.bg-status__pill {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  padding: 6px 12px;
  border: 1px solid rgba(255, 255, 255, 0.14);
  border-radius: 999px;
  background: rgba(16, 18, 26, 0.86);
  color: inherit;
  font: inherit;
  cursor: pointer;
  backdrop-filter: blur(8px);
}
.bg-status__dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: #8a91a6;
}
.bg-status--playing .bg-status__dot { background: #45d483; box-shadow: 0 0 6px rgba(69, 212, 131, 0.7); }
.bg-status--cycling .bg-status__dot { background: #ffb347; animation: bg-pulse 1.1s ease-in-out infinite; }
.bg-status--error .bg-status__dot { background: #ff5555; }
.bg-status__panel {
  margin-top: 8px;
  width: min(360px, calc(100vw - 28px));
  padding: 11px 12px;
  border: 1px solid rgba(255, 255, 255, 0.12);
  border-radius: 10px;
  background: rgba(16, 18, 26, 0.94);
  backdrop-filter: blur(10px);
  box-shadow: 0 10px 30px rgba(0, 0, 0, 0.35);
}
.bg-status__detail { margin: 0 0 8px; line-height: 1.45; }
.bg-status__error { margin: 0 0 8px; color: #ff9a9a; line-height: 1.4; }
.bg-status__screens {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 5px;
  max-height: 180px;
  overflow: auto;
}
.bg-status__screen {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 4px 8px;
  padding: 5px 7px;
  border-radius: 7px;
  background: rgba(255, 255, 255, 0.045);
}
.bg-status__screen-id { font-weight: 600; }
.bg-status__screen-state { color: #9aa3b8; text-transform: capitalize; }
.bg-status__screen.is-playing .bg-status__screen-state { color: #6fe3a0; }
.bg-status__screen.is-cycling .bg-status__screen-state,
.bg-status__screen.is-retrying .bg-status__screen-state { color: #ffc46b; }
.bg-status__screen.is-error .bg-status__screen-state { color: #ff8a8a; }
.bg-status__screen-meta { margin-left: auto; color: #b9c0d2; font-variant-numeric: tabular-nums; }
.bg-status__screen-error { flex-basis: 100%; color: #ff9a9a; font-size: 0.68rem; line-height: 1.35; overflow-wrap: anywhere; }
.bg-status__hint { margin: 9px 0 0; color: #9aa3b8; line-height: 1.45; font-size: 0.68rem; }
.bg-status__actions { margin-top: 9px; display: flex; justify-content: flex-end; }
.bg-status__button {
  padding: 5px 10px;
  border: 1px solid rgba(255, 85, 85, 0.4);
  border-radius: 6px;
  background: transparent;
  color: #ff8a8a;
  font: inherit;
  cursor: pointer;
}
.bg-status__button:hover { background: rgba(255, 85, 85, 0.12); }
.bg-status__button:disabled { opacity: 0.5; cursor: default; }
@keyframes bg-pulse {
  0%, 100% { opacity: 1; }
  50% { opacity: 0.35; }
}
@media (max-width: 640px) {
  .bg-status { bottom: 74px; left: 8px; }
  .bg-status__panel { width: calc(100vw - 16px); }
}
</style>
