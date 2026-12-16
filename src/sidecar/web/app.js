const renderGraph = (...args) => (globalThis.xSwarmDrawGraph ?? globalThis.drawGraph)?.(...args);
const bees = () => globalThis.xSwarmBees;

const $ = id => document.getElementById(id);
function el(tag, ...children) {
  const node = document.createElement(tag);
  node.append(...children.filter(c => c != null && c !== false));
  return node;
}
function svgNode(tag, attrs = {}) {
  const node = document.createElementNS
    ? document.createElementNS('http://www.w3.org/2000/svg', tag)
    : document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) if (v != null) node.setAttribute(k, String(v));
  return node;
}
const toggleClass = (node, cls, on) => node?.classList?.toggle?.(cls, on);
const addClass = (node, cls) => node?.classList?.add?.(cls);
const removeClass = (node, cls) => node?.classList?.remove?.(cls);
const setStyle = (node, prop, val) => { if (node?.style) node.style[prop] = val; };
const styled = (tag, cls, ...children) => Object.assign(el(tag, ...children), { className: cls });
const small = text => el('small', text);
const opt = (label, value, title = '') => {
  const o = new Option(label, value);
  o.value = value;
  o.textContent = label;
  if (title) o.title = title;
  return o;
};
const btn = (text, cls = '', type = 'button') => Object.assign(styled('button', cls, text), { type });
const makeSelect = (label, values, value, labels = {}, cls = 'field-select') => Object.assign(
  styled('select', cls, ...values.map(v => opt(labels[v] ?? (v || 'default'), v))),
  { value: value ?? '', ariaLabel: label },
);

const tabs = [...document.querySelectorAll('[role=tab]')];
const params = new URLSearchParams(window.__ANTIGRAVITY_SIDECAR_SEARCH__ || location.search);
const host = window.sidecar;

const DRIVERS = ['agy', 'claude', 'codex'];
const CUSTOM_MODEL = '__custom__';
const FALLBACK_CLI_EFFORTS = {
  agy: ['none', 'low', 'medium', 'high', 'xhigh', 'max'],
  claude: ['low', 'medium', 'high', 'xhigh', 'max'],
  codex: ['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'],
};
const STAGE_LABELS = {
  INIT: '待启动',
  DESIGN_BLIND: '盲思设计',
  PRE_AUDIT: '预审门禁',
  EXECUTION: '隔离施工',
  FINAL_AUDIT: '终审门禁',
  READY_TO_FINISH: '待收尾',
  COMPLETED: '已完成',
};

let state = null;
let board = null;
let diffsData = null;
let rawData = null;
let rawVersion = null;
let rawSlice = 'all';
let selected = 0;
let watch = null;
let messageRetry = null;
let rawRequest = null;
let focusMember = null;
let graphViewMode = 'hive';
let graphReplaySpeed = 1;
let overviewMemberFilter = null;
let seenEventIds = new Set();
let boardInitialized = false;
let transport = 'connecting';
let hasFirstSnapshot = false;
let bootError = null;
let dirtyOverview = false;
let dirtyMembers = false;
let dirtyBoardChips = false;

let messagesGen = 0;
let messagesLoading = false;
let messagesDirty = false;
let messagesForceFull = false;
let diffsGen = 0;
let diffsLoading = false;
let diffsDirty = false;
let diffsMaxBytes = 65536;

let defaultsLoaded = false;
let defaultsInFlight = false;
let defaultsRetryTimer = null;
let defaultsRetryAttempt = 0;
let defaultsRev = 0;
let defaultsEditorDirty = false;
let activeDefaultsForm = null;
let emptyRenderedKey = '';
let composerRenderedKey = '';
let catalog = null;
let catalogLoaded = false;
let catalogInFlight = false;
let catalogRetryTimer = null;
let catalogRetryAttempt = 0;
let catalogRefreshing = false;
const catalogListeners = new Set();

// UI interaction state preserved across live SSE updates
let gatesOpen = false;
const openThreads = new Set();
const expandedMembers = new Set();
let showAddMember = false;
let showDefaultsPanel = false;
let showComposer = false;
let showFilters = false;
let boardSearch = '';
let memberSearch = '';
const hiddenBoardAgents = new Set();
const expandedMsgKeys = new Set();
const diffDetailsOpen = new Map();
let toastTimer = null;

const builtinDefaults = {
  coordinator: { driver: 'agy', model: null, effort: null },
  worker_pool: [
    { driver: 'claude', model: null, effort: null },
    { driver: 'codex', model: null, effort: null },
  ],
  verifier: { driver: 'codex', model: null, effort: null },
};
const clone = value => JSON.parse(JSON.stringify(value));
let roleDefaults = clone(builtinDefaults);
let defaultsSource = 'builtin';

/* ------------------------------------------------------------------ */
/* Theme sync & layout measurements                                    */
/* ------------------------------------------------------------------ */
const html = document.documentElement;
const darkQuery = matchMedia('(prefers-color-scheme: dark)');
function syncTheme() {
  const forced = params.get('theme');
  if (forced === 'dark' || forced === 'light') {
    html.dataset.theme = forced;
    return;
  }
  const bg = getComputedStyle(document.body).backgroundColor;
  const scale = bg.startsWith('color(') ? 1 : 255;
  const channels = scale === 1 ? bg.slice(bg.indexOf(' ') + 1) : bg;
  const [r, g, b] = (channels.match(/[\d.]+/g) ?? []).map(n => Number(n) / scale);
  const hasHostBg = Boolean(getComputedStyle(html).getPropertyValue('--background').trim());
  const isDark = hasHostBg ? (0.2126 * r + 0.7152 * g + 0.0722 * b) < 0.5 : darkQuery.matches;
  html.dataset.theme = isDark ? 'dark' : 'light';
}
new MutationObserver(syncTheme).observe(html, { attributes: true, attributeFilter: ['style'] });
window.addEventListener('message', e => {
  if (e?.data?.type === 'theme-change') requestAnimationFrame(syncTheme);
});
darkQuery.onchange = syncTheme;
syncTheme();

const headerEl = document.querySelector('.header');
if (headerEl && typeof ResizeObserver !== 'undefined') {
  let lastHeaderH = -1;
  let headerRaf = 0;
  new ResizeObserver(() => {
    if (headerRaf) return;
    headerRaf = requestAnimationFrame(() => {
      headerRaf = 0;
      const h = headerEl.offsetHeight;
      if (h !== lastHeaderH) {
        lastHeaderH = h;
        html.style.setProperty('--header-height', h + 'px');
      }
    });
  }).observe(headerEl);
}

/* ------------------------------------------------------------------ */
/* Toast notification                                                  */
/* ------------------------------------------------------------------ */
function showToast(content, { persistent = false, action = null } = {}) {
  clearTimeout(toastTimer);
  const node = $('notice');
  if (!content) {
    node.replaceChildren();
    return;
  }
  const items = [typeof content === 'string' ? content : content];
  if (action) items.push(action);
  node.replaceChildren(...items);
  if (!persistent) {
    toastTimer = setTimeout(() => {
      if (node.textContent === (typeof content === 'string' ? content : node.textContent)) {
        node.replaceChildren();
      }
    }, 3600);
  }
}

/* ------------------------------------------------------------------ */
/* Formatting helpers                                                  */
/* ------------------------------------------------------------------ */
function shortTime(iso) {
  if (!iso) return '';
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return String(iso).slice(11, 19) || String(iso);
  const d = new Date(ms);
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  const ss = String(d.getSeconds()).padStart(2, '0');
  return `${hh}:${mm}:${ss}`;
}

function createShimmerText(text) {
  const wrap = styled(
    'span',
    'animate-shimmer-text',
    styled(
      'span',
      'shimmer-text-mask',
      styled('span', 'shimmer-text-track', styled('span', 'shimmer-text-content', text)),
    ),
  );
  if (wrap.style?.setProperty) wrap.style.setProperty('--shimmer-delay', `-${Date.now() % 1925}ms`);
  return wrap;
}

function renderInline(text, memberIds) {
  const str = String(text ?? '');
  if (!str) return [];
  const memberSet = new Set(memberIds ?? []);
  const out = [];
  // Safe single-pass tokenizer: `code`, **bold**, *italic*, @mention, #seq
  const re = /`([^`\n]+)`|\*\*([^*\n]+)\*\*|\*([^*\n]+)\*|(@[a-zA-Z0-9_-]+)|(#[1-9]\d*\b)/g;
  let last = 0;
  for (const m of str.matchAll(re)) {
    const idx = m.index ?? 0;
    if (idx > last) out.push(str.slice(last, idx));
    if (m[1] != null) {
      out.push(el('code', m[1]));
    } else if (m[2] != null) {
      out.push(el('strong', ...renderInline(m[2], memberIds)));
    } else if (m[3] != null) {
      out.push(el('em', ...renderInline(m[3], memberIds)));
    } else if (m[4] != null) {
      const tok = m[4];
      out.push(memberSet.has(tok.slice(1)) || tok === '@all' ? styled('span', 'mention', tok) : tok);
    } else if (m[5] != null) {
      const refNum = m[5].slice(1);
      const refBtn = btn(m[5], 'seq-ref');
      refBtn.title = `定位到消息 #${refNum}`;
      refBtn.onclick = ev => {
        ev.stopPropagation?.();
        jumpToEvent(Number(refNum));
      };
      out.push(refBtn);
    }
    last = idx + m[0].length;
  }
  if (last < str.length) out.push(str.slice(last));
  return out;
}

