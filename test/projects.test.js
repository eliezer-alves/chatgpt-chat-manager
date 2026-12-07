/* Chats de Project: pageList marca o projeto e pageProjects descobre os nomes. */
import { pageList, pageProjects } from '../page-api.js';

const P1 = 'g-p-' + 'a'.repeat(32);
const P2 = 'g-p-' + 'b'.repeat(32);
let sidebarCalls = 0;
let sidebarMode = 'ok';

globalThis.fetch = async (url) => {
  if (url.startsWith('/backend-api/conversations?')) {
    return { ok: true, json: async () => ({ total: 4, items: [
      { id: 'c1', title: 'Normal', update_time: 1 },
      { id: 'c2', title: 'No projeto', update_time: 2, gizmo_id: P1 },
      { id: 'c3', title: 'Com GPT comum', update_time: 3, gizmo_id: 'g-abc123' },
      { id: 'c4', title: 'Snorlax sem prefixo', update_time: 4, gizmo_id: P2, gizmo_type: 'snorlax' },
    ] }) };
  }
  if (url.startsWith('/backend-api/gizmos/snorlax/sidebar')) {
    sidebarCalls++;
    if (sidebarMode === 'fail') return { ok: false, status: 404 };
    // formato aninhado (gizmo.gizmo.display.name), paginado por cursor
    if (!url.includes('cursor=')) {
      return { ok: true, json: async () => ({ cursor: 'next', items: [
        { gizmo: { gizmo: { id: P1, display: { name: 'Casa' } } }, conversations: { items: [] } },
      ] }) };
    }
    return { ok: true, json: async () => ({ cursor: null, items: [
      { gizmo: { gizmo: { id: P2, display: { name: 'Trabalho' } } } },
    ] }) };
  }
  throw new Error('fetch nao mockado: ' + url);
};

const l = await pageList({ token: 't', offset: 0, limit: 50, archived: false });
const proj = Object.fromEntries(l.items.map((i) => [i.id, i.project_id]));
console.log('project_id      :', JSON.stringify(proj));
const okList = proj.c1 === null && proj.c2 === P1 && proj.c3 === null && proj.c4 === P2;

const p = await pageProjects({ token: 't' });
console.log('nomes           :', JSON.stringify(p.names), '| paginas', sidebarCalls);
const okNames = p.ok && p.names[P1] === 'Casa' && p.names[P2] === 'Trabalho' && sidebarCalls === 2;

sidebarMode = 'fail';
const f = await pageProjects({ token: 't' });
console.log('API falhando    :', f.ok, JSON.stringify(f.names), f.apiError);
const okFail = f.ok === true && Object.keys(f.names).length === 0 && f.apiError === 'HTTP 404';

const ok = okList && okNames && okFail;
console.log(ok ? '\nTESTE 5: PASSOU' : '\nTESTE 5: FALHOU');
process.exit(ok ? 0 : 1);
