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

/* Uma tentativa de apagar UM chat. Sem espera e sem retry aqui dentro:
   timers de aba em segundo plano sao estrangulados pelo Chrome (1 s ou mais por
   setTimeout), entao todo o ritmo (intervalo, retry, pausa por 429) mora no
   service worker. Devolve o status para ele decidir. */
export async function pageDelete(args) {
  const { token, id } = args;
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
    if (r.ok) return { id: id, ok: true, status: r.status };
    let retryAfterMs = null;
    const h = r.headers && typeof r.headers.get === 'function' ? r.headers.get('retry-after') : null;
    if (h) {
      const secs = Number(h);
      if (!isNaN(secs)) retryAfterMs = Math.max(0, secs * 1000);
      else if (!isNaN(Date.parse(h))) retryAfterMs = Math.max(0, Date.parse(h) - Date.now());
    }
    return { id: id, ok: false, status: r.status, error: 'HTTP ' + r.status, retryAfterMs: retryAfterMs };
  } catch (e) {
    return { id: id, ok: false, status: 0, error: String(e && e.message ? e.message : e) };
  }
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
