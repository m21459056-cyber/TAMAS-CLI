/* TAMAS Flow — visual workflow editor for the shared TAMAS core. */
const qs = new URLSearchParams(location.search);
const token = qs.get('token') || sessionStorage.getItem('tamas-token') || '';
if (token) sessionStorage.setItem('tamas-token', token);

const $ = (s) => document.querySelector(s);
const el = (tag, cls, text) => { const n = document.createElement(tag); if (cls) n.className = cls; if (text !== undefined) n.textContent = text; return n; };
const escapeHtml = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const uid = (p) => `${p}_${Math.random().toString(36).slice(2, 8)}`;

const state = {
  token, meta: null, workflows: [], wf: null, issues: [], selected: null, selectedEdge: null,
  pending: null, es: null, runId: null, nodeStatus: {}, run: null, pane: 'logs',
};

async function api(path, opts = {}) {
  const res = await fetch(path, { ...opts, headers: { 'content-type': 'application/json', 'x-tamas-token': token, ...(opts.headers || {}) } });
  const type = res.headers.get('content-type') || '';
  const data = type.includes('json') ? await res.json() : await res.text();
  if (!res.ok) throw new Error((data && data.error) || `${res.status} ${res.statusText}`);
  return data;
}
function toast(message, isError = false) {
  const t = el('div', `toast${isError ? ' err' : ''}`, message);
  $('#toast-root').appendChild(t);
  setTimeout(() => t.remove(), isError ? 6500 : 3200);
}
function setStatus(text, kind = '') {
  $('#flow-status').className = `pill ${kind}`;
  $('#flow-status-text').textContent = text;
}

/* ---------------------------------------------------------------- boot */

async function init() {
  if (!token) {
    document.body.innerHTML = '<div style="padding:40px;font-family:sans-serif"><h2>TAMAS token missing</h2><p>Open the URL printed by <code>tamas flow</code>.</p></div>';
    return;
  }
  wire();
  try {
    state.meta = await api('/api/flow/meta');
    renderPalette();
    await loadWorkflows();
  } catch (e) {
    setStatus('offline', 'err');
    toast(`Cannot reach the TAMAS server: ${e.message}`, true);
  }
}

function renderPalette() {
  const box = $('#palette');
  box.innerHTML = '';
  for (const t of state.meta.nodeTypes) {
    const item = el('div', 'palette-item');
    item.draggable = true;
    item.dataset.type = t.type;
    item.innerHTML = `<span class="ic">${escapeHtml(t.icon)}</span><span>${escapeHtml(t.label)}</span>`;
    item.title = t.description;
    item.addEventListener('dragstart', (e) => { e.dataTransfer.setData('text/plain', t.type); e.dataTransfer.effectAllowed = 'copy'; });
    item.addEventListener('click', () => addNode(t.type, 320, 220));
    box.appendChild(item);
  }
}

async function loadWorkflows(selectId) {
  const d = await api('/api/workflows');
  state.workflows = d.workflows;
  if (!state.workflows.length) {
    const created = await api('/api/workflows', { method: 'POST', body: JSON.stringify({ name: 'My first flow' }) });
    state.workflows = [{ id: created.workflow.id, name: created.workflow.name, description: '', nodeCount: created.workflow.nodes.length, triggers: created.workflow.triggers }];
    selectId = created.workflow.id;
  }
  const sel = $('#wf-select');
  sel.innerHTML = '';
  for (const w of state.workflows) {
    const o = el('option', null, w.name);
    o.value = w.id;
    sel.appendChild(o);
  }
  const id = selectId || state.wf?.id || state.workflows[0].id;
  sel.value = id;
  await loadWorkflow(id);
}

async function loadWorkflow(id) {
  const d = await api(`/api/workflows/${encodeURIComponent(id)}`);
  state.wf = d.workflow;
  state.issues = d.issues || [];
  state.selected = null;
  state.nodeStatus = {};
  state.run = null;
  $('#wf-name').value = state.wf.name;
  renderAll();
}

function renderAll() {
  if (!state.wf) return;
  renderCanvas();
  renderInspector();
  renderSummary();
}

