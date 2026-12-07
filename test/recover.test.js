import { installChromeMock } from './mock.js';

const ctx = installChromeMock();

// simula um job que ficou pela metade quando o service worker morreu
ctx.store.job = {
  id: 1, tabId: 7, total: 10,
  pending: ['chat-6', 'chat-7', 'chat-8', 'chat-9'],
  processed: 6, okCount: 6, failed: [],
  status: 'running', cancelRequested: false,
  startedAt: Date.now() - 5000, finishedAt: null, error: null,
};

const bg = await import('../background.js');
Object.assign(bg.TIMING, { minGapMs: 5, maxGapMs: 20, minWaitMs: 10, maxWaitMs: 50, retryBaseMs: 5 });
// sem espera de proposito: getJob nao pode responder antes do recover terminar

let job = (await ctx.send({ type: 'getJob' })).job;
console.log('apos acordar   :', job.status, '| faltam', job.pending.length, '(esperado interrupted / 4)');
const step1 = job.status === 'interrupted' && job.pending.length === 4;

const res = await ctx.send({ type: 'resumeDelete', tabId: 7 });
console.log('resumeDelete   :', res.ok);

for (let i = 0; i < 100; i++) {
  await new Promise((r) => setTimeout(r, 50));
  job = (await chrome.storage.session.get('job')).job;
  if (job && job.status !== 'running') break;
}
console.log('depois         :', job.status, '| okCount', job.okCount, '(esperado done / 10)');
console.log('badge          :', JSON.stringify(ctx.badge), '(verde "ok")');

const ok = step1 && job.status === 'done' && job.okCount === 10 && job.pending.length === 0
  && ctx.badge.text === 'ok';
console.log(ok ? '\nTESTE 2: PASSOU' : '\nTESTE 2: FALHOU');
process.exit(ok ? 0 : 1);
