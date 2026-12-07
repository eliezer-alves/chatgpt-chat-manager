/* Ritmo da exclusao: um PATCH por vez, pausa quando o ChatGPT responde 429,
   renovacao de token em 401 e desistencia controlada quando o 429 nao passa. */
import { installChromeMock } from './mock.js';

const waitJob = async () => {
  let job;
  for (let i = 0; i < 400; i++) {
    await new Promise((r) => setTimeout(r, 25));
    job = (await chrome.storage.session.get('job')).job;
    if (job && job.status !== 'running') break;
  }
  return job;
};

const ids = Array.from({ length: 12 }, (_, i) => 'chat-' + i);
const ctx = installChromeMock({
  delayMs: 5,
  limitIds: new Map([['chat-2', 2], ['chat-9', 1]]),   // 429 duas vezes no chat-2, uma no chat-9
  retryAfter: '0',
  expireOnce: new Set(['chat-7']),                     // token expira no meio
});
const bg = await import('../background.js');
Object.assign(bg.TIMING, { gapMs: 0, minWaitMs: 10, maxWaitMs: 50, maxRateLimitWaits: 3 });
await new Promise((r) => setTimeout(r, 20));

// cenario A: 429 passageiro + 401 no meio -> termina tudo, sem paralelismo
await ctx.send({ type: 'startDelete', tabId: 7, ids: [...ids] });
let job = await waitJob();
console.log('A status        :', job.status, '| ok', job.okCount, 'de', job.total, '(esperado done / 12)');
console.log('A 429 recebidos :', ctx.net.rateLimited, '(esperado 3)');
console.log('A tokens pedidos:', ctx.net.tokens, '(esperado 2: inicial + renovacao)');
console.log('A paralelismo   :', ctx.net.maxInFlight, '(esperado 1)');
const okA = job.status === 'done' && job.okCount === 12 && job.failed.length === 0
  && ctx.net.rateLimited === 3 && ctx.net.tokens === 2 && ctx.net.maxInFlight === 1;
await ctx.send({ type: 'ackJob' });

// cenario B: 429 que nao passa -> para como interrupted, guarda o que falta, Retomar conclui
const ids2 = Array.from({ length: 8 }, (_, i) => 'b-' + i);
ctx.net.rateLimited = 0;
// b-3 responde 429 "para sempre" ate liberarmos
const mockLimit = new Map([['b-3', 99]]);
const origFetch = globalThis.fetch;
globalThis.fetch = async (url, opts) => {
  if (opts && opts.method === 'PATCH' && url.endsWith('/b-3') && mockLimit.get('b-3') > 0) {
    mockLimit.set('b-3', mockLimit.get('b-3') - 1);
    ctx.net.rateLimited++;
    return { ok: false, status: 429, headers: { get: () => null } };
  }
  return origFetch(url, opts);
};
await ctx.send({ type: 'startDelete', tabId: 7, ids: [...ids2] });
job = await waitJob();
console.log('B status        :', job.status, '(esperado interrupted)');
console.log('B apagados      :', job.okCount, '| faltam', job.pending.length, '(esperado 3 / 5)');
console.log('B badge         :', JSON.stringify(ctx.badge), '(laranja "!")');
console.log('B mensagem      :', job.error ? 'ok' : 'FALTOU');
const okB = job.status === 'interrupted' && job.okCount === 3 && job.pending.length === 5
  && job.pending[0] === 'b-3' && ctx.badge.text === '!' && !!job.error;

mockLimit.set('b-3', 0);   // o ChatGPT liberou
const res = await ctx.send({ type: 'resumeDelete', tabId: 7 });
job = await waitJob();
console.log('B retomar       :', res.ok, '->', job.status, '| ok', job.okCount, '(esperado done / 8)');
const okB2 = res.ok && job.status === 'done' && job.okCount === 8 && job.pending.length === 0;

const ok = okA && okB && okB2;
console.log(ok ? '\nTESTE 4: PASSOU' : '\nTESTE 4: FALHOU');
process.exit(ok ? 0 : 1);