function renderSummary() {
  const w = state.wf;
  const box = $('#wf-summary');
  box.innerHTML = '';
  const add = (k, v) => { const r = el('div', 'kv'); r.style.display = 'flex'; r.style.justifyContent = 'space-between'; r.append(el('span', 'faint', k), el('span', null, v)); box.appendChild(r); };
  add('Nodes', String(w.nodes.length));
  add('Edges', String(w.edges.length));
  add('Concurrency', String(w.settings.concurrency));
  const schedule = (w.triggers || []).find((t) => t.type === 'schedule' && t.enabled);
  add('Schedule', schedule?.cron || 'manual');
  const webhook = (w.triggers || []).find((t) => t.type === 'webhook' && t.enabled);
  add('Webhook', webhook?.token ? `…${webhook.token.slice(-6)}` : 'off');
  const errors = state.issues.filter((i) => i.level === 'error');
  if (errors.length) box.appendChild(el('div', 'notice error', `${errors.length} validation error(s): ${errors[0].message}`));
  else if (state.issues.length) box.appendChild(el('div', 'notice warn', `${state.issues.length} warning(s)`));
}

/* ---------------------------------------------------------------- canvas */

function nodeInfo(type) { return state.meta.nodeTypes.find((t) => t.type === type) || { ports: ['out'], icon: '•', label: type }; }

function renderCanvas() {
  const w = state.wf;
  const inner = $('#canvas-inner');
  const maxX = w.nodes.reduce((m, n) => Math.max(m, n.position.x), 0);
  const maxY = w.nodes.reduce((m, n) => Math.max(m, n.position.y), 0);
  inner.style.width = `${Math.max(1600, maxX + 340)}px`;
  inner.style.height = `${Math.max(1000, maxY + 260)}px`;
  const nodesBox = $('#nodes');
  nodesBox.innerHTML = '';
  for (const node of w.nodes) nodesBox.appendChild(makeNode(node));
  renderEdges();
}

function makeNode(node) {
  const info = nodeInfo(node.type);
  const div = el('div', `node status-${state.nodeStatus[node.id] || 'idle'}${state.selected === node.id ? ' selected' : ''}`);
  div.style.left = `${node.position.x}px`;
  div.style.top = `${node.position.y}px`;
  div.dataset.id = node.id;
  const status = state.nodeStatus[node.id];
  div.innerHTML = `
    <div class="node-head"><span class="ic">${escapeHtml(info.icon)}</span><span class="nm">${escapeHtml(node.name || info.label)}</span></div>
    <div class="node-body">${escapeHtml(previewOf(node))}</div>
    ${status ? `<span class="badge-status">${escapeHtml(status)}</span>` : ''}
    ${node.type !== 'start' ? '<span class="dot in" data-in="1"></span>' : ''}
  `;
  info.ports.forEach((port, i) => {
    const dot = el('span', `dot out`);
    dot.style.top = `${26 + i * 18}px`;
    dot.dataset.port = port;
    dot.title = `Connect ${port}`;
    if (info.ports.length > 1) {
      const label = el('span', 'port-label', port);
      dot.appendChild(label);
    }
    dot.onclick = (ev) => { ev.stopPropagation(); state.pending = { from: node.id, port }; div.classList.add('selected'); };
    div.appendChild(dot);
  });
  div.onclick = (ev) => {
    if (ev.target.classList.contains('dot')) return;
    if (state.pending) { connect(state.pending, node.id); return; }
    state.selected = node.id;
    state.selectedEdge = null;
    renderAll();
  };
  div.querySelector('.node-head').addEventListener('mousedown', (ev) => dragNode(ev, node));
  return div;
}

function previewOf(node) {
  const c = node.config || {};
  switch (node.type) {
    case 'agent': return `${c.agent || 'general'}: ${(c.prompt || '(no prompt)').slice(0, 60)}`;
    case 'tool': return `${c.tool || '(no tool)'}`;
    case 'mcp': return `${c.server || '?'}:${c.tool || '(tool)'}`;
    case 'http': return `${c.method || 'GET'} ${c.url || '(url)'}`;
    case 'script': return (c.command || '(command)').slice(0, 60);
    case 'condition': return String(c.expression || '(expression)').slice(0, 60);
    case 'transform': return `${Object.keys(c.set || c.values || {}).length} value(s)`;
    case 'loop': return `for each ${String(c.items || '[]').slice(0, 40)}`;
    case 'subflow': return c.workflowId || '(choose workflow)';
    case 'delay': return `${c.ms ?? 1000} ms`;
    case 'merge': return `strategy: ${c.strategy || 'array'}`;
    default: return node.type === 'start' ? 'workflow entry' : 'output';
  }
}

