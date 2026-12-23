/* TAMAS GUI — a local-first client for the shared TAMAS core over the HTTP/SSE API. */
const qs = new URLSearchParams(location.search);
const token = qs.get('token') || sessionStorage.getItem('tamas-token') || '';
if (token) sessionStorage.setItem('tamas-token', token);

const $ = (s) => document.querySelector(s);
const el = (tag, cls, text) => { const n = document.createElement(tag); if (cls) n.className = cls; if (text !== undefined) n.textContent = text; return n; };

const state = {
  token, status: null, agents: [], providers: [], models: [], sessions: [], messages: [],
  runId: null, es: null, assistantText: '', assistantEl: null, tools: new Map(),
  tree: new Map(), openFile: null, tab: 'files',
};

async function api(path, opts = {}) {
  const res = await fetch(path, {
    ...opts,
    headers: { 'content-type': 'application/json', 'x-tamas-token': token, ...(opts.headers || {}) },
  });
  const type = res.headers.get('content-type') || '';
  const data = type.includes('json') ? await res.json() : await res.text();
  if (!res.ok) throw new Error((data && data.error) || `${res.status} ${res.statusText}`);
  return data;
}

function toast(message, isError = false) {
  const t = el('div', `toast${isError ? ' err' : ''}`, message);
  $('#toast-root').appendChild(t);
  setTimeout(() => t.remove(), isError ? 6000 : 3000);
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function md(src) {
  let s = escapeHtml(src);
  s = s.replace(/```(\w*)\n([\s\S]*?)```/g, (_m, lang, code) => `<pre class="md-pre"><code data-lang="${lang}">${code}</code></pre>`);
  s = s.replace(/`([^`\n]+)`/g, '<code>$1</code>');
  s = s.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');
  s = s.replace(/^#{1,4}\s+(.*)$/gm, '<div class="md-h">$1</div>');
  s = s.replace(/^[-*]\s+(.*)$/gm, '<div class="md-li">• $1</div>');
  s = s.replace(/\n/g, '<br>');
  return s;
}

/* ---------------------------------------------------------------- boot */

async function init() {
  if (!token) {
    document.body.innerHTML = '<div style="padding:40px;font-family:sans-serif"><h2>TAMAS token missing</h2><p>Open the URL printed by <code>tamas gui</code> (it includes the session token).</p></div>';
    return;
  }
  wire();
  try {
    await loadStatus();
    await Promise.all([loadAgents(), loadProviders(), loadSessions(), loadMemory(), loadTree()]);
    await openCurrentSession();
    await loadUsage();
  } catch (e) {
    toast(`Could not load TAMAS: ${e.message}`, true);
    setConn(false, 'offline');
  }
}

function setConn(ok, text) {
  const pill = $('#conn');
  pill.classList.toggle('ok', !!ok);
  pill.classList.toggle('err', !ok);
  $('#conn-text').textContent = text;
}

async function loadStatus() {
  const s = await api('/api/status');
  state.status = s;
  setConn(true, `${s.provider} · ${s.model || 'no model'}`);
  const prov = $('#provider');
  if (!prov.options.length) { /* filled by loadProviders */ }
  $('#mode').value = s.permissionMode;
  renderSessionInfo();
  document.title = `TAMAS GUI — ${s.workspace.split(/[\\/]/).pop()}`;
}

async function loadAgents() {
  const d = await api('/api/agents');
  state.agents = d.agents;
  const sel = $('#agent');
  sel.innerHTML = '';
  for (const a of d.agents) {
    const o = el('option', null, a.label);
    o.value = a.name;
    sel.appendChild(o);
  }
  sel.value = d.active;
}

async function loadProviders() {
  const d = await api('/api/providers');
  state.providers = d.providers;
  const sel = $('#provider');
  sel.innerHTML = '';
  for (const p of d.providers) {
    const o = el('option', null, p.id);
    o.value = p.id;
    sel.appendChild(o);
  }
  sel.value = d.active;
  await loadModels(d.active);
}

async function loadModels(provider) {
  const sel = $('#model');
  sel.innerHTML = '';
  let models = [];
  const active = state.status?.model;
  try {
    const d = await api(`/api/models?provider=${encodeURIComponent(provider)}`);
    models = d.models || [];
    if (d.active && !models.includes(d.active)) models.unshift(d.active);
  } catch {
    if (active) models = [active];
  }
  if (!models.length && active) models = [active];
  for (const m of models) {
    const o = el('option', null, m);
    o.value = m;
    sel.appendChild(o);
  }
  sel.value = active || models[0] || '';
  if (!models.length) {
    const o = el('option', null, '(no models — use /models in the terminal or choose a provider)');
    o.value = '';
    sel.appendChild(o);
  }
}

async function loadSessions() {
  const d = await api('/api/sessions');
  state.sessions = d.sessions;
  const list = $('#sessions');
  list.innerHTML = '';
  if (!d.sessions.length) list.appendChild(el('div', 'empty', 'No sessions yet.'));
  for (const s of d.sessions) {
    const row = el('div', `session${s.id === d.current ? ' active' : ''}`);
    row.title = s.id;
    row.appendChild(el('div', 't', s.title || 'Untitled'));
    row.appendChild(el('div', 'm', `${s.messageCount} msgs · ${s.updated.slice(0, 16).replace('T', ' ')}`));
    row.onclick = async () => {
      try {
        await api(`/api/sessions/${encodeURIComponent(s.id)}/load`, { method: 'POST', body: '{}' });
        await loadSessions();
        await loadStatus();
        await openCurrentSession();
        toast(`Loaded session ${s.id}`);
      } catch (e) { toast(e.message, true); }
    };
    const del = el('button', 'btn sm ghost', '×');
    del.title = 'Delete session';
    del.onclick = async (ev) => {
      ev.stopPropagation();
      if (!confirm(`Delete session ${s.id}?`)) return;
      try { await api(`/api/sessions/${encodeURIComponent(s.id)}`, { method: 'DELETE' }); await loadSessions(); toast('Session deleted'); }
      catch (e) { toast(e.message, true); }
    };
    row.appendChild(del);
    list.appendChild(row);
  }
}

async function openCurrentSession() {
  const id = state.status?.session?.id;
  if (!id) return;
  try {
    const d = await api(`/api/sessions/${encodeURIComponent(id)}`);
    state.messages = d.session.messages || [];
    renderMessages();
    renderSessionInfo();
  } catch { /* a fresh session may not be persisted yet */ }
}

async function loadMemory() {
  const d = await api('/api/memory');
  const box = $('#memory');
  box.innerHTML = '';
  if (!d.notes.length) box.appendChild(el('div', 'empty', 'No saved notes.'));
  d.notes.forEach((n, i) => {
    const row = el('div', 'note');
    row.appendChild(el('span', 'badge', n.scope));
    const text = el('span', null, n.note);
    text.style.flex = '1';
    row.appendChild(text);
    const x = el('span', 'x', '×');
    x.title = 'Delete note';
    x.onclick = async () => {
      try { await api('/api/memory/delete', { method: 'POST', body: JSON.stringify({ index: i + 1 }) }); await loadMemory(); }
      catch (e) { toast(e.message, true); }
    };
    row.appendChild(x);
    box.appendChild(row);
  });
  const add = el('div', 'add');
  const input = el('input', 'input');
  input.placeholder = 'Remember a preference…';
  const btn = el('button', 'btn sm', 'Add');
  btn.onclick = async () => {
    if (!input.value.trim()) return;
    try { await api('/api/memory', { method: 'POST', body: JSON.stringify({ note: input.value, scope: 'user' }) }); input.value = ''; await loadMemory(); }
    catch (e) { toast(e.message, true); }
  };
  add.append(input, btn);
  box.appendChild(add);
}

/* ---------------------------------------------------------------- tree + files */

async function loadTree(path = '.') {
  const d = await api(`/api/fs/tree?path=${encodeURIComponent(path)}&depth=2`);
  for (const e of d.entries) if (!state.tree.has(e.path)) state.tree.set(e.path, e);
  renderTree();
}

function renderTree() {
  const root = { name: '.', path: '.', dir: true, children: [] };
  const byPath = new Map([['.', root]]);
  for (const entry of [...state.tree.values()].sort((a, b) => a.path.localeCompare(b.path))) {
    const parts = entry.path.split('/');
    let cur = root;
    let path = '';
    for (let i = 0; i < parts.length; i++) {
      path = path ? `${path}/${parts[i]}` : parts[i];
      let node = byPath.get(path);
      if (!node) {
        node = { name: parts[i], path, dir: i < parts.length - 1 ? true : entry.dir, children: [] };
        byPath.set(path, node);
        cur.children.push(node);
      }
      cur = node;
    }
  }
  const sort = (n) => { n.children.sort((a, b) => (a.dir === b.dir ? a.name.localeCompare(b.name) : a.dir ? -1 : 1)); n.children.forEach(sort); };
  sort(root);
  if (!state.treeInit) {
    state.treeInit = true;
    state.openDirs = new Set();
    for (const child of root.children) if (child.dir) state.openDirs.add(child.path);
  }

  const build = (node, depth) => {
    const frag = document.createDocumentFragment();
    for (const child of node.children) {
      if (child.dir) {
        const det = document.createElement('details');
        det.open = state.openDirs.has(child.path);
        const sum = el('summary', 'dir');
        sum.innerHTML = `<span class="icon">${det.open ? '▾' : '▸'}</span>${escapeHtml(child.name)}/`;
        det.appendChild(sum);
        det.appendChild(build(child, depth + 1));
        det.addEventListener('toggle', () => {
          if (det.open) { state.openDirs.add(child.path); void loadTree(child.path); }
          else state.openDirs.delete(child.path);
        });
        frag.appendChild(det);
      } else {
        const f = el('div', `file${state.openFile === child.path ? ' active' : ''}`);
        f.innerHTML = `<span class="icon">·</span>${escapeHtml(child.name)}`;
        f.title = child.path;
        f.onclick = () => void openFile(child.path);
        frag.appendChild(f);
      }
    }
    return frag;
  };

  const container = $('#tree');
  container.innerHTML = '';
  container.appendChild(build(root, 0));
  if (!root.children.length) container.appendChild(el('div', 'empty', 'Empty workspace.'));
}

async function openFile(path) {
  try {
    const d = await api(`/api/fs/file?path=${encodeURIComponent(path)}`);
    state.openFile = path;
    $('#file-name').textContent = d.path;
    $('#editor').value = d.content;
    $('#btn-save').disabled = false;
    switchTab('files');
    renderTree();
  } catch (e) { toast(e.message, true); }
}

async function saveFile() {
  if (!state.openFile) return;
  try {
    await api('/api/fs/file', { method: 'POST', body: JSON.stringify({ path: state.openFile, content: $('#editor').value }) });
    toast(`Saved ${state.openFile}`);
  } catch (e) { toast(e.message, true); }
}

/* ---------------------------------------------------------------- chat */

function renderMessages() {
  const box = $('#messages');
  box.innerHTML = '';
  $('#activity').innerHTML = '';
  for (const m of state.messages) {
    if (m.role === 'user') {
      const text = String(m.content || '').replace(/\n\n<relevant_files[\s\S]*?<\/relevant_files>/, '');
      if (text.startsWith('[Summary of earlier')) continue;
      addMessage('user', text);
    } else if (m.role === 'assistant') {
      if (m.toolCalls?.length) addToolCalls(m.toolCalls);
      if (m.content?.trim()) addMessage('assistant', m.content);
    }
  }
  if (!box.children.length) {
    const empty = el('div', 'empty');
    empty.innerHTML = 'Ask TAMAS anything. It can read and edit this workspace, run commands and use MCP tools — with your permission.';
    box.appendChild(empty);
  }
  scrollToBottom(true);
}

function addMessage(role, text) {
  const wrap = el('div', `msg ${role}`);
  wrap.appendChild(el('div', 'who', role === 'user' ? 'you' : state.status?.agent || 'tamas'));
  const bubble = el('div', 'bubble');
  bubble.innerHTML = md(text);
  wrap.appendChild(bubble);
  $('#messages').appendChild(wrap);
  return bubble;
}

function addToolCalls(calls) {
  for (const c of calls) {
    const row = el('div', 'tool');
    row.innerHTML = `<span>⚙</span><span class="name">${escapeHtml(c.name)}</span><span class="dim">${escapeHtml(JSON.stringify(c.args).slice(0, 120))}</span>`;
    $('#activity').appendChild(row);
  }
}

function scrollToBottom(force = false) {
  const scroller = $('#msg-scroll');
  if (!scroller) return;
  const near = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 160;
  if (force || near) scroller.scrollTop = scroller.scrollHeight;
}

function busy(on) {
  $('#btn-send').disabled = on;
  $('#btn-stop').classList.toggle('hidden', !on);
  $('#composer-hint').textContent = on ? 'TAMAS is working…' : 'Enter to send · Shift+Enter for a new line';
}

async function send() {
  const input = $('#input');
  const message = input.value.trim();
  if (!message || state.runId) return;
  input.value = '';
  $('#activity').innerHTML = '';
  addMessage('user', message);
  state.assistantText = '';
  state.assistantEl = addMessage('assistant', '');
  state.tools.clear();
  busy(true);
  scrollToBottom(true);
  try {
    const d = await api('/api/chat', { method: 'POST', body: JSON.stringify({ message }) });
    state.runId = d.runId;
    connectRun(d.runId);
  } catch (e) {
    busy(false);
    state.assistantEl = null;
    toast(e.message, true);
  }
}

function connectRun(runId) {
  state.es?.close();
  const es = new EventSource(`/api/runs/${encodeURIComponent(runId)}/events?token=${encodeURIComponent(token)}`);
  state.es = es;
  es.onmessage = (m) => { try { handleEvent(JSON.parse(m.data)); } catch { /* ignore */ } };
  es.onerror = () => { if (es.readyState === EventSource.CLOSED) finishRun(); };
}

function handleEvent(e) {
  switch (e.type) {
    case 'text':
      state.assistantText += e.delta;
      if (state.assistantEl) state.assistantEl.innerHTML = md(state.assistantText);
      scrollToBottom();
      break;
    case 'thinking':
      if (!state.thinking) {
        state.thinking = el('div', 'thinking-line', 'thinking…');
        $('#activity').appendChild(state.thinking);
      }
      break;
    case 'tool_start': {
      const row = el('div', 'tool running');
      row.dataset.name = e.name;
      row.innerHTML = `<span class="spin"></span><span class="name">${escapeHtml(e.name)}</span><span class="dim">${escapeHtml(String(e.label || ''))}</span><span class="res dim">running…</span>`;
      state.tools.set(e.name + (e.seq || ''), row);
      state.tools.set(e.name, row);
      $('#activity').appendChild(row);
      scrollToBottom();
      break;
    }
    case 'tool_end': {
      const row = state.tools.get(e.name);
      if (row) {
        row.classList.remove('running');
        row.querySelector('.spin')?.remove();
        row.querySelector('.res').textContent = `${e.denied ? 'denied' : e.ok ? '✓' : '✗'} ${e.summary || ''}`;
        row.querySelector('.res').className = `res ${e.ok ? 'dim' : 'faint'}`;
      }
      break;
    }
    case 'notice': {
      const n = el('div', `notice ${e.level || 'info'}`, e.message);
      $('#activity').appendChild(n);
      scrollToBottom();
      break;
    }
    case 'approval':
      showApproval(e);
      break;
    case 'result':
      if (!state.assistantText && e.text) {
        state.assistantText = e.text;
        if (state.assistantEl) state.assistantEl.innerHTML = md(e.text);
      }
      if (e.usage) {
        const meta = el('div', 'meta');
        const parts = [`${e.usage.requests} request(s)`, `${e.usage.inputTokens} in`, `${e.usage.outputTokens} out`];
        if (e.usage.costUsd !== undefined) parts.push(`$${Number(e.usage.costUsd).toFixed(4)}`);
        meta.textContent = parts.join(' · ');
        state.assistantEl?.parentElement?.appendChild(meta);
      }
      if (e.error) toast(e.error, true);
      break;
    case 'error':
      toast(e.message || 'Run failed', true);
      break;
    case 'end':
      finishRun();
      break;
  }
}

function finishRun() {
  state.es?.close();
  state.es = null;
  state.runId = null;
  state.thinking?.remove();
  state.thinking = null;
  state.assistantEl = null;
  busy(false);
  void loadSessions();
  void loadUsage();
  void loadStatus();
}

function showApproval(e) {
  const req = e.request || {};
  const backdrop = el('div', 'modal-backdrop');
  const modal = el('div', 'modal');
  modal.innerHTML = `<div class="modal-head">⚠ Permission required — ${escapeHtml(req.title || req.tool)}</div>`;
  const body = el('div', 'modal-body');
  if (req.target) body.appendChild(el('div', 'mono dim', req.target));
  if (req.preview) {
    const pre = el('pre', 'code');
    pre.textContent = req.preview;
    body.appendChild(pre);
  }
  if (req.warning || req.protected) body.appendChild(el('div', 'notice warn', req.warning || 'Protected file'));
  const feedback = el('input', 'input mt');
  feedback.placeholder = 'Optional: tell TAMAS why (denies and explains)';
  body.appendChild(feedback);
  modal.appendChild(body);
  const foot = el('div', 'modal-foot');
  const decide = async (choice) => {
    backdrop.remove();
    try {
      await api(`/api/runs/${encodeURIComponent(e.runId)}/approvals/${encodeURIComponent(e.id)}`, {
        method: 'POST', body: JSON.stringify({ choice, feedback: feedback.value || undefined }),
      });
    } catch (err) { toast(err.message, true); }
  };
  const deny = el('button', 'btn', 'Deny');
  deny.onclick = () => decide('no');
  const allow = el('button', 'btn', 'Allow once');
  allow.onclick = () => decide('yes');
  const always = el('button', 'btn primary', 'Always this session');
  always.onclick = () => decide('always');
  if (!e.canRemember) always.classList.add('hidden');
  foot.append(deny, allow, always);
  modal.appendChild(foot);
  backdrop.appendChild(modal);
  $('#modal-root').appendChild(backdrop);
  feedback.focus();
  feedback.onkeydown = (ev) => { if (ev.key === 'Enter') void decide('no'); };
}

/* ---------------------------------------------------------------- panels */

async function loadUsage() {
  try {
    const u = await api('/api/usage');
    const box = $('#usage');
    box.innerHTML = '';
    const kv = (k, v) => { const r = el('div', 'kv'); r.append(el('span', 'dim', k), el('span', 'v', v)); box.appendChild(r); };
    kv('Requests', String(u.totals.requests));
    kv('Input tokens', String(u.totals.inputTokens));
    kv('Output tokens', String(u.totals.outputTokens));
    kv('Context', `~${u.contextTokens} / ${u.contextWindow}`);
    kv('Cost', u.priced ? `$${Number(u.costUsd || 0).toFixed(4)}` : 'no prices configured');
    if (u.unpriced?.length) kv('Unpriced', u.unpriced.join(', '));
    if (!u.tokensReported) box.appendChild(el('div', 'notice', 'The provider did not report token counts; request count is exact.'));
    if (u.byModel?.length > 1) {
      box.appendChild(el('h4', null, 'By model'));
      for (const m of u.byModel) kv(`${m.provider}/${m.model}`, `${m.inputTokens} in / ${m.outputTokens} out`);
    }
  } catch { /* ignore */ }
}

async function loadTools() {
  try {
    const d = await api('/api/tools');
    const box = $('#tools');
    box.innerHTML = '';
    for (const t of d.tools) {
      const row = el('div', 'tool-row');
      row.innerHTML = `<strong>${escapeHtml(t.name)}</strong><span class="k">${escapeHtml(t.kind)}</span><div class="dim">${escapeHtml(t.description.split(/(?<=\.)\s/)[0] || '')}</div>`;
      box.appendChild(row);
    }
  } catch (e) { toast(e.message, true); }
}

function renderSessionInfo() {
  const s = state.status;
  const box = $('#session-info');
  if (!s) return;
  box.innerHTML = '';
  const kv = (k, v) => { const r = el('div', 'kv'); r.append(el('span', 'dim', k), el('span', 'v', v)); box.appendChild(r); };
  kv('Workspace', s.workspace);
  kv('Provider', s.provider);
  kv('Model', s.model || '(none)');
  kv('Agent', s.agent);
  kv('Permissions', s.permissionMode);
  kv('Session', s.session ? `${s.session.id}` : '(new)');
  kv('Messages', String(s.session?.messages ?? 0));
  kv('Tools', String(s.tools));
  kv('Skills', String(s.skills));
  kv('MCP', s.mcp?.length ? s.mcp.map((m) => `${m.name}:${m.state}`).join(', ') : 'none');
}

function switchTab(tab) {
  state.tab = tab;
  for (const b of document.querySelectorAll('#detail-tabs .tab')) b.classList.toggle('active', b.dataset.tab === tab);
  for (const id of ['files', 'usage', 'tools', 'tasks', 'providers', 'session']) $(`#${id}-pane`).classList.toggle('hidden', id !== tab);
  if (tab === 'usage') void loadUsage();
  if (tab === 'tools') void loadTools();
  if (tab === 'tasks') void loadTasks();
  if (tab === 'providers') void loadProvidersPanel();
  if (tab === 'session') renderSessionInfo();
}

