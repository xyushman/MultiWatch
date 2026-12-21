<template>
  <div
    v-if="isScreenWindow"
    class="screen-proxy"
    :class="[`screen-proxy--${status}`, { 'screen-proxy--expanded': expanded }]"
    role="status"
    aria-live="polite"
  >
    <button
      class="screen-proxy__pill"
      type="button"
      :title="tooltip"
      @click="expanded = !expanded"
    >
      <span class="screen-proxy__dot" aria-hidden="true" />
      <span class="screen-proxy__label">{{ shortLabel }}</span>
      <span v-if="bridgePort" class="screen-proxy__port">:{{ bridgePort }}</span>
    </button>

    <div v-if="expanded" class="screen-proxy__panel">
      <p v-if="assignmentTitle" class="screen-proxy__detail">{{ assignmentTitle }}</p>
      <p v-if="error" class="screen-proxy__error">{{ error }}</p>
      <div class="screen-proxy__actions">
        <button type="button" class="screen-proxy__button" :disabled="rotating" @click="onRotate">
          {{ rotating ? 'Rotating…' : 'Rotate proxy now' }}
        </button>
        <span class="screen-proxy__hint">Video change rotates automatically.</span>
      </div>
      <ul v-if="log.length" class="screen-proxy__log">
        <li v-for="(entry, i) in log.slice(0, 6)" :key="`${entry.at}-${i}`" :class="`is-${entry.kind}`">
          {{ time(entry.at) }} · {{ entry.message }}
        </li>
      </ul>
    </div>
  </div>
</template>

<script setup>
import { computed, ref } from 'vue';
import { useScreenProxy } from '../composables/useScreenProxy.js';

const { screenNumber, status, error, bridge, assignment, log, rotatingNow, isScreenWindow, statusLabel, rotateNow } = useScreenProxy();
const expanded = ref(false);

const bridgePort = computed(() => bridge.value?.port || assignment.value?.bridgePort || null);
const shortLabel = computed(() => statusLabel.value);
const assignmentTitle = computed(() => {
  const card = assignment.value;
  if (!card) return '';
  if (card.kind === 'direct') return 'Direct (no proxy)';
  if (card.kind === 'tor') return 'Tor isolated circuit';
  const entry = card.entry;
  if (!entry) return card.id ? `Proxy ${card.id}` : '';
  const place = [entry.exitCity, entry.exitCountry].filter(Boolean).join(', ');
  return `${entry.title || 'Proxy'}${entry.exitIp ? ` · ${entry.exitIp}` : ''}${place ? ` · ${place}` : ''}`;
});
const tooltip = computed(() => {
  if (status.value === 'unavailable') return error.value || 'Proxy pool is not available; this screen plays without a pool proxy.';
  if (error.value) return error.value;
  return `${statusLabel.value}. Click for screen proxy details.`;
});

async function onRotate() {
  await rotateNow('manual');
}

function time(ms) {
  try {
    return new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  } catch {
    return '';
  }
}
</script>

<style scoped>
.screen-proxy {
  position: fixed;
  left: 12px;
  bottom: 12px;
  z-index: 60;
  font-size: 0.72rem;
  color: var(--text-muted, #b6bac6);
  max-width: min(360px, calc(100vw - 24px));
}
.screen-proxy__pill {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  padding: 6px 11px;
  border-radius: 999px;
  border: 1px solid rgba(255, 255, 255, 0.14);
  background: rgba(12, 12, 16, 0.82);
  color: inherit;
  backdrop-filter: blur(6px);
  cursor: pointer;
  font: inherit;
  max-width: 100%;
}
.screen-proxy__label {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.screen-proxy__port {
  opacity: 0.6;
  font-variant-numeric: tabular-nums;
}
.screen-proxy__dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: #f5a524;
  flex: none;
}
.screen-proxy--attached .screen-proxy__dot { background: #35c759; }
.screen-proxy--unavailable .screen-proxy__dot,
.screen-proxy--error .screen-proxy__dot { background: #ff5555; }
.screen-proxy__panel {
  margin-top: 8px;
  padding: 10px 12px;
  border-radius: 10px;
  border: 1px solid rgba(255, 255, 255, 0.12);
  background: rgba(12, 12, 16, 0.94);
  display: flex;
  flex-direction: column;
  gap: 7px;
}
.screen-proxy__detail { margin: 0; color: #e6e8ef; }
.screen-proxy__error { margin: 0; color: #ff7b7b; }
.screen-proxy__actions { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.screen-proxy__button {
  padding: 4px 9px;
  border-radius: 6px;
  border: 1px solid rgba(255, 255, 255, 0.18);
  background: transparent;
  color: #e6e8ef;
  font: inherit;
  cursor: pointer;
}
.screen-proxy__button:disabled { opacity: 0.5; cursor: default; }
.screen-proxy__hint { opacity: 0.65; }
.screen-proxy__log {
  margin: 0;
  padding: 0;
  list-style: none;
  display: flex;
  flex-direction: column;
  gap: 3px;
  max-height: 120px;
  overflow: auto;
}
.screen-proxy__log li { opacity: 0.8; line-height: 1.35; }
.screen-proxy__log li.is-error { color: #ff8a8a; }
</style>