function dragNode(ev, node) {
  ev.preventDefault();
  ev.stopPropagation();
  state.selected = node.id;
  const startX = ev.clientX;
  const startY = ev.clientY;
  const orig = { ...node.position };
  const nodeEl = document.querySelector(`.node[data-id="${node.id}"]`);
  const move = (e) => {
    node.position.x = Math.max(0, orig.x + (e.clientX - startX));
    node.position.y = Math.max(0, orig.y + (e.clientY - startY));
    if (nodeEl) { nodeEl.style.left = `${node.position.x}px`; nodeEl.style.top = `${node.position.y}px`; }
    renderEdges();
  };
  const up = () => {
    document.removeEventListener('mousemove', move);
    document.removeEventListener('mouseup', up);
    renderAll();
  };
  document.addEventListener('mousemove', move);
  document.addEventListener('mouseup', up);
}

function connect(pending, targetId) {
  const w = state.wf;
  if (targetId === pending.from) { state.pending = null; return; }
  const dup = w.edges.some((e) => e.from === pending.from && e.to === targetId && e.fromPort === pending.port);
  if (!dup) w.edges.push({ id: uid('e'), from: pending.from, to: targetId, fromPort: pending.port, toPort: 'in' });
  state.pending = null;
  renderAll();
}

function portPos(node, port, side) {
  const info = nodeInfo(node.type);
  const idx = side === 'out' ? Math.max(0, info.ports.indexOf(port)) : 0;
  const x = node.position.x + (side === 'out' ? 190 : 0);
  const y = node.position.y + 26 + (side === 'out' ? idx * 18 : 0) + 5;
  return { x, y };
}

function renderEdges() {
  const svg = $('#edges');
  if (!svg || !state.wf) return;
  const w = state.wf;
  svg.innerHTML = '';
  svg.setAttribute('viewBox', `0 0 ${svg.clientWidth || 1600} ${svg.clientHeight || 1000}`);
  for (const edge of w.edges) {
    const from = w.nodes.find((n) => n.id === edge.from);
    const to = w.nodes.find((n) => n.id === edge.to);
    if (!from || !to) continue;
    const a = portPos(from, edge.fromPort, 'out');
    const b = portPos(to, 'in', 'in');
    const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    const d = `M ${a.x} ${a.y} C ${a.x + 70} ${a.y}, ${b.x - 70} ${b.y}, ${b.x} ${b.y}`;
    path.setAttribute('d', d);
    path.setAttribute('class', edge.fromPort === 'true' ? 'true' : edge.fromPort === 'false' ? 'false' : '');
    path.dataset.id = edge.id;
    path.addEventListener('click', (ev) => {
      ev.stopPropagation();
      if (confirm('Remove this connection?')) {
        state.wf.edges = state.wf.edges.filter((e) => e.id !== edge.id);
        renderAll();
      }
    });
    svg.appendChild(path);
  }
}

function addNode(type, x, y) {
  if (!state.wf) return;
  const info = nodeInfo(type);
  const node = {
    id: uid('n'), type, name: info.label, position: { x, y },
    config: defaultConfig(type), retry: { attempts: 0, delayMs: 500 }, onError: 'stop',
  };
  state.wf.nodes.push(node);
  state.selected = node.id;
  renderAll();
}

function defaultConfig(type) {
  switch (type) {
    case 'agent': return { agent: state.meta.agents[0]?.name || 'general', prompt: '' };
    case 'tool': return { tool: state.meta.tools[0]?.name || '', args: {} };
    case 'mcp': return { server: state.meta.mcp?.[0]?.name || '', tool: '', args: {} };
    case 'http': return { url: '', method: 'GET' };
    case 'script': return { command: '', timeoutSeconds: 120 };
    case 'condition': return { expression: '{{ $json.value }}' };
    case 'transform': return { set: {} };
    case 'loop': return { items: '{{ $json.items }}', workflowId: '' };
    case 'subflow': return { workflowId: state.workflows.find((w) => w.id !== state.wf?.id)?.id || '' };
    case 'delay': return { ms: 1000 };
    case 'merge': return { strategy: 'array' };
    default: return {};
  }
}

/* ---------------------------------------------------------------- inspector */

