<template>
  <ModalShell
    :open="open"
    wide
    title="Proxy pool"
    subtitle="Route every screen through a verified rotating exit — HTTP, HTTPS, SOCKS5, WARP chains or Tor circuits."
    @close="$emit('close')"
  >
    <div v-if="!snap && (status === 'loading' || status === 'idle')" class="pool-empty">
      <span class="spinner" aria-hidden="true" /> Checking the proxy pool…
    </div>

    <div v-else-if="!snap && status === 'auth'" class="pool-empty pool-auth">
      <h3 class="pool-empty__title">Admin sign-in required</h3>
      <p class="pool-empty__text">
        This server sets <code>MULTIWATCH_ADMIN_TOKEN</code>, so remote proxy
        management requires admin sign-in. Enter the token configured on the
        deployment to manage proxies from this browser.
      </p>
      <form class="pool-auth__form" autocomplete="off" @submit.prevent="onSignIn">
        <label class="pool-auth__label" for="pool-admin-token">Admin token</label>
        <input
          id="pool-admin-token"
          v-model="tokenInput"
          class="pool-auth__input"
          type="password"
          name="admin-token"
          autocomplete="current-password"
          placeholder="MULTIWATCH_ADMIN_TOKEN"
          :disabled="signingIn"
        />
        <button class="btn btn--primary" type="submit" :disabled="signingIn || !tokenInput.trim()">
          <span v-if="signingIn" class="spinner" aria-hidden="true" />
          {{ signingIn ? 'Signing in…' : 'Sign in' }}
        </button>
      </form>
      <p v-if="signInError || error" class="pool-empty__error">{{ signInError || error }}</p>
      <p class="pool-empty__hint">
        The token is verified by the server and exchanged for an HttpOnly,
        SameSite=Strict session cookie. It is never stored in this page.
      </p>
    </div>

    <div v-else-if="!snap && status === 'locked'" class="pool-empty">
      <h3 class="pool-empty__title">Proxy pool access is locked</h3>
      <p class="pool-empty__text">
        This server rejected the request. Open the app on its deployed URL
        (same origin as the API) and try again. If you want remote management
        gated, set <code>MULTIWATCH_ADMIN_TOKEN</code> (16+ characters) in the
        server environment and restart; non-loopback requests then require
        admin sign-in.
      </p>
      <p v-if="error" class="pool-empty__error">{{ error }}</p>
      <button class="btn btn--primary" type="button" @click="refresh()">Retry</button>
    </div>

    <div v-else-if="!snap && status === 'unavailable'" class="pool-empty">
      <h3 class="pool-empty__title">Proxy pool is not available here</h3>
      <p class="pool-empty__text">
        This deployment does not run the proxy bridge (serverless/static
        hosting). Run the Docker image or the bundled server
        (<code>npm run serve</code>) to route screens through proxies.
      </p>
      <p v-if="error" class="pool-empty__error">{{ error }}</p>
      <button class="btn btn--primary" type="button" @click="refresh()">Retry</button>
    </div>

    <div v-else-if="!snap" class="pool-empty">
      <h3 class="pool-empty__title">Could not load the proxy pool</h3>
      <p v-if="error" class="pool-empty__error">{{ error }}</p>
      <button class="btn btn--primary" type="button" @click="refresh()">Retry</button>
    </div>

    <template v-else>
      <div v-if="status === 'unavailable'" class="pool-banner">
        Proxy server unreachable — showing the last known state. {{ error }}
      </div>

      <!-- ── Active egress ─────────────────────────────────────────────── -->
      <section class="pool-section">
        <div class="pool-section__head">
          <div>
            <h3 class="pool-section__title">Active egress</h3>
            <p class="pool-section__hint">
              Every screen and the browser bridge use this route until you rotate.
            </p>
          </div>
          <div class="pool-actions">
            <button
              class="btn btn--ghost"
              type="button"
              :disabled="busy === 'harvest' || snap.harvest.running"
              @click="onHarvest"
            >
              <span v-if="snap.harvest.running" class="spinner" aria-hidden="true" />
              {{ snap.harvest.running ? 'Harvesting…' : 'Auto-harvest' }}
            </button>
            <button class="btn btn--ghost" type="button" :disabled="busy === 'rotate'" @click="onRotate">
              Rotate now
            </button>
          </div>
        </div>

        <div class="active-card">
          <div class="active-card__main">
            <span class="active-card__kind">{{ activeKindLabel }}</span>
            <h4 class="active-card__title">{{ snap.active.title }}</h4>
            <p v-if="activeExitLine" class="active-card__exit">{{ activeExitLine }}</p>
            <p v-if="snap.active.error" class="active-card__error">{{ snap.active.error }}</p>
          </div>
          <div class="active-card__stats">
            <span v-if="snap.active.protocolLabel" class="badge">{{ snap.active.protocolLabel }}</span>
            <span v-if="snap.active.warp" class="badge badge--accent">WARP → proxy</span>
            <span v-if="snap.active.latencyMs != null" class="badge badge--ok">{{ formatLatency(snap.active.latencyMs) }}</span>
            <span v-if="snap.active.country" class="badge">{{ snap.active.country }}</span>
          </div>
        </div>

        <div class="bridge-row">
          <span class="status-dot" :class="snap.bridge.running ? 'status-dot--ok' : 'status-dot--off'" />
          <span v-if="snap.bridge.running">
            Bridge ready at <code>http://{{ snap.bridge.host }}:{{ snap.bridge.port }}</code>
            · {{ snap.bridge.tunnels }} tunnel{{ snap.bridge.tunnels === 1 ? '' : 's' }} forwarded
          </span>
          <span v-else>
            Bridge not running{{ snap.bridge.error ? ` — ${snap.bridge.error}` : '' }}
          </span>
        </div>
        <p v-if="recentBridgeError" class="pool-note pool-note--warn">
          Last bridge failure ({{ timeAgo(recentBridgeError.at) }}): {{ recentBridgeError.message }}
        </p>
      </section>

      <!-- ── Auto-harvest & rotation ───────────────────────────────────── -->
      <section class="pool-section">
        <div class="pool-section__head">
          <div>
            <h3 class="pool-section__title">Auto-harvest &amp; rotation</h3>
            <p class="pool-section__hint">
              Pulls free proxies from public lists (Proxifly elite + monosans),
              verifies each with an exit-IP probe, and swaps away from dead routes.
            </p>
          </div>
        </div>

        <div class="pool-toggles">
          <div class="toggle-row">
            <div class="toggle-row__text">
              <strong>Auto-harvest free proxies</strong>
              <span>Fetch and verify fresh proxies when the pool is empty or exhausted.</span>
            </div>
            <button
              class="switch"
              :class="{ 'switch--on': snap.settings.autoHarvest }"
              type="button"
              role="switch"
              :aria-checked="snap.settings.autoHarvest"
              aria-label="Auto-harvest free proxies"
              :disabled="busy === 'settings'"
              @click="onToggle('autoHarvest', !snap.settings.autoHarvest)"
            >
              <span class="switch__thumb" />
            </button>
          </div>

          <div class="toggle-row">
            <div class="toggle-row__text">
              <strong>Auto-switch on failure</strong>
              <span>Move the active route to the next healthy proxy when one fails.</span>
            </div>
            <button
              class="switch"
              :class="{ 'switch--on': snap.settings.autoSwitch }"
              type="button"
              role="switch"
              :aria-checked="snap.settings.autoSwitch"
              aria-label="Auto-switch on failure"
              :disabled="busy === 'settings'"
              @click="onToggle('autoSwitch', !snap.settings.autoSwitch)"
            >
              <span class="switch__thumb" />
            </button>
          </div>

          <div class="toggle-row">
            <div class="toggle-row__text">
              <strong>Tunnel custom proxies through WARP</strong>
              <span>
                First hop enters local Cloudflare WARP <code>:{{ snap.warp.port }}</code>;
                second hop exits your custom proxy.
              </span>
              <em class="toggle-row__meta" :class="snap.warp.available ? 'is-ok' : 'is-warn'">
                {{ snap.warp.available
                  ? `WARP detected on 127.0.0.1:${snap.warp.port}`
                  : 'WARP not detected — start `warp-cli mode proxy` or portable wireproxy' }}
              </em>
            </div>
            <button
              class="switch"
              :class="{ 'switch--on': snap.settings.warpForCustom }"
              type="button"
              role="switch"
              :aria-checked="snap.settings.warpForCustom"
              aria-label="Tunnel custom proxies through WARP"
              :disabled="busy === 'settings'"
              @click="onToggle('warpForCustom', !snap.settings.warpForCustom)"
            >
              <span class="switch__thumb" />
            </button>
          </div>
        </div>

        <div class="harvest-bar">
          <template v-if="snap.harvest.running && snap.harvest.progress">
            <span class="spinner" aria-hidden="true" />
            <span>
              Testing free proxies — {{ snap.harvest.progress.tested }} tried,
              {{ snap.harvest.progress.verified }} verified,
              {{ snap.harvest.progress.remaining }} left
            </span>
          </template>
          <template v-else-if="snap.harvest.lastResult">
            <span class="status-dot" :class="snap.harvest.lastResult.verified ? 'status-dot--ok' : 'status-dot--off'" />
            <span>{{ harvestSummary }}</span>
            <span v-if="snap.harvest.lastResult.error" class="harvest-bar__error">
              {{ snap.harvest.lastResult.error }}
            </span>
          </template>
          <template v-else>
            <span class="status-dot status-dot--off" />
            <span>No harvest yet — auto-harvest starts when the pool is empty.</span>
          </template>
        </div>
      </section>

      <!-- ── Add proxies ───────────────────────────────────────────────── -->
      <section class="pool-section">
        <div class="pool-section__head">
          <div>
            <h3 class="pool-section__title">Add your own proxies</h3>
            <p class="pool-section__hint">
              One per line: <code>http://user:pass@host:port</code>,
              <code>https://host:port</code>,
              <code>socks5://user:pass@host:port</code>,
              <code>socks4://host:port</code>, or <code>host:port:user:pass</code>.
            </p>
          </div>
        </div>

        <textarea
          v-model="pasteText"
          class="pool-textarea"
          rows="3"
          spellcheck="false"
          placeholder="socks5://127.0.0.1:1080&#10;http://user:pass@proxy.example.com:8080"
          aria-label="Proxy list"
          @keydown.ctrl.enter.prevent="onAdd"
        />
        <div class="pool-add-row">
          <button
            class="btn btn--primary"
            type="button"
            :disabled="busy === 'add' || !pasteText.trim()"
            @click="onAdd"
          >
            <span v-if="busy === 'add'" class="spinner" aria-hidden="true" />
            {{ busy === 'add' ? 'Adding & verifying…' : 'Add proxies' }}
          </button>
          <span v-if="addHint" class="pool-add-hint" :class="{ 'pool-add-hint--warn': addHintWarn }">
            {{ addHint }}
          </span>
        </div>
      </section>

      <!-- ── Tor ───────────────────────────────────────────────────────── -->
      <section class="pool-section">
        <div class="pool-section__head">
          <div>
            <h3 class="pool-section__title">
              Tor SOCKS5 circuit
              <span class="badge">{{ snap.tor.available ? `bundled :${snap.tor.port}` : 'not detected' }}</span>
            </h3>
            <p class="pool-section__hint">
              Races 4 stream-isolated Tor circuits in parallel via IsolateSOCKSAuth
              (<code>127.0.0.1:{{ snap.tor.port || snap.tor.ports.join(' / ') }}</code>)
              for fresh exits.
            </p>
          </div>
          <div class="pool-actions">
            <button
              class="btn btn--ghost"
              type="button"
              :disabled="busy === 'tor' || snap.tor.racing || !snap.tor.available"
              @click="onRaceTor"
            >
              <span v-if="snap.tor.racing || busy === 'tor'" class="spinner" aria-hidden="true" />
              {{ snap.tor.racing || busy === 'tor' ? 'Racing…' : 'Race 4 circuits' }}
            </button>
          </div>
        </div>

        <div class="tor-card" :class="{ 'tor-card--active': snap.activeId === 'tor' }">
          <div class="tor-card__head">
            <div>
              <strong>Tor SOCKS5 Circuit (Stream-Isolated)</strong>
              <p v-if="snap.tor.best" class="tor-card__exit">
                Exit IP {{ snap.tor.best.exitIp }} · {{ formatLatency(snap.tor.best.latencyMs) }}
              </p>
              <p v-else class="tor-card__exit">
                {{ snap.tor.available ? 'No circuits built yet — race a set.' : "Start Tor's SOCKS5 listener on :9150 or :9050." }}
              </p>
            </div>
            <button
              class="btn"
              :class="snap.activeId === 'tor' ? 'btn--active' : 'btn--ghost'"
              type="button"
              :disabled="!snap.tor.available || busy === 'select:tor'"
              @click="onSelect('tor')"
            >
              {{ snap.activeId === 'tor' ? 'Active' : 'Use Tor' }}
            </button>
          </div>
          <div v-if="snap.tor.circuits.length" class="circuit-list">
            <span v-for="c in snap.tor.circuits" :key="c.index" class="circuit-chip">
              #{{ c.index }} · {{ c.exitIp }} · {{ formatLatency(c.latencyMs) }}
            </span>
          </div>
        </div>
      </section>

      <!-- ── Pool list ─────────────────────────────────────────────────── -->
      <section class="pool-section">
        <div class="pool-section__head">
          <div>
            <h3 class="pool-section__title">
              Pool <span class="count-pill">{{ snap.entries.length }}</span>
            </h3>
            <p class="pool-section__hint">
              Verified exits are preferred by latency. Auto-Free entries are re-verified as they age.
            </p>
          </div>
        </div>

        <div v-if="!snap.entries.length" class="pool-empty pool-empty--inline">
          No proxies yet. Paste your own above or let auto-harvest fill the pool.
        </div>

        <div class="direct-row" :class="{ 'direct-row--active': snap.activeId === 'direct' }">
          <div>
            <strong>Direct (no proxy)</strong>
            <span class="direct-row__hint">Bypass the pool and send traffic straight from this machine.</span>
          </div>
          <button
            class="btn"
            :class="snap.activeId === 'direct' ? 'btn--active' : 'btn--ghost'"
            type="button"
            :disabled="busy === 'select:direct'"
            @click="onSelect('direct')"
          >
            {{ snap.activeId === 'direct' ? 'Active' : 'Use direct' }}
          </button>
        </div>

        <ul class="proxy-list">
          <li
            v-for="entry in snap.entries"
            :key="entry.id"
            class="proxy-card"
            :class="{ 'proxy-card--active': entry.active, 'proxy-card--dead': entry.status === 'dead' }"
          >
            <div class="proxy-card__top">
              <div class="proxy-card__title-row">
                <strong class="proxy-card__title">{{ entry.title }}</strong>
                <span class="badge" :class="entry.origin === 'free' ? 'badge--free' : 'badge--custom'">
                  {{ entry.sourceLabel }}
                </span>
                <span v-if="entry.country" class="badge">{{ entry.country }}</span>
                <span v-if="entry.hasAuth" class="badge">auth</span>
                <span v-if="entry.warp" class="badge badge--accent">WARP</span>
              </div>
              <div class="proxy-card__metrics">
                <span class="badge" :class="statusBadgeClass(entry)">{{ statusLabel(entry) }}</span>
                <span v-if="entry.status === 'ok' && entry.latencyMs != null" class="badge badge--ok">
                  {{ formatLatency(entry.latencyMs) }}
                </span>
              </div>
            </div>

            <div class="proxy-card__meta">
              <span class="proxy-card__host">
                <code>{{ entry.host }}:{{ entry.port }}</code> · {{ entry.protocolLabel }}
              </span>
              <span v-if="entry.exitIp" class="proxy-card__exit">
                Exit IP {{ entry.exitIp }}<template v-if="entry.exitPlace"> · {{ entry.exitPlace }}</template>
              </span>
              <span v-else-if="entry.status === 'untested' || entry.status === 'testing'" class="proxy-card__exit">
                Checking exit…
              </span>
            </div>

            <p v-if="entry.error && entry.status === 'dead'" class="proxy-card__error">{{ entry.error }}</p>

            <div class="proxy-card__bottom">
              <span class="proxy-card__age">{{ checkedText(entry) }}</span>
              <div class="proxy-card__actions">
                <button
                  class="btn btn--tiny"
                  :class="entry.active ? 'btn--active' : 'btn--ghost'"
                  type="button"
                  :disabled="entry.active || entry.status === 'dead' || busy === `select:${entry.id}`"
                  @click="onSelect(entry.id)"
                >
                  {{ entry.active ? 'Active' : 'Use' }}
                </button>
                <button
                  class="btn btn--tiny btn--ghost"
                  type="button"
                  :disabled="busy === `test:${entry.id}` || entry.status === 'testing'"
                  @click="onTest(entry.id)"
                >
                  {{ busy === `test:${entry.id}` ? 'Testing…' : 'Test' }}
                </button>
                <button
                  class="btn btn--tiny btn--danger"
                  type="button"
                  :disabled="busy === `remove:${entry.id}`"
                  @click="onRemove(entry.id)"
                >
                  Remove
                </button>
              </div>
            </div>
          </li>
        </ul>
      </section>
    </template>

    <template #footer>
      <span class="pool-foot">
        <template v-if="authState.authenticated && !authState.local">Admin session</template>
        <template v-else-if="authState.local">Local access</template>
        <template v-else>Proxy bridge</template>
        ·
        <code v-if="snap && snap.bridge.running">{{ snap.bridge.url }}</code>
        <code v-else-if="!snap && (status === 'loading' || status === 'idle')">connecting…</code>
        <code v-else>offline</code>
        <button
          v-if="snap && authState.configured && authState.authenticated"
          class="pool-foot__signout"
          type="button"
          @click="onSignOut"
        >
          Sign out
        </button>
      </span>
      <button class="btn btn--primary" type="button" @click="$emit('close')">Done</button>
    </template>
  </ModalShell>
