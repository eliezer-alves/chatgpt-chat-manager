'use strict';

import { runInPage, pageList, pageProjects, fetchToken } from './page-api.js';

const TAB_MATCH = ['https://chatgpt.com/*', 'https://chat.openai.com/*'];
const PAGE_SIZE = 50;

const state = {
  tabId: null,
  origin: 'https://chatgpt.com',
  token: null,
  items: [],
  byId: new Map(),
  total: null,
  archived: false,
  filter: '',
  selected: new Set(),
  visible: [],
  lastClickIndex: null,
  loading: false,
  exhausted: false,
  projectNames: {},       // gizmo_id do projeto -> nome
  projectsLoaded: false,
};

const $ = (id) => document.getElementById(id);
const el = {
  counts: $('counts'), search: $('search'), archived: $('archived'), reload: $('reload'),
  selectAll: $('selectAll'), selectAllLabel: $('selectAllLabel'), selCount: $('selCount'),
  clearSel: $('clearSel'), list: $('list'), empty: $('empty'), loadMore: $('loadMore'),
  loadAll: $('loadAll'), del: $('delete'), overlay: $('overlay'), ovTitle: $('ovTitle'),
  ovBody: $('ovBody'), ovActions: $('ovActions'),
  ovProgressWrap: $('ovProgressWrap'), ovProgressBar: $('ovProgressBar'),
  toast: $('toast'),
};

/* ---------- token ---------- */

async function ensureToken() {
  if (!state.token) state.token = await fetchToken(state.tabId);
  return state.token;
}

/* ---------- carregamento ---------- */

/* Busca os nomes dos Projects uma vez. Falhar aqui nao atrapalha nada:
   o chat continua marcado como de projeto, so que sem o nome. */
async function loadProjectNames() {
  if (state.projectsLoaded) return;
  state.projectsLoaded = true;
  try {
    const token = await ensureToken();
    const r = await runInPage(state.tabId, pageProjects, { token });
    if (r && r.names) {
      state.projectNames = r.names;
      render();
    }
  } catch (_) { /* rotulo fica generico */ }
}

function projectName(item) {
  if (!item.project_id) return null;
  return state.projectNames[item.project_id] || 'Projeto';
}

async function loadPage() {
  if (state.loading || state.exhausted) return;
  state.loading = true;
  syncFooter();
  try {
    const token = await ensureToken();
    const r = await runInPage(state.tabId, pageList, {
      token,
      offset: state.items.length,
      limit: PAGE_SIZE,
      archived: state.archived,
    });
    if (!r || !r.ok) {
      if (r && r.status === 401) state.token = null;
      throw new Error('Falha ao listar: ' + (r ? r.error : 'sem resposta'));
    }
    let added = 0;
    for (const it of r.items) {
      if (state.byId.has(it.id)) continue;
      state.byId.set(it.id, it);
      state.items.push(it);
      added++;
    }
    if (r.total !== null) state.total = r.total;
    if (r.items.some((i) => i.project_id)) loadProjectNames();
    if (r.items.length < PAGE_SIZE || added === 0) state.exhausted = true;
  } catch (e) {
    showError(e.message || String(e));
    state.exhausted = true;
  } finally {
    state.loading = false;
    render();
  }
}

async function loadAll() {
  el.loadAll.disabled = true;
  while (!state.exhausted) {
    const before = state.items.length;
    await loadPage();
    if (state.items.length === before) break;
  }
  el.loadAll.disabled = false;
  render();
}

async function reload(keepAtLeast) {
  const target = keepAtLeast || PAGE_SIZE;
  state.items = [];
  state.byId = new Map();
  state.total = null;
  state.exhausted = false;
  state.lastClickIndex = null;
  render();
  while (!state.exhausted && state.items.length < target) {
    const before = state.items.length;
    await loadPage();
    if (state.items.length === before) break;
  }
  for (const id of [...state.selected]) if (!state.byId.has(id)) state.selected.delete(id);
  render();
}

/* ---------- render ---------- */

function fmtDate(ts) {
  if (!ts) return '';
  const d = new Date(typeof ts === 'number' ? ts * 1000 : ts);
  if (isNaN(d)) return '';
  return d.toLocaleString('pt-BR', {
    day: '2-digit', month: '2-digit', year: '2-digit',
    hour: '2-digit', minute: '2-digit',
  });
}

