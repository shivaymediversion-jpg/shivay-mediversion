const MEMORY_STORE = { state: null, files: new Map() };

function jsonResponse(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store'
    }
  });
}

async function ensureD1Table(db) {
  if (!db || typeof db.prepare !== 'function') return false;
  try {
    await db.prepare(
      'CREATE TABLE IF NOT EXISTS sm_state_store (id TEXT PRIMARY KEY, payload TEXT NOT NULL, updated_at INTEGER NOT NULL)'
    ).run();
    return true;
  } catch (e) {
    return false;
  }
}

async function readStateFromCloud(request, env) {
  let payload = MEMORY_STORE.state;
  let updatedAt = payload && payload.updatedAt ? Number(payload.updatedAt) || 0 : 0;

  if (env && env.DB && await ensureD1Table(env.DB)) {
    try {
      const row = await env.DB.prepare(
        'SELECT payload, updated_at FROM sm_state_store WHERE id = ?1'
      ).bind('global_state').first();
      if (row && row.payload) {
        const parsed = JSON.parse(row.payload);
        const ts = Number(row.updated_at || parsed.updatedAt || 0) || 0;
        if (ts >= updatedAt) {
          payload = parsed;
          updatedAt = ts;
          MEMORY_STORE.state = parsed;
        }
      }
    } catch (e) {}
  }

  if (!payload && env && env.SM_KV && typeof env.SM_KV.get === 'function') {
    try {
      const kvVal = await env.SM_KV.get('shivay_mediversion_global_state');
      if (kvVal) {
        payload = JSON.parse(kvVal);
        updatedAt = Number(payload.updatedAt || 0) || updatedAt;
      }
    } catch (e) {}
  }

  if (!payload && typeof caches !== 'undefined' && caches.default) {
    try {
      const url = new URL(request.url);
      const cacheKey = new Request(url.origin + '/__sm_state_cache__', { method: 'GET' });
      const cached = await caches.default.match(cacheKey);
      if (cached) {
        const txt = await cached.text();
        if (txt) {
          payload = JSON.parse(txt);
          updatedAt = Number(payload.updatedAt || 0) || updatedAt;
        }
      }
    } catch (e) {}
  }

  return { payload: payload || null, updatedAt };
}

async function writeStateToCloud(request, env, ctx, stateObj) {
  const nowTs = Number(stateObj && stateObj.updatedAt ? stateObj.updatedAt : Date.now()) || Date.now();
  const normalized = Object.assign({}, stateObj, { updatedAt: nowTs });
  MEMORY_STORE.state = normalized;
  const serialized = JSON.stringify(normalized);

  if (env && env.DB && await ensureD1Table(env.DB)) {
    try {
      await env.DB.prepare(
        'INSERT INTO sm_state_store (id, payload, updated_at) VALUES (?1, ?2, ?3) ON CONFLICT(id) DO UPDATE SET payload = excluded.payload, updated_at = excluded.updated_at'
      ).bind('global_state', serialized, nowTs).run();
    } catch (e) {}
  }

  if (env && env.SM_KV && typeof env.SM_KV.put === 'function') {
    try {
      await env.SM_KV.put('shivay_mediversion_global_state', serialized);
    } catch (e) {}
  }

  if (typeof caches !== 'undefined' && caches.default && ctx && typeof ctx.waitUntil === 'function') {
    try {
      const url = new URL(request.url);
      const cacheKey = new Request(url.origin + '/__sm_state_cache__', { method: 'GET' });
      const resp = new Response(serialized, {
        headers: { 'Content-Type': 'application/json', 'Cache-Control': 'max-age=31536000' }
      });
      ctx.waitUntil(caches.default.put(cacheKey, resp));
    } catch (e) {}
  }

  return nowTs;
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    if (url.pathname === '/api/state') {
      if (request.method === 'GET') {
        const res = await readStateFromCloud(request, env);
        return jsonResponse({ ok: true, state: res.payload, updatedAt: res.updatedAt });
      }
      if (request.method === 'POST') {
        try {
          const body = await request.json();
          const stateObj = body && body.state ? body.state : body;
          if (!stateObj || typeof stateObj !== 'object') {
            return jsonResponse({ ok: false, error: 'Invalid state payload' }, 400);
          }
          const updatedAt = await writeStateToCloud(request, env, ctx, stateObj);
          return jsonResponse({ ok: true, updatedAt });
        } catch (err) {
          return jsonResponse({ ok: false, error: 'Invalid JSON body' }, 400);
        }
      }
      return jsonResponse({ ok: false, error: 'Method not allowed' }, 405);
    }

    if (url.pathname === '/api/files') {
      if (request.method === 'POST') {
        try {
          const form = await request.formData();
          const file = form.get('file');
          const key = String(form.get('key') || (file && file.name) || ('file_' + Date.now()));
          if (!file || typeof file.arrayBuffer !== 'function') {
            return jsonResponse({ ok: false, error: 'Missing file' }, 400);
          }
          const buf = await file.arrayBuffer();
          const contentType = file.type || 'application/octet-stream';
          if (env && env.BUCKET && typeof env.BUCKET.put === 'function') {
            await env.BUCKET.put(key, buf, { httpMetadata: { contentType } });
          } else {
            MEMORY_STORE.files.set(key, { buf, contentType });
          }
          return jsonResponse({ ok: true, key, url: '/api/files?key=' + encodeURIComponent(key) });
        } catch (e) {
          return jsonResponse({ ok: false, error: 'Upload failed' }, 500);
        }
      }
      if (request.method === 'GET') {
        const key = url.searchParams.get('key') || '';
        if (!key) return jsonResponse({ ok: false, error: 'Missing key' }, 400);
        if (env && env.BUCKET && typeof env.BUCKET.get === 'function') {
          const obj = await env.BUCKET.get(key);
          if (!obj) return new Response('Not found', { status: 404 });
          return new Response(obj.body, {
            headers: {
              'Content-Type': (obj.httpMetadata && obj.httpMetadata.contentType) || 'application/octet-stream',
              'Cache-Control': 'public, max-age=86400'
            }
          });
        }
        const mem = MEMORY_STORE.files.get(key);
        if (!mem) return new Response('Not found', { status: 404 });
        return new Response(mem.buf, {
          headers: { 'Content-Type': mem.contentType, 'Cache-Control': 'public, max-age=86400' }
        });
      }
    }

    if (env && env.ASSETS && typeof env.ASSETS.fetch === 'function') {
      return env.ASSETS.fetch(request);
    }
    return new Response('Worker asset binding not found', { status: 500 });
  }
};