function renderMarkdown(text, memberIds) {
  const lines = String(text ?? '').replace(/\r\n?/g, '\n').split('\n');
  const blocks = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) {
      i++;
      continue;
    }
    // Fenced code block
    if (/^\s*```/.test(line)) {
      i++;
      const codeLines = [];
      while (i < lines.length && !/^\s*```/.test(lines[i])) {
        codeLines.push(lines[i]);
        i++;
      }
      if (i < lines.length) i++;
      blocks.push(el('pre', el('code', codeLines.join('\n'))));
      continue;
    }
    // Heading (# .. ####)
    const heading = /^\s*#{1,4}\s+(.+)$/.exec(line);
    if (heading) {
      blocks.push(el('h4', ...renderInline(heading[1].trim(), memberIds)));
      i++;
      continue;
    }
    // Blockquote
    if (/^\s*>\s?/.test(line)) {
      const quoteLines = [];
      while (i < lines.length && /^\s*>\s?/.test(lines[i])) {
        quoteLines.push(lines[i].replace(/^\s*>\s?/, ''));
        i++;
      }
      blocks.push(el('blockquote', ...renderInline(quoteLines.join('\n'), memberIds)));
      continue;
    }
    // Unordered list
    if (/^\s*[-*•]\s+/.test(line)) {
      const ul = el('ul');
      while (i < lines.length && /^\s*[-*•]\s+/.test(lines[i])) {
        ul.append(el('li', ...renderInline(lines[i].replace(/^\s*[-*•]\s+/, ''), memberIds)));
        i++;
      }
      blocks.push(ul);
      continue;
    }
    // Ordered list
    if (/^\s*\d+\.\s+/.test(line)) {
      const ol = el('ol');
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
        ol.append(el('li', ...renderInline(lines[i].replace(/^\s*\d+\.\s+/, ''), memberIds)));
        i++;
      }
      blocks.push(ol);
      continue;
    }
    // Paragraph (join consecutive plain lines)
    const para = [];
    while (
      i < lines.length &&
      lines[i].trim() &&
      !/^\s*(?:```|#{1,4}\s+|>\s?|[-*•]\s+|\d+\.\s+)/.test(lines[i])
    ) {
      para.push(lines[i]);
      i++;
    }
    blocks.push(el('p', ...renderInline(para.join('\n'), memberIds)));
  }
  return blocks.length ? blocks : [el('p', ...renderInline(text, memberIds))];
}

/* ------------------------------------------------------------------ */
/* Transport: API, SSE & polling fallback                              */
/* ------------------------------------------------------------------ */
function readSidecarToken() {
  const fromParams = params.get('token')?.trim();
  if (fromParams) return fromParams;
  try {
    const fromLocation = new URLSearchParams(location?.search || '').get('token')?.trim();
    if (fromLocation) return fromLocation;
  } catch { /* ignore */ }
  return null;
}

async function request(path, options) {
  const headers = { 'Content-Type': 'application/json', ...(options?.headers ?? {}) };
  const token = readSidecarToken();
  if (token && !headers['X-Sidecar-Token']) headers['X-Sidecar-Token'] = token;
  const response = await (host?.fetch ?? fetch)('/api/swarm' + path, { ...options, headers });
  const data = await response.json();
  if (!response.ok) throw Object.assign(new Error(data.message ?? data.error), { status: response.status });
  return data;
}

function updateLive(mode = transport) {
  transport = mode;
  const node = $('live');
  const standbyNoWs = (mode === 'SSE' || mode === 'Poll') && state?.reason === 'NO_WORKSPACE';
  const online = (mode === 'SSE' || mode === 'Poll') && !standbyNoWs;
  const offline = mode === 'offline';
  const text = standbyNoWs ? '待选工作区'
    : online ? `Live · ${mode}`
    : mode === 'reconnecting' ? '重连中…'
    : offline ? 'Offline' : '连接中…';
  node.textContent = text;
  node.className = online ? 'online' : offline ? 'offline' : 'standby';
  node.title = online ? `实时同步中（${mode}）` : text;
}

function connect(uris) {
  const q = new URLSearchParams();
  if (params.has('repo_root')) q.set('repo_root', params.get('repo_root'));
  else {
    for (const uri of uris) {
      try {
        const url = new URL(uri);
        if (url.protocol === 'file:' && (!url.hostname || url.hostname.toLowerCase() === 'localhost')) {
          q.append('workspace', decodeURIComponent(url.pathname));
        }
      } catch { /* Ignore non-local or malformed workspace URIs. */ }
    }
  }
  if (params.has('swarm_id')) q.set('swarm_id', params.get('swarm_id'));
  const queryStr = '?' + q;
  if (watch?.query === queryStr) return;
  watch?.stop();
  let stream;
  let poll;
  let retry;
  let reconnect;
  let bootRetry;
  let errors = 0;
  let pending = false;
  let gotSnapshot = false;
  let bootAttempts = 0;

  function stop() {
    stream?.close();
    clearInterval(poll);
    clearInterval(retry);
    clearTimeout(reconnect);
    clearTimeout(bootRetry);
  }

  async function refresh(fromBoot = false) {
    if (pending) return;
    pending = true;
    try {
      const data = await request(queryStr);
      if (current !== watch) return;
      if (!data || typeof data !== 'object' || (!('empty' in data) && !('swarm' in data))) return;
      if (fromBoot && gotSnapshot) return;
      gotSnapshot = true;
      bootError = null;
      apply(data);
      if (poll) {
        updateLive('Poll');
      } else if (transport === 'connecting' || transport === 'reconnecting' || transport === 'offline') {
        if (stream && stream.readyState === 1) updateLive('SSE');
      }
      if (!defaultsLoaded) loadDefaults();
      if (!catalogLoaded) loadCatalog();
    } catch (error) {
      if (current !== watch) return;
      const errMsg = error?.message || '无法连接本地看板服务';
      if (poll) {
        updateLive('offline');
        if (!gotSnapshot) showBootError(errMsg);
      } else if (fromBoot && !gotSnapshot && bootAttempts < 4) {
        const waitMs = [500, 1200, 2500, 4000][bootAttempts++] ?? 4000;
        clearTimeout(bootRetry);
        bootRetry = setTimeout(() => { if (current === watch && !gotSnapshot) refresh(true); }, waitMs);
      } else if (!gotSnapshot) {
        updateLive('offline');
        showBootError(errMsg);
      }
    } finally {
      pending = false;
    }
  }

  function subscribe() {
    clearTimeout(reconnect);
    stream?.close();
    const source = stream = new EventSource('/api/swarm/events' + queryStr);
    for (const type of ['snapshot', 'update']) {
      source.addEventListener(type, e => {
        if (current !== watch || source !== stream) return;
        clearInterval(poll);
        clearInterval(retry);
        clearTimeout(bootRetry);
        poll = retry = null;
        errors = 0;
        gotSnapshot = true;
        bootError = null;
        const data = JSON.parse(e.data);
        apply(type === 'snapshot' ? data : data.swarm);
        updateLive('SSE');
        if (!defaultsLoaded) loadDefaults();
        if (!catalogLoaded) loadCatalog();
      });
    }
    source.onerror = () => {
      if (current !== watch || source !== stream) return;
      if (!gotSnapshot) refresh(true);
      if (++errors < 3) {
        if (!poll) updateLive('reconnecting');
        if (source.readyState === EventSource.CLOSED) reconnect = setTimeout(subscribe, 1000);
        return;
      }
      source.close();
      if (!poll) {
        poll = setInterval(() => refresh(false), 2500);
        retry = setInterval(subscribe, 30000);
        refresh(false);
      }
    };
  }

  function recover() {
    if (current !== watch) return;
    const streamClosed = !stream || stream.readyState === EventSource.CLOSED;
    if (streamClosed) {
      clearTimeout(reconnect);
      if (!poll) errors = 0;
      if (transport === 'SSE') updateLive('reconnecting');
      subscribe();
    }
    if (!gotSnapshot || transport === 'offline' || transport === 'reconnecting' || streamClosed) {
      bootAttempts = 0;
      refresh(!gotSnapshot);
    }
  }

  const current = watch = { query: queryStr, stop, recover };
  bootError = null;
  apply(null);
  updateLive('connecting');
  if (!defaultsLoaded) loadDefaults();
  if (!catalogLoaded) loadCatalog();
  subscribe();
  refresh(true);
}

function resetMessages() {
  messagesGen++;
  clearTimeout(messageRetry);
  board = messageRetry = null;
  messagesLoading = messagesDirty = messagesForceFull = false;
}

function memberCoreSignature(m) {
  return [
    m.member_id, m.role, m.driver, m.model ?? '', m.effort ?? '', m.mode,
    m.status, m.session_id ?? '', m.worktree_path ?? '', m.branch_name ?? '', m.updated_at ?? '',
  ].join('\0');
}

function isActivityOnlyUpdate(prev, next) {
  if (!prev?.swarm || !next?.swarm) return false;
  if (prev.repo_root !== next.repo_root || prev.swarm.id !== next.swarm.id) return false;
  if (prev.swarm.status !== next.swarm.status || prev.swarm.goal !== next.swarm.goal
      || prev.swarm.halted_reason !== next.swarm.halted_reason) return false;
  if (prev.counts?.events !== next.counts?.events
      || prev.counts?.verdicts !== next.counts?.verdicts
      || prev.counts?.blind_locked !== next.counts?.blind_locked
      || prev.counts?.working !== next.counts?.working) return false;
  if (prev.stage?.current !== next.stage?.current
      || prev.stage?.pre_audit_approved !== next.stage?.pre_audit_approved
      || prev.stage?.final_audit_approved !== next.stage?.final_audit_approved
      || prev.stage?.open_worktrees !== next.stage?.open_worktrees) return false;
  if (JSON.stringify(prev.plan ?? null) !== JSON.stringify(next.plan ?? null)) return false;
  if (JSON.stringify(prev.circuit_breaker ?? null) !== JSON.stringify(next.circuit_breaker ?? null)) return false;
  const a = prev.members ?? [];
  const b = next.members ?? [];
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (memberCoreSignature(a[i]) !== memberCoreSignature(b[i])) return false;
  }
  return true;
}

function showBootError(message) {
  bootError = message || '无法连接本地看板服务';
  addClass($('loading'), 'hidden');
  removeClass($('shell'), 'hidden');
  $('empty').hidden = false;
  tabs.forEach(tab => {
    const panel = $(tab.getAttribute('aria-controls'));
    if (panel) panel.hidden = true;
  });
  renderEmpty();
}

function apply(data) {
  if (data) {
    bootError = null;
    if (!hasFirstSnapshot) {
      hasFirstSnapshot = true;
      addClass($('loading'), 'hidden');
      removeClass($('shell'), 'hidden');
    }
  }
  const reset = !data || data.repo_root !== state?.repo_root || data.swarm?.id !== state?.swarm?.id;
  if (!reset && data.version === state.version && data.reason === state.reason) return;
  const activityOnly = !reset && isActivityOnlyUpdate(state, data);
  if (reset) {
    resetMessages();
    diffsGen++;
    diffsData = null;
    diffsLoading = diffsDirty = false;
    diffsMaxBytes = 65536;
    diffDetailsOpen.clear();
    rawData = null;
    rawVersion = null;
    rawRequest = null;
    focusMember = null;
    overviewMemberFilter = null;
    seenEventIds = new Set();
    boardInitialized = false;
    hiddenBoardAgents.clear();
    expandedMembers.clear();
    expandedMsgKeys.clear();
    openThreads.clear();
    $('graph')._stopReplay?.();
    for (const id of ['overview', 'feed', 'graph', 'diff-list', 'composer', 'board-agents']) {
      $(id)?.replaceChildren();
    }
    $('latest').hidden = true;
    showToast('');
    const memberList = $('member-list');
    const memberTools = $('member-tools');
    cleanupEditors(memberList);
    cleanupEditors(memberTools);
    memberList.replaceChildren();
    memberTools.replaceChildren();
    memberTools._renderedKey = '';
    memberTools._updateAutoHint = null;
    composerRenderedKey = '';
    $('stage').value = $('type').value = '';
    $('diff-member').value = '';
    $('follow').checked = true;
    $('json').textContent = '';
    $('raw-meta').textContent = '';
  }
  if (activityOnly) {
    state = data;
    dirtyOverview = true;
    dirtyMembers = true;
    if (!tabs.length) {
      renderOverview();
      renderMembers();
    } else if (selected === 0) {
      renderOverview();
    } else if (selected === 2) {
      renderMembers();
    }
    return;
  }
  if (data?.swarm) {
    if (reset || state.counts.blind_locked !== data.counts.blind_locked) messagesForceFull = true;
    if (messagesForceFull || state.counts.events !== data.counts.events || state.counts.verdicts !== data.counts.verdicts) {
      messagesDirty = true;
    }
    diffsDirty = true;
  }
  state = data;

  const repoEl = $('repo');
  repoEl.textContent = data?.repo_root?.split('/').pop() || '未选工作区';
  repoEl.title = data?.repo_root ?? '';

  const titleEl = $('title');
  titleEl.textContent = titleEl.title = data?.plan.data?.goal.title || data?.swarm?.goal || 'X-Swarm';

  const statusEl = $('status');
  statusEl.textContent = data?.swarm?.status ?? '';
  statusEl.className = 'status-pill ' + (data?.swarm?.status ?? '');

  const stageChip = $('stage-chip');
  if (data?.stage?.current) {
    stageChip.hidden = false;
    stageChip.textContent = STAGE_LABELS[data.stage.current] ?? data.stage.current;
  } else {
    stageChip.hidden = true;
  }

  $('empty').hidden = !!data?.swarm;
  if (data?.swarm && emptyRenderedKey) {
    cleanupEditors($('empty-extra'));
    $('empty-extra').replaceChildren();
    emptyRenderedKey = '';
  }
  if (watch) updateLive();

  const counts = [
    data?.plan.data?.threads?.length || '',
    data?.counts?.events || '',
    data?.members?.length || '',
    '',
    data?.stage?.open_worktrees || '',
    '',
  ];
  tabs.forEach((tab, i) => {
    const badgeNode = tab.querySelector('.tab-count');
    if (badgeNode) badgeNode.textContent = data?.swarm ? String(counts[i] ?? '') : '';
  });

  if (data?.swarm) {
    dirtyOverview = true;
    dirtyMembers = true;
    dirtyBoardChips = true;
    if (!tabs.length) {
      renderOverview();
      renderMembers();
      renderBoardAgentChips();
    } else if (selected === 0) {
      renderOverview();
    } else if (selected === 1) {
      renderBoardAgentChips();
    } else if (selected === 2) {
      renderMembers();
    }
  }
  show(selected, reset);
}

function swarmQuery() {
  return new URLSearchParams({ repo_root: state.repo_root, swarm_id: state.swarm.id });
}

async function loadMessages(attempt = 0) {
  if (!state?.swarm || !messagesDirty || messagesLoading || messageRetry || (selected !== 1 && selected !== 3)) return;
  const gen = messagesGen;
  const full = !board || messagesForceFull;
  const q = swarmQuery();
  const events = [];
  messagesLoading = true;
  messagesDirty = messagesForceFull = false;
  q.set('limit', '500');
  q.set('after_id', String(full ? 0 : board.next_after_id));
  try {
    let page;
    do {
      page = await request('/messages?' + q);
      if (gen !== messagesGen) return;
      if (page.empty) throw new Error(page.reason || 'Empty board');
      events.push(...page.events);
      q.set('after_id', String(page.next_after_id));
    } while (page.truncated);
    board = { ...page, events: full ? events : board.events.concat(events) };
    if ($('notice').textContent.startsWith('读板失败：')) showToast('');
    const stages = new Set([...board.events, ...board.verdicts].map(e => e.stage));
    const prev = $('stage').value;
    $('stage').replaceChildren(opt('全部阶段', ''), ...Array.from(stages, s => opt(s, s)));
    if (stages.has(prev)) $('stage').value = prev;
    syncFilterIndicators();
  } catch (e) {
    if (gen !== messagesGen) return;
    messagesDirty = true;
    messagesForceFull ||= full;
    if (attempt < 2 && (!e.status || e.status >= 500)) {
      messageRetry = setTimeout(() => { messageRetry = null; loadMessages(attempt + 1); }, 500 * (attempt + 1));
    } else {
      const retryBtn = btn('重试');
      retryBtn.onclick = () => loadMessages();
      showToast(`读板失败：${e.message}`, { persistent: true, action: retryBtn });
    }
    return;
  } finally {
    if (gen === messagesGen) messagesLoading = false;
  }
  show(selected);
}

/* ------------------------------------------------------------------ */
/* Local driver catalog & dynamic model/effort controls                */
/* ------------------------------------------------------------------ */
function driverCap(driver) {
  return catalog?.drivers?.[driver] ?? null;
}
function findModelCap(driver, modelId) {
  if (!modelId) return null;
  const models = driverCap(driver)?.models;
  return Array.isArray(models) ? models.find(m => m.id === modelId) ?? null : null;
}
function resolveEffortSpec(driver, modelId) {
  const cap = driverCap(driver);
  const exact = modelId ? findModelCap(driver, modelId) : null;
  const defaultModelCap = !modelId && cap?.default_model ? findModelCap(driver, cap.default_model) : null;

  if (driver === 'agy' && exact?.embedded_effort) {
    return {
      efforts: exact.efforts ?? [],
      defaultEffort: exact.embedded_effort,
      defaultLabel: exact.embedded_effort,
      lockedEmbedded: true,
      disabled: !exact.efforts?.length,
      modelCap: exact,
      descriptions: exact.effort_descriptions ?? {},
    };
  }
  if (exact && Array.isArray(exact.efforts) && exact.efforts.length === 0) {
    return {
      efforts: [],
      defaultEffort: null,
      defaultLabel: '无强度档位',
      lockedEmbedded: false,
      disabled: true,
      modelCap: exact,
      descriptions: {},
    };
  }
  const active = exact ?? defaultModelCap;
  const efforts = active?.efforts?.length
    ? active.efforts
    : (cap?.cli_efforts?.length ? cap.cli_efforts : (FALLBACK_CLI_EFFORTS[driver] ?? ['low', 'medium', 'high']));

  let defaultEffort = null;
  if (!modelId) {
    defaultEffort = cap?.default_effort ?? active?.default_effort ?? null;
  } else if (driver === 'codex') {
    defaultEffort = (cap?.default_effort && efforts.includes(cap.default_effort))
      ? cap.default_effort
      : (active?.default_effort ?? null);
  } else {
    defaultEffort = active?.default_effort ?? cap?.default_effort ?? null;
  }
  return {
    efforts,
    defaultEffort,
    defaultLabel: defaultEffort ? `默认 (${defaultEffort})` : '默认',
    lockedEmbedded: false,
    disabled: false,
    modelCap: active,
    descriptions: active?.effort_descriptions ?? {},
  };
}
function formatAgentSummary(spec) {
  const cap = driverCap(spec.driver);
  const modelText = spec.model
    ? (findModelCap(spec.driver, spec.model)?.label ?? spec.model)
    : (cap?.default_model_label || cap?.default_model ? `默认(${cap.default_model_label || cap.default_model})` : '本机默认');
  const effortSpec = resolveEffortSpec(spec.driver, spec.model);
  let effortText;
  if (effortSpec.lockedEmbedded) effortText = `内嵌(${effortSpec.defaultEffort})`;
  else if (effortSpec.disabled) effortText = '无强度档位';
  else if (spec.effort) effortText = spec.effort;
  else effortText = effortSpec.defaultEffort ? `默认(${effortSpec.defaultEffort})` : '默认';
  return `${spec.driver} · ${modelText} · ${effortText}`;
}
function notifyCatalogListeners() {
  for (const fn of [...catalogListeners]) {
    try { fn(); } catch { /* Ignore detached listeners. */ }
  }
}
function applyCatalog(data) {
  if (!data?.drivers) return;
  catalog = data;
  notifyCatalogListeners();
  if (state?.swarm) {
    dirtyOverview = true;
    dirtyMembers = true;
    if (!tabs.length || selected === 2) renderMembers();
    if (tabs.length && selected === 0) renderOverview();
  }
}
async function loadCatalog(wait = false) {
  if (catalogInFlight && !wait) return;
  clearTimeout(catalogRetryTimer);
  catalogInFlight = true;
  try {
    const res = await request(wait ? '/catalog?wait=1' : '/catalog');
    if (res?.drivers) {
      catalogLoaded = true;
      catalogRetryAttempt = 0;
      applyCatalog(res);
      if (!wait && res.drivers.agy?.refreshing) loadCatalog(true);
    }
  } catch {
    if (!catalogLoaded && catalogRetryAttempt < 4) {
      const delayMs = [600, 1500, 3000, 5000][catalogRetryAttempt++] ?? 5000;
      catalogRetryTimer = setTimeout(() => { loadCatalog(false); }, delayMs);
    }
  } finally {
    catalogInFlight = false;
  }
}
async function refreshCatalog() {
  if (catalogRefreshing) return;
  catalogRefreshing = true;
  notifyCatalogListeners();
  try {
    const res = await request('/catalog/refresh', { method: 'POST', body: '{}' });
    if (res?.drivers) {
      applyCatalog(res);
      showToast('已同步本机 agy / claude / codex 配置与模型列表');
    }
  } catch (error) {
    showToast(`刷新本机配置失败：${error.message}`);
  } finally {
    catalogRefreshing = false;
    notifyCatalogListeners();
  }
}

function createAgentControls(opts) {
  const {
    prefix,
    initialDriver,
    initialModel = null,
    initialEffort = null,
    allowAutoDriver = false,
    autoDriverLabel = '自动（按默认策略）',
    restoreDriver = null,
    restoreModel = null,
    modelAriaLabel = `${prefix}-model`,
    modelSelectAriaLabel = `${prefix}-model-select`,
    driverAriaLabel = `${prefix}-driver`,
    effortAriaLabel = `${prefix}-effort`,
    onChange = () => {},
  } = opts;

  let currentDriver = initialDriver ?? '';
  let currentModel = initialModel || null;
  let currentEffort = initialEffort || null;
  let modelEdited = false;
  let customMode = Boolean(currentModel && currentDriver && !findModelCap(currentDriver, currentModel));

  const driverSel = Object.assign(styled('select', 'field-select'), { ariaLabel: driverAriaLabel });
  const modelSel = Object.assign(styled('select', 'field-select full'), { ariaLabel: modelSelectAriaLabel });
  const customInput = Object.assign(styled('input', 'field-input full'), {
    ariaLabel: modelAriaLabel,
    value: currentModel ?? '',
    placeholder: '输入自定义模型 ID（留空则跟随本机默认）',
  });
  const effortSel = Object.assign(styled('select', 'field-select'), { ariaLabel: effortAriaLabel });

  function renderDriverOptions() {
    const options = [];
    if (allowAutoDriver) options.push(opt(autoDriverLabel, ''));
    for (const d of DRIVERS) {
      const cap = driverCap(d);
      const suffix = cap && !cap.installed ? ' (未安装)' : '';
      options.push(opt(`${d}${suffix}`, d));
    }
    driverSel.replaceChildren(...options);
    driverSel.value = currentDriver;
  }

  function renderModelOptions() {
    if (!currentDriver) {
      modelSel.replaceChildren(opt('自动模式下由默认策略决定', ''));
      modelSel.value = '';
      modelSel.disabled = true;
      customInput.hidden = true;
      customInput.disabled = true;
      return;
    }
    modelSel.disabled = false;
    const cap = driverCap(currentDriver);
    const models = cap?.models ?? [];
    const matched = currentModel ? models.find(m => m.id === currentModel) : null;
    if (matched) customMode = false;
    else if (currentModel && !customMode) customMode = true;

    const defaultLabel = cap?.default_model_label || cap?.default_model
      ? `跟随本机默认（${cap.default_model_label || cap.default_model}）`
      : '跟随本机默认（CLI 配置）';
    const options = [opt(defaultLabel, '')];
    for (const m of models) {
      const tag = m.is_default ? ' · 本机默认' : '';
      const idHint = m.label.toLowerCase().includes(m.id.toLowerCase()) ? '' : ` [${m.id}]`;
      options.push(opt(`${m.label}${idHint}${tag}`, m.id, m.id));
    }
    if (cap?.refreshing) options.push(opt('正在读取本机 agy models…', '__loading__'));
    options.push(opt('手动输入其他模型…', CUSTOM_MODEL));
    modelSel.replaceChildren(...options);

    if (customMode) {
      modelSel.value = CUSTOM_MODEL;
      customInput.hidden = false;
      customInput.disabled = false;
      customInput.value = currentModel ?? '';
    } else {
      modelSel.value = currentModel ?? '';
      customInput.hidden = true;
      customInput.disabled = false;
      customInput.value = currentModel ?? '';
    }
  }

  function renderEffortOptions() {
    if (!currentDriver) {
      effortSel.replaceChildren(opt('自动', ''));
      effortSel.value = '';
      effortSel.disabled = true;
      return;
    }
    const spec = resolveEffortSpec(currentDriver, currentModel);
    if (spec.disabled) {
      currentEffort = null;
      effortSel.replaceChildren(opt(spec.defaultLabel, ''));
      effortSel.value = '';
      effortSel.disabled = true;
      return;
    }
    effortSel.disabled = false;
    if (spec.lockedEmbedded) {
      currentEffort = null;
      effortSel.replaceChildren(...spec.efforts.map(e => opt(e, e, spec.descriptions[e] ?? '')));
      effortSel.value = spec.defaultEffort ?? '';
      return;
    }
    if (currentEffort && !spec.efforts.includes(currentEffort)) currentEffort = null;
    const options = [opt(spec.defaultLabel, '')];
    for (const e of spec.efforts) options.push(opt(e, e, spec.descriptions[e] ?? ''));
    effortSel.replaceChildren(...options);
    effortSel.value = currentEffort ?? '';
  }

  function syncAll() {
    renderDriverOptions();
    renderModelOptions();
    renderEffortOptions();
  }

  function emit() {
    onChange({ driver: currentDriver, model: currentModel, effort: currentEffort });
  }

  driverSel.onchange = () => {
    currentDriver = driverSel.value;
    if (!currentDriver) {
      currentModel = null;
      currentEffort = null;
      customMode = false;
    } else {
      if (!modelEdited) {
        currentModel = restoreDriver && currentDriver === restoreDriver ? restoreModel : null;
      }
      customMode = Boolean(currentModel && !findModelCap(currentDriver, currentModel));
      const spec = resolveEffortSpec(currentDriver, currentModel);
      if (spec.lockedEmbedded || spec.disabled || (currentEffort && !spec.efforts.includes(currentEffort))) {
        currentEffort = null;
      }
    }
    renderModelOptions();
    renderEffortOptions();
    emit();
  };

  modelSel.onchange = () => {
    if (modelSel.value === '__loading__') {
      modelSel.value = currentModel ?? '';
      return;
    }
    modelEdited = true;
    if (modelSel.value === CUSTOM_MODEL) {
      customMode = true;
      customInput.hidden = false;
      customInput.value = currentModel ?? '';
      customInput.focus?.();
      renderEffortOptions();
      emit();
      return;
    }
    customMode = false;
    currentModel = modelSel.value || null;
    customInput.hidden = true;
    customInput.value = currentModel ?? '';
    renderEffortOptions();
    emit();
  };

  customInput.oninput = () => {
    modelEdited = true;
    currentModel = customInput.value.trim() || null;
    renderEffortOptions();
    emit();
  };

  effortSel.onchange = () => {
    const spec = resolveEffortSpec(currentDriver, currentModel);
    if (spec.lockedEmbedded) {
      const nextEffort = effortSel.value;
      const sibling = spec.modelCap?.variants?.[nextEffort];
      if (sibling) {
        modelEdited = true;
        currentModel = sibling;
        currentEffort = null;
        renderModelOptions();
        renderEffortOptions();
        emit();
      }
      return;
    }
    currentEffort = effortSel.value || null;
    emit();
  };

  syncAll();
  return {
    driver: driverSel,
    modelSelect: modelSel,
    modelInput: customInput,
    effort: effortSel,
    refreshCatalogOptions: syncAll,
    getValue: () => ({ driver: currentDriver, model: currentModel, effort: currentEffort }),
  };
}

function buildCatalogStatusBar() {
  const chips = styled('div', 'catalog-chips');
  const refreshBtn = btn('↻ 刷新探测', 'ghost-btn');
  refreshBtn.onclick = () => refreshCatalog();
  const box = styled(
    'div',
    'catalog-bar',
    styled('div', 'cfg-subhead', el('b', '本机 Agent 配置探测'), refreshBtn),
    chips,
  );

  function render() {
    refreshBtn.disabled = catalogRefreshing;
    refreshBtn.textContent = catalogRefreshing ? '刷新中…' : '↻ 刷新探测';
    if (!catalog?.drivers) {
      chips.replaceChildren(small('正在读取本机 agy / claude / codex 配置…'));
      return;
    }
    const items = DRIVERS.map(d => {
      const cap = catalog.drivers[d];
      const count = cap.models.length;
      const status = !cap.installed ? '未安装' : (cap.refreshing && !count ? '读取中…' : `${count} 模型`);
      const defModel = cap.default_model_label || cap.default_model || '默认';
      const defEff = cap.default_effort ? ` / ${cap.default_effort}` : '';
      const chip = styled('span', 'catalog-chip', el('strong', d), ` · ${status} · ${defModel}${defEff}`);
      chip.title = `来源：${cap.source}${cap.error ? `（${cap.error}）` : ''}`;
      return chip;
    });
    chips.replaceChildren(...items);
  }
  render();
  return { node: box, render };
}

async function loadDefaults() {
  if (defaultsInFlight) return;
  clearTimeout(defaultsRetryTimer);
  defaultsInFlight = true;
  try {
    const res = await request('/defaults');
    if (res?.defaults) {
      defaultsLoaded = true;
      defaultsRetryAttempt = 0;
      const editingDefaults = defaultsEditorDirty || Boolean(
        activeDefaultsForm && document.activeElement
        && activeDefaultsForm.contains?.(document.activeElement)
        && ['INPUT', 'SELECT', 'TEXTAREA'].includes(document.activeElement.tagName),
      );
      roleDefaults = res.defaults;
      defaultsSource = res.source ?? 'builtin';
      if (editingDefaults) return;
      defaultsRev++;
      if (!state?.swarm) renderEmpty();
      else renderMemberTools();
    }
  } catch {
    if (!defaultsLoaded && defaultsRetryAttempt < 4) {
      const delayMs = [600, 1500, 3000, 5000][defaultsRetryAttempt++] ?? 5000;
      defaultsRetryTimer = setTimeout(() => { loadDefaults(); }, delayMs);
    }
  } finally {
    defaultsInFlight = false;
  }
}

function pickDefault(role, workerIndex = 0) {
  if (role === 'coordinator') return roleDefaults.coordinator;
  if (role === 'verifier') return roleDefaults.verifier;
  return roleDefaults.worker_pool[workerIndex % roleDefaults.worker_pool.length];
}

function cleanupEditors(container) {
  for (const child of container.children ?? []) {
    child?._cleanupCatalog?.();
    if (child?.children) cleanupEditors(child);
  }
}

function buildDefaultsEditor() {
  const draft = clone(roleDefaults);
  const form = styled('form', 'stack');
  activeDefaultsForm = form;
  defaultsEditorDirty = false;
  const poolBox = styled('div', 'pool-list');
  const statusText = styled(
    'p',
    'form-note',
    defaultsSource === 'file'
      ? '已加载自定义策略（~/.gemini/config/x-swarm/defaults.json）'
      : '当前为内置默认策略（跟随本机 CLI 配置），保存后立即全局生效',
  );
  const boundRefreshers = new Set();
  const catalogBar = buildCatalogStatusBar();

  const onCatalogUpdate = () => {
    catalogBar.render();
    for (const fn of boundRefreshers) fn();
  };
  catalogListeners.add(onCatalogUpdate);
  form._cleanupCatalog = () => {
    catalogListeners.delete(onCatalogUpdate);
    if (activeDefaultsForm === form) {
      activeDefaultsForm = null;
      defaultsEditorDirty = false;
    }
  };

  function bindAgent(spec, prefix) {
    const ctl = createAgentControls({
      prefix,
      initialDriver: spec.driver,
      initialModel: spec.model,
      initialEffort: spec.effort,
      onChange: next => {
        defaultsEditorDirty = true;
        spec.driver = next.driver;
        spec.model = next.model;
        spec.effort = next.effort;
      },
    });
    boundRefreshers.add(ctl.refreshCatalogOptions);
    return ctl;
  }

  function roleBlock(title, sub, spec, prefix) {
    const { driver, effort, modelSelect, modelInput } = bindAgent(spec, prefix);
    return styled(
      'div',
      'cfg-subcard',
      styled('div', 'cfg-subhead', el('b', title), small(sub)),
      styled('div', 'cfg-grid', driver, effort, modelSelect, modelInput),
    );
  }

  let poolRefreshers = [];
  function drawPool() {
    for (const fn of poolRefreshers) boundRefreshers.delete(fn);
    poolRefreshers = [];
    poolBox.replaceChildren();
    draft.worker_pool.forEach((spec, idx) => {
      const ctl = bindAgent(spec, `pool-${idx}`);
      poolRefreshers.push(ctl.refreshCatalogOptions);
      const del = btn('×', 'icon-btn btn-danger-ghost');
      del.title = '移除该轮换项';
      del.disabled = draft.worker_pool.length <= 1;
      del.onclick = () => { defaultsEditorDirty = true; draft.worker_pool.splice(idx, 1); drawPool(); };
      poolBox.append(styled(
        'div',
        'pool-row',
        styled('span', 'pool-idx', `#${idx + 1}`),
        ctl.driver,
        ctl.effort,
        del,
        ctl.modelSelect,
        ctl.modelInput,
      ));
    });
  }

  const addPool = btn('+ 轮换项', 'ghost-btn');
  addPool.onclick = () => {
    if (draft.worker_pool.length >= 8) return;
    defaultsEditorDirty = true;
    const used = new Set(draft.worker_pool.map(item => item.driver));
    const nextDriver = DRIVERS.find(d => !used.has(d)) ?? DRIVERS[draft.worker_pool.length % DRIVERS.length];
    draft.worker_pool.push({ driver: nextDriver, model: null, effort: null });
    drawPool();
  };
  drawPool();

  const poolCard = styled(
    'div',
    'cfg-subcard',
    styled('div', 'cfg-subhead', el('b', 'Worker · 跨厂商轮换池'), addPool),
    styled('p', 'form-note', '按需拉起多个 Worker 时按序轮换；仅留 1 条则统一使用同一配置。'),
    poolBox,
  );

  const saveBtn = btn('保存默认策略', 'btn-primary', 'submit');
  const resetBtn = btn('恢复本机默认', 'ghost-btn');
  resetBtn.onclick = async () => {
    resetBtn.disabled = true;
    let saved = false;
    try {
      const res = await request('/defaults', { method: 'POST', body: JSON.stringify(builtinDefaults) });
      roleDefaults = res.defaults;
      defaultsSource = res.source ?? 'file';
      defaultsEditorDirty = false;
      defaultsRev++;
      saved = true;
      showToast('已恢复并保存为跟随本机 CLI 默认配置');
    } catch (error) {
      const msg = `恢复默认策略失败：${error?.message || '请求失败'}`;
      statusText.textContent = msg;
      showToast(msg);
    } finally {
      resetBtn.disabled = false;
      if (saved) {
        if (!state?.swarm) renderEmpty();
        else renderMemberTools(true);
      }
    }
  };

  form.append(
    catalogBar.node,
    styled(
      'div',
      'defaults-pair',
      roleBlock('Coordinator · 主控', '台账默认', draft.coordinator, 'coord'),
      roleBlock('Verifier · 只读审查', '预审 / 终审', draft.verifier, 'verif'),
    ),
    poolCard,
    styled('div', 'form-actions', saveBtn, resetBtn),
    statusText,
  );

  form.onsubmit = async e => {
    e.preventDefault();
    saveBtn.disabled = true;
    try {
      const res = await request('/defaults', { method: 'POST', body: JSON.stringify(draft) });
      roleDefaults = res.defaults;
      defaultsSource = res.source ?? 'file';
      defaultsEditorDirty = false;
      defaultsRev++;
      statusText.textContent = '✓ 已保存，下次动态建队及新增成员将自动生效';
      showToast('已保存默认角色 Agent 策略');
      if (state?.swarm) renderMemberTools(true);
    } catch (error) {
      statusText.textContent = `保存失败：${error.message}`;
    } finally {
      saveBtn.disabled = false;
    }
  };
  return form;
}