function field(labelText, input) {
  const label = el('label', 'field');
  label.appendChild(el('span', null, labelText));
  label.appendChild(input);
  return label;
}
function textInput(value, onInput, placeholder = '') {
  const i = el('input', 'input');
  i.value = value ?? '';
  i.placeholder = placeholder;
  i.oninput = () => onInput(i.value);
  return i;
}
function area(value, onInput, rows = 4, placeholder = '') {
  const t = el('textarea', 'input');
  t.rows = rows;
  t.value = value ?? '';
  t.placeholder = placeholder;
  t.oninput = () => onInput(t.value);
  return t;
}
function numberInput(value, onInput) {
  const i = el('input', 'input');
  i.type = 'number';
  i.value = value ?? '';
  i.oninput = () => onInput(i.value === '' ? undefined : Number(i.value));
  return i;
}
function selectInput(options, value, onInput) {
  const s = el('select', 'input');
  for (const o of options) {
    const opt = el('option', null, o.label);
    opt.value = o.value;
    s.appendChild(opt);
  }
  s.value = value ?? '';
  s.onchange = () => onInput(s.value);
  return s;
}
function jsonInput(value, onInput, rows = 5) {
  const t = area(JSON.stringify(value ?? {}, null, 2), (v) => {
    try { onInput(JSON.parse(v || '{}')); t.style.borderColor = ''; }
    catch { t.style.borderColor = 'var(--red)'; }
  }, rows, '{}');
  return t;
}