</template>

<script setup>
import { computed, onBeforeUnmount, ref, watch } from 'vue';
import ModalShell from './ModalShell.vue';
import { useToast } from '../composables/useToast.js';
import { useProxyPool } from '../composables/useProxyPool.js';

const props = defineProps({
  open: { type: Boolean, default: false },
});
const emit = defineEmits(['close']);

const toast = useToast();
const {
  snapshot: snap,
  status,
  error,
  busy,
  auth: authState,
  refresh,
  login,
  logout,
  startPolling,
  stopPolling,
  addProxies,
  harvest,
  rotate,
  select,
  testEntry,
  removeEntry,
  raceTor,
  updateSettings,
} = useProxyPool();

const pasteText = ref('');
const addHint = ref('');
const addHintWarn = ref(false);
const wasHarvesting = ref(false);
const tokenInput = ref('');
const signingIn = ref(false);
const signInError = ref('');

async function onSignIn() {
  const token = tokenInput.value.trim();
  if (!token) {
    signInError.value = 'Enter the admin token.';
    return;
  }
  signingIn.value = true;
  signInError.value = '';
  try {
    await login(token);
    tokenInput.value = '';
    if (status.value === 'ready') toast.success('Signed in to the proxy pool.');
  } catch (err) {
    signInError.value = err?.message || 'Sign-in failed.';
  } finally {
    signingIn.value = false;
  }
}