/* ------------------------------------------------------------------ */
/* Empty state                                                         */
/* ------------------------------------------------------------------ */
function renderEmpty() {
  const reason = state?.reason;
  const emptyBox = $('empty');
  const title = $('empty-title');
  const desc = $('empty-desc');
  const extra = $('empty-extra');

  if (selected === 2) {
    const key = `members:${defaultsRev}`;
    addClass(emptyBox, 'has-extra');
    title.textContent = 'Members · 角色默认 Agent 策略';
    desc.replaceChildren(
      '运行 ', el('code', '/xswarm'), ' 时主控按任务复杂度动态拉起具名成员并继承以下默认策略，建队后也可随时调整：',
    );
    extra.hidden = false;
    if (emptyRenderedKey !== key) {
      cleanupEditors(extra);
      emptyRenderedKey = key;
      const form = buildDefaultsEditor();
      form.className = 'stack tool-panel';
      extra.replaceChildren(form);
    }
    return;
  }

  removeClass(emptyBox, 'has-extra');
  emptyRenderedKey = '';
  cleanupEditors(extra);
  extra.hidden = true;
  extra.replaceChildren();

  const hintEl = $('empty-hint');
  const actionBtn = $('empty-action');
  if (bootError) {
    title.textContent = '连接 X-Swarm 失败';
    desc.replaceChildren(`无法加载当前工作区状态：${bootError}`);
    if (hintEl) hintEl.replaceChildren(styled('span', 'live-dot'), el('span', '连接已中断，点击右侧重试'));
    if (actionBtn) {
      actionBtn.textContent = '重试连接';
      actionBtn.onclick = () => {
        bootError = null;
        updateLive('connecting');
        renderEmpty();
        watch?.recover?.();
      };
    }
    return;
  }
  if (hintEl) hintEl.replaceChildren(styled('span', 'live-dot'), el('span', '正在监听当前工作区'));
  if (actionBtn) {
    actionBtn.textContent = '配置默认 Agent 策略';
    actionBtn.onclick = () => { window.scrollTo(0, 0); show(2); };
  }

  if (selected === 1) {
    title.textContent = '等待消息板';
    desc.replaceChildren('当前仓库尚无活跃 Swarm。启动 ', el('code', '/xswarm'), ' 后，盲思草案、团队对话与红队裁决将实时流式呈现。');
  } else if (selected === 3) {
    title.textContent = '蜂巢与协作关系图';
    desc.replaceChildren('启动 ', el('code', '/xswarm'), ' 后，这里将以蜂巢工作线和关系图呈现成员协作并支持时间轴回放。');
  } else if (selected === 4) {
    title.textContent = 'Worktree 改动追踪';
    desc.replaceChildren('Worker 进入隔离 ', el('code', 'git worktree'), ' 执行后，这里将实时追踪提交与统一 Diff。');
  } else if (selected === 5) {
    title.textContent = '原始快照';
    desc.replaceChildren('建队后可在此查看 ', el('code', 'board.db'), ' 与 ', el('code', 'plan.json'), ' 的脱敏只读快照。');
  } else if (reason === 'NO_BOARD') {
    title.textContent = '尚未建库';
    desc.replaceChildren('当前仓库尚未运行过 ', el('code', '/xswarm'), '，建队后这里将自动点亮。');
  } else if (reason === 'NO_SWARM') {
    title.textContent = '等待建队';
    desc.replaceChildren('已检测到 ', el('code', '.x-swarm/board.db'), '，等待主控初始化编队。');
  } else {
    title.textContent = '等待工作区';
    desc.replaceChildren('请打开 Git 项目对话，或在当前仓库启动 ', el('code', '/xswarm'), '，建队后这里将自动更新。');
  }
}

