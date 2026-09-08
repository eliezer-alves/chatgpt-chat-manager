'use strict';

/* Funcoes injetadas na aba do chatgpt.com.
   Sao serializadas por chrome.scripting (Function.prototype.toString):
   NAO podem referenciar nada fora do proprio corpo. */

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
      return {
        id: c.id,
        title: c.title || '(sem titulo)',
        update_time: c.update_time || c.create_time || null,
      };
    });
    return { ok: true, items: items, total: typeof j.total === 'number' ? j.total : null };
  } catch (e) {
    return { ok: false, error: String(e && e.message ? e.message : e) };
  }
}

export async function pageDelete(args) {
  const { token, ids } = args;
  const results = [];
  const sleep = (ms) => new Promise((res) => setTimeout(res, ms));

  async function one(id) {
    let error = null;
    let status = 0;
    for (let attempt = 0; attempt < 3; attempt++) {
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
        if (r.ok) return { id: id, ok: true };
        status = r.status;
        error = 'HTTP ' + r.status;
        if (r.status === 429 || r.status >= 500) { await sleep(700 * (attempt + 1)); continue; }
        return { id: id, ok: false, error: error, status: status };
      } catch (e) {
        error = String(e && e.message ? e.message : e);
        await sleep(400 * (attempt + 1));
      }
    }
    return { id: id, ok: false, error: error, status: status };
  }

  let cursor = 0;
  async function worker() {
    while (cursor < ids.length) {
      const i = cursor++;
      results.push(await one(ids[i]));
    }
  }
  await Promise.all([worker(), worker(), worker()]);
  return { ok: true, results: results };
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
