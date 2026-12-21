// Background playback API. Mounted by server/index.js.
//
//   GET  /api/playback            current background playback snapshot
//   POST /api/playback/config     { enabled?, video?, screens?, proxyCount?, retrySeconds? }
//   POST /api/playback/report     worker heartbeat (position/playerState/loop phase)
//   POST /api/playback/replay     remount worker players (optionally { screen })
//
// Access follows the proxy management rules: loopback always works, remote
// same-origin browsers work without a token unless MULTIWATCH_ADMIN_TOKEN is
// configured, and cross-site browser requests are rejected by the caller's
// CSRF check before this handler runs.

function jsonBody(body) {
  if (body === null || body === undefined) return {};
  if (typeof body !== 'object' || Array.isArray(body)) {
    const err = new Error('body must be a JSON object');
    err.statusCode = 400;
    throw err;
  }
  return body;
}

export async function handlePlaybackApi(req, res, url, { manager, sendJson, readBody }) {
  const method = req.method || 'GET';
  const pathname = url.pathname.replace(/\/+$/, '') || '/api/playback';
  const tail = pathname.startsWith('/api/playback') ? pathname.slice('/api/playback'.length) : '';

  if (tail === '' && (method === 'GET' || method === 'HEAD')) {
    return sendJson(res, 200, await manager.snapshot());
  }

  if (tail === '/config' || tail === '') {
    if (method !== 'POST') {
      res.setHeader('Allow', 'GET, POST');
      return sendJson(res, 405, { error: 'method not allowed' });
    }
    const body = jsonBody(await readBody(req));
    return sendJson(res, 200, await manager.updateConfig(body));
  }

  if (tail === '/report') {
    if (method !== 'POST') {
      res.setHeader('Allow', 'POST');
      return sendJson(res, 405, { error: 'method not allowed' });
    }
    const body = jsonBody(await readBody(req));
    return sendJson(res, 200, await manager.report(body));
  }

  if (tail === '/replay') {
    if (method !== 'POST') {
      res.setHeader('Allow', 'POST');
      return sendJson(res, 405, { error: 'method not allowed' });
    }
    const body = jsonBody(await readBody(req));
    return sendJson(res, 200, await manager.requestReplay({ screen: body.screen ?? null }));
  }

  return sendJson(res, 404, { error: 'unknown playback endpoint' });
}