/* ------------------------------------------------------------------ */
/* Navigation & tab switching                                          */
/* ------------------------------------------------------------------ */
function jumpToEvent(eventId) {
  if (!Number.isFinite(eventId)) return;
  const locate = () => {
    const node = document.querySelector?.(`[data-event-id="${eventId}"]`);
    if (!node) return false;
    $('follow').checked = false;
    $('latest').hidden = false;
    node.scrollIntoView?.({ behavior: 'smooth', block: 'center' });
    removeClass(node, 'target');
    void node.offsetWidth;
    addClass(node, 'target');
    setTimeout(() => removeClass(node, 'target'), 1850);
    return true;
  };
  if (selected !== 1) show(1);
  if (locate()) return;
  // Clear active filters if the target event was filtered out
  if (boardSearch || $('stage').value || $('type').value || hiddenBoardAgents.size) {
    boardSearch = '';
    $('board-search').value = '';
    $('stage').value = '';
    $('type').value = '';
    hiddenBoardAgents.clear();
    renderBoardAgentChips();
    syncFilterIndicators();
    renderBoard();
    requestAnimationFrame(() => locate());
  } else {
    showToast(`未找到消息 #${eventId}`);
  }
}

function liveActivityLabel(member, fallback) {
  if (member?.activity?.text) {
    return { text: member.activity.text, thinking: member.activity.kind === 'thinking' };
  }
  return { text: fallback, thinking: false };
}
function openMember(memberId) {
  expandedMembers.add(memberId);
  show(2);
  renderMembers();
  requestAnimationFrame(() => {
    const cardNode = document.querySelector(`[data-member-id="${CSS.escape(memberId)}"]`);
    cardNode?.scrollIntoView?.({ behavior: 'smooth', block: 'nearest' });
  });
}

function show(index, redrawBoard = true) {
  if (selected === 3 && index !== 3) $('graph')._stopReplay?.();
  selected = index;
  tabs.forEach((tab, i) => {
    tab.tabIndex = i === index ? 0 : -1;
    tab.setAttribute('aria-selected', String(i === index));
    toggleClass(tab, 'active', i === index);
    $(tab.getAttribute('aria-controls')).hidden = i !== index || !state?.swarm;
  });
  if (!state?.swarm) return renderEmpty();
  if (index === 0 && dirtyOverview) renderOverview();
  if (index === 1) {
    if (dirtyBoardChips) renderBoardAgentChips();
    renderComposer();
    if (redrawBoard) renderBoard();
  }
  if (index === 2 && dirtyMembers) renderMembers();
  if (index === 3) {
    if (board) {
      renderGraph($('graph'), state.members, board, focusMember, id => { focusMember = id; }, {
        plan: state.plan,
        stage: state.stage,
        defaultView: graphViewMode,
        speed: graphReplaySpeed,
        onViewChange: m => { graphViewMode = m; },
        onSpeedChange: s => { graphReplaySpeed = s; },
        onMemberClick: openMember,
      });
    } else {
      $('graph').replaceChildren(styled('div', 'feed-empty', '正在加载协作关系…'));
    }
  }
  if (index === 4) {
    renderDiffs();
    loadDiffs();
  }
  if (index === 5) {
    loadRaw();
  }
  loadMessages();
}

tabs.forEach((tab, i) => {
  tab.onclick = () => { window.scrollTo(0, 0); show(i); };
  tab.onkeydown = e => {
    const n = tabs.length;
    const next = { ArrowLeft: (i + n - 1) % n, ArrowRight: (i + 1) % n, Home: 0, End: n - 1 }[e.key];
    if (next != null) { e.preventDefault(); tabs[next].focus(); tabs[next].click(); }
  };
});
const emptyActionBtn = $('empty-action');
if (emptyActionBtn) emptyActionBtn.onclick = () => { window.scrollTo(0, 0); show(2); };

/* ------------------------------------------------------------------ */
/* 1. Overview (native Goal + Running + Progress Ring + Threads + Team)*/
/* ------------------------------------------------------------------ */
function createProgressRing(approvedCount, halted) {
  if (approvedCount >= 2 && !halted) {
    return styled('span', 'o2-ring full', '✓');
  }
  const C = 43.98;
  const svg = svgNode('svg', { class: 'o2-ring', width: 18, height: 18, viewBox: '0 0 18 18', 'aria-hidden': 'true' });
  svg.append(svgNode('circle', { cx: 9, cy: 9, r: 7, fill: 'none', class: 'trk', 'stroke-width': 2.2 }));
  if (approvedCount > 0) {
    const len = (approvedCount / 2) * C;
    svg.append(svgNode('circle', {
      cx: 9, cy: 9, r: 7, fill: 'none', class: 'seg done', 'stroke-width': 2.2,
      'stroke-dasharray': `${len.toFixed(2)} ${C.toFixed(2)}`, 'stroke-dashoffset': '0',
    }));
  }
  if (halted) {
    svg.append(svgNode('circle', {
      cx: 9, cy: 9, r: 7, fill: 'none', class: 'seg blocked', 'stroke-width': 2.2,
      'stroke-dasharray': `${(C * 0.45).toFixed(2)} ${C.toFixed(2)}`, 'stroke-dashoffset': `${(-C * 0.5).toFixed(2)}`,
    }));
  }
  return svg;
}