async function onSignOut() {
  try {
    await logout();
    toast.info('Signed out of the proxy pool.');
  } catch (err) {
    toast.error(err?.message || String(err));
  }
}

// ── Formatting helpers ──────────────────────────────────────────────────────

function formatLatency(ms) {
  const value = Number(ms);
  if (ms == null || !Number.isFinite(value)) return '';
  return `${Math.round(value)}ms`;
}

function timeAgo(ts) {
  if (!ts) return '';
  const seconds = Math.max(0, Math.round((Date.now() - Number(ts)) / 1000));
  if (seconds < 60) return `${seconds}s ago`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  return `${Math.round(hours / 24)}d ago`;
}

function statusLabel(entry) {
  if (entry.status === 'testing') return 'Testing';
  if (entry.status === 'untested') return 'Untested';
  if (entry.status === 'dead') return 'Dead';
  if (entry.stale) return 'Stale';
  return 'OK';
}

function statusBadgeClass(entry) {
  if (entry.status === 'dead') return 'badge--danger';
  if (entry.status === 'ok' && !entry.stale) return 'badge--ok';
  if (entry.status === 'untested' || entry.status === 'testing') return 'badge--muted';
  return 'badge--muted';
}

function checkedText(entry) {
  if (entry.status === 'testing') return 'Verifying exit…';
  if (entry.status === 'untested') return 'Waiting to verify…';
  if (entry.checkedAt) {
    const suffix = entry.origin === 'free' && entry.stale ? ' · needs re-check' : '';
    return `Checked ${timeAgo(entry.checkedAt)}${suffix}`;
  }
  return entry.status === 'dead' ? 'Failed verification' : 'Not checked yet';
}

