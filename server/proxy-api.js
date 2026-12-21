// Local API for the Multiwatch proxy pool. Mounted by server/index.js only
// (serverless deployments do not run a proxy bridge).

import {
  getSnapshot,
  addProxies,
  removeEntry,
  testEntry,
  selectEgress,
  rotateEgress,
  updateSettings,
  startHarvest,
  raceTorCircuits,
  cycleProxies,
  cycleScreenEgress,
  rotateScreenEgress,
  selectScreenEgress,
  attachScreen,
  signalScreenVideoChange,
} from './proxy-pool.js';

async function jsonBody(req, readBody) {
  const body = await readBody(req);
  if (body === null || body === undefined) return {};
  if (typeof body !== 'object' || Array.isArray(body)) {
    const err = new Error('body must be a JSON object');
    err.statusCode = 400;
    throw err;
  }
  return body;
}

function allow(res, methods) {
  res.setHeader('Allow', methods);
}

export async function handleProxyApi(req, res, url, { sendJson, readBody }) {
  const method = req.method || 'GET';
  const pathname = url.pathname.replace(/\/+$/, '') || '/api/proxies';
  const tail = pathname.startsWith('/api/proxies') ? pathname.slice('/api/proxies'.length).replace(/^\/+/, '') : '';
  const parts = tail ? tail.split('/').map((part) => decodeURIComponent(part)) : [];

  try {
    // ── /api/proxies ──────────────────────────────────────────────────────
    if (parts.length === 0) {
      if (method === 'GET') {
        return sendJson(res, 200, await getSnapshot({ auto: url.searchParams.get('auto') === '1' }));
      }
      allow(res, 'GET');
      return sendJson(res, 405, { error: 'method not allowed' });
    }

    // ── /api/proxies/settings ─────────────────────────────────────────────
    if (parts.length === 1 && parts[0] === 'settings') {
      if (method !== 'PUT' && method !== 'POST') {
        allow(res, 'PUT, POST');
        return sendJson(res, 405, { error: 'method not allowed' });
      }
      const body = await jsonBody(req, readBody);
      return sendJson(res, 200, await updateSettings(body));
    }

    // ── /api/proxies/add ──────────────────────────────────────────────────
    if (parts.length === 1 && parts[0] === 'add') {
      if (method !== 'POST') {
        allow(res, 'POST');
        return sendJson(res, 405, { error: 'method not allowed' });
      }
      const body = await jsonBody(req, readBody);
      if (typeof body.text !== 'string' || !body.text.trim()) {
        return sendJson(res, 400, { error: 'paste at least one proxy' });
      }
      const result = await addProxies(body.text);
      const snapshot = await getSnapshot();
      return sendJson(res, 200, {
        ...snapshot,
        action: {
          type: 'add',
          added: result.added.length,
          skipped: result.skipped.slice(0, 10),
        },
      });
    }

    // ── /api/proxies/harvest ──────────────────────────────────────────────
    if (parts.length === 1 && parts[0] === 'harvest') {
      if (method !== 'POST') {
        allow(res, 'POST');
        return sendJson(res, 405, { error: 'method not allowed' });
      }
      const body = await jsonBody(req, readBody);
      const run = startHarvest('manual');
      if (body.wait) await run;
      const snapshot = await getSnapshot();
      return sendJson(res, 200, { ...snapshot, action: { type: 'harvest' } });
    }

    // ── /api/proxies/cycle ───────────────────────────────────────────────
    // Loop mode: verify N live free proxies, replace the auto-free entries,
    // switch the active egress to a different exit. Long-running (~5-45s).
    if (parts.length === 1 && parts[0] === 'cycle') {
      if (method !== 'POST') {
        allow(res, 'POST');
        return sendJson(res, 405, { error: 'method not allowed' });
      }
      const body = await jsonBody(req, readBody);
      const count = Number.isFinite(Number(body.count)) ? Number(body.count) : 15;
      const cycle = await cycleProxies({ count });
      const snapshot = await getSnapshot();
      return sendJson(res, 200, { ...snapshot, cycle });
    }

    // ── /api/proxies/rotate ───────────────────────────────────────────────
    if (parts.length === 1 && parts[0] === 'rotate') {
      if (method !== 'POST') {
        allow(res, 'POST');
        return sendJson(res, 405, { error: 'method not allowed' });
      }
      const body = await jsonBody(req, readBody);
      return sendJson(res, 200, await rotateEgress(typeof body.reason === 'string' ? body.reason : 'manual'));
    }

    // ── /api/proxies/select ───────────────────────────────────────────────
    if (parts.length === 1 && parts[0] === 'select') {
      if (method !== 'POST') {
        allow(res, 'POST');
        return sendJson(res, 405, { error: 'method not allowed' });
      }
      const body = await jsonBody(req, readBody);
      if (body.id !== null && body.id !== undefined && typeof body.id !== 'string') {
        return sendJson(res, 400, { error: 'id must be a string' });
      }
      return sendJson(res, 200, await selectEgress(body.id ?? null));
    }

    // ── /api/proxies/tor/race ─────────────────────────────────────────────
    if (parts.length === 2 && parts[0] === 'tor' && parts[1] === 'race') {
      if (method !== 'POST') {
        allow(res, 'POST');
        return sendJson(res, 405, { error: 'method not allowed' });
      }
      await raceTorCircuits();
      return sendJson(res, 200, await getSnapshot());
    }

    // ── /api/proxies/screen/:screen/:action ───────────────────────────────
    // Per-screen proxies, screen numbers are 1..60 (same numbering as the UI
    // and `?screen=N` launch URL). `attach` is sent when a dedicated window
    // opens (starts its private bridge, gives it a proxy, seeds the video key
    // without rotating). `change` is sent when that window's video changes:
    // the same videoKey is a no-op (no reload/rotation loops, no view spam),
    // a new key rotates only this screen's proxy. `select` pins an entry or
    // direct/Tor, `rotate` moves to another usable proxy, `cycle` verifies
    // fresh free proxies without touching the shared wall route, then rotates.
    if (parts.length === 3 && parts[0] === 'screen') {
      const action = parts[2];
      if (!['attach', 'change', 'select', 'rotate', 'cycle'].includes(action)) {
        return sendJson(res, 404, { error: 'unknown screen action' });
      }
      if (method !== 'POST') {
        allow(res, 'POST');
        return sendJson(res, 405, { error: 'method not allowed' });
      }
      const screen = Number(parts[1]);
      if (!Number.isInteger(screen) || screen < 1 || screen > 60) {
        return sendJson(res, 400, { error: 'screen must be 1..60' });
      }
      const index = screen - 1;
      const body = await jsonBody(req, readBody);
      if (action === 'attach') {
        if (body.videoKey !== undefined && body.videoKey !== null && typeof body.videoKey !== 'string') {
          return sendJson(res, 400, { error: 'videoKey must be a string' });
        }
        const attach = await attachScreen(index, { videoKey: body.videoKey ?? null });
        const snapshot = await getSnapshot();
        return sendJson(res, 200, { ...snapshot, attach });
      }
      if (action === 'change') {
        if (typeof body.videoKey !== 'string' || !body.videoKey.trim()) {
          return sendJson(res, 400, { error: 'videoKey is required' });
        }
        const count = Number.isFinite(Number(body.count)) ? Number(body.count) : undefined;
        const change = await signalScreenVideoChange(index, {
          videoKey: body.videoKey,
          mode: body.mode === 'cycle' ? 'cycle' : 'rotate',
          count,
        });
        const snapshot = await getSnapshot();
        return sendJson(res, 200, { ...snapshot, change });
      }
      if (action === 'select') {
        if (body.id !== null && body.id !== undefined && typeof body.id !== 'string') {
          return sendJson(res, 400, { error: 'id must be a string' });
        }
        return sendJson(res, 200, await selectScreenEgress(index, body.id ?? null));
      }
      if (action === 'rotate') {
        const rotation = await rotateScreenEgress(index, {
          reason: typeof body.reason === 'string' ? body.reason : 'video-change',
          excludeExitIp: typeof body.excludeExitIp === 'string' ? body.excludeExitIp : null,
        });
        const snapshot = await getSnapshot();
        return sendJson(res, 200, { ...snapshot, rotation });
      }
      const count = Number.isFinite(Number(body.count)) ? Number(body.count) : 15;
      const screenCycle = await cycleScreenEgress(index, { count });
      const snapshot = await getSnapshot();
      return sendJson(res, 200, { ...snapshot, screenCycle });
    }

    // ── /api/proxies/:id/test ─────────────────────────────────────────────
    if (parts.length === 2 && parts[1] === 'test') {
      if (method !== 'POST') {
        allow(res, 'POST');
        return sendJson(res, 405, { error: 'method not allowed' });
      }
      return sendJson(res, 200, await testEntry(parts[0]));
    }

    // ── /api/proxies/:id ──────────────────────────────────────────────────
    if (parts.length === 1) {
      if (method === 'DELETE') {
        const removed = await removeEntry(parts[0]);
        if (!removed) return sendJson(res, 404, { error: 'proxy not found' });
        return sendJson(res, 200, await getSnapshot());
      }
      allow(res, 'DELETE');
      return sendJson(res, 405, { error: 'method not allowed' });
    }

    return sendJson(res, 404, { error: 'unknown proxy pool endpoint' });
  } catch (error) {
    const message = String(error?.message || error);
    let status = Number.isInteger(error?.statusCode) ? error.statusCode : 400;
    if (/not listening|failed to build/i.test(message)) status = 503;
    return sendJson(res, status, { error: message });
  }
}