function renderOverview() {
  dirtyOverview = false;
  const { stage, circuit_breaker: breaker, plan, members, counts } = state;
  const root = styled('div', 'o2');
  const beeApi = bees();

  // Halted alert banner
  if (breaker.halted) {
    root.append(styled(
      'section',
      'o2-alert',
      styled('span', 'o2-alert-dot'),
      styled(
        'div',
        'o2-alert-body',
        el('b', 'HALTED · 已触发熔断门禁'),
        el('p', breaker.halted_reason || '同阶段连续 3 轮未收敛，自动暂停执行。'),
        small('当前 Swarm 已锁定；请人工检查消息板分歧与 Worktree 改动，决定新建 Swarm 继续或清理残留工作区。'),
      ),
    ));
  }

  if (overviewMemberFilter && !members.some(m => m.member_id === overviewMemberFilter)) {
    overviewMemberFilter = null;
  }

  // Filter indicator banner when filtering Overview by a single bee
  if (overviewMemberFilter) {
    const targetId = overviewMemberFilter;
    const cfgBtn = btn('打开配置', 'ghost-btn');
    cfgBtn.onclick = () => openMember(targetId);
    const clearBtn = btn('显示全部', 'ghost-btn');
    clearBtn.onclick = () => { overviewMemberFilter = null; renderOverview(); };
    root.append(styled(
      'div',
      'o2-filter-bar',
      '正在聚焦 ',
      el('b', `@${targetId}`),
      styled('span', 'spacer'),
      cfgBtn,
      clearBtn,
    ));
  }

  // Goal card
  const mainCol = styled('div', 'o2-main');
  const sideCol = styled('div', 'o2-side');
  const goalTitle = plan.data?.goal.title || state.swarm.goal;
  const goalLine = plan.data?.goal.line || (plan.data ? '' : `当前显示消息板目标与编队状态（plan.json · ${plan.status}）`);
  const goalCard = styled(
    'section',
    'o2-goal',
    styled('div', 'o2-glbl', '目标'),
    el('b', goalTitle),
    goalLine && el('p', goalLine),
    styled(
      'div',
      'o2-goal-meta',
      styled('span', 'o2-pchip info', el('i'), `${counts.working}/${members.length} 工作中`),
      counts.blind_locked > 0 && styled('span', 'o2-pchip warn', el('i'), `${counts.blind_locked} 份隔离草案`),
      styled('span', 'o2-pchip', `${counts.events} 消息`),
      styled('span', 'o2-pchip', `${counts.verdicts} 裁决`),
    ),
  );
  mainCol.append(goalCard);

  // Stage pipeline + Running members card
  const steps = [
    ['DESIGN_BLIND', '盲思'],
    ['PRE_AUDIT', '预审'],
    ['EXECUTION', '执行'],
    ['FINAL_AUDIT', '终审'],
    ['COMPLETED', '完成'],
  ];
  const activeIndex = stage.current === 'READY_TO_FINISH'
    ? 4
    : steps.findIndex(([k]) => k === stage.current) + 1;
  const dotCls = breaker.halted ? 'o2-rundot bad' : stage.current === 'COMPLETED' ? 'o2-rundot ok' : 'o2-rundot';
  const stageTrack = styled('div', 'stage-track', ...steps.map(([, label], idx) => {
    const stepNum = idx + 1;
    const cls = breaker.halted && stepNum === activeIndex ? 'stage-step halted'
      : stepNum < activeIndex || stage.current === 'COMPLETED' ? 'stage-step done'
      : stepNum === activeIndex ? 'stage-step current' : 'stage-step';
    return styled('div', cls, styled('span', 'stage-bar'), styled('span', 'stage-lbl', label));
  }));

  const workingMembers = members.filter(m => m.status === 'working' && (!overviewMemberFilter || m.member_id === overviewMemberFilter));
  const runCard = styled(
    'section',
    'o2-run',
    styled(
      'div',
      'o2-runh',
      styled('span', dotCls),
      el('b', STAGE_LABELS[stage.current] ?? stage.current),
      el('em', stage.current),
      styled('span', 'o2-runph', `Worktree · ${stage.open_worktrees}`),
    ),
    stageTrack,
  );

  if (workingMembers.length) {
    const runList = styled('ul', 'o2-runlist');
    for (const m of workingMembers) {
      const chip = styled('span', 'o2-wchip bee');
      if (beeApi?.createBeeSprite) chip.append(beeApi.createBeeSprite(m.member_id, 'working'));
      chip.append(el('span', m.member_id));
      const taskDesc = plan.data?.tasks?.[m.member_id]
        || (m.role === 'coordinator' ? `主控统筹 · ${STAGE_LABELS[stage.current] ?? stage.current}` : formatAgentSummary(m));
      const act = liveActivityLabel(m, `${m.role} · 正在执行 · ${formatAgentSummary(m)}`);
      const noteNode = styled('p', `o2-runnote${act.thinking ? ' thinking' : ''}`, createShimmerText(act.text));
      noteNode.title = m.activity?.text ? `${act.thinking ? 'Thinking' : 'Live action'}: ${m.activity.text}` : act.text;
      const item = styled(
        'li',
        'o2-runrow',
        styled('span', 'o2-ti working'),
        styled(
          'div',
          'o2-runmain',
          styled('div', 'o2-runtop', styled('b', 'o2-runt', taskDesc), styled('span', 'o2-wchips', chip)),
          noteNode,
        ),
      );
      setStyle(item, 'cursor', 'pointer');
      item.onclick = () => openMember(m.member_id);
      runList.append(item);
    }
    runCard.append(runList);
  }
  mainCol.append(runCard);

  // Compact expandable Audit Gate & Circuit Breaker card
  const approvedCount = breaker.stages.filter(s => s.approved).length;
  const maxFixes = Math.max(0, ...breaker.stages.map(s => s.accept_fix_rounds));
  const progCard = styled('section', `o2-prog${gatesOpen ? ' open' : ''}`);
  const progHead = styled(
    'button',
    'o2-progh',
    createProgressRing(approvedCount, breaker.halted),
    styled('span', 'o2-progt', el('b', `${approvedCount} / 2`), ' 审计门禁放行'),
    styled(
      'span',
      'o2-progr',
      ...breaker.stages.map(s => styled(
        'span',
        `o2-pchip ${s.approved ? 'ok' : (s.accept_fix_rounds >= breaker.limit ? 'bad' : s.accept_fix_rounds > 0 ? 'warn' : '')}`,
        el('i'),
        `${s.stage === 'PRE_AUDIT' ? '预审' : '终审'} ${s.approved ? '✓' : `${s.accept_fix_rounds}/${breaker.limit}`}`,
      )),
      styled('span', 'o2-chev'),
    ),
  );
  progHead.type = 'button';
  progHead.setAttribute('aria-expanded', String(gatesOpen));
  progHead.onclick = () => {
    gatesOpen = !gatesOpen;
    toggleClass(progCard, 'open', gatesOpen);
    progHead.setAttribute('aria-expanded', String(gatesOpen));
    progBody.hidden = !gatesOpen;
  };
  const progBody = styled('div', 'o2-progb');
  progBody.hidden = !gatesOpen;
  for (const s of breaker.stages) {
    const pct = s.approved ? 100 : Math.min(100, Math.round((s.accept_fix_rounds / breaker.limit) * 100));
    const fill = el('i');
    setStyle(fill, 'width', `${pct}%`);
    const barCls = s.approved ? 'gate-bar ok' : s.accept_fix_rounds >= breaker.limit ? 'gate-bar bad' : 'gate-bar';
    progBody.append(styled(
      'div',
      'gate-row',
      styled(
        'div',
        'gate-top',
        el('b', s.stage),
        styled('span', `gate-st${s.approved ? ' ok' : ''}`, s.approved ? '✓ APPROVE 已放行' : '○ 待主控放行'),
        styled('span', 'gate-cnt', `ACCEPT_FIX ${s.accept_fix_rounds}/${breaker.limit}`),
      ),
      styled('div', barCls, fill),
    ));
  }
  if (maxFixes > 0) {
    progBody.append(styled('p', 'form-note', '同一阶段达到 3 个不同轮次 ACCEPT_FIX 将触发自动熔断。'));
  }
  progCard.append(progHead, progBody);
  sideCol.append(progCard);

  // Threads cards (filtered when a bee is selected in The team)
  const allThreads = plan.data?.threads ?? [];
  const threads = overviewMemberFilter
    ? allThreads.filter(t => (t.tasks ?? []).includes(overviewMemberFilter))
    : allThreads;
  if (threads.length) {
    const thWrap = styled('section', 'o2-threads', styled('h3', 'o2-h', '工作线', el('em', String(threads.length))));
    for (const thread of threads) {
      const thId = thread.id || thread.title;
      const isOpen = openThreads.has(thId) || threads.length <= 2 || Boolean(overviewMemberFilter);
      const tMembers = (thread.tasks ?? []).map(id => ({ id, m: members.find(x => x.member_id === id) }));
      const working = tMembers.filter(x => x.m?.status === 'working').length;
      const errCount = tMembers.filter(x => x.m?.status === 'error').length;
      const dotClass = errCount ? 'o2-thd bad' : working ? 'o2-thd running' : stage.current === 'COMPLETED' ? 'o2-thd done' : 'o2-thd';

      const mbar = styled('span', 'o2-mbar');
      for (const x of tMembers) {
        const seg = styled('i', x.m?.status ?? 'waiting');
        setStyle(seg, 'flex', '1');
        mbar.append(seg);
      }

      const thCard = styled('div', `o2-th${isOpen ? ' open' : ''}`);
      const thHead = styled(
        'button',
        'o2-thh',
        styled('span', dotClass),
        styled('span', 'o2-tht', el('b', thread.title)),
        styled('span', 'o2-thc', mbar, `${tMembers.length}`),
        styled('span', 'o2-chev'),
      );
      thHead.type = 'button';
      thHead.setAttribute('aria-expanded', String(isOpen));
      const taskList = styled('ul', 'o2-tasks');
      taskList.hidden = !isOpen;
      for (const { id, m } of tMembers) {
        const st = m?.status ?? 'waiting';
        const chip = styled('span', 'o2-wchip bee');
        if (beeApi?.createBeeSprite) chip.append(beeApi.createBeeSprite(id, beeApi.beePose(st)));
        chip.append(el('span', id));
        const li = styled(
          'li',
          '',
          styled('span', `o2-ti ${st}`),
          styled('span', 'o2-tt', plan.data?.tasks?.[id] || (m ? formatAgentSummary(m) : '未入队')),
          chip,
        );
        if (m) {
          setStyle(li, 'cursor', 'pointer');
          li.onclick = () => openMember(id);
        }
        taskList.append(li);
      }
      thHead.onclick = () => {
        const next = taskList.hidden;
        if (next) openThreads.add(thId);
        else openThreads.delete(thId);
        taskList.hidden = !next;
        toggleClass(thCard, 'open', next);
        thHead.setAttribute('aria-expanded', String(next));
      };
      thCard.append(thHead, thread.goal && styled('p', 'o2-thg', thread.goal), taskList);
      thWrap.append(thCard);
    }
    mainCol.append(thWrap);
  }

  // The Team strip (Coordinator lead card + All 3-bee reset tile + worker/verifier tiles)
  const lead = members.find(m => m.role === 'coordinator');
  const crew = members.filter(m => m.role !== 'coordinator');
  const teamSec = styled('section', 'o2-team', styled('h3', 'o2-h', 'The team', el('em', String(members.length))));
  if (lead) {
    const leadAct = lead.status === 'working'
      ? liveActivityLabel(lead, `主控统筹中 · ${formatAgentSummary(lead)}`)
      : null;
    const leadCard = styled(
      'div',
      'o2-lead',
      beeApi?.createBeeTile ? beeApi.createBeeTile(lead.member_id, 'md', lead.status) : null,
      styled(
        'div',
        'o2-lb',
        el('b', lead.member_id),
        el('p', leadAct
          ? createShimmerText(leadAct.text)
          : `${formatAgentSummary(lead)} · ${lead.status}`),
      ),
    );
    leadCard.title = '点击打开主控配置';
    leadCard.onclick = () => openMember(lead.member_id);
    teamSec.append(leadCard);
  }
  if (crew.length) {
    const crewRow = styled('div', 'o2-crew');
    // Native "All" 3-bee mini-swarm reset tile
    if (crew.length > 1) {
      const swarmBox = styled('span', 'o2-swarm');
      const sample = crew.slice(0, 3);
      sample.forEach((m, idx) => {
        const sb = styled('span', `o2-sb s${idx}`);
        if (beeApi?.createBeeSprite) sb.append(beeApi.createBeeSprite(m.member_id, 'landed'));
        swarmBox.append(sb);
      });
      const allBtn = styled(
        'button',
        `o2-m${!overviewMemberFilter ? ' on' : ''}`,
        styled('span', 'o2-tile sm all', swarmBox),
        el('span', 'All'),
      );
      allBtn.type = 'button';
      allBtn.title = '显示全部成员工作线';
      allBtn.setAttribute('aria-pressed', String(!overviewMemberFilter));
      allBtn.onclick = () => {
        if (!overviewMemberFilter) return;
        overviewMemberFilter = null;
        renderOverview();
      };
      crewRow.append(allBtn);
    }
    for (const m of crew) {
      const isOn = overviewMemberFilter === m.member_id;
      const item = styled(
        'button',
        `o2-m ${m.status}${isOn ? ' on' : ''}`,
        beeApi?.createBeeTile ? beeApi.createBeeTile(m.member_id, 'sm', m.status) : null,
        styled('span', 'o2-st'),
        el('span', m.member_id),
      );
      item.type = 'button';
      item.title = `${m.member_id} · 点击原地筛选，再次点击复位`;
      item.setAttribute('aria-pressed', String(isOn));
      item.onclick = () => {
        overviewMemberFilter = isOn ? null : m.member_id;
        renderOverview();
      };
      crewRow.append(item);
    }
    teamSec.append(crewRow);
  }
  sideCol.append(teamSec);
  root.append(styled('div', 'o2-grid', mainCol, sideCol));

  $('overview').replaceChildren(root);
  bees()?.snapBees?.();
}

/* ------------------------------------------------------------------ */
/* 2. Board (chat-style rows + blind compare + verdicts + composer)    */
/* ------------------------------------------------------------------ */
function syncFilterIndicators() {
  const stageSel = $('stage');
  const typeSel = $('type');
  toggleClass(stageSel, 'set', Boolean(stageSel.value));
  toggleClass(typeSel, 'set', Boolean(typeSel.value));
  const active = Boolean(stageSel.value || typeSel.value || hiddenBoardAgents.size > 0);
  toggleClass($('f-toggle'), 'active', active);
}

function renderBoardAgentChips() {
  dirtyBoardChips = false;
  const hostBox = $('board-agents');
  if (!state?.members?.length) {
    hostBox.replaceChildren();
    return;
  }
  const chips = state.members.map(m => {
    const isHidden = hiddenBoardAgents.has(m.member_id);
    const chip = styled(
      'button',
      `chip${isHidden ? ' dim' : ''}`,
      styled('span', `status-dot ${m.status}`),
      el('span', m.member_id),
    );
    chip.type = 'button';
    chip.setAttribute('aria-pressed', String(!isHidden));
    chip.onclick = () => {
      if (hiddenBoardAgents.has(m.member_id)) hiddenBoardAgents.delete(m.member_id);
      else hiddenBoardAgents.add(m.member_id);
      renderBoardAgentChips();
      syncFilterIndicators();
      renderBoard();
    };
    return chip;
  });
  hostBox.replaceChildren(...chips);
}