function computeVisible() {
  const f = state.filter.trim().toLowerCase();
  state.visible = f
    ? state.items.filter((i) => i.title.toLowerCase().includes(f)
        || (projectName(i) || '').toLowerCase().includes(f))
    : state.items.slice();
}

function render() {
  computeVisible();
  el.list.textContent = '';

  const frag = document.createDocumentFragment();
  state.visible.forEach((item, index) => {
    const row = document.createElement('div');
    row.className = 'row' + (state.selected.has(item.id) ? ' selected' : '');
    row.dataset.index = String(index);
    row.dataset.id = item.id;

    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.checked = state.selected.has(item.id);
    cb.tabIndex = -1;

    const title = document.createElement('span');
    title.className = 'title';
    title.textContent = item.title;
    title.title = item.title;

    const pname = projectName(item);
    let proj = null;
    if (pname) {
      proj = document.createElement('span');
      proj.className = 'proj';
      proj.textContent = pname;
      proj.title = 'Este chat esta no projeto "' + pname + '"';
    }

    const date = document.createElement('span');
    date.className = 'date';
    date.textContent = fmtDate(item.update_time);

    const open = document.createElement('a');
    open.className = 'open';
    open.href = state.origin + '/c/' + item.id;
    open.target = '_blank';
    open.rel = 'noreferrer';
    open.textContent = 'abrir';
    open.title = 'Abrir esse chat em uma nova aba';

    row.append(cb, title);
    if (proj) row.append(proj);
    row.append(date, open);
    frag.appendChild(row);
  });
  el.list.appendChild(frag);

  const nothing = state.visible.length === 0;
  el.empty.classList.toggle('hidden', !nothing);
  if (nothing) {
    el.empty.textContent = state.loading
      ? 'Carregando...'
      : state.filter
        ? 'Nenhum chat com esse titulo ou projeto entre os carregados.'
        : state.archived
          ? 'Nenhuma conversa arquivada.'
          : 'Nenhuma conversa encontrada.';
  }

  syncCounts();
  syncFooter();
  syncSelectAll();
}

function syncCounts() {
  const loaded = state.items.length;
  const shown = state.visible.length;
  let txt = loaded + (state.total !== null ? ' de ' + state.total : '') + ' carregados';
  if (state.filter) txt = shown + ' filtrados / ' + txt;
  el.counts.textContent = txt;
}

function syncFooter() {
  const n = state.selected.size;
  el.selCount.textContent = n + (n === 1 ? ' selecionado' : ' selecionados');
  el.del.disabled = n === 0;
  el.del.textContent = n ? 'Apagar ' + n + (n === 1 ? ' chat' : ' chats') : 'Apagar selecionados';
  el.loadMore.disabled = state.loading || state.exhausted;
  el.loadAll.disabled = state.loading || state.exhausted;
  el.loadMore.textContent = state.loading
    ? 'Carregando...'
    : (state.exhausted ? 'Tudo carregado' : 'Carregar mais');
}

function syncSelectAll() {
  const vis = state.visible;
  const selVis = vis.filter((i) => state.selected.has(i.id)).length;
  el.selectAll.checked = vis.length > 0 && selVis === vis.length;
  el.selectAll.indeterminate = selVis > 0 && selVis < vis.length;
  el.selectAllLabel.textContent = state.filter ? 'Selecionar filtrados' : 'Selecionar visiveis';
}

function setSelected(id, on) {
  if (on) state.selected.add(id);
  else state.selected.delete(id);
}

/* ---------- interacao ---------- */

el.list.addEventListener('click', (ev) => {
  if (ev.target.classList.contains('open')) return;
  const row = ev.target.closest('.row');
  if (!row) return;
  ev.preventDefault();

  const index = Number(row.dataset.index);
  const id = row.dataset.id;

  if (ev.shiftKey && state.lastClickIndex !== null) {
    const [a, b] = index < state.lastClickIndex
      ? [index, state.lastClickIndex]
      : [state.lastClickIndex, index];
    const on = !state.selected.has(id);
    for (let i = a; i <= b; i++) setSelected(state.visible[i].id, on);
  } else {
    setSelected(id, !state.selected.has(id));
    state.lastClickIndex = index;
  }
  render();
});

el.selectAll.addEventListener('change', () => {
  const on = el.selectAll.checked;
  for (const item of state.visible) setSelected(item.id, on);
  render();
});

el.clearSel.addEventListener('click', () => {
  state.selected.clear();
  render();
});