async function loadTasks() {
  try {
    const d = await api('/api/runs');
    const box = $('#tasks');
    box.innerHTML = '';
    const head = el('div', 'row');
    head.appendChild(el('span', 'dim', `${d.runs.length} recent run(s)`));
    head.appendChild(el('div', 'spacer'));
    const refresh = el('button', 'btn sm', 'Refresh');
    refresh.onclick = () => void loadTasks();
    head.appendChild(refresh);
    box.appendChild(head);
    if (!d.runs.length) box.appendChild(el('div', 'empty', 'No turns or flows have run yet.'));
    for (const r of d.runs) {
      const row = el('div', 'tool-row');
      const badge = el('span', `badge ${r.status === 'done' ? 'ok' : r.status === 'running' ? 'warn' : 'err'}`, r.status);
      row.appendChild(badge);
      row.appendChild(el('strong', null, ` ${r.kind === 'flow' ? (r.workflowName || 'workflow') : 'chat'} `));
      row.appendChild(el('span', 'k', new Date(r.startedAt).toLocaleString()));
      if (r.error) row.appendChild(el('div', 'notice error', r.error));
      box.appendChild(row);
    }
  } catch (e) { toast(e.message, true); }
}

async function loadProvidersPanel() {
  try {
    const d = await api('/api/providers');
    const box = $('#providers');
    box.innerHTML = '';
    for (const p of d.providers) {
      const row = el('div', 'tool-row');
      row.appendChild(el('strong', null, p.id));
      row.appendChild(el('span', 'k', `${p.type}${p.local ? ' · local' : ` · key ${p.key}`}`));
      if (p.id === d.active) row.appendChild(el('span', 'badge ok', 'active'));
      const actions = el('div', 'row');
      actions.style.marginTop = '4px';
      const use = el('button', 'btn sm', 'Use');
      use.onclick = async () => {
        try { await api('/api/providers/active', { method: 'POST', body: JSON.stringify({ id: p.id }) }); await loadProviders(); await loadStatus(); await loadProvidersPanel(); toast(`Using ${p.id}`); }
        catch (e) { toast(e.message, true); }
      };
      const test = el('button', 'btn sm', 'Test');
      test.onclick = async () => {
        test.disabled = true;
        try { const r = await api('/api/providers/test', { method: 'POST', body: JSON.stringify({ id: p.id }) }); toast(r.ok ? `${p.id}: ${r.models.length} models` : `${p.id}: ${r.error}`, !r.ok); }
        catch (e) { toast(e.message, true); }
        finally { test.disabled = false; }
      };
      actions.append(use, test);
      if (p.id !== d.active) {
        const del = el('button', 'btn sm danger', 'Remove');
        del.onclick = async () => {
          if (!confirm(`Remove provider ${p.id} and its stored key?`)) return;
          try { await api(`/api/providers/${encodeURIComponent(p.id)}`, { method: 'DELETE' }); await loadProviders(); await loadProvidersPanel(); }
          catch (e) { toast(e.message, true); }
        };
        actions.appendChild(del);
      }
      row.appendChild(actions);
      box.appendChild(row);
    }

    box.appendChild(el('h4', null, 'Add a preset'));
    const addRow = el('div', 'row');
    const preset = el('select', 'input');
    for (const p of d.presets) { const o = el('option', null, `${p.id} — ${p.label}`); o.value = p.id; preset.appendChild(o); }
    const add = el('button', 'btn sm', 'Add');
    add.onclick = async () => {
      try { await api('/api/providers', { method: 'POST', body: JSON.stringify({ preset: preset.value }) }); await loadProviders(); await loadProvidersPanel(); toast(`Added ${preset.value}`); }
      catch (e) { toast(e.message, true); }
    };
    addRow.append(preset, add);
    box.appendChild(addRow);

    box.appendChild(el('h4', null, 'Add a custom endpoint'));
    const id = el('input', 'input'); id.placeholder = 'id (e.g. my-gateway)';
    const type = el('select', 'input');
    for (const t of d.types) { const o = el('option', null, t); o.value = t; type.appendChild(o); }
    const url = el('input', 'input'); url.placeholder = 'base URL (https://…)';
    const addCustom = el('button', 'btn sm', 'Add endpoint');
    addCustom.onclick = async () => {
      try {
        await api('/api/providers', { method: 'POST', body: JSON.stringify({ id: id.value.trim(), type: type.value, baseUrl: url.value.trim() || undefined }) });
        await loadProviders(); await loadProvidersPanel(); toast(`Added ${id.value.trim()}`);
      } catch (e) { toast(e.message, true); }
    };
    box.append(id, type, url, addCustom);

    box.appendChild(el('h4', null, 'Store an API key'));
    const keyId = el('select', 'input');
    for (const p of d.providers) { const o = el('option', null, p.id); o.value = p.id; keyId.appendChild(o); }
    const key = el('input', 'input');
    key.type = 'password';
    key.placeholder = 'API key (stored in the secrets file, mode 0600)';
    const saveKey = el('button', 'btn sm', 'Save key');
    saveKey.onclick = async () => {
      if (!key.value.trim()) return;
      try { const r = await api('/api/providers/key', { method: 'POST', body: JSON.stringify({ id: keyId.value, key: key.value }) }); key.value = ''; await loadProvidersPanel(); toast(`Key saved (${r.masked})`); }
      catch (e) { toast(e.message, true); }
    };
    box.append(keyId, key, saveKey);
  } catch (e) { toast(e.message, true); }
}