function buildBlindCard(group, memberIds) {
  const beeApi = bees();
  const stateTag = styled(
    'span',
    `blind-state ${group.locked ? 'locked' : 'open'}`,
    group.locked ? '⛨ 隔离锁定中' : '✓ 已开牌',
  );
  const submitted = Array.isArray(group.submitted_members) ? group.submitted_members : [];
  const expected = Array.isArray(group.expected_members) ? group.expected_members : [];
  const missing = expected.filter(id => !submitted.includes(id));
  const subParts = [
    `${group.stage} · R${group.round}`,
    `已提交：${submitted.join('、') || '暂无'}`,
  ];
  if (expected.length) {
    subParts.push(`应交：${expected.join('、')}${missing.length ? `（缺 ${missing.join('、')}）` : ''}`);
  }
  const box = styled(
    'article',
    'blind-card',
    styled('div', 'blind-head', el('b', group.blind_group), stateTag),
    styled('div', 'blind-sub', subParts.join(' · ')),
  );
  if (group.locked) {
    box.append(styled('div', 'blind-sub', '草案处于盲思隔离态，等待 ', el('code', 'blind_reveal'), ' 原子开牌后互相可见。'));
  } else {
    const compare = styled('div', 'compare', ...group.drafts.map(d => {
      const head = styled(
        'div',
        'draft-head',
        beeApi?.createBeeAvatar ? beeApi.createBeeAvatar(d.sender_id, 'msg-av bee', 'landed') : null,
        el('b', d.sender_id),
      );
      if (d.locked) {
        const lockedNode = styled('div', 'draft-box', head, styled('div', 'draft-text', '（该草案仍处于隔离锁定态）'));
        if (d.event_id != null && lockedNode.dataset) lockedNode.dataset.eventId = String(d.event_id);
        return lockedNode;
      }
      const text = d.content ?? '';
      const draftKey = `draft:${group.blind_group}:${d.sender_id}:${d.event_id ?? ''}`;
      const isLong = text.length > 280 || text.split('\n').length > 6;
      const isOpen = expandedMsgKeys.has(draftKey);
      const bodyNode = styled(
        'div',
        `draft-text md${isLong ? (isOpen ? ' clamped open' : ' clamped') : ''}`,
        ...renderMarkdown(text, memberIds),
      );
      const draftKids = [head, bodyNode];
      if (isLong) {
        const moreBtn = btn(isOpen ? '收起' : '展开全文', 'msg-more');
        moreBtn.setAttribute('aria-expanded', String(isOpen));
        moreBtn.onclick = ev => {
          ev.stopPropagation?.();
          const next = !expandedMsgKeys.has(draftKey);
          if (next) expandedMsgKeys.add(draftKey);
          else expandedMsgKeys.delete(draftKey);
          toggleClass(bodyNode, 'open', next);
          moreBtn.textContent = next ? '收起' : '展开全文';
          moreBtn.setAttribute('aria-expanded', String(next));
        };
        draftKids.push(moreBtn);
      }
      const draftNode = styled('div', 'draft-box', ...draftKids);
      if (d.event_id != null && draftNode.dataset) draftNode.dataset.eventId = String(d.event_id);
      return draftNode;
    }));
    box.append(compare);
  }
  return box;
}

function buildVerdictRow(v, memberIds, eventId = null) {
  const beeApi = bees();
  const av = beeApi?.createBeeAvatar ? beeApi.createBeeAvatar(v.reviewer_id, 'msg-av bee', 'landed') : null;
  const head = styled(
    'div',
    'msg-head',
    styled(
      'div',
      'msg-who',
      styled('span', 'msg-author', v.reviewer_id),
      styled('span', 'msg-to', `→ @${v.target_member_id}`),
      styled('span', 'verdict-pill', v.verdict),
      v.finding_ref && styled('span', 'msg-tag', v.finding_ref),
      styled('span', 'msg-tag', `${v.stage} R${v.round}`),
    ),
    styled('span', 'ts', shortTime(v.created_at)),
  );
  head.lastChild.title = v.created_at ?? '';
  const body = styled('div', 'msg-body md', ...renderMarkdown(v.reason, memberIds));
  const rowNode = styled('article', `msg verdict ${v.verdict}`, av, head, body);
  if (eventId != null && rowNode.dataset) rowNode.dataset.eventId = String(eventId);
  return rowNode;
}

function buildMessageRow(e, memberIds, isFresh = false) {
  const name = e.event_type;
  const p = e.payload ?? {};
  const text = String(p.content ?? p.halted_reason ?? JSON.stringify(p));

  if (name === 'member_switched' || name === 'blind_revealed') {
    const label = name === 'member_switched'
      ? `${p.member_id ?? e.target_id} 切换至 ${p.driver ?? ''}${p.model ? ` / ${p.model}` : ''}`
      : `盲思组 ${e.blind_group ?? ''} 原子开牌`;
    const ts = styled('span', 'ts', shortTime(e.created_at));
    ts.title = e.created_at ?? '';
    const sysRow = styled('div', `msg msg-system${isFresh ? ' fresh' : ''}`, styled('span', 'sys-text', label), ts);
    if (e.id != null && sysRow.dataset) sysRow.dataset.eventId = String(e.id);
    return sysRow;
  }

  const beeApi = bees();
  const av = beeApi?.createBeeAvatar ? beeApi.createBeeAvatar(e.sender_id, 'msg-av bee', 'landed') : null;
  const mentions = Array.isArray(p.mentions) && p.mentions.length
    ? `→ ${p.mentions.map(id => '@' + id).join(', ')}`
    : (e.target_id ? `→ @${e.target_id}` : '');
  const ts = styled('span', 'ts', shortTime(e.created_at));
  ts.title = e.created_at ?? '';

  const head = styled(
    'div',
    'msg-head',
    styled(
      'div',
      'msg-who',
      styled('span', 'msg-author', e.sender_id),
      mentions && styled('span', 'msg-to', mentions),
      name !== 'message' && styled('span', 'msg-tag', name),
      styled('span', 'msg-tag', `${e.stage} R${e.round}`),
    ),
    ts,
  );

  const key = `ev:${e.id}`;
  const isLong = text.length > 340 || text.split('\n').length > 6;
  const isOpen = expandedMsgKeys.has(key);
  const body = styled('div', `msg-body md${isLong ? (isOpen ? ' clamped open' : ' clamped') : ''}`, ...renderMarkdown(text, memberIds));

  const rowCls = `msg${isLong ? ' has-more' : ''}${isFresh ? ' fresh' : ''}`;
  const rowNode = styled('article', rowCls, av, head, body);
  if (e.id != null && rowNode.dataset) rowNode.dataset.eventId = String(e.id);
  if (isLong) {
    const moreBtn = btn(isOpen ? '收起' : '展开全文', 'msg-more');
    const toggleExpand = () => {
      const next = !expandedMsgKeys.has(key);
      if (next) expandedMsgKeys.add(key);
      else expandedMsgKeys.delete(key);
      toggleClass(body, 'open', next);
      moreBtn.textContent = next ? '收起' : '展开全文';
    };
    moreBtn.onclick = ev => { ev.stopPropagation?.(); toggleExpand(); };
    rowNode.onclick = ev => {
      if (ev.target?.closest?.('button, a, summary, pre, code')) return;
      if (globalThis.getSelection?.()?.toString()) return;
      toggleExpand();
    };
    rowNode.append(moreBtn);
  }
  return rowNode;
}

function renderBoard() {
  const feed = $('feed');
  const type = $('type').value;
  const stage = $('stage').value;
  const q = boardSearch.trim().toLowerCase();
  const memberIds = state?.members?.map(m => m.member_id) ?? [];

  feed.replaceChildren();
  if (!board) {
    feed.append(styled('div', 'feed-empty', '正在读取消息板…'));
    return;
  }

  const matchesSearch = str => !q || String(str ?? '').toLowerCase().includes(q);

  if (!type || type === '盲思') {
    for (const g of board.blind_groups) {
      if (stage && stage !== g.stage) continue;
      if (q && !matchesSearch(g.blind_group) && !g.drafts.some(d => matchesSearch(d.sender_id) || matchesSearch(d.content))) {
        continue;
      }
      feed.append(buildBlindCard(g, memberIds));
    }
  }

  const decisions = new Map(board.verdicts.map(v => [v.id, v]));
  for (const e of board.events) {
    const isFresh = boardInitialized && !seenEventIds.has(e.id);
    seenEventIds.add(e.id);
    const name = e.event_type;
    const p = e.payload ?? {};
    const kind = name.startsWith('blind_') ? '盲思' : name === 'verdict_cast' ? '裁决' : '消息';
    if ((stage && stage !== e.stage) || (type && type !== kind) || name === 'blind_draft') continue;
    if (hiddenBoardAgents.has(e.sender_id)) continue;

    if (decisions.has(p.verdict_id) && name === 'verdict_cast') {
      const v = decisions.get(p.verdict_id);
      decisions.delete(p.verdict_id);
      if (q && !matchesSearch(`${v.reviewer_id} ${v.target_member_id} ${v.verdict} ${v.finding_ref ?? ''} ${v.reason}`)) continue;
      feed.append(buildVerdictRow(v, memberIds, e.id));
      continue;
    }

    if (q && !matchesSearch(`${e.sender_id} ${e.target_id ?? ''} ${p.content ?? ''} ${p.halted_reason ?? ''}`)) continue;
    feed.append(buildMessageRow(e, memberIds, isFresh));
  }
  boardInitialized = true;

  if (!type || type === '裁决') {
    for (const v of decisions.values()) {
      if (stage && v.stage !== stage) continue;
      if (hiddenBoardAgents.has(v.reviewer_id)) continue;
      if (q && !matchesSearch(`${v.reviewer_id} ${v.target_member_id} ${v.verdict} ${v.finding_ref ?? ''} ${v.reason}`)) continue;
      feed.append(buildVerdictRow(v, memberIds));
    }
  }

  if (!feed.hasChildNodes()) {
    feed.append(styled('div', 'feed-empty', q || stage || type || hiddenBoardAgents.size ? '暂无匹配筛选条件的消息' : '消息板尚无记录'));
  }
  if ($('follow').checked) scrollToBottom();
}

function scrollToBottom() {
  requestAnimationFrame(() => {
    if (selected === 1) window.scrollTo(0, document.body.scrollHeight);
  });
}

let lastY = 0;
window.onscroll = () => {
  if (selected === 1) {
    toggleClass($('board-toolbar'), 'stuck', window.scrollY > 4);
    if (window.scrollY < lastY) {
      $('follow').checked = false;
      $('latest').hidden = false;
    }
  }
  lastY = window.scrollY;
};

$('board-search').oninput = e => {
  boardSearch = e.target.value;
  renderBoard();
};
$('f-toggle').onclick = () => {
  showFilters = !showFilters;
  toggleClass($('board-filters'), 'hidden', !showFilters);
  $('f-toggle').setAttribute('aria-expanded', String(showFilters));
};
$('compose-toggle').onclick = () => {
  showComposer = !showComposer;
  toggleClass($('composer'), 'hidden', !showComposer);
  $('compose-toggle').setAttribute('aria-expanded', String(showComposer));
  if (showComposer) $('composer').querySelector?.('textarea')?.focus();
};
$('stage').onchange = $('type').onchange = () => { syncFilterIndicators(); renderBoard(); };
$('follow').onchange = () => {
  $('latest').hidden = $('follow').checked;
  if ($('follow').checked) scrollToBottom();
};
$('latest').onclick = () => {
  $('follow').checked = true;
  $('follow').onchange();
};

function renderComposer() {
  if (!state?.swarm) return;
  const hostBox = $('composer');
  const key = `${state.swarm.id}:${state.swarm.status}:${state.members.map(m => m.member_id).join(',')}`;
  if (composerRenderedKey === key) return;
  composerRenderedKey = key;

  const textarea = Object.assign(styled('textarea', 'field-textarea'), {
    placeholder: '向公开消息板发帖，支持 @成员ID 自动唤醒续聊（⌘/Ctrl + Enter 发送）…',
    ariaLabel: 'board-message',
  });
  const wakeBox = Object.assign(el('input'), { type: 'checkbox', checked: true });
  const wakeSwitch = styled('label', 'switch', wakeBox, styled('span', 'switch-track'), el('span', '自动唤醒 @成员'));
  const sendBtn = btn('发送', 'btn-primary', 'submit');

  const mentionsRow = styled(
    'div',
    'composer-mentions',
    styled('span', 'lbl', '快捷 @'),
    ...state.members.map(m => {
      const b = btn(`@${m.member_id}`, 'mention-btn');
      b.onclick = () => {
        const prefix = textarea.value && !/\s$/.test(textarea.value) ? ' ' : '';
        textarea.value += `${prefix}@${m.member_id} `;
        textarea.focus?.();
      };
      return b;
    }),
  );

  const form = styled(
    'form',
    'composer',
    mentionsRow,
    textarea,
    styled('div', 'composer-foot', wakeSwitch, styled('span', 'spacer'), sendBtn),
  );
  const disabled = state.swarm.status !== 'ACTIVE';
  textarea.disabled = wakeBox.disabled = sendBtn.disabled = disabled;

  textarea.onkeydown = e => {
    if ((e.metaKey || e.ctrlKey) && e.key === 'Enter' && !sendBtn.disabled) {
      e.preventDefault();
      form.requestSubmit?.();
    }
  };

  form.onsubmit = async e => {
    e.preventDefault();
    const content = textarea.value.trim();
    if (!content) return;
    const repo_root = state.repo_root;
    const swarm_id = state.swarm.id;
    sendBtn.disabled = true;
    try {
      const res = await request('/board/post', {
        method: 'POST',
        body: JSON.stringify({
          repo_root,
          swarm_id,
          content,
          stage: state.stage?.current || 'default',
          wake: wakeBox.checked,
          include_coordinator: true,
        }),
      });
      textarea.value = '';
      const woke = res.waking?.length ? ` · 正在唤醒 ${res.waking.map(id => '@' + id).join('、')}` : '';
      if (repo_root === state?.repo_root && swarm_id === state?.swarm?.id) {
        showToast(`已发帖 #${res.event_id}${woke}`);
        messagesDirty = true;
        loadMessages();
      }
    } catch (error) {
      if (repo_root === state?.repo_root && swarm_id === state?.swarm?.id) {
        showToast(`发帖失败：${error.message}`);
      }
    } finally {
      sendBtn.disabled = state?.swarm?.status !== 'ACTIVE';
    }
  };
  hostBox.replaceChildren(form);
}

