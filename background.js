'use strict';

import { runInPage, pageDelete, fetchToken } from './page-api.js';

const CHUNK = 6;
const KEEPALIVE_MS = 20000;

/* Ritmo da exclusao. Exportado so para os testes encurtarem as esperas.
   - gapMs: intervalo entre um PATCH e o proximo (um de cada vez, nunca em paralelo).
   - Quando o ChatGPT responde 429, o job espera o Retry-After dele; sem o header,
     espera minWaitMs, dobrando a cada 429 seguido, ate maxWaitMs.
   - maxRateLimitWaits esperas seguidas sem nenhum progresso: o job para como
     'interrupted' e da para Retomar depois. */
export const TIMING = {
  gapMs: 500,
  minWaitMs: 2000,
  maxWaitMs: 120000,
  maxRateLimitWaits: 6,
};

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
function badgeInterrupted() {
  chrome.action.setBadgeBackgroundColor({ color: '#e37400' });
  chrome.action.setBadgeText({ text: '!' });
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

const sleep = (ms) => new Promise((res) => setTimeout(res, ms));

/* Espera em passos curtos para o Cancelar nao ficar preso atras de uma pausa longa. */
async function waitUnlessCancelled(ms) {
  const until = Date.now() + ms;
  while (Date.now() < until && !job.cancelRequested) {
    await sleep(Math.min(500, until - Date.now()));
  }
}

async function runJob() {
  running = true;
  startKeepAlive();
  let token = null;
  let authRenewals = 0;     // 401 seguidos sem progresso
  let rateLimitWaits = 0;   // 429 seguidos sem progresso
  let gaveUp = false;

  try {
    token = await fetchToken(job.tabId);

    while (job.pending.length && !job.cancelRequested) {
      const chunk = job.pending.slice(0, CHUNK);
      const r = await runInPage(job.tabId, pageDelete, { token, ids: chunk, gapMs: TIMING.gapMs });
      const results = r && Array.isArray(r.results)
        ? r.results
        : chunk.map((id) => ({ id, ok: false, error: 'sem resposta' }));
      const stop = r ? r.stop : null;

      // so sai de pending quem teve resposta definitiva; o resto do lote volta na proxima volta
      const touched = new Set();
      for (const res of results) {
        touched.add(res.id);
        if (res.ok) job.okCount++;
        else job.failed.push({ id: res.id, error: res.error || 'erro' });
      }
      job.pending = job.pending.filter((id) => !touched.has(id));
      job.processed = job.total - job.pending.length;
      if (results.length) { authRenewals = 0; rateLimitWaits = 0; }

      badgeProgress(job.pending.length);
      await saveJob();
      broadcast();

      // token expirado no meio de um job longo: renova e segue do ponto onde parou
      if (stop === 'auth') {
        if (++authRenewals > 2) throw new Error('A sessao do ChatGPT expirou. Recarregue a aba do chatgpt.com e use Retomar.');
        token = await fetchToken(job.tabId);
        continue;
      }

      // o ChatGPT pediu para ir mais devagar: espera e continua sozinho
      if (stop === 'rate-limit') {
        if (++rateLimitWaits > TIMING.maxRateLimitWaits) { gaveUp = true; break; }
        const backoff = TIMING.minWaitMs * 2 ** (rateLimitWaits - 1);
        const asked = typeof r.retryAfterMs === 'number' ? r.retryAfterMs : backoff;
        const wait = Math.min(TIMING.maxWaitMs, Math.max(TIMING.minWaitMs, asked));
        job.waitingUntil = Date.now() + wait;
        await saveJob();
        broadcast();
        await waitUnlessCancelled(wait);
        job.waitingUntil = null;
      }
    }

    if (job.cancelRequested) job.status = 'cancelled';
    else if (gaveUp) {
      job.status = 'interrupted';
      job.error = 'O ChatGPT continua limitando as exclusoes (HTTP 429). '
        + 'Espere alguns minutos e use Retomar.';
    } else job.status = 'done';
  } catch (e) {
    job.status = 'error';
    job.error = e && e.message ? e.message : String(e);
  } finally {
    job.finishedAt = Date.now();
    job.waitingUntil = null;
    running = false;
    stopKeepAlive();
    if (job.status === 'interrupted') badgeInterrupted();
    else badgeDone(job.failed.length);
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
    badgeInterrupted();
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
      waitingUntil: null,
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
      job.waitingUntil = null;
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
