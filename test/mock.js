/* Mock minimo das APIs do Chrome usadas pelo background.js. */
/* Opcoes de rede:
   - failIds: PATCH sempre 403
   - flakyIds: PATCH 429 na 1a tentativa, depois ok
   - limitIds: Map id -> quantas vezes responder 429 antes de aceitar (com Retry-After)
   - retryAfter: valor do header Retry-After nos 429 (null = sem header)
   - expireOnce: Set de ids cujo 1o PATCH responde 401 (token expirado)
   - delayMs: latencia de cada PATCH */
export function installChromeMock({
  failIds = new Set(), flakyIds = new Set(), delayMs = 0,
  limitIds = new Map(), retryAfter = null, expireOnce = new Set(),
} = {}) {
  const store = {};
  const badge = { text: '', color: '' };
  const sent = [];
  let listener = null;
  const flakyHits = new Map();
  const net = { inFlight: 0, maxInFlight: 0, patches: 0, tokens: 0, rateLimited: 0, limitOff: false };
  const headers = (h) => ({ get: (k) => h[k.toLowerCase()] ?? null });

  globalThis.fetch = async (url, opts = {}) => {
    if (url === '/api/auth/session') {
      net.tokens++;
      return { ok: true, json: async () => ({ accessToken: 'tok-' + net.tokens }) };
    }
    const m = /^\/backend-api\/conversation\/(.+)$/.exec(url);
    if (m && opts.method === 'PATCH') {
      net.inFlight++;
      net.maxInFlight = Math.max(net.maxInFlight, net.inFlight);
      try {
        if (delayMs) await new Promise((r) => setTimeout(r, delayMs));
        net.patches++;
        const id = m[1];
        const limited = { ok: false, status: 429, headers: headers(retryAfter === null ? {} : { 'retry-after': retryAfter }) };
        if (failIds.has(id)) return { ok: false, status: 403, headers: headers({}) };
        if (expireOnce.has(id)) { expireOnce.delete(id); return { ok: false, status: 401, headers: headers({}) }; }
        if (flakyIds.has(id)) {
          const n = (flakyHits.get(id) || 0) + 1;
          flakyHits.set(id, n);
          if (n === 1) { net.rateLimited++; return limited; }
        }
        if (limitIds.has(id) && !net.limitOff) {
          const left = limitIds.get(id);
          if (left > 0) { limitIds.set(id, left - 1); net.rateLimited++; return limited; }
        }
        return { ok: true, headers: headers({}), json: async () => ({ success: true }) };
      } finally {
        net.inFlight--;
      }
    }
    throw new Error('fetch nao mockado: ' + url);
  };

  globalThis.chrome = {
    storage: {
      session: {
        get: async (k) => ({ [k]: store[k] }),
        set: async (obj) => { Object.assign(store, structuredClone(obj)); },
        remove: async (k) => { delete store[k]; },
      },
    },
    runtime: {
      onMessage: { addListener: (fn) => { listener = fn; } },
      sendMessage: async (msg) => { sent.push(msg); throw new Error('no receiver'); },
      getPlatformInfo: (cb) => cb({ os: 'linux' }),
    },
    action: {
      setBadgeText: ({ text }) => { badge.text = text; },
      setBadgeBackgroundColor: ({ color }) => { badge.color = color; },
    },
    scripting: {
      executeScript: async ({ func, args }) => [{ result: await func(...(args || [])) }],
    },
  };

  return {
    store, badge, sent, net,
    send: (msg) => new Promise((res) => listener(msg, {}, res)),
  };
}