/* ------------------------------------------------------------------ */
/* 3. Members (clean native grouped rows + click-to-expand drawer)     */
/* ------------------------------------------------------------------ */
$('member-search').oninput = e => {
  memberSearch = e.target.value;
  renderMembers();
};
$('toggle-add-member').onclick = () => {
  showAddMember = !showAddMember;
  if (showAddMember) showDefaultsPanel = false;
  syncMemberToolButtons();
  renderMemberTools(true);
};
$('toggle-defaults').onclick = () => {
  showDefaultsPanel = !showDefaultsPanel;
  if (showDefaultsPanel) showAddMember = false;
  syncMemberToolButtons();
  renderMemberTools(true);
};

function syncMemberToolButtons() {
  $('toggle-add-member').setAttribute('aria-expanded', String(showAddMember));
  $('toggle-defaults').setAttribute('aria-expanded', String(showDefaultsPanel));
}

function buildMemberDrawer(m) {
  const drawer = styled('div', 'member-drawer');
  const reason = state.swarm.status !== 'ACTIVE'
    ? `Swarm ${state.swarm.status}`
    : m.status === 'working' ? '成员工作中' : '';
  const hint = styled('small', 'hint', reason ? `${reason}，暂不可切换` : '');

  const ctl = createAgentControls({
    prefix: m.member_id,
    initialDriver: m.driver,
    initialModel: m.model,
    initialEffort: m.effort,
    restoreDriver: m.driver,
    restoreModel: m.model,
    driverAriaLabel: 'driver',
    effortAriaLabel: 'effort',
    modelAriaLabel: 'model',
    modelSelectAriaLabel: 'model-select',
    onChange: next => {
      if (!reason) {
        hint.textContent = next.driver !== m.driver ? '换厂商将清空旧会话与旧模型（留空使用本机默认）' : '';
      }
    },
  });

  const applyButton = btn('应用切换', 'btn-primary', 'submit');
  const fields = el('fieldset', ctl.modelSelect, ctl.modelInput, ctl.driver, ctl.effort, applyButton, hint);
  fields.disabled = !!reason;

  const form = el('form', fields);
  form.onsubmit = async e => {
    e.preventDefault();
    const repo_root = state.repo_root;
    const swarm_id = state.swarm.id;
    const val = ctl.getValue();
    const body = JSON.stringify({
      repo_root, swarm_id, member_id: m.member_id,
      driver: val.driver, model: val.model, effort: val.effort,
    });
    applyButton.disabled = true;
    let message;
    try {
      const result = await request('/member', { method: 'POST', body });
      message = `${m.member_id} · ${result.session_cleared ? '换厂商已清空旧会话' : '已更新'}${result.notice ? ` · ${result.notice}` : ''}`;
    } catch (error) {
      message = error.message;
    }
    applyButton.disabled = false;
    if (repo_root === state?.repo_root && swarm_id === state?.swarm?.id) showToast(message);
  };
  drawer.append(form);

  if (m.role === 'coordinator') {
    const runInput = Object.assign(styled('input', 'field-input'), {
      placeholder: `可选主控指令（默认由 ${m.driver} 领队推进当前阶段）`,
      ariaLabel: 'coordinator-instruction',
    });
    const runBtn = btn(`▶ ${m.driver} 主控执行`, 'o2-btn', 'submit');
    const runForm = styled('form', 'coord-run', runInput, runBtn);
    runInput.disabled = runBtn.disabled = !!reason;
    runForm.onsubmit = async e => {
      e.preventDefault();
      const repo_root = state.repo_root;
      const swarm_id = state.swarm.id;
      runBtn.disabled = true;
      runInput.disabled = true;
      runInput.blur?.();
      try {
        const payload = { repo_root, swarm_id, resume: true };
        if (runInput.value.trim()) payload.instruction = runInput.value.trim();
        const res = await request('/coordinator/run', { method: 'POST', body: JSON.stringify(payload) });
        runInput.value = '';
        if (repo_root === state?.repo_root && swarm_id === state?.swarm?.id) {
          showToast(`已启动主控 ${res.driver}${res.resumed ? '（续接原会话）' : '（新会话）'}`);
        }
      } catch (error) {
        const locked = state?.swarm?.status !== 'ACTIVE'
          || state?.members?.find(x => x.member_id === m.member_id)?.status === 'working';
        runInput.disabled = runBtn.disabled = Boolean(locked);
        if (repo_root === state?.repo_root && swarm_id === state?.swarm?.id) showToast(error.message);
      }
    };
    drawer.append(runForm);
  } else {
    const rmReason = state.swarm.status !== 'ACTIVE' ? `Swarm ${state.swarm.status}`
      : m.status === 'working' ? '成员工作中'
      : (m.worktree_path || m.branch_name) ? '有未清理 Worktree / 分支' : '';
    const rmBtn = btn('移出编队', 'ghost-btn btn-danger-ghost');
    rmBtn.disabled = !!rmReason;
    rmBtn.title = rmReason || '从当前 Swarm 移出该成员';
    rmBtn.onclick = async () => {
      rmBtn.disabled = true;
      const repo_root = state.repo_root;
      const swarm_id = state.swarm.id;
      try {
        await request('/member/remove', { method: 'POST', body: JSON.stringify({ repo_root, swarm_id, member_id: m.member_id }) });
        expandedMembers.delete(m.member_id);
        if (repo_root === state?.repo_root && swarm_id === state?.swarm?.id) showToast(`已移出成员 ${m.member_id}`);
      } catch (error) {
        rmBtn.disabled = false;
        if (repo_root === state?.repo_root && swarm_id === state?.swarm?.id) showToast(error.message);
      }
    };
    drawer.append(styled('div', 'form-actions', styled('span', 'form-note', m.worktree_path ? `Worktree: ${m.worktree_path}` : '空闲成员可随时移出'), styled('span', 'spacer'), rmBtn));
  }

  const onCatalog = () => ctl.refreshCatalogOptions();
  catalogListeners.add(onCatalog);
  drawer._cleanupCatalog = () => catalogListeners.delete(onCatalog);
  return drawer;
}

function renderMembers(leavingEl = null) {
  const panel = $('member-list');
  if (!state?.swarm) {
    dirtyMembers = false;
    return;
  }

  // Preserve open drawer focus when member list refreshes during editing
  const active = document.activeElement;
  const activeTag = active?.tagName;
  const editingInside = Boolean(
    active && active !== leavingEl
    && panel.contains?.(active)
    && ['INPUT', 'SELECT', 'TEXTAREA'].includes(activeTag),
  );
  if (editingInside) return;

  dirtyMembers = false;
  cleanupEditors(panel);
  const q = memberSearch.trim().toLowerCase();
  const beeApi = bees();
  const matched = state.members.filter(m => {
    if (!q) return true;
    const text = `${m.member_id} ${m.role} ${m.driver} ${m.model ?? ''} ${m.mode} ${m.branch_name ?? ''}`.toLowerCase();
    return text.includes(q);
  });

  if (!matched.length) {
    panel.replaceChildren(styled('div', 'feed-empty', '没有匹配的成员'));
    renderMemberTools();
    return;
  }

  const groups = [
    { key: 'coord', title: 'Coordinator', cls: 'o2-mgroup coord-group', items: matched.filter(m => m.role === 'coordinator') },
    { key: 'workers', title: 'Workers', cls: 'o2-mgroup', items: matched.filter(m => m.role === 'worker') },
    { key: 'verifiers', title: 'Verifiers', cls: 'o2-mgroup', items: matched.filter(m => m.role === 'verifier') },
  ].filter(g => g.items.length);

  const sections = [];
  for (const grp of groups) {
    const grid = styled('div', grp.key === 'coord' || grp.items.length <= 1 ? 'o2-mgrid single-grid' : 'o2-mgrid');
    const sec = styled('section', grp.cls, styled('div', 'o2-msec', grp.title, el('em', String(grp.items.length))), grid);
    for (const m of grp.items) {
      const isExpanded = expandedMembers.has(m.member_id);
      const itemWrap = styled('div', `member-item${isExpanded ? ' expanded' : ''}`);
      if (itemWrap.dataset) itemWrap.dataset.memberId = m.member_id;

      const av = styled('div', 'o2-mav bee');
      if (beeApi?.tileBackground) setStyle(av, 'background', beeApi.tileBackground(m.member_id));
      if (beeApi?.createBeeSprite) av.append(beeApi.createBeeSprite(m.member_id, beeApi.beePose(m.status)));
      av.append(styled('span', `o2-mavd ${m.status}`));

      const sessionText = m.session_id ? m.session_id.slice(0, 10) : '未建会话';
      const tsNode = styled('span', 'o2-mts', sessionText);
      tsNode.title = m.session_id ?? '尚无持久会话';

      const taskDesc = state.plan?.data?.tasks?.[m.member_id];
      const liveAct = m.status === 'working'
        ? liveActivityLabel(m, `正在执行 · ${STAGE_LABELS[state.stage?.current] ?? '工作中'}…`)
        : null;
      const liveStep = liveAct
        ? styled('div', `o2-live-step${liveAct.thinking ? ' thinking' : ''}`, createShimmerText(liveAct.text))
        : null;
      if (liveStep && m.activity?.text) {
        liveStep.title = `${liveAct.thinking ? 'Thinking' : 'Live action'}: ${m.activity.text}`;
      }
      const tags = styled(
        'div',
        'o2-mtags',
        styled('span', 'o2-mtag', formatAgentSummary(m)),
        styled('span', 'o2-mtag', m.mode),
        m.branch_name && styled('span', 'o2-mtag mono', m.branch_name),
      );

      const col = styled(
        'div',
        'o2-mcol',
        styled(
          'div',
          'o2-mhead',
          styled(
            'span',
            'o2-mwho',
            styled('span', 'o2-mauth', m.member_id),
            styled('span', `o2-mstat ${m.status}`, m.status),
          ),
          styled('span', 'o2-mright', tsNode),
        ),
        taskDesc && styled('div', 'o2-mrole', taskDesc),
        liveStep,
        tags,
      );

      const drawer = buildMemberDrawer(m);
      drawer.hidden = !isExpanded;

      const rowBtn = styled('div', 'o2-mrow bees', av, col);
      rowBtn.setAttribute('role', 'button');
      rowBtn.tabIndex = 0;
      rowBtn.setAttribute('aria-expanded', String(isExpanded));
      const toggle = () => {
        const next = !expandedMembers.has(m.member_id);
        if (next) expandedMembers.add(m.member_id);
        else expandedMembers.delete(m.member_id);
        drawer.hidden = !next;
        toggleClass(itemWrap, 'expanded', next);
        rowBtn.setAttribute('aria-expanded', String(next));
      };
      rowBtn.onclick = toggle;
      rowBtn.onkeydown = e => {
        if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggle(); }
      };

      itemWrap.append(rowBtn, drawer);
      grid.append(itemWrap);
    }
    sections.push(sec);
  }
  panel.replaceChildren(...sections);
  renderMemberTools();
  bees()?.snapBees?.();
}

const memberListNode = $('member-list');
const flushMembersOnFocusOut = e => {
  if (!dirtyMembers || !state?.swarm || (tabs.length && selected !== 2)) return;
  const nextTarget = e?.relatedTarget;
  if (nextTarget && memberListNode.contains?.(nextTarget)
      && ['INPUT', 'SELECT', 'TEXTAREA', 'BUTTON'].includes(nextTarget.tagName)) {
    return;
  }
  renderMembers(e?.target ?? null);
};
if (memberListNode.addEventListener) memberListNode.addEventListener('focusout', flushMembersOnFocusOut);
else memberListNode.onfocusout = flushMembersOnFocusOut;