// ── Computed presentation ───────────────────────────────────────────────────

const activeKindLabel = computed(() => {
  const active = snap.value?.active;
  if (!active) return 'DIRECT';
  if (active.kind === 'tor') return 'TOR CIRCUIT';
  if (active.kind === 'entry') {
    if (active.warp) return 'WARP → CUSTOM PROXY';
    return active.origin === 'custom' ? 'CUSTOM PROXY' : 'PROXY POOL';
  }
  return 'DIRECT';
});

const activeExitLine = computed(() => {
  const active = snap.value?.active;
  if (!active) return '';
  if (active.kind === 'direct') return 'Traffic leaves from this machine without a proxy.';
  const parts = [];
  if (active.exitIp) parts.push(`Exit IP ${active.exitIp}`);
  if (active.exitPlace) parts.push(active.exitPlace);
  if (active.latencyMs != null) parts.push(formatLatency(active.latencyMs));
  if (active.kind === 'tor' && active.detail) parts.push(active.detail);
  return parts.join(' · ');
});

const recentBridgeError = computed(() => {
  const last = snap.value?.bridge?.lastError;
  if (!last || !last.at) return null;
  return Date.now() - last.at < 120000 ? last : null;
});

const harvestSummary = computed(() => {
  const result = snap.value?.harvest?.lastResult;
  if (!result) return '';
  const when = result.endedAt ? timeAgo(result.endedAt) : '';
  const added = result.added ?? 0;
  const verified = result.verified ?? 0;
  const tested = result.tested ?? 0;
  return `Last harvest ${when}: ${added} added · ${verified} verified · ${tested} tested`;
});