let searchTimer = null;
el.search.addEventListener('input', () => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => {
    state.filter = el.search.value;
    state.lastClickIndex = null;
    render();
  }, 120);
});

el.archived.addEventListener('change', async () => {
  state.archived = el.archived.checked;
  state.selected.clear();
  await reload(PAGE_SIZE);
});

el.reload.addEventListener('click', async () => {
  state.token = null;
  await reload(Math.max(PAGE_SIZE, state.items.length));
});

el.loadMore.addEventListener('click', loadPage);
el.loadAll.addEventListener('click', loadAll);

el.list.addEventListener('scroll', () => {
  if (state.loading || state.exhausted) return;
  if (el.list.scrollTop + el.list.clientHeight >= el.list.scrollHeight - 40) loadPage();
});

/* ---------- overlay ---------- */

function showOverlay({ title, body, progress = null, actions = [] }) {
  el.ovTitle.textContent = title;
  el.ovBody.textContent = body || '';

  if (progress) {
    el.ovProgressWrap.classList.remove('hidden');
    const pct = progress.max ? Math.round((progress.value / progress.max) * 100) : 0;
    el.ovProgressBar.style.width = pct + '%';
  } else {
    el.ovProgressWrap.classList.add('hidden');
  }

  el.ovActions.textContent = '';
  for (const a of actions) {
    const b = document.createElement('button');
    b.textContent = a.label;
    b.className = a.kind === 'danger' ? 'danger' : 'ghost';
    b.onclick = a.onClick;
    el.ovActions.appendChild(b);
  }
  el.ovActions.classList.toggle('hidden', actions.length === 0);
  el.overlay.classList.remove('hidden');
}

function hideOverlay() { el.overlay.classList.add('hidden'); }

function showError(msg) {
  showOverlay({
    title: 'Erro',
    body: msg,
    actions: [{ label: 'Fechar', onClick: hideOverlay }],
  });
}

function toast(msg) {
  el.toast.textContent = msg;
  el.toast.classList.remove('hidden');
  setTimeout(() => el.toast.classList.add('hidden'), 4000);
}

/* ---------- exclusao (delegada ao service worker) ---------- */

const bg = (msg) => chrome.runtime.sendMessage(msg);

el.del.addEventListener('click', () => {
  const chosen = state.items.filter((i) => state.selected.has(i.id));
  if (!chosen.length) return;
  const ids = chosen.map((i) => i.id);
  const label = (i) => '  - ' + i.title + (i.project_id ? '  [projeto: ' + projectName(i) + ']' : '');
  const sample = chosen.slice(0, 4).map(label).join('\n');
  const more = ids.length > 4 ? '\n  ... e mais ' + (ids.length - 4) : '';

  // quantos sao de projeto, e de quais
  const inProjects = chosen.filter((i) => i.project_id);
  let projNote = '';
  if (inProjects.length) {
    const byProj = new Map();
    for (const i of inProjects) byProj.set(projectName(i), (byProj.get(projectName(i)) || 0) + 1);
    projNote = '\n\n' + inProjects.length + ' ' + (inProjects.length === 1 ? 'esta' : 'estao')
      + ' dentro de projetos: '
      + [...byProj].map(([n, c]) => n + ' (' + c + ')').join(', ') + '.';
  }

  showOverlay({
    title: 'Apagar ' + ids.length + (ids.length === 1 ? ' chat?' : ' chats?'),
    body: 'Isso remove as conversas da sua conta do ChatGPT. Nao da para desfazer.\n\n'
      + sample + more + projNote
      + '\n\nA exclusao roda em segundo plano: pode fechar esta janela, o progresso aparece no icone da extensao.',
    actions: [
      { label: 'Cancelar', onClick: hideOverlay },
      { label: 'Apagar ' + ids.length, kind: 'danger', onClick: () => startDelete(ids) },
    ],
  });
});

async function startDelete(ids) {
  const r = await bg({ type: 'startDelete', tabId: state.tabId, ids });
  if (!r || !r.ok) { showError(r ? r.error : 'Service worker nao respondeu.'); return; }
  renderJob(r.job);
}

