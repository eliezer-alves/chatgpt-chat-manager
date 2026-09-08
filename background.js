'use strict';

import { runInPage, pageDelete, fetchToken } from './page-api.js';

const CHUNK = 6;
const KEEPALIVE_MS = 20000;

/* Estado do job em memoria do service worker.
   Espelhado em chrome.storage.session para o popup ler a qualquer momento. */
let job = null;
let running = false;
let keepAlive = null;

/* ---------- persistencia ---------- */

async function saveJob() {
  try { await chrome.storage.session.set({ job }); } catch (_) {}
}

async function readStoredJob() {
  try {
    const { job: j } = await chrome.storage.session.get('job');
    return j || null;
  } catch (_) { return null; }
}

function broadcast() {
  chrome.runtime.sendMessage({ type: 'jobUpdate', job }).catch(() => {});
}

/* ---------- badge ---------- */

function badgeProgress(remaining) {
  chrome.action.setBadgeBackgroundColor({ color: '#10a37f' });
  chrome.action.setBadgeText({ text: remaining > 999 ? '999+' : String(remaining) });
}
function badgeDone(failedCount) {
  if (failedCount) {
    chrome.action.setBadgeBackgroundColor({ color: '#d93025' });
    chrome.action.setBadgeText({ text: String(failedCount) });
  } else {
    chrome.action.setBadgeBackgroundColor({ color: '#10a37f' });
    chrome.action.setBadgeText({ text: 'ok' });
  }
}
function badgeClear() {
  chrome.action.setBadgeText({ text: '' });
}

/* ---------- keepalive ----------
   O service worker MV3 morre depois de ~30s ocioso. Cada chamada de API
   da extensao reinicia esse contador, entao um ping barato segura o loop
   de pe mesmo se um lote demorar. */

function startKeepAlive() {
  stopKeepAlive();
  keepAlive = setInterval(() => { chrome.runtime.getPlatformInfo(() => {}); }, KEEPALIVE_MS);
}
function stopKeepAlive() {
  if (keepAlive) { clearInterval(keepAlive); keepAlive = null; }
}

/* ---------- o loop ---------- */

async function runJob() {
  running = true;
  startKeepAlive();
  let token = null;

  try {
    token = await fetchToken(job.tabId);

    while (job.pending.length && !job.cancelRequested) {
      const chunk = job.pending.slice(0, CHUNK);
      const r = await runInPage(job.tabId, pageDelete, { token, ids: chunk });
      const results = (r && r.results) || chunk.map((id) => ({ id, ok: false, error: 'sem resposta' }));

      // token expirado no meio de um job longo: renova e refaz o lote
      if (results.some((x) => !x.ok && x.status === 401)) {
        token = await fetchToken(job.tabId);
        continue;
      }

      for (const res of results) {
        if (res.ok) job.okCount++;
        else job.failed.push({ id: res.id, error: res.error || 'erro' });
      }
      job.pending = job.pending.slice(chunk.length);
      job.processed = job.total - job.pending.length;

      badgeProgress(job.pending.length);
      await saveJob();
      broadcast();
    }

    job.status = job.cancelRequested ? 'cancelled' : 'done';
  } catch (e) {
    job.status = 'error';
    job.error = e && e.message ? e.message : String(e);
  } finally {
    job.finishedAt = Date.now();
    running = false;
    stopKeepAlive();
    badgeDone(job.failed.length);
    await saveJob();
    broadcast();
  }
}

/* ---------- recuperacao ----------
   Se o service worker acordar e encontrar um job marcado como 'running'
   sem loop ativo, ele foi morto no meio. Marca como interrompido; os ids
   que faltavam continuam em job.pending, entao da para retomar. */

const recovered = (async function recover() {
  const stored = await readStoredJob();
  if (stored && stored.status === 'running' && !running) {
    stored.status = 'interrupted';
    stored.finishedAt = Date.now();
    job = stored;
    await saveJob();
    badgeDone(0);
  } else if (stored) {
    job = stored;
  }
})();

/* ---------- mensagens do popup ---------- */

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!msg || !msg.type) return;

  if (msg.type === 'getJob') {
    (async () => {
      await recovered;                       // nao responde antes de saber se o job foi interrompido
      if (!job) job = await readStoredJob();
      sendResponse({ job });
    })();
    return true;
  }

  if (msg.type === 'startDelete') {
    if (running) { sendResponse({ ok: false, error: 'Ja existe uma exclusao em andamento.' }); return true; }
    const ids = Array.isArray(msg.ids) ? msg.ids : [];
    if (!ids.length) { sendResponse({ ok: false, error: 'Nenhum chat selecionado.' }); return true; }
    job = {
      id: Date.now(),
      tabId: msg.tabId,
      total: ids.length,
      pending: ids,
      processed: 0,
      okCount: 0,
      failed: [],
      status: 'running',
      cancelRequested: false,
      startedAt: Date.now(),
      finishedAt: null,
      error: null,
    };
    badgeProgress(ids.length);
    saveJob().then(() => { runJob(); });
    sendResponse({ ok: true, job });
    return true;
  }

  if (msg.type === 'resumeDelete') {
    if (running) { sendResponse({ ok: false, error: 'Ja existe uma exclusao em andamento.' }); return true; }
    (async () => {
      await recovered;
      if (!job) job = await readStoredJob();
      if (!job || !job.pending || !job.pending.length) {
        sendResponse({ ok: false, error: 'Nao ha nada para retomar.' });
        return;
      }
      job.status = 'running';
      job.cancelRequested = false;
      job.error = null;
      job.finishedAt = null;
      if (msg.tabId) job.tabId = msg.tabId;
      badgeProgress(job.pending.length);
      await saveJob();
      runJob();
      sendResponse({ ok: true, job });
    })();
    return true;
  }

  if (msg.type === 'cancelDelete') {
    if (job && job.status === 'running') job.cancelRequested = true;
    sendResponse({ ok: true });
    return true;
  }

  if (msg.type === 'ackJob') {
    // popup ja mostrou o resultado: limpa badge e estado terminal
    if (job && job.status !== 'running') {
      job = null;
      chrome.storage.session.remove('job').catch(() => {});
    }
    badgeClear();
    sendResponse({ ok: true });
    return true;
  }
});
