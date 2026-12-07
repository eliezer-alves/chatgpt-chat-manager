'use strict';

import { runInPage, pageDelete, fetchToken } from './page-api.js';

const KEEPALIVE_MS = 20000;

/* Ritmo adaptativo da exclusao. Exportado so para os testes encurtarem as esperas.
   Comeca rapido (maxConcurrency chats em paralelo, sem intervalo), como na v1.1.0.
   - 429: cai para 1 por vez e passa a esperar gapMs entre chats (comeca em minGapMs
     e dobra a cada 429, ate maxGapMs). Alem disso pausa o job pelo Retry-After
     (sem o header: minWaitMs dobrando ate maxWaitMs).
   - speedUpAfter acertos seguidos: acelera um degrau (corta o intervalo pela metade;
     com intervalo zero, volta a por mais um chat em paralelo).
   - maxRateLimitWaits pausas seguidas sem nenhum chat apagado: o job para como
     'interrupted' e da para Retomar depois.
   - 5xx e erro de rede: ate retries5xx tentativas por chat, com espera crescente. */
export const TIMING = {
  maxConcurrency: 3,
  minGapMs: 250,
  maxGapMs: 5000,
  speedUpAfter: 20,
  minWaitMs: 2000,
  maxWaitMs: 120000,
  maxRateLimitWaits: 6,
  retries5xx: 3,
  retryBaseMs: 700,
};

/* Ritmo atual. Reinicia a cada job (e a cada Retomar). Exportado para os testes. */
export const pace = { concurrency: 3, gapMs: 0, streak: 0 };

function resetPace() {
  pace.concurrency = TIMING.maxConcurrency;
  pace.gapMs = 0;
  pace.streak = 0;
}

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

/* Um chat, com retry de 5xx/rede. 429 e 401 voltam na hora para o loop decidir. */
async function deleteOne(token, id) {
  let r = null;
  for (let attempt = 0; attempt < TIMING.retries5xx; attempt++) {
    r = await runInPage(job.tabId, pageDelete, { token, id });
    if (!r) r = { id, ok: false, status: 0, error: 'sem resposta' };
    const transient = r.status === 0 || r.status >= 500;
    if (r.ok || !transient || attempt === TIMING.retries5xx - 1) break;
    await sleep(TIMING.retryBaseMs * (attempt + 1));
  }
  return r;
}

function slowDown() {
  pace.concurrency = 1;
  pace.gapMs = Math.min(TIMING.maxGapMs, Math.max(TIMING.minGapMs, pace.gapMs * 2));
  pace.streak = 0;
}

function speedUp() {
  if (pace.gapMs > 0) {
    pace.gapMs = pace.gapMs / 2 < TIMING.minGapMs ? 0 : Math.round(pace.gapMs / 2);
  } else if (pace.concurrency < TIMING.maxConcurrency) {
    pace.concurrency++;
  }
  pace.streak = 0;
}

async function runJob() {
  running = true;
  startKeepAlive();
  resetPace();
  let token = null;
  let authRenewals = 0;     // renovacoes de token seguidas sem progresso
  let rateLimitWaits = 0;   // pausas por 429 seguidas sem progresso
  let gaveUp = false;

  try {
    token = await fetchToken(job.tabId);

    while (job.pending.length && !job.cancelRequested) {
      const batch = job.pending.slice(0, pace.concurrency);
      const results = await Promise.all(batch.map((id) => deleteOne(token, id)));

      // so sai de pending quem teve resposta definitiva; 429 e 401 ficam para a proxima volta
      const limited = results.filter((x) => x.status === 429);
      const expired = results.some((x) => x.status === 401);
      const done = results.filter((x) => x.status !== 429 && x.status !== 401);
      const touched = new Set(done.map((x) => x.id));
      for (const res of done) {
        if (res.ok) job.okCount++;
        else job.failed.push({ id: res.id, error: res.error || 'erro' });
      }
      job.pending = job.pending.filter((id) => !touched.has(id));
      job.processed = job.total - job.pending.length;
      if (done.length) { authRenewals = 0; rateLimitWaits = 0; }

      badgeProgress(job.pending.length);
      await saveJob();
      broadcast();

      // token expirado no meio de um job longo: renova e segue de onde parou
      if (expired) {
        if (++authRenewals > 2) throw new Error('A sessao do ChatGPT expirou. Recarregue a aba do chatgpt.com e use Retomar.');
        token = await fetchToken(job.tabId);
        continue;
      }

      // o ChatGPT pediu para ir mais devagar: desacelera, espera e continua sozinho
      if (limited.length) {
        slowDown();
        if (++rateLimitWaits > TIMING.maxRateLimitWaits) { gaveUp = true; break; }
        const backoff = TIMING.minWaitMs * 2 ** (rateLimitWaits - 1);
        const asked = limited.map((x) => x.retryAfterMs).find((v) => typeof v === 'number');
        const wait = Math.min(TIMING.maxWaitMs, Math.max(TIMING.minWaitMs, asked ?? backoff));
        job.waitingUntil = Date.now() + wait;
        await saveJob();
        broadcast();
        await waitUnlessCancelled(wait);
        job.waitingUntil = null;
        continue;
      }

      pace.streak += done.filter((x) => x.ok).length;
      if (pace.streak >= TIMING.speedUpAfter) speedUp();
      if (pace.gapMs) await waitUnlessCancelled(pace.gapMs);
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