// ── Lifecycle ───────────────────────────────────────────────────────────────

watch(
  () => props.open,
  (isOpen) => {
    if (isOpen) {
      refresh({ auto: true });
      startPolling('modal');
    } else {
      stopPolling('modal');
    }
  },
  { immediate: true },
);

watch(
  () => snap.value?.harvest?.running,
  (running) => {
    if (running) {
      wasHarvesting.value = true;
      return;
    }
    if (!wasHarvesting.value) return;
    wasHarvesting.value = false;
    const result = snap.value?.harvest?.lastResult;
    if (!result) return;
    if (result.verified > 0) {
      toast.success(`Harvest added ${result.added} verified prox${result.added === 1 ? 'y' : 'ies'} (${result.tested} tested).`);
    } else {
      toast.warning(`Harvest finished with no new proxies${result.error ? `: ${result.error}` : ''}.`);
    }
  },
);

onBeforeUnmount(() => {
  stopPolling('modal');
});

// ── Actions ─────────────────────────────────────────────────────────────────

async function onAdd() {
  const text = pasteText.value.trim();
  if (!text || busy.value === 'add') return;
  addHint.value = '';
  addHintWarn.value = false;
  try {
    const data = await addProxies(text);
    const action = data?.action || {};
    const added = action.added ?? 0;
    const skipped = action.skipped || [];
    if (added) {
      pasteText.value = '';
      addHint.value = `${added} prox${added === 1 ? 'y' : 'ies'} added — verifying…`;
      if (skipped.length) addHint.value += ` · ${skipped.length} skipped (${skipped[0].reason})`;
      toast.success(`${added} prox${added === 1 ? 'y' : 'ies'} added. Verifying exit…`);
    } else {
      addHint.value = skipped.length
        ? `Nothing added — ${skipped[0].value || 'line'}: ${skipped[0].reason}`
        : 'Nothing new to add.';
      addHintWarn.value = true;
      toast.warning(addHint.value);
    }
  } catch (err) {
    addHint.value = err?.message || String(err);
    addHintWarn.value = true;
    toast.error(addHint.value);
  }
}

async function onHarvest() {
  try {
    await harvest();
    toast.info('Auto-harvest started — verifying free proxies.');
  } catch (err) {
    toast.error(err?.message || String(err));
  }
}

async function onRotate() {
  try {
    const data = await rotate();
    toast.info(`Rotated egress to ${data?.active?.title || 'next route'}.`);
  } catch (err) {
    toast.error(err?.message || String(err));
  }
}

async function onSelect(id) {
  try {
    const data = await select(id);
    toast.info(`Active egress: ${data?.active?.title || 'direct'}.`);
  } catch (err) {
    toast.error(err?.message || String(err));
  }
}

