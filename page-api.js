'use strict';

/* Funcoes injetadas na aba do chatgpt.com.
   Sao serializadas por chrome.scripting (Function.prototype.toString):
   NAO podem referenciar nada fora do proprio corpo.
   O contrato com o ChatGPT (de onde veio, como reconferir) esta em docs/API-CHATGPT.md. */

export async function pageGetToken() {
  try {
    const r = await fetch('/api/auth/session', {
      credentials: 'include',
      headers: { accept: 'application/json' },
    });
    if (!r.ok) return { ok: false, error: 'sessao HTTP ' + r.status };
    const j = await r.json();
    if (!j || !j.accessToken) return { ok: false, error: 'nao-logado' };
    return { ok: true, token: j.accessToken };
  } catch (e) {
    return { ok: false, error: String(e && e.message ? e.message : e) };
  }
}

export async function pageList(args) {
  const { token, offset, limit, archived } = args;
  const url = '/backend-api/conversations?offset=' + offset + '&limit=' + limit +
    '&order=updated' + (archived ? '&is_archived=true' : '');
  try {
    const r = await fetch(url, {
      credentials: 'include',
      headers: { authorization: 'Bearer ' + token, accept: 'application/json' },
    });
    if (!r.ok) return { ok: false, error: 'HTTP ' + r.status, status: r.status };
    const j = await r.json();
    const items = (j.items || []).map(function (c) {
      // Chat de Project: o ChatGPT guarda o projeto em gizmo_id, com prefixo "g-p-".
      // GPTs comuns tambem usam gizmo_id, mas com "g-" sem o "p-".
      const gid = typeof c.gizmo_id === 'string' ? c.gizmo_id : '';
      const isProject = gid.indexOf('g-p-') === 0 || c.gizmo_type === 'snorlax';
      return {
        id: c.id,
        title: c.title || '(sem titulo)',
        update_time: c.update_time || c.create_time || null,
        project_id: isProject && gid ? gid : null,
      };
    });
    return { ok: true, items: items, total: typeof j.total === 'number' ? j.total : null };
  } catch (e) {
    return { ok: false, error: String(e && e.message ? e.message : e) };
  }
}

/* Nomes dos Projects, para rotular os chats na lista.
   Duas fontes, as duas tolerantes a falha (o pior caso e o rotulo sair sem nome):
   1. a API que alimenta a barra lateral de projetos;
   2. os links de projeto que ja estao na barra lateral da propria pagina. */
export async function pageProjects(args) {
  const { token } = args;
  const names = {};
  const ID_RE = /g-p-[0-9a-f]{32}/i;

  function collect(node, depth) {
    if (!node || typeof node !== 'object' || depth > 8) return;
    if (Array.isArray(node)) { node.forEach(function (n) { collect(n, depth + 1); }); return; }
    const id = typeof node.id === 'string' && node.id.indexOf('g-p-') === 0 ? node.id : null;
    const name = (node.display && node.display.name) || node.name;
    if (id && typeof name === 'string' && name.trim() && !names[id]) names[id] = name.trim();
    Object.keys(node).forEach(function (k) { collect(node[k], depth + 1); });
  }

  let apiError = null;
  try {
    let cursor = null;
    for (let page = 0; page < 10; page++) {
      const url = '/backend-api/gizmos/snorlax/sidebar?owned_only=true&conversations_per_gizmo=0' +
        (cursor ? '&cursor=' + encodeURIComponent(cursor) : '');
      const r = await fetch(url, {
        credentials: 'include',
        headers: { authorization: 'Bearer ' + token, accept: 'application/json' },
      });
      if (!r.ok) { apiError = 'HTTP ' + r.status; break; }
      const j = await r.json();
      collect(j, 0);
      cursor = j && j.cursor;
      if (!cursor) break;
    }
  } catch (e) {
    apiError = String(e && e.message ? e.message : e);
  }

  try {
    if (typeof document !== 'undefined') {
      document.querySelectorAll('a[href*="/g/g-p-"]').forEach(function (a) {
        const m = ID_RE.exec(a.getAttribute('href') || '');
        const text = (a.textContent || '').trim();
        if (m && text && !names[m[0]]) names[m[0]] = text;
      });
    }
  } catch (_) {}

  return { ok: true, names: names, apiError: apiError };
}

/* Apaga os ids em sequencia, um de cada vez, com um intervalo entre eles.
   Para no primeiro sinal de que nao adianta continuar agora:
   - 429: o ChatGPT pediu para esperar. Devolve quanto (Retry-After) e quem ficou de fora.
   - 401: token expirou. O service worker renova e manda o resto de novo.
   Os ids que nao aparecem em results nao foram tocados e continuam pendentes. */
export async function pageDelete(args) {
  const { token, ids } = args;
  const gapMs = typeof args.gapMs === 'number' ? args.gapMs : 500;
  const sleep = (ms) => new Promise((res) => setTimeout(res, ms));
  const results = [];

  function retryAfterMs(r) {
    const h = r.headers && typeof r.headers.get === 'function' ? r.headers.get('retry-after') : null;
    if (!h) return null;
    const secs = Number(h);
    if (!isNaN(secs)) return Math.max(0, secs * 1000);
    const when = Date.parse(h);
    return isNaN(when) ? null : Math.max(0, when - Date.now());
  }

  for (let i = 0; i < ids.length; i++) {
    const id = ids[i];
    if (i > 0 && gapMs) await sleep(gapMs);

    let outcome = null;
    for (let attempt = 0; attempt < 3 && !outcome; attempt++) {
      try {
        const r = await fetch('/backend-api/conversation/' + id, {
          method: 'PATCH',
          credentials: 'include',
          headers: {
            'content-type': 'application/json',
            authorization: 'Bearer ' + token,
            accept: 'application/json',
          },
          body: JSON.stringify({ is_visible: false }),
        });
        if (r.ok) { outcome = { id: id, ok: true }; break; }
        if (r.status === 429) {
          return { ok: true, results: results, stop: 'rate-limit', retryAfterMs: retryAfterMs(r) };
        }
        if (r.status === 401) return { ok: true, results: results, stop: 'auth' };
        if (r.status >= 500 && attempt < 2) { await sleep(700 * (attempt + 1)); continue; }
        outcome = { id: id, ok: false, error: 'HTTP ' + r.status, status: r.status };
      } catch (e) {
        if (attempt < 2) { await sleep(400 * (attempt + 1)); continue; }
        outcome = { id: id, ok: false, error: String(e && e.message ? e.message : e) };
      }
    }
    results.push(outcome);
  }
  return { ok: true, results: results, stop: null };
}

/* Helpers que rodam no popup / service worker (nao sao injetados). */

export async function runInPage(tabId, func, args) {
  const [res] = await chrome.scripting.executeScript({
    target: { tabId },
    func,
    args: args === undefined ? [] : [args],
  });
  return res && res.result;
}

export async function fetchToken(tabId) {
  const r = await runInPage(tabId, pageGetToken);
  if (!r || !r.ok) {
    throw new Error(
      r && r.error === 'nao-logado'
        ? 'Voce nao esta logado no ChatGPT nessa aba.'
        : 'Nao consegui ler a sessao do ChatGPT (' + (r ? r.error : 'sem resposta') + ').'
    );
  }
  return r.token;
}