async function showDoctor() {
  try {
    const d = await api('/api/doctor?offline=1');
    const backdrop = el('div', 'modal-backdrop');
    const modal = el('div', 'modal');
    modal.innerHTML = '<div class="modal-head">TAMAS doctor</div>';
    const body = el('div', 'modal-body');
    const pre = el('pre', 'code');
    pre.textContent = (d.checks || []).map((c) => `${c.status === 'ok' ? '✓' : c.status === 'warn' ? '!' : c.status === 'fail' ? '×' : '–'} ${c.title.padEnd(16)} ${c.detail}${c.hint ? `\n   ↳ ${c.hint}` : ''}`).join('\n');
    body.appendChild(pre);
    modal.appendChild(body);
    const foot = el('div', 'modal-foot');
    const close = el('button', 'btn', 'Close');
    close.onclick = () => backdrop.remove();
    foot.appendChild(close);
    modal.appendChild(foot);
    backdrop.appendChild(modal);
    backdrop.onclick = (ev) => { if (ev.target === backdrop) backdrop.remove(); };
    $('#modal-root').appendChild(backdrop);
  } catch (e) { toast(e.message, true); }
}

/* ---------------------------------------------------------------- wiring */

function wire() {
  $('#btn-send').onclick = () => void send();
  $('#btn-stop').onclick = async () => {
    if (!state.runId) return;
    try { await api(`/api/runs/${encodeURIComponent(state.runId)}/abort`, { method: 'POST' }); } catch (e) { toast(e.message, true); }
  };
  $('#input').addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter' && !ev.shiftKey) { ev.preventDefault(); void send(); }
  });
  $('#btn-new-session').onclick = async () => {
    try { await api('/api/sessions/new', { method: 'POST' }); await loadStatus(); await loadSessions(); $('#activity').innerHTML = ''; state.messages = []; renderMessages(); toast('New session'); }
    catch (e) { toast(e.message, true); }
  };
  $('#btn-refresh-sessions').onclick = () => void loadSessions();
  $('#btn-doctor').onclick = () => void showDoctor();
  $('#btn-open-flow').onclick = () => window.open(`/flow/?token=${encodeURIComponent(token)}`, '_blank');
  $('#btn-save').onclick = () => void saveFile();
  for (const b of document.querySelectorAll('#detail-tabs .tab')) b.onclick = () => switchTab(b.dataset.tab);

  $('#provider').onchange = async (ev) => {
    try {
      const d = await api('/api/providers/active', { method: 'POST', body: JSON.stringify({ id: ev.target.value }) });
      await loadStatus();
      await loadModels(d.provider);
      toast(`Switched to ${d.provider}${d.model ? ` · ${d.model}` : ''}`);
    } catch (e) { toast(e.message, true); await loadStatus(); }
  };
  $('#model').onchange = async (ev) => {
    try { await api('/api/models/active', { method: 'POST', body: JSON.stringify({ model: ev.target.value }) }); await loadStatus(); toast(`Model: ${ev.target.value}`); }
    catch (e) { toast(e.message, true); }
  };
  $('#agent').onchange = async (ev) => {
    try { await api('/api/agents/active', { method: 'POST', body: JSON.stringify({ name: ev.target.value }) }); await loadStatus(); toast(`Agent: ${ev.target.value}`); }
    catch (e) { toast(e.message, true); }
  };
  $('#mode').onchange = async (ev) => {
    try { await api('/api/permissions/mode', { method: 'POST', body: JSON.stringify({ mode: ev.target.value }) }); await loadStatus(); toast(`Permissions: ${ev.target.value}`); }
    catch (e) { toast(e.message, true); }
  };
}

void init();