async function onTest(id) {
  try {
    const data = await testEntry(id);
    const entry = data?.entries?.find((item) => item.id === id);
    if (entry?.status === 'ok') {
      toast.success(`Proxy OK — exit ${entry.exitIp || 'unknown'} (${formatLatency(entry.latencyMs)}).`);
    } else {
      toast.error(`Proxy failed${entry?.error ? `: ${entry.error}` : '.'}`);
    }
  } catch (err) {
    toast.error(err?.message || String(err));
  }
}

async function onRemove(id) {
  try {
    await removeEntry(id);
    toast.info('Proxy removed from the pool.');
  } catch (err) {
    toast.error(err?.message || String(err));
  }
}

async function onRaceTor() {
  try {
    const data = await raceTor();
    const circuits = data?.tor?.circuits || [];
    if (circuits.length) {
      const best = data.tor.best?.exitIp || circuits[0].exitIp;
      toast.success(`Tor race built ${circuits.length} isolated circuit${circuits.length === 1 ? '' : 's'} — best exit ${best}.`);
    } else {
      const firstError = data?.tor?.lastRace?.results?.find((result) => !result.ok)?.error;
      toast.error(`Tor race found no working circuits${firstError ? `: ${firstError}` : '.'}`);
    }
  } catch (err) {
    toast.error(err?.message || String(err));
  }
}

async function onToggle(key, value) {
  try {
    await updateSettings({ [key]: value });
    if (key === 'warpForCustom' && value) {
      const port = snap.value?.warp?.port || 40000;
      toast.info(`WARP chaining on — custom proxies re-verify through 127.0.0.1:${port}.`);
    }
  } catch (err) {
    toast.error(err?.message || String(err));
  }
}
</script>

<style scoped>
/* ── States ─────────────────────────────────────────────────────────────── */
.pool-empty {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 10px;
  padding: 26px 16px;
  text-align: center;
  color: var(--text-muted);
  font-size: 0.85rem;
}
.pool-empty--inline {
  padding: 18px 12px;
  border: 1px dashed var(--border);
  border-radius: var(--radius-md);
}
.pool-empty__title { color: var(--text-primary); font-size: 0.95rem; font-weight: 650; }
.pool-empty__text { max-width: 440px; line-height: 1.6; }
.pool-empty__error { color: var(--danger); font-size: 0.78rem; max-width: 440px; overflow-wrap: anywhere; }
.pool-empty__hint { color: var(--text-muted); font-size: 0.72rem; max-width: 440px; line-height: 1.5; }
.pool-auth__form {
  display: flex;
  flex-wrap: wrap;
  justify-content: center;
  align-items: flex-end;
  gap: 8px;
  width: 100%;
  max-width: 440px;
}
.pool-auth__label {
  width: 100%;
  text-align: left;
  font-size: 0.72rem;
  color: var(--text-muted);
}
.pool-auth__input {
  flex: 1 1 220px;
  min-width: 0;
  padding: 8px 10px;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm, 6px);
  background: var(--surface-raised);
  color: var(--text-primary);
  font: inherit;
  font-size: 0.82rem;
}
.pool-auth__input:focus {
  outline: 2px solid var(--accent, #6ea8fe);
  outline-offset: 1px;
}
.pool-foot__signout {
  margin-left: 6px;
  padding: 2px 7px;
  border: 1px solid var(--border);
  border-radius: 5px;
  background: transparent;
  color: var(--text-muted);
  font: inherit;
  font-size: 0.7rem;
  cursor: pointer;
}
.pool-foot__signout:hover { color: var(--text-primary); border-color: var(--text-muted); }

.pool-banner {
  padding: 9px 12px;
  border: 1px solid rgba(255, 179, 71, 0.28);
  background: rgba(255, 179, 71, 0.08);
  color: var(--warning);
  border-radius: var(--radius-md);
  font-size: 0.78rem;
  line-height: 1.5;
}

/* ── Sections ───────────────────────────────────────────────────────────── */
.pool-section {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding-top: 14px;
  border-top: 1px solid var(--border);
}
.pool-section:first-of-type { padding-top: 0; border-top: none; }
.pool-section__head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
}
.pool-section__title {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 0.92rem;
  font-weight: 650;
}
.pool-section__hint {
  margin-top: 3px;
  font-size: 0.76rem;
  color: var(--text-muted);
  line-height: 1.55;
}
.pool-section__hint code {
  padding: 1px 4px;
  border-radius: 4px;
  background: var(--surface-raised);
  font-size: 0.7rem;
  color: var(--text-primary);
}
.pool-actions { display: flex; gap: 6px; flex-wrap: wrap; }

