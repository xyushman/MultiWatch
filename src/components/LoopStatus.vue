<template>
  <div
    v-if="enabled"
    class="loop-status"
    :class="[
      `loop-status--${phase}`,
      { 'loop-status--expanded': expanded, 'loop-status--alarm': phase === 'unsupported' || phase === 'retrying' },
    ]"
    role="status"
    aria-live="polite"
  >
    <button class="loop-status__pill" type="button" @click="expanded = !expanded">
      <span class="loop-status__dot" aria-hidden="true" />
      <span class="loop-status__label">{{ statusLabel }}</span>
      <span v-if="proxyCount" class="loop-status__meta">{{ proxyCount }} proxies · {{ cycles }} cycle{{ cycles === 1 ? '' : 's' }}</span>
    </button>

    <div v-if="expanded" class="loop-status__panel">
      <p class="loop-status__detail">{{ detail }}</p>
      <p v-if="lastResult" class="loop-status__result" :class="lastResult.ok ? 'is-ok' : 'is-error'">
        <template v-if="lastResult.ok">
          Last switch {{ timeAgo(lastResult.at) }}: {{ lastResult.verified }} verified,
          exit {{ lastResult.exitIp || 'unknown' }}{{ lastResult.exitPlace ? ` (${lastResult.exitPlace})` : '' }}
          via {{ lastResult.activeTitle || 'proxy' }} · {{ formatMs(lastResult.elapsedMs) }}
        </template>
        <template v-else>
          Last attempt {{ timeAgo(lastResult.at) }} failed: {{ lastResult.error }}
        </template>
      </p>
      <p v-if="failures" class="loop-status__detail">
        {{ failures }} failed attempt{{ failures === 1 ? '' : 's' }}; retrying every
        {{ retrySeconds }}s (backed off up to 2 min).
      </p>

      <ol v-if="log.length" class="loop-log">
        <li v-for="(line, index) in log.slice(-8).reverse()" :key="index" :class="`loop-log--${line.level}`">
          <span class="loop-log__time">{{ timeOnly(line.at) }}</span>
          {{ line.text }}
        </li>
      </ol>

      <button class="loop-status__toggle" type="button" @click="setEnabled(false)">Turn loop off</button>
    </div>
  </div>
</template>

<script setup>
import { ref } from 'vue';
import { useLoopMode } from '../composables/useLoopMode.js';

const {
  enabled,
  proxyCount,
  retrySeconds,
  phase,
  detail,
  cycles,
  failures,
  lastResult,
  log,
  statusLabel,
  setEnabled,
} = useLoopMode();

const expanded = ref(false);

function timeOnly(ts) {
  try {
    return new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  } catch {
    return '';
  }
}

function timeAgo(ts) {
  if (!ts) return '';
  const seconds = Math.max(0, Math.round((Date.now() - ts) / 1000));
  if (seconds < 60) return `${seconds}s ago`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  return `${Math.round(minutes / 60)}h ago`;
}

function formatMs(ms) {
  if (!Number.isFinite(Number(ms))) return '';
  return `${(Number(ms) / 1000).toFixed(1)}s`;
}
</script>

<style scoped>
.loop-status {
  position: fixed;
  left: 14px;
  bottom: 14px;
  z-index: 60;
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 6px;
  max-width: min(420px, calc(100vw - 28px));
  font-size: 0.75rem;
  color: var(--text-primary);
}
.loop-status__pill {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  padding: 7px 11px;
  border: 1px solid var(--border);
  border-radius: 999px;
  background: rgba(15, 15, 19, 0.86);
  color: var(--text-primary);
  backdrop-filter: blur(8px);
  cursor: pointer;
  font-size: 0.74rem;
  font-weight: 600;
  box-shadow: var(--shadow-sm, 0 1px 4px rgba(0,0,0,.4));
}
.loop-status__dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: var(--text-muted);
  flex-shrink: 0;
}
.loop-status--waiting .loop-status__dot { background: var(--success); }
.loop-status--cycling .loop-status__dot {
  background: var(--accent-hover);
  animation: loop-pulse 0.9s ease-in-out infinite;
}
.loop-status--retrying .loop-status__dot,
.loop-status--unsupported .loop-status__dot { background: var(--warning); }
.loop-status--alarm .loop-status__pill { border-color: rgba(255, 179, 71, 0.5); }
.loop-status__meta { font-weight: 400; color: var(--text-muted); font-size: 0.7rem; }
.loop-status__panel {
  order: -1;
  display: flex;
  flex-direction: column;
  gap: 7px;
  width: 100%;
  padding: 11px 12px;
  border: 1px solid var(--border);
  border-radius: var(--radius-md, 10px);
  background: rgba(19, 19, 26, 0.95);
  box-shadow: var(--shadow-md, 0 4px 16px rgba(0,0,0,.5));
  backdrop-filter: blur(10px);
  line-height: 1.5;
}
.loop-status__detail { color: var(--text-muted); }
.loop-status__result.is-ok { color: var(--success); }
.loop-status__result.is-error { color: var(--danger); overflow-wrap: anywhere; }
.loop-log {
  list-style: none;
  display: flex;
  flex-direction: column;
  gap: 3px;
  margin: 0;
  padding: 6px 0 0;
  border-top: 1px solid var(--border);
  color: var(--text-muted);
  font-size: 0.69rem;
}
.loop-log--error { color: var(--warning); }
.loop-log__time {
  display: inline-block;
  min-width: 58px;
  color: var(--text-muted);
  opacity: 0.75;
}
.loop-status__toggle {
  align-self: flex-start;
  padding: 4px 9px;
  border: 1px solid rgba(255, 85, 85, 0.35);
  border-radius: 6px;
  background: transparent;
  color: var(--danger);
  font-size: 0.7rem;
  cursor: pointer;
}
.loop-status__toggle:hover { background: rgba(255, 85, 85, 0.12); }

@keyframes loop-pulse {
  0%, 100% { opacity: 1; }
  50% { opacity: 0.35; }
}
</style>
