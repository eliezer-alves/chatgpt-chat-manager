/* Mock minimo das APIs do Chrome usadas pelo background.js. */
export function installChromeMock({ failIds = new Set(), flakyIds = new Set(), delayMs = 0 } = {}) {
  const store = {};
  const badge = { text: '', color: '' };
  const sent = [];
  let listener = null;
  const flakyHits = new Map();

  globalThis.fetch = async (url, opts = {}) => {
    if (url === '/api/auth/session') {
      return { ok: true, json: async () => ({ accessToken: 'tok-123' }) };
    }
    if (delayMs) await new Promise((r) => setTimeout(r, delayMs));
    const m = /^\/backend-api\/conversation\/(.+)$/.exec(url);
    if (m && opts.method === 'PATCH') {
      const id = m[1];
      if (failIds.has(id)) return { ok: false, status: 403 };
      if (flakyIds.has(id)) {
        const n = (flakyHits.get(id) || 0) + 1;
        flakyHits.set(id, n);
        if (n === 1) return { ok: false, status: 429 };
      }
      return { ok: true, json: async () => ({ success: true }) };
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
    store, badge, sent,
    send: (msg) => new Promise((res) => listener(msg, {}, res)),
  };
}