function renderMemberTools(force = false) {
  const tools = $('member-tools');
  if (!state?.swarm) {
    cleanupEditors(tools);
    tools._renderedKey = '';
    tools._updateAutoHint = null;
    tools.replaceChildren();
    return;
  }
  const desiredMode = showAddMember ? 'add' : showDefaultsPanel ? 'defaults' : 'none';
  const key = `${desiredMode}:${state.swarm.id}:${state.swarm.status}:${defaultsRev}`;
  if (!force && tools._renderedKey === key) {
    tools._updateAutoHint?.(state.members.filter(m => m.role === 'worker').length);
    return;
  }
  cleanupEditors(tools);
  tools._renderedKey = key;
  tools._updateAutoHint = null;

  if (desiredMode === 'none') {
    tools.replaceChildren();
    return;
  }

  if (desiredMode === 'defaults') {
    const closeBtn = btn('×', 'icon-btn');
    closeBtn.title = '收起';
    closeBtn.onclick = () => { showDefaultsPanel = false; syncMemberToolButtons(); renderMemberTools(true); };
    const panel = styled(
      'div',
      'tool-panel',
      styled('div', 'tool-head', el('b', '全局默认角色 Agent 策略'), styled('span', 'spacer'), closeBtn),
      buildDefaultsEditor(),
    );
    tools.replaceChildren(panel);
    return;
  }

  // Add member panel
  const workerCount = state.members.filter(m => m.role === 'worker').length;
  const nameInput = Object.assign(styled('input', 'field-input full'), {
    placeholder: '成员 ID（小写字母、数字、- 或 _，如 backend / frontend / v2）',
    ariaLabel: 'new-member-id',
  });
  const roleSel = makeSelect('new-role', ['worker:write', 'verifier:readonly', 'verifier:verify'], 'worker:write', {
    'worker:write': 'worker · 隔离施工 (write)',
    'verifier:readonly': 'verifier · 只读审查 V1 (readonly)',
    'verifier:verify': 'verifier · 测试回归 V2 (verify)',
  });
  const parseRoleMode = () => {
    const [role, mode] = roleSel.value.split(':');
    return { role, mode };
  };
  const autoHint = styled('p', 'form-note full');
  const ctl = createAgentControls({
    prefix: 'new',
    initialDriver: '',
    initialModel: null,
    initialEffort: null,
    allowAutoDriver: true,
    onChange: () => syncAuto(),
  });
  const addBtn = btn('添加入队', 'btn-primary', 'submit');
  const syncAuto = (count = state.members.filter(m => m.role === 'worker').length) => {
    const val = ctl.getValue();
    const { role, mode } = parseRoleMode();
    const auto = !val.driver;
    const picked = pickDefault(role, count);
    autoHint.textContent = auto
      ? `自动分配 (${mode})：${formatAgentSummary(picked)}${role === 'worker' ? `（轮换池 #${(count % roleDefaults.worker_pool.length) + 1}）` : ''}`
      : `手动指定 (${mode})：${formatAgentSummary(val)}`;
  };
  roleSel.onchange = () => syncAuto();
  syncAuto(workerCount);

  const addFields = styled(
    'fieldset',
    'cfg-grid',
    nameInput, roleSel, ctl.driver, ctl.modelSelect, ctl.modelInput, ctl.effort, addBtn, autoHint,
  );
  addFields.disabled = state.swarm.status !== 'ACTIVE';
  const addForm = el('form', addFields);
  addForm.onsubmit = async e => {
    e.preventDefault();
    const member_id = nameInput.value.trim();
    if (!member_id) { showToast('请输入成员 ID（小写字母、数字、- 或 _）'); return; }
    const repo_root = state.repo_root;
    const swarm_id = state.swarm.id;
    const val = ctl.getValue();
    const { role, mode } = parseRoleMode();
    const payload = { repo_root, swarm_id, member_id, role, mode };
    if (val.driver) {
      payload.driver = val.driver;
      payload.model = val.model;
      payload.effort = val.effort;
    }
    addBtn.disabled = true;
    try {
      const added = await request('/member/add', { method: 'POST', body: JSON.stringify(payload) });
      nameInput.value = '';
      if (repo_root === state?.repo_root && swarm_id === state?.swarm?.id) {
        showToast(`已添加 ${added.member_id}（${formatAgentSummary(added)}）`);
      }
    } catch (error) {
      if (repo_root === state?.repo_root && swarm_id === state?.swarm?.id) showToast(error.message);
    } finally {
      addBtn.disabled = false;
    }
  };

  const onCatalog = () => { ctl.refreshCatalogOptions(); syncAuto(); };
  catalogListeners.add(onCatalog);

  const closeBtn = btn('×', 'icon-btn');
  closeBtn.title = '收起';
  closeBtn.onclick = () => { showAddMember = false; syncMemberToolButtons(); renderMemberTools(true); };

  const panel = styled(
    'div',
    'tool-panel',
    styled('div', 'tool-head', el('b', '动态添加成员'), small(state.swarm.status === 'ACTIVE' ? '实时入队' : `Swarm ${state.swarm.status}`), styled('span', 'spacer'), closeBtn),
    addForm,
  );
  panel._cleanupCatalog = () => catalogListeners.delete(onCatalog);
  tools._updateAutoHint = syncAuto;
  tools.replaceChildren(panel);
}

/* ------------------------------------------------------------------ */
/* 4. Diff Tab                                                         */
/* ------------------------------------------------------------------ */
async function loadDiffs(force = false) {
  if (!state?.swarm || selected !== 4 || (!force && (diffsLoading || (!diffsDirty && diffsData)))) return;
  const gen = ++diffsGen;
  diffsLoading = true;
  diffsDirty = false;
  const q = swarmQuery();
  const member = $('diff-member').value;
  if (member) q.set('member_id', member);
  q.set('max_bytes', String(diffsMaxBytes));
  try {
    const data = await request('/diffs?' + q);
    if (gen !== diffsGen) return;
    diffsData = data;
    const prev = $('diff-member').value;
    const wtMembers = state.members.filter(m => m.worktree_path).map(m => m.member_id);
    $('diff-member').replaceChildren(opt('全部 Worktree', ''), ...wtMembers.map(id => opt(id, id)));
    if (wtMembers.includes(prev)) $('diff-member').value = prev;
    toggleClass($('diff-member'), 'set', Boolean($('diff-member').value));
    renderDiffs();
  } catch (e) {
    if (gen === diffsGen) $('diff-list').replaceChildren(styled('div', 'feed-empty', `读取 Diff 失败：${e.message}`));
  } finally {
    if (gen === diffsGen) diffsLoading = false;
  }
}

function renderDiffLines(diffText) {
  const pre = styled('div', 'diff-view');
  for (const line of diffText.split('\n')) {
    const cls = line.startsWith('diff --git ') || line.startsWith('+++ ') || line.startsWith('--- ') ? 'diff-line diff-file'
      : line.startsWith('@@') ? 'diff-line diff-hunk'
      : line.startsWith('+') ? 'diff-line diff-add'
      : line.startsWith('-') ? 'diff-line diff-del' : 'diff-line';
    pre.append(styled('div', cls, line));
  }
  return pre;
}

function snapshotDiffDetails(container) {
  for (const child of container?.children ?? []) {
    if (child?._diffMemberId) diffDetailsOpen.set(child._diffMemberId, Boolean(child.open));
    if (child?.children) snapshotDiffDetails(child);
  }
}

function renderDiffs() {
  const list = $('diff-list');
  if (!state?.swarm) return;
  snapshotDiffDetails(list);
  if (!diffsData) {
    list.replaceChildren(styled('div', 'feed-empty', '正在读取 Worktree Diff…'));
    return;
  }
  if (!diffsData.diffs?.length) {
    list.replaceChildren(styled('div', 'feed-empty', '暂无活跃 Worktree，Worker 进入隔离施工后将在此展示提交与 Diff。'));
    return;
  }
  const beeApi = bees();
  const cards = diffsData.diffs.map(item => {
    const av = beeApi?.createBeeAvatar ? beeApi.createBeeAvatar(item.member_id, 'msg-av bee', 'landed') : null;
    const head = styled(
      'div',
      'diff-head',
      av,
      el('b', item.member_id),
      styled('span', 'o2-mtag', item.driver),
      styled('span', 'stat-add', `+${item.stats.added}`),
      styled('span', 'stat-del', `-${item.stats.removed}`),
      styled('span', 'o2-mtag', `${item.stats.files} 文件`),
      styled('span', 'spacer'),
      styled('span', `o2-mstat ${item.status}`, item.status),
    );
    const body = [
      head,
      styled('div', 'o2-mtags', styled('span', 'o2-mtag mono', `${item.branch_name || '—'} · base ${String(diffsData.base_commit || '').slice(0, 8)}`)),
    ];
    if (item.error) body.push(styled('p', 'form-note', `读取异常：${item.error}`));
    if (item.commits?.length) {
      body.push(styled('div', 'o2-mtags', ...item.commits.map(c => styled('span', 'o2-mtag mono', c))));
    }
    if (item.untracked_files?.length) {
      body.push(styled('div', 'o2-mtags', ...item.untracked_files.map(f => styled('span', 'o2-mtag', `未跟踪: ${f}`))));
    }
    if (item.diff) {
      const details = el(
        'details',
        el('summary', `查看 Diff（${Math.ceil(item.total_bytes / 1024)} KiB${item.truncated ? ' · 已截断' : ''}）`),
        renderDiffLines(item.diff),
      );
      const defaultOpen = diffsData.diffs.length === 1;
      details.open = diffDetailsOpen.has(item.member_id) ? diffDetailsOpen.get(item.member_id) : defaultOpen;
      details._diffMemberId = item.member_id;
      details.ontoggle = () => { diffDetailsOpen.set(item.member_id, Boolean(details.open)); };
      body.push(details);
      if (item.truncated && diffsMaxBytes < 262144) {
        const more = btn('展开更大 Diff (256 KiB)', 'ghost-btn');
        more.onclick = () => { diffsMaxBytes = 262144; loadDiffs(true); };
        body.push(more);
      }
    } else if (!item.error) {
      body.push(styled('p', 'form-note', '相对基线暂无已跟踪文件 Diff。'));
    }
    return styled('article', 'diff-card', ...body);
  });
  list.replaceChildren(...cards);
}

$('diff-member').onchange = () => loadDiffs(true);
$('diff-refresh').onclick = () => loadDiffs(true);

/* ------------------------------------------------------------------ */
/* 5. Raw Tab (on-demand read-only snapshot with segmented slices)     */
/* ------------------------------------------------------------------ */
function renderRawSlice() {
  const pre = $('json');
  const meta = $('raw-meta');
  if (!rawData) {
    pre.textContent = '正在读取只读快照…';
    meta.textContent = '';
    return;
  }
  let target = rawData;
  if (rawSlice === 'swarm') target = rawData.tables?.swarm ?? null;
  else if (rawSlice === 'members') target = rawData.tables?.members ?? [];
  else if (rawSlice === 'events') target = rawData.tables?.board_events ?? [];
  else if (rawSlice === 'verdicts') target = rawData.tables?.audit_verdicts ?? [];
  else if (rawSlice === 'plan') target = rawData.plan ?? null;

  const text = JSON.stringify(target, null, 2);
  pre.textContent = text;
  meta.textContent = `${rawData.repo_root ?? ''} · ${(new Blob([text]).size / 1024).toFixed(1)} KiB${rawData.truncated ? ' · 最新 500 条事件' : ''}`;
}

async function loadRaw(force = false) {
  const version = state?.version ?? null;
  if (!force && rawData && rawData.swarm_id === state?.swarm?.id && rawVersion === version) {
    renderRawSlice();
    return;
  }
  const ticket = rawRequest = {};
  $('json').textContent = '正在读取只读快照…';
  try {
    const raw = await request('/raw?' + (state?.swarm ? swarmQuery() : watch?.query.slice(1) ?? ''));
    if (ticket === rawRequest) {
      rawData = raw;
      rawVersion = version;
      renderRawSlice();
    }
  } catch (e) {
    if (ticket === rawRequest) $('json').textContent = `读取失败：${e.message}`;
  }
}

const rawSegButtons = $('raw-segments')?.querySelectorAll?.('button') ?? [];
rawSegButtons.forEach(b => {
  b.onclick = () => {
    rawSlice = b.dataset?.raw || 'all';
    rawSegButtons.forEach(x => {
      const on = x === b;
      toggleClass(x, 'on', on);
      x.setAttribute('aria-pressed', String(on));
    });
    renderRawSlice();
  };
});
$('raw-refresh').onclick = () => loadRaw(true);
$('copy').onclick = async () => {
  const lbl = $('copy-label');
  try {
    await navigator.clipboard.writeText($('json').textContent);
    lbl.textContent = '已复制';
    setTimeout(() => { lbl.textContent = '复制'; }, 1600);
  } catch {
    lbl.textContent = '请手动复制';
  }
};

/* ------------------------------------------------------------------ */
/* Self-healing script & visibility recovery for AGY cold starts       */
/* ------------------------------------------------------------------ */
const scriptRetries = new Map();
function ensureScript(path, readyCheck, onReady) {
  if (readyCheck() || !document.head?.appendChild) return;
  const info = scriptRetries.get(path) ?? { attempts: 0, loading: false };
  if (info.loading || info.attempts >= 3) return;
  info.loading = true;
  info.attempts++;
  scriptRetries.set(path, info);
  const tag = document.createElement('script');
  tag.src = `${path}?_sidecar_retry=${info.attempts}`;
  tag.onload = () => {
    info.loading = false;
    if (readyCheck()) onReady();
  };
  tag.onerror = () => {
    info.loading = false;
    if (info.attempts < 3) {
      setTimeout(() => ensureScript(path, readyCheck, onReady), [500, 1500, 3000][info.attempts - 1] ?? 3000);
    }
  };
  document.head.appendChild(tag);
}
function ensureRuntimeScripts() {
  ensureScript('/bees.js', () => Boolean(globalThis.xSwarmBees), () => {
    if (state?.swarm) {
      renderOverview();
      renderMembers();
      if (selected === 1) renderBoard();
      if (selected === 3) show(3);
    }
  });
  ensureScript('/graph.js', () => Boolean(globalThis.xSwarmDrawGraph || globalThis.drawGraph), () => {
    if (state?.swarm && selected === 3) show(3);
  });
}
ensureRuntimeScripts();

function recoverOnResume() {
  syncTheme();
  ensureRuntimeScripts();
  if (!defaultsLoaded) { defaultsRetryAttempt = 0; loadDefaults(); }
  if (!catalogLoaded) { catalogRetryAttempt = 0; loadCatalog(); }
  watch?.recover?.();
  if (state?.swarm && !board && (selected === 1 || selected === 3)) {
    messagesDirty = true;
    loadMessages();
  }
}
document.addEventListener?.('visibilitychange', () => {
  if (document.visibilityState === 'visible') recoverOnResume();
});
window.addEventListener('pageshow', recoverOnResume);

/* ------------------------------------------------------------------ */
/* Bootstrap workspace discovery                                       */
/* ------------------------------------------------------------------ */
let bootstrapTimer;
let hasWorkspacePush = false;
function onWorkspaces(uris) {
  hasWorkspacePush = true;
  clearTimeout(bootstrapTimer);
  connect(uris);
}

if (params.has('repo_root') || !host?.getWorkspaceUris) {
  connect([]);
} else {
  host.onWorkspaceChange(onWorkspaces);
  host.getWorkspaceUris().then(uris => { if (!hasWorkspacePush) onWorkspaces(uris); });
  if (typeof EventSource !== 'undefined') {
    bootstrapTimer = setTimeout(() => { if (!watch) connect([]); }, 400);
  }
}

window.addEventListener('error', e => {
  if (/ResizeObserver loop/i.test(String(e.message ?? ''))) return;
  showToast(`前端异常：${e.message}`);
});
window.addEventListener('pagehide', () => {
  clearTimeout(bootstrapTimer);
  clearTimeout(toastTimer);
  clearTimeout(defaultsRetryTimer);
  clearTimeout(catalogRetryTimer);
  $('graph')._stopReplay?.();
  resetMessages();
  watch?.stop();
});