function renderJob(job) {
  if (!job) return;

  if (job.status === 'running') {
    const cancelling = !!job.cancelRequested;
    const waiting = job.waitingUntil && job.waitingUntil > Date.now();
    const resumeAt = waiting
      ? new Date(job.waitingUntil).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit', second: '2-digit' })
      : '';
    showOverlay({
      title: cancelling ? 'Cancelando...' : (waiting ? 'Pausado pelo ChatGPT' : 'Apagando...'),
      body: (cancelling ? 'Parando depois dos chats em andamento. ' : '')
        + job.processed + ' de ' + job.total + ' processados'
        + (job.failed.length ? '  (' + job.failed.length + ' com falha)' : '')
        + (waiting && !cancelling
          ? '\n\nO ChatGPT pediu para ir mais devagar (limite de requisicoes). '
            + 'Continua sozinho as ' + resumeAt + '.'
          : ''),
      progress: { value: job.processed, max: job.total },
      actions: cancelling ? [] : [{
        label: 'Cancelar exclusao',
        onClick: async () => {
          await bg({ type: 'cancelDelete' });
          el.ovActions.textContent = '';
          el.ovTitle.textContent = 'Cancelando...';
          el.ovBody.textContent = 'Parando depois dos chats em andamento...';
        },
      }],
    });
    return;
  }

  if (job.status === 'interrupted') {
    showOverlay({
      title: 'Exclusao interrompida',
      body: (job.error || 'O navegador encerrou a tarefa no meio.') + '\n\n'
        + job.okCount + ' de ' + job.total + ' foram apagados; faltam ' + job.pending.length + '.',
      actions: [
        { label: 'Descartar', onClick: () => finishJob(job) },
        { label: 'Retomar', kind: 'danger', onClick: async () => {
          const r = await bg({ type: 'resumeDelete', tabId: state.tabId });
          if (!r || !r.ok) showError(r ? r.error : 'Falha ao retomar.');
          else renderJob(r.job);
        } },
      ],
    });
    return;
  }

  // done | cancelled | error
  const parts = [];
  if (job.error) parts.push(job.error);
  parts.push(job.okCount + (job.okCount === 1 ? ' chat apagado' : ' chats apagados') + '.');
  if (job.status === 'cancelled' && job.pending.length) {
    parts.push('Cancelado: ' + job.pending.length + ' nao foram tocados.');
  }
  if (job.failed.length) {
    parts.push(job.failed.length + ' falharam:');
    parts.push(job.failed.slice(0, 5).map((f) => '  - ' + f.id + ': ' + f.error).join('\n'));
  }
  const body = parts.join('\n');

  if (job.failed.length || job.error) {
    showOverlay({
      title: job.error ? 'Exclusao falhou' : 'Concluido com falhas',
      body,
      actions: [{ label: 'Fechar', onClick: () => finishJob(job) }],
    });
  } else {
    hideOverlay();
    toast(body);
    finishJob(job);
  }
}

async function finishJob(job) {
  hideOverlay();
  await bg({ type: 'ackJob' });
  state.selected.clear();
  const keep = Math.max(PAGE_SIZE, state.items.length - (job.okCount || 0));
  await reload(keep);
}

chrome.runtime.onMessage.addListener((msg) => {
  if (msg && msg.type === 'jobUpdate') renderJob(msg.job);
});

/* ---------- boot ---------- */

function noTabUI() {
  el.empty.classList.remove('hidden');
  el.empty.textContent = 'Abra o chatgpt.com em uma aba e reabra esta extensao.';
  el.list.classList.add('hidden');
  el.del.disabled = true;
  el.loadMore.disabled = true;
  el.loadAll.disabled = true;
  const btn = document.createElement('button');
  btn.textContent = 'Abrir ChatGPT';
  btn.style.marginTop = '12px';
  btn.onclick = () => chrome.tabs.create({ url: 'https://chatgpt.com/' });
  el.empty.appendChild(document.createElement('br'));
  el.empty.appendChild(btn);
}

async function findTab() {
  const active = await chrome.tabs.query({ active: true, currentWindow: true, url: TAB_MATCH });
  if (active.length) return active[0];
  const any = await chrome.tabs.query({ url: TAB_MATCH });
  return any.length ? any[0] : null;
}

async function boot() {
  const tab = await findTab();
  if (!tab) { noTabUI(); return; }

  state.tabId = tab.id;
  try { state.origin = new URL(tab.url).origin; } catch (_) {}

  // reencontra um job deixado por uma sessao anterior do popup
  const r = await bg({ type: 'getJob' }).catch(() => null);
  const job = r && r.job;

  await loadPage();
  el.search.focus();

  if (job) renderJob(job);
}

boot();