/* ── Buttons (local variants) ───────────────────────────────────────────── */
.btn:disabled { opacity: 0.45; cursor: not-allowed; }
.btn--primary {
  background-color: var(--accent);
  color: #fff;
  border: 1px solid transparent;
}
.btn--primary:hover:not(:disabled) { background-color: var(--accent-hover); }
.btn--ghost {
  background-color: transparent;
  color: var(--text-muted);
  border: 1px solid var(--border);
}
.btn--ghost:hover:not(:disabled) {
  background-color: var(--surface-raised);
  color: var(--text-primary);
  border-color: var(--border-focus);
}
.btn--active {
  background-color: var(--accent-dim);
  color: var(--accent-hover);
  border: 1px solid var(--accent);
  cursor: default;
}
.btn--danger {
  background-color: transparent;
  color: var(--danger);
  border: 1px solid rgba(255, 85, 85, 0.35);
}
.btn--danger:hover:not(:disabled) {
  background-color: rgba(255, 85, 85, 0.12);
  border-color: var(--danger);
}
.btn--tiny {
  padding: 4px 9px;
  font-size: 0.72rem;
  border-radius: var(--radius-sm, 6px);
}

/* ── Switch ─────────────────────────────────────────────────────────────── */
.switch {
  position: relative;
  flex-shrink: 0;
  width: 40px;
  height: 22px;
  padding: 0;
  border: 1px solid var(--border);
  border-radius: 999px;
  background: var(--surface);
  cursor: pointer;
  transition: background-color var(--transition), border-color var(--transition);
}
.switch__thumb {
  position: absolute;
  top: 2px;
  left: 2px;
  width: 16px;
  height: 16px;
  border-radius: 50%;
  background: var(--text-muted);
  transition: transform var(--transition), background-color var(--transition);
}
.switch--on { background: var(--accent-dim); border-color: var(--accent); }
.switch--on .switch__thumb { transform: translateX(18px); background: var(--accent-hover); }
.switch:disabled { opacity: 0.5; cursor: not-allowed; }

/* ── Badges ─────────────────────────────────────────────────────────────── */
.badge {
  display: inline-flex;
  align-items: center;
  padding: 2px 7px;
  border-radius: 999px;
  border: 1px solid var(--border);
  background: var(--surface-raised);
  color: var(--text-muted);
  font-size: 0.66rem;
  font-weight: 600;
  letter-spacing: 0.02em;
  line-height: 1.4;
  white-space: nowrap;
}
.badge--accent {
  background: var(--accent-dim);
  border-color: rgba(124, 92, 252, 0.45);
  color: var(--accent-hover);
}
.badge--ok {
  background: rgba(61, 220, 132, 0.1);
  border-color: rgba(61, 220, 132, 0.32);
  color: var(--success);
}
.badge--danger {
  background: rgba(255, 85, 85, 0.1);
  border-color: rgba(255, 85, 85, 0.34);
  color: var(--danger);
}
.badge--free {
  background: rgba(61, 220, 132, 0.08);
  border-color: rgba(61, 220, 132, 0.25);
  color: var(--success);
}
.badge--custom {
  background: var(--accent-dim);
  border-color: rgba(124, 92, 252, 0.35);
  color: var(--accent-hover);
}
.badge--muted { color: var(--text-muted); }

/* ── Active card ────────────────────────────────────────────────────────── */
.active-card {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 14px;
  flex-wrap: wrap;
  padding: 12px 14px;
  border: 1px solid rgba(124, 92, 252, 0.35);
  background: linear-gradient(135deg, var(--accent-dim), transparent 70%);
  border-radius: var(--radius-md);
}
.active-card__main { min-width: 0; }
.active-card__kind {
  font-size: 0.62rem;
  letter-spacing: 0.12em;
  font-weight: 700;
  color: var(--accent-hover);
}
.active-card__title { font-size: 0.98rem; margin-top: 2px; overflow-wrap: anywhere; }
.active-card__exit { margin-top: 3px; font-size: 0.76rem; color: var(--text-muted); overflow-wrap: anywhere; }
.active-card__error { margin-top: 3px; font-size: 0.74rem; color: var(--danger); }
.active-card__stats { display: flex; gap: 5px; flex-wrap: wrap; align-items: center; }

.bridge-row {
  display: flex;
  align-items: center;
  gap: 7px;
  flex-wrap: wrap;
  font-size: 0.76rem;
  color: var(--text-muted);
}
.bridge-row code {
  padding: 1px 5px;
  border-radius: 4px;
  background: var(--surface-raised);
  font-size: 0.72rem;
  color: var(--text-primary);
}
.status-dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: var(--text-muted);
  flex-shrink: 0;
}
.status-dot--ok { background: var(--success); }
.status-dot--off { background: var(--text-muted); }
.pool-note { font-size: 0.74rem; }
.pool-note--warn { color: var(--warning); }

/* ── Toggles ────────────────────────────────────────────────────────────── */
.pool-toggles { display: flex; flex-direction: column; gap: 8px; }
.toggle-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 14px;
  padding: 9px 12px;
  border: 1px solid var(--border);
  border-radius: var(--radius-md);
  background: var(--surface-raised);
}
.toggle-row__text {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
  font-size: 0.78rem;
  color: var(--text-muted);
  line-height: 1.5;
}
.toggle-row__text strong { font-size: 0.82rem; color: var(--text-primary); font-weight: 600; }
.toggle-row__text code {
  padding: 1px 4px;
  border-radius: 4px;
  background: var(--surface);
  font-size: 0.7rem;
}
.toggle-row__meta { font-style: normal; font-size: 0.7rem; overflow-wrap: anywhere; }
.toggle-row__meta.is-ok { color: var(--success); }
.toggle-row__meta.is-warn { color: var(--warning); }

