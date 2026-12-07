import { installChromeMock } from './mock.js';

const ids = Array.from({ length: 14 }, (_, i) => 'chat-' + i);
const failIds = new Set(['chat-3', 'chat-11']);
const flakyIds = new Set(['chat-5']);
const ctx = installChromeMock({ failIds, flakyIds });

const bg = await import('../background.js');
Object.assign(bg.TIMING, { minGapMs: 5, maxGapMs: 20, minWaitMs: 10, maxWaitMs: 50, retryBaseMs: 5 });
await new Promise((r) => setTimeout(r, 50));

const start = await ctx.send({ type: 'startDelete', tabId: 7, ids: [...ids] });
console.log('startDelete ->', start.ok, '| total', start.job.total);

// espera o job terminar
let job;
for (let i = 0; i < 200; i++) {
  await new Promise((r) => setTimeout(r, 50));
  job = (await chrome.storage.session.get('job')).job;
  if (job && job.status !== 'running') break;
}

const fails = job.failed.map((f) => f.id).sort();
console.log('status      :', job.status);
console.log('okCount     :', job.okCount, '(esperado 12)');
console.log('processed   :', job.processed, 'de', job.total);
console.log('pending     :', job.pending.length, '(esperado 0)');
console.log('failed      :', fails.join(','), '(esperado chat-11,chat-3)');
console.log('retry 429   :', job.failed.some((f) => f.id === 'chat-5') ? 'FALHOU' : 'ok (chat-5 passou na 2a tentativa)');
console.log('badge       :', JSON.stringify(ctx.badge), '(vermelho com 2)');
console.log('broadcasts  :', ctx.sent.length, 'jobUpdate');

// ack limpa tudo
await ctx.send({ type: 'ackJob' });
const after = (await chrome.storage.session.get('job')).job;
console.log('apos ackJob :', after === undefined ? 'storage limpo' : 'FALHOU', '| badge', JSON.stringify(ctx.badge));

const ok = job.status === 'done' && job.okCount === 12 && job.pending.length === 0
  && fails.join(',') === 'chat-11,chat-3' && ctx.badge.text === '' && after === undefined;
console.log(ok ? '\nTESTE 1: PASSOU' : '\nTESTE 1: FALHOU');
process.exit(ok ? 0 : 1);
