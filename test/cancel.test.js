import { installChromeMock } from './mock.js';

const ids = Array.from({ length: 40 }, (_, i) => 'chat-' + i);
const ctx = installChromeMock({ delayMs: 30 });

const bg = await import('../background.js');
Object.assign(bg.TIMING, { minGapMs: 5, maxGapMs: 20, minWaitMs: 10, maxWaitMs: 50, retryBaseMs: 5 });
await new Promise((r) => setTimeout(r, 50));

await ctx.send({ type: 'startDelete', tabId: 7, ids: [...ids] });
await new Promise((r) => setTimeout(r, 250));   // deixa rodar alguns lotes
await ctx.send({ type: 'cancelDelete' });

let job;
for (let i = 0; i < 100; i++) {
  await new Promise((r) => setTimeout(r, 50));
  job = (await chrome.storage.session.get('job')).job;
  if (job && job.status !== 'running') break;
}

console.log('status    :', job.status, '(esperado cancelled)');
console.log('apagados  :', job.okCount, 'de', job.total);
console.log('intocados :', job.pending.length);
console.log('coerencia :', job.okCount + job.failed.length + job.pending.length === job.total ? 'ok' : 'FALHOU');

const ok = job.status === 'cancelled' && job.pending.length > 0 && job.okCount > 0
  && job.okCount + job.failed.length + job.pending.length === job.total;
console.log(ok ? '\nTESTE 3: PASSOU' : '\nTESTE 3: FALHOU');
process.exit(ok ? 0 : 1);