/* ── Harvest bar ────────────────────────────────────────────────────────── */
.harvest-bar {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  padding: 8px 12px;
  border: 1px solid var(--border);
  border-radius: var(--radius-md);
  background: var(--surface-raised);
  font-size: 0.75rem;
  color: var(--text-muted);
}
.harvest-bar__error { color: var(--warning); }

/* ── Add form ───────────────────────────────────────────────────────────── */
.pool-textarea {
  width: 100%;
  min-height: 70px;
  resize: vertical;
  padding: 10px 12px;
  border: 1px solid var(--border);
  border-radius: var(--radius-md);
  background: var(--surface-raised);
  color: var(--text-primary);
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 0.76rem;
  line-height: 1.55;
  outline: none;
}
.pool-textarea:focus { border-color: var(--border-focus); }
.pool-add-row { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
.pool-add-hint { font-size: 0.75rem; color: var(--text-muted); overflow-wrap: anywhere; }
.pool-add-hint--warn { color: var(--warning); }

/* ── Tor card ───────────────────────────────────────────────────────────── */
.tor-card {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 11px 13px;
  border: 1px solid var(--border);
  border-radius: var(--radius-md);
  background: var(--surface-raised);
}
.tor-card--active { border-color: rgba(124, 92, 252, 0.55); }
.tor-card__head {
  display: flex;
  justify-content: space-between;
  align-items: flex-start;
  gap: 12px;
}
.tor-card__head strong { font-size: 0.82rem; }
.tor-card__exit { margin-top: 3px; font-size: 0.74rem; color: var(--text-muted); overflow-wrap: anywhere; }
.circuit-list { display: flex; flex-wrap: wrap; gap: 5px; }
.circuit-chip {
  padding: 3px 7px;
  border-radius: 999px;
  background: var(--surface);
  border: 1px solid var(--border);
  font-size: 0.68rem;
  color: var(--text-muted);
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
}

/* ── Direct row + pool list ─────────────────────────────────────────────── */
.direct-row {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 12px;
  padding: 10px 12px;
  border: 1px solid var(--border);
  border-radius: var(--radius-md);
  background: var(--surface-raised);
}
.direct-row--active { border-color: rgba(124, 92, 252, 0.5); }
.direct-row strong { font-size: 0.8rem; display: block; }
.direct-row__hint { display: block; margin-top: 2px; font-size: 0.72rem; color: var(--text-muted); }

.proxy-list {
  list-style: none;
  display: flex;
  flex-direction: column;
  gap: 8px;
  margin: 0;
  padding: 0;
}
.proxy-card {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 10px 12px;
  border: 1px solid var(--border);
  border-radius: var(--radius-md);
  background: var(--surface-raised);
}
.proxy-card--active {
  border-color: rgba(124, 92, 252, 0.55);
  box-shadow: inset 3px 0 0 var(--accent);
}
.proxy-card--dead { opacity: 0.72; }
.proxy-card__top {
  display: flex;
  justify-content: space-between;
  align-items: flex-start;
  gap: 10px;
  flex-wrap: wrap;
}
.proxy-card__title-row { display: flex; flex-wrap: wrap; align-items: center; gap: 5px; }
.proxy-card__title { font-size: 0.82rem; font-weight: 650; }
.proxy-card__metrics { display: flex; gap: 5px; flex-wrap: wrap; flex-shrink: 0; }
.proxy-card__meta {
  display: flex;
  flex-wrap: wrap;
  gap: 4px 12px;
  font-size: 0.73rem;
  color: var(--text-muted);
}
.proxy-card__host code {
  padding: 1px 4px;
  border-radius: 4px;
  background: var(--surface);
  font-size: 0.7rem;
  color: var(--text-primary);
}
.proxy-card__exit { overflow-wrap: anywhere; }
.proxy-card__error { font-size: 0.72rem; color: var(--danger); overflow-wrap: anywhere; }
.proxy-card__bottom {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.proxy-card__age { font-size: 0.68rem; color: var(--text-muted); }
.proxy-card__actions { display: flex; gap: 5px; flex-wrap: wrap; }

/* ── Spinner / footer ───────────────────────────────────────────────────── */
.spinner {
  display: inline-block;
  width: 12px;
  height: 12px;
  border: 2px solid var(--border);
  border-top-color: var(--accent-hover);
  border-radius: 50%;
  animation: pool-spin 0.7s linear infinite;
  flex-shrink: 0;
}
@keyframes pool-spin {
  to { transform: rotate(360deg); }
}
.pool-foot {
  margin-right: auto;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 0.72rem;
  color: var(--text-muted);
}
.pool-foot code {
  padding: 1px 5px;
  border-radius: 4px;
  background: var(--surface-raised);
  font-size: 0.7rem;
  color: var(--text-primary);
}

@media (max-width: 560px) {
  .active-card { flex-direction: column; align-items: flex-start; }
  .toggle-row { align-items: flex-start; }
  .tor-card__head { flex-direction: column; }
}
</style>