function renderInspector() {
  const box = $('#inspector');
  box.innerHTML = '';
  if (!state.wf) return;
  const node = state.wf.nodes.find((n) => n.id === state.selected);
  if (!node) return renderWorkflowSettings(box);
  const info = nodeInfo(node.type);
  const head = el('div', 'row');
  head.innerHTML = `<span class="badge">${escapeHtml(info.icon)} ${escapeHtml(info.label)}</span>`;
  box.appendChild(head);

  box.appendChild(field('Node name', textInput(node.name, (v) => { node.name = v; renderSummary(); })));
  const cfg = node.config || (node.config = {});
  switch (node.type) {
    case 'agent':
      box.appendChild(field('Agent', selectInput(state.meta.agents.map((a) => ({ value: a.name, label: a.label })), cfg.agent, (v) => { cfg.agent = v; renderCanvas(); })));
      box.appendChild(field('Prompt (supports {{ $json }}, {{ $vars }}, {{ $nodes }})', area(cfg.prompt, (v) => { cfg.prompt = v; renderCanvas(); }, 6, 'Summarise {{ $json.text }}')));
      break;
    case 'tool':
      box.appendChild(field('Tool', selectInput(state.meta.tools.map((t) => ({ value: t.name, label: `${t.name} (${t.kind})` })), cfg.tool, (v) => { cfg.tool = v; renderCanvas(); })));
      box.appendChild(field('Arguments (JSON, templates allowed)', jsonInput(cfg.args, (v) => { cfg.args = v; })));
      break;
    case 'mcp': {
      const servers = state.meta.mcp || [];
      box.appendChild(field('MCP server', selectInput(servers.map((s) => ({ value: s.name, label: `${s.name} (${s.state})` })), cfg.server, (v) => { cfg.server = v; cfg.tool = ''; renderAll(); })));
      const prefix = `mcp__${cfg.server ?? ''}__`;
      const tools = (state.meta.tools || []).filter((t) => t.name.startsWith(prefix));
      if (tools.length) {
        box.appendChild(field('Tool', selectInput(tools.map((t) => ({ value: t.name.slice(prefix.length), label: t.name.slice(prefix.length) })), cfg.tool, (v) => { cfg.tool = v; renderCanvas(); })));
      } else {
        box.appendChild(field('Tool', textInput(cfg.tool, (v) => { cfg.tool = v; renderCanvas(); }, 'not connected — check /api/mcp')));
        box.appendChild(el('div', 'hint', servers.length ? 'No tools reported for this server.' : 'No MCP servers connected. Add one in the TAMAS config and restart the server.'));
      }
      box.appendChild(field('Arguments (JSON, templates allowed)', jsonInput(cfg.args, (v) => { cfg.args = v; })));
      break;
    }
    case 'http':
      box.appendChild(field('URL', textInput(cfg.url, (v) => { cfg.url = v; renderCanvas(); }, 'https://api.example.com/…')));
      box.appendChild(field('Method', selectInput(['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].map((m) => ({ value: m, label: m })), cfg.method || 'GET', (v) => { cfg.method = v; renderCanvas(); })));
      box.appendChild(field('Headers (JSON)', jsonInput(cfg.headers, (v) => { cfg.headers = v; }, 3)));
      box.appendChild(field('Body (JSON or text)', area(typeof cfg.body === 'string' ? cfg.body : JSON.stringify(cfg.body ?? null, null, 2), (v) => { try { cfg.body = JSON.parse(v); } catch { cfg.body = v; } }, 4)));
      break;
    case 'script':
      box.appendChild(field('Command', area(cfg.command, (v) => { cfg.command = v; renderCanvas(); }, 4, 'npm test')));
      box.appendChild(field('Timeout (seconds)', numberInput(cfg.timeoutSeconds ?? 120, (v) => { cfg.timeoutSeconds = v; })));
      break;
    case 'condition':
      box.appendChild(field('Expression (true → "true" port)', area(cfg.expression, (v) => { cfg.expression = v; renderCanvas(); }, 3, '{{ $json.count > 0 }}')));
      break;
    case 'transform':
      box.appendChild(field('Values (JSON; expressions become data)', jsonInput(cfg.set || cfg.values, (v) => { cfg.set = v; renderCanvas(); })));
      break;
    case 'merge':
      box.appendChild(field('Strategy', selectInput([{ value: 'array', label: 'array of inputs' }, { value: 'object', label: 'object keyed input0..n' }], cfg.strategy || 'array', (v) => { cfg.strategy = v; renderCanvas(); })));
      break;
    case 'subflow':
      box.appendChild(field('Workflow', selectInput([{ value: '', label: '(choose)' }, ...state.workflows.filter((w) => w.id !== state.wf.id).map((w) => ({ value: w.id, label: w.name }))], cfg.workflowId, (v) => { cfg.workflowId = v; renderCanvas(); })));
      box.appendChild(field('Input (JSON, templates allowed)', jsonInput(cfg.input, (v) => { cfg.input = v; }, 4)));
      break;
    case 'loop':
      box.appendChild(field('Items expression', textInput(cfg.items, (v) => { cfg.items = v; renderCanvas(); }, '{{ $json.items }}')));
      box.appendChild(field('Sub-workflow to run per item', selectInput([{ value: '', label: '(none: just return items)' }, ...state.workflows.filter((w) => w.id !== state.wf.id).map((w) => ({ value: w.id, label: w.name }))], cfg.workflowId, (v) => { cfg.workflowId = v; })));
      box.appendChild(field('Parallel items (1-5)', numberInput(cfg.concurrency ?? 1, (v) => { cfg.concurrency = v; })));
      break;
    case 'delay':
      box.appendChild(field('Wait (milliseconds)', numberInput(cfg.ms ?? 1000, (v) => { cfg.ms = v; renderCanvas(); })));
      break;
    default:
      box.appendChild(el('div', 'dim', 'This node has no configuration.'));
  }

  box.appendChild(el('h4', null, 'Reliability'));
  node.retry ||= { attempts: 0, delayMs: 500 };
  box.appendChild(field('Retries', numberInput(node.retry.attempts, (v) => { node.retry.attempts = Number(v) || 0; })));
  box.appendChild(field('Retry delay (ms)', numberInput(node.retry.delayMs, (v) => { node.retry.delayMs = Number(v) || 0; })));
  box.appendChild(field('On error', selectInput([{ value: 'stop', label: 'stop the run' }, { value: 'continue', label: 'continue (error port)' }], node.onError || 'stop', (v) => { node.onError = v; })));
  box.appendChild(field('Node timeout (seconds)', numberInput(node.timeoutSeconds, (v) => { node.timeoutSeconds = v; })));

  const btns = el('div', 'row-btns');
  const del = el('button', 'btn danger sm', 'Delete node');
  del.onclick = () => {
    state.wf.nodes = state.wf.nodes.filter((n) => n.id !== node.id);
    state.wf.edges = state.wf.edges.filter((e) => e.from !== node.id && e.to !== node.id);
    state.selected = null;
    renderAll();
  };
  const dup = el('button', 'btn sm', 'Duplicate');
  dup.onclick = () => {
    const copy = JSON.parse(JSON.stringify(node));
    copy.id = uid('n');
    copy.position = { x: node.position.x + 40, y: node.position.y + 40 };
    state.wf.nodes.push(copy);
    state.selected = copy.id;
    renderAll();
  };
  btns.append(dup, del);
  box.appendChild(btns);
}

function renderWorkflowSettings(box) {
  const w = state.wf;
  box.appendChild(el('div', 'dim', 'No node selected — workflow settings.'));
  box.appendChild(field('Description', area(w.description, (v) => { w.description = v; }, 2)));
  box.appendChild(field('Parallel branches (1-8)', numberInput(w.settings.concurrency, (v) => { w.settings.concurrency = Number(v) || 3; })));
  box.appendChild(field('Permission mode for this workflow', selectInput([{ value: '', label: 'inherit from config' }, { value: 'ask', label: 'ask' }, { value: 'restricted', label: 'restricted' }, { value: 'trusted', label: 'trusted' }], w.settings.permissionMode || '', (v) => { w.settings.permissionMode = v || undefined; })));
  box.appendChild(field('Variables (JSON)', jsonInput(w.variables, (v) => { w.variables = v; })));

  box.appendChild(el('h4', null, 'Triggers'));
  const manual = (w.triggers || []).find((t) => t.type === 'manual');
  const manualCb = el('input');
  manualCb.type = 'checkbox';
  manualCb.checked = !!manual;
  const manualRow = el('label', 'row');
  manualRow.append(manualCb, el('span', 'dim', 'Manual (Run button / API)'));
  manualCb.onchange = () => {
    w.triggers = (w.triggers || []).filter((t) => t.type !== 'manual');
    if (manualCb.checked) w.triggers.push({ type: 'manual', enabled: true });
    renderSummary();
  };
  box.appendChild(manualRow);

  const sched = (w.triggers || []).find((t) => t.type === 'schedule');
  const schedCb = el('input');
  schedCb.type = 'checkbox';
  schedCb.checked = !!sched?.enabled;
  const schedRow = el('label', 'row');
  schedRow.append(schedCb, el('span', 'dim', 'Schedule'));
  schedCb.onchange = () => {
    w.triggers = (w.triggers || []).filter((t) => t.type !== 'schedule');
    if (schedCb.checked) w.triggers.push({ type: 'schedule', enabled: true, cron: sched?.cron || '0 9 * * 1-5' });
    renderAll();
  };
  box.appendChild(schedRow);
  if (schedCb.checked) {
    const s = (w.triggers || []).find((t) => t.type === 'schedule');
    box.appendChild(field('Cron (minute hour day month weekday)', textInput(s.cron, (v) => { s.cron = v; renderSummary(); }, '0 9 * * 1-5')));
  }

  const hook = (w.triggers || []).find((t) => t.type === 'webhook');
  const hookCb = el('input');
  hookCb.type = 'checkbox';
  hookCb.checked = !!hook?.enabled;
  const hookRow = el('label', 'row');
  hookRow.append(hookCb, el('span', 'dim', 'Webhook'));
  hookCb.onchange = () => {
    w.triggers = (w.triggers || []).filter((t) => t.type !== 'webhook');
    if (hookCb.checked) w.triggers.push({ type: 'webhook', enabled: true, token: hook?.token || uid('wh') });
    renderAll();
  };
  box.appendChild(hookRow);
  if (hookCb.checked) {
    const h = (w.triggers || []).find((t) => t.type === 'webhook');
    const row = el('div', 'row');
    const code = el('code', 'mono', `/hooks/${w.id}/${h.token}`);
    code.style.fontSize = '11px';
    const regen = el('button', 'btn sm', 'New token');
    regen.onclick = () => { h.token = uid('wh'); renderAll(); };
    row.append(code, regen);
    box.appendChild(row);
  }

  box.appendChild(el('h4', null, 'Validation'));
  if (!state.issues.length) box.appendChild(el('div', 'dim', 'No issues from the last save.'));
  for (const i of state.issues) box.appendChild(el('div', `notice ${i.level === 'error' ? 'error' : 'warn'}`, `${i.level}: ${i.message}`));

  const save = el('button', 'btn primary mt', 'Save workflow');
  save.onclick = () => void save();
  box.appendChild(save);
}

/* ---------------------------------------------------------------- actions */

async function save(showToast = true) {
  if (!state.wf) return false;
  state.wf.name = $('#wf-name').value.trim() || 'Untitled workflow';
  try {
    const res = await api(`/api/workflows/${encodeURIComponent(state.wf.id)}`, { method: 'PUT', body: JSON.stringify({ workflow: state.wf }) });
    state.wf = res.workflow;
    state.issues = res.issues || [];
    renderSummary();
    await loadWorkflows(state.wf.id).catch(() => undefined);
    if (showToast) toast(`Saved ${state.wf.name}`);
    return true;
  } catch (e) {
    toast(e.message, true);
    return false;
  }
}

async function runFlow() {
  const ok = await save(false);
  if (!ok) return;
  const backdrop = el('div', 'modal-backdrop');
  const modal = el('div', 'modal');
  modal.innerHTML = '<div class="modal-head">Run workflow</div>';
  const body = el('div', 'modal-body');
  body.appendChild(el('div', 'dim', 'Optional JSON input available to the trigger as $input / $json.'));
  const input = area('{}', () => undefined, 6);
  input.style.marginTop = '8px';
  body.appendChild(input);
  modal.appendChild(body);
  const foot = el('div', 'modal-foot');
  const cancel = el('button', 'btn', 'Cancel');
  cancel.onclick = () => backdrop.remove();
  const run = el('button', 'btn primary', '▶ Run');
  run.onclick = async () => {
    let parsed = {};
    try { parsed = input.value.trim() ? JSON.parse(input.value) : {}; } catch { toast('Input is not valid JSON', true); return; }
    backdrop.remove();
    try {
      const d = await api(`/api/workflows/${encodeURIComponent(state.wf.id)}/run`, { method: 'POST', body: JSON.stringify({ input: parsed }) });
      startRun(d.runId);
    } catch (e) { toast(e.message, true); }
  };
  foot.append(cancel, run);
  modal.appendChild(foot);
  backdrop.appendChild(modal);
  $('#modal-root').appendChild(backdrop);
}

function startRun(runId) {
  state.runId = runId;
  state.nodeStatus = {};
  state.run = null;
  $('#logs').innerHTML = '';
  $('#output').textContent = '';
  $('#run-id').textContent = runId;
  setStatus('running', 'warn');
  renderCanvas();
  state.es?.close();
  const es = new EventSource(`/api/runs/${encodeURIComponent(runId)}/events?token=${encodeURIComponent(token)}`);
  state.es = es;
  es.onmessage = (m) => { try { onRunEvent(JSON.parse(m.data)); } catch { /* ignore */ } };
  es.onerror = () => { if (es.readyState === EventSource.CLOSED) finishRun(); };
}

function logRow(kind, nodeId, message) {
  const row = el('div', `log-row ${kind}`);
  row.append(el('span', 't', new Date().toLocaleTimeString()), el('span', 'n', nodeId || 'run'), el('span', 'm', message));
  const box = $('#logs');
  box.appendChild(row);
  box.scrollTop = box.scrollHeight;
}

function onRunEvent(e) {
  switch (e.type) {
    case 'run_start':
      state.run = e.run;
      logRow('ok', '', `run started (${e.run.trigger})`);
      break;
    case 'node_start':
      state.nodeStatus[e.nodeId] = 'running';
      logRow('', e.nodeId, `started ${e.nodeType}`);
      renderCanvas();
      break;
    case 'node_end':
      state.nodeStatus[e.nodeId] = e.status;
      logRow(e.status === 'error' ? 'error' : 'ok', e.nodeId, `${e.status}${e.error ? `: ${e.error}` : ''}`);
      renderCanvas();
      break;
    case 'log':
      logRow(e.level === 'error' ? 'error' : e.level === 'warn' ? 'warn' : '', e.nodeId || '', e.message);
      break;
    case 'text':
      logRow('', '', e.delta.replace(/\n/g, ' ').slice(0, 200));
      break;
    case 'tool_start':
      logRow('', '', `tool ${e.name} ${e.label || ''}`);
      break;
    case 'tool_end':
      logRow(e.ok ? 'ok' : 'error', '', `tool ${e.name}: ${e.summary || ''}`);
      break;
    case 'result':
      $('#output').textContent = JSON.stringify({ ok: e.ok, status: e.status, output: e.output, run: e.workflowRun }, null, 2);
      setStatus(e.ok ? 'success' : (e.status || 'error'), e.ok ? 'ok' : 'err');
      break;
    case 'approval':
      showApproval(e);
      break;
    case 'approval_resolved':
      logRow(e.choice === 'no' ? 'error' : 'ok', '', `approval ${e.id}: ${e.choice}`);
      break;
    case 'error':
      logRow('error', '', e.message);
      break;
    case 'end':
      finishRun();
      break;
    default:
      break;
  }
}

/** A blocked flow run asks for permission exactly like a chat run does. */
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
  feedback.placeholder = 'Optional reason (a denial is explained to the run)';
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
}

function finishRun() {
  state.es?.close();
  state.es = null;
  if (state.runId) void loadHistory(state.runId);
  state.runId = null;
}

async function loadHistory(selectRunId) {
  if (!state.wf) return;
  try {
    const d = await api(`/api/workflows/${encodeURIComponent(state.wf.id)}/runs`);
    const box = $('#history');
    box.innerHTML = '';
    if (!d.runs.length) box.appendChild(el('div', 'empty', 'No runs yet.'));
    for (const r of d.runs) {
      const row = el('div', 'hist-row');
      row.innerHTML = `<span class="st ${r.status}">${r.status}</span><span>${new Date(r.startedAt).toLocaleString()}</span><span class="dim">${r.trigger}</span><span class="spacer"></span><span class="dim">${r.id}</span>`;
      if (r.id === selectRunId) row.style.background = 'var(--accent-soft)';
      row.onclick = () => void loadRunDetail(r.id);
      box.appendChild(row);
    }
  } catch (e) { toast(e.message, true); }
}

async function loadRunDetail(runId) {
  try {
    const d = await api(`/api/flow/runs/${encodeURIComponent(runId)}`);
    const r = d.run;
    $('#logs').innerHTML = '';
    for (const l of r.logs || []) logRow(l.level === 'error' ? 'error' : l.level === 'warn' ? 'warn' : '', l.nodeId || '', l.message);
    $('#output').textContent = JSON.stringify(r, null, 2);
    state.nodeStatus = Object.fromEntries(Object.entries(r.nodes).map(([id, n]) => [id, n.status]));
    renderCanvas();
    switchPane('output');
    toast(`Loaded run ${runId}`);
  } catch (e) { toast(e.message, true); }
}

function switchPane(name) {
  state.pane = name;
  for (const b of document.querySelectorAll('.runbar .tab')) b.classList.toggle('active', b.dataset.pane === name);
  for (const p of ['logs', 'history', 'output']) $(`#${p}`).classList.toggle('hidden', p !== name);
  if (name === 'history') void loadHistory();
}

function wire() {
  $('#btn-new').onclick = async () => {
    try { const d = await api('/api/workflows', { method: 'POST', body: JSON.stringify({ name: $('#wf-name').value || 'New workflow' }) }); await loadWorkflows(d.workflow.id); toast('Workflow created'); }
    catch (e) { toast(e.message, true); }
  };
  $('#btn-save').onclick = () => void save();
  $('#btn-run').onclick = () => void runFlow();
  $('#btn-export').onclick = () => {
    if (!state.wf) return;
    const blob = new Blob([JSON.stringify(state.wf, null, 2)], { type: 'application/json' });
    const a = el('a');
    a.href = URL.createObjectURL(blob);
    a.download = `${state.wf.name.replace(/[^\w.-]+/g, '_')}.flow.json`;
    a.click();
    URL.revokeObjectURL(a.href);
  };
  $('#btn-import').onclick = () => $('#file-import').click();
  $('#file-import').onchange = async (ev) => {
    const file = ev.target.files?.[0];
    if (!file) return;
    try {
      const data = JSON.parse(await file.text());
      const d = await api('/api/flow/import', { method: 'POST', body: JSON.stringify({ workflow: data.workflow || data }) });
      await loadWorkflows(d.workflow.id);
      toast(`Imported ${d.workflow.name}`);
    } catch (e) { toast(e.message, true); }
    ev.target.value = '';
  };
  $('#wf-select').onchange = (ev) => void loadWorkflow(ev.target.value);
  $('#btn-fit').onclick = () => { $('#canvas').scrollTo({ left: 0, top: 0, behavior: 'smooth' }); };
  $('#btn-open-gui').onclick = () => window.open(`/gui/?token=${encodeURIComponent(token)}`, '_blank');
  for (const b of document.querySelectorAll('.runbar .tab')) b.onclick = () => switchPane(b.dataset.pane);

  const canvas = $('#canvas');
  canvas.addEventListener('dragover', (ev) => { ev.preventDefault(); ev.dataTransfer.dropEffect = 'copy'; });
  canvas.addEventListener('drop', (ev) => {
    ev.preventDefault();
    const type = ev.dataTransfer.getData('text/plain');
    if (!type) return;
    const rect = $('#canvas-inner').getBoundingClientRect();
    addNode(type, Math.max(0, ev.clientX - rect.left - 90), Math.max(0, ev.clientY - rect.top - 20));
  });
  canvas.addEventListener('click', (ev) => {
    if (ev.target === canvas || ev.target.id === 'canvas-inner' || ev.target.id === 'edges') {
      state.selected = null;
      state.pending = null;
      renderAll();
    }
  });
  document.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape') { state.pending = null; state.selected = null; renderAll(); }
    if (ev.key === 'Delete' && state.selected && document.activeElement?.tagName !== 'INPUT' && document.activeElement?.tagName !== 'TEXTAREA') {
      state.wf.nodes = state.wf.nodes.filter((n) => n.id !== state.selected);
      state.wf.edges = state.wf.edges.filter((e) => e.from !== state.selected && e.to !== state.selected);
      state.selected = null;
      renderAll();
    }
    if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === 's') { ev.preventDefault(); void save(); }
    if ((ev.ctrlKey || ev.metaKey) && ev.key === 'Enter') { ev.preventDefault(); void runFlow(); }
  });
  window.addEventListener('resize', () => renderEdges());
}

void init();
