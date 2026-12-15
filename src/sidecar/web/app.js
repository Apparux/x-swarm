import { drawGraph } from './graph.js';

const $ = id => document.getElementById(id);
function el(tag, ...children) {
  const node = document.createElement(tag);
  node.append(...children.filter(c => c != null));
  return node;
}
const styled = (tag, cls, ...children) => Object.assign(el(tag, ...children), { className: cls });
const row = (...children) => styled('div', 'row', ...children);
const card = (...children) => el('article', ...children);
const small = text => el('small', text);
const badge = text => styled('span', 'badge', text);
const dot = m => styled('span', `dot ${m.status}`, m.status);
const tabs = [...document.querySelectorAll('[role=tab]')];
const params = new URLSearchParams(window.__ANTIGRAVITY_SIDECAR_SEARCH__ || location.search), host = window.sidecar;
let state, board, selected = 0, watch, messageRetry, rawRequest, focusMember;
let messagesGen = 0, messagesLoading = false, messagesDirty = false, messagesForceFull = false;

const html = document.documentElement, dark = matchMedia('(prefers-color-scheme: dark)');
function theme() {
  const bg = getComputedStyle(document.body).backgroundColor;
  const scale = bg.startsWith('color(') ? 1 : 255;
  const channels = scale === 1 ? bg.slice(bg.indexOf(' ') + 1) : bg;
  const [r, g, b] = (channels.match(/[\d.]+/g) ?? []).map(n => Number(n) / scale);
  const isDark = getComputedStyle(html).getPropertyValue('--background') ? .2126*r + .7152*g + .0722*b < .5 : dark.matches;
  html.dataset.theme = isDark ? 'dark' : 'light';
}
new MutationObserver(theme).observe(html, { attributes: true, attributeFilter: ['style'] });
dark.onchange = theme;
theme();
const header = document.querySelector('header');
new ResizeObserver(() => html.style.setProperty('--header-height', header.offsetHeight + 'px')).observe(header);

async function request(path, options) {
  const headers = { 'Content-Type': 'application/json' };
  if (params.has('token')) headers['X-Sidecar-Token'] = params.get('token');
  const response = await (host?.fetch ?? fetch)('/api/swarm' + path, { headers, ...options });
  const data = await response.json();
  if (!response.ok) throw Object.assign(new Error(data.message ?? data.error), { status: response.status });
  return data;
}
function live(mode) {
  $('live').textContent = mode ? `Live · ${mode}` : 'Offline';
  $('live').classList.toggle('online', !!mode);
}
function connect(uris) {
  const q = new URLSearchParams();
  if (params.has('repo_root')) q.set('repo_root', params.get('repo_root'));
  else for (const uri of uris) {
    try {
      const url = new URL(uri);
      if (url.protocol === 'file:' && !url.hostname) q.append('workspace', decodeURIComponent(url.pathname));
    } catch { /* Ignore non-local or malformed workspace URIs. */ }
  }
  if (params.has('swarm_id')) q.set('swarm_id', params.get('swarm_id'));
  const query = '?' + q;
  if (watch?.query === query) return;
  watch?.stop();
  let stream, poll, retry, reconnect, errors = 0, pending = false;
  function stop() { stream?.close(); clearInterval(poll); clearInterval(retry); clearTimeout(reconnect); }
  const current = watch = { query, stop };
  live();
  apply(null);
  async function refresh() {
    if (pending) return;
    pending = true;
    try {
      const data = await request(query);
      if (current === watch && poll) { live('Poll'); apply(data); }
    } catch { if (current === watch && poll) live(); }
    finally { pending = false; }
  }
  function subscribe() {
    stream?.close();
    const source = stream = new EventSource('/api/swarm/events' + query);
    for (const type of ['snapshot', 'update']) source.addEventListener(type, e => {
      if (current !== watch || source !== stream) return;
      clearInterval(poll); clearInterval(retry); poll = retry = null;
      errors = 0;
      live('SSE');
      const data = JSON.parse(e.data);
      apply(type === 'snapshot' ? data : data.swarm);
    });
    source.onerror = () => {
      if (current !== watch || source !== stream) return;
      if (!poll) live();
      if (++errors < 3) {
        if (source.readyState === EventSource.CLOSED) reconnect = setTimeout(subscribe, 1000);
        return;
      }
      source.close();
      if (!poll) {
        poll = setInterval(refresh, 2500);
        retry = setInterval(subscribe, 30000);
        refresh();
      }
    };
  }
  subscribe();
}

function resetMessages() {
  messagesGen++;
  clearTimeout(messageRetry);
  board = messageRetry = null;
  messagesLoading = messagesDirty = messagesForceFull = false;
}
function apply(data) {
  const reset = !data || data.repo_root !== state?.repo_root || data.swarm?.id !== state?.swarm?.id;
  if (!reset && data.version === state.version && data.reason === state.reason) return;
  if (reset) {
    resetMessages();
    focusMember = null;
    for (const id of ['overview', 'feed', 'graph']) $(id).replaceChildren();
    $('latest').hidden = true;
    $('notice').textContent = '';
    $('members').replaceChildren();
    $('stage').value = $('type').value = '';
    $('follow').checked = true;
    closeRaw();
  }
  if (data?.swarm) {
    if (reset || state.counts.blind_locked !== data.counts.blind_locked) messagesForceFull = true;
    if (messagesForceFull || state.counts.events !== data.counts.events || state.counts.verdicts !== data.counts.verdicts) {
      messagesDirty = true;
    }
  }
  state = data;
  $('repo').textContent = data?.repo_root?.split('/').pop() || '未选工作区';
  $('repo').title = data?.repo_root ?? '';
  $('title').textContent = $('title').title = data?.plan.data?.goal.title || data?.swarm?.goal || '协作看板';
  $('status').textContent = data?.swarm?.status ?? '';
  $('status').className = 'badge ' + (data?.swarm?.status ?? '');
  $('empty').hidden = !!data?.swarm;
  $('empty').firstChild.textContent = ({ NO_BOARD: '尚未建库', NO_SWARM: '等待建队' })[data?.reason] ?? '等待工作区';
  const counts = [data?.plan.data?.threads.length ?? 0, data?.counts.events, data?.members.length, data?.members.length];
  tabs.forEach((tab, i) => tab.querySelector('b').textContent = data?.swarm ? counts[i] : '');
  if (data?.swarm) {
    renderOverview();
    renderMembers();
  }
  show(selected, reset);
}
function query() { return new URLSearchParams({ repo_root: state.repo_root, swarm_id: state.swarm.id }); }
async function loadMessages(attempt = 0) {
  if (!messagesDirty || messagesLoading || messageRetry || (selected !== 1 && selected !== 3)) return;
  const gen = messagesGen, full = !board || messagesForceFull, q = query(), events = [];
  messagesLoading = true;
  messagesDirty = messagesForceFull = false;
  q.set('limit', '500');
  q.set('after_id', full ? 0 : board.next_after_id);
  try {
    let page;
    do {
      page = await request('/messages?' + q);
      if (gen !== messagesGen) return;
      if (page.empty) throw new Error(page.reason || 'Empty board');
      events.push(...page.events);
      q.set('after_id', page.next_after_id);
    } while (page.truncated);
    board = { ...page, events: full ? events : board.events.concat(events) };
    if ($('notice').textContent.startsWith('读板失败：')) $('notice').replaceChildren();
    const stages = new Set([...board.events, ...board.verdicts].map(e => e.stage));
    const prev = $('stage').value;
    $('stage').replaceChildren(new Option('全部阶段', ''), ...Array.from(stages, s => new Option(s, s)));
    if (stages.has(prev)) $('stage').value = prev;
  } catch (e) {
    if (gen !== messagesGen) return;
    messagesDirty = true;
    messagesForceFull ||= full;
    if (attempt < 2 && (!e.status || e.status >= 500)) {
      messageRetry = setTimeout(() => { messageRetry = null; loadMessages(attempt + 1); }, 500 * (attempt + 1));
    } else {
      const retry = el('button', '重试');
      retry.onclick = () => loadMessages();
      $('notice').replaceChildren(`读板失败：${e.message} `, retry);
    }
    return;
  } finally {
    if (gen === messagesGen) messagesLoading = false;
  }
  // Publish this complete page set before consuming any coalesced updates.
  show(selected);
}
function show(index, redrawBoard = true) {
  selected = index;
  tabs.forEach((tab, i) => {
    tab.tabIndex = i === index ? 0 : -1;
    tab.setAttribute('aria-selected', i === index);
    $(tab.getAttribute('aria-controls')).hidden = i !== index || !state?.swarm;
  });
  if (!state?.swarm) return;
  if (index === 1 && redrawBoard) renderBoard();
  if (index === 3) {
    $('graph').replaceChildren('读取关系…');
    if (board) drawGraph($('graph'), state.members, board, focusMember, id => { focusMember = id; });
  }
  loadMessages();
}
tabs.forEach((tab, i) => {
  tab.onclick = () => { window.scrollTo(0, 0); show(i); };
  tab.onkeydown = e => {
    const next = { ArrowLeft: (i + 3) % 4, ArrowRight: (i + 1) % 4, Home: 0, End: 3 }[e.key];
    if (next != null) { e.preventDefault(); tabs[next].focus(); tabs[next].click(); }
  };
});

function renderOverview() {
  const { stage, circuit_breaker: breaker, plan, members, counts } = state;
  const steps = ['DESIGN_BLIND', 'PRE_AUDIT', 'EXECUTION', 'FINAL_AUDIT', 'COMPLETED'];
  const n = stage.current === 'READY_TO_FINISH' ? 4 : steps.indexOf(stage.current) + 1;
  const meter = (value, max, title) => Object.assign(el('progress'), { max, value, title, ariaLabel: title });
  const main = card(row(el('strong', stage.current), small(`Worktree · ${stage.open_worktrees}`)),
    meter(n, 5, stage.current), styled('div', 'steps', ...['盲思', '预审', '执行', '终审', '完成'].map((s, i) =>
      el(i + 1 === n ? 'strong' : 'span', s))), styled('h3', 'rule', '审计门禁 · ACCEPT_FIX 轮次'));
  for (const s of breaker.stages) {
    const label = `${s.accept_fix_rounds}/${breaker.limit}`;
    main.append(row(el('span', s.stage), small(s.approved ? '✓ APPROVE' : '○ 待放行'), el('strong', label)),
      meter(s.accept_fix_rounds, breaker.limit, `${s.stage} · ${label} · ${s.rounds.join(', ')}`));
  }
  const banner = breaker.halted ? styled('article', 'alert', el('strong', '⚠ HALTED · 已熔断'),
    el('p', breaker.halted_reason), '请人工拍板重置、换人重做或授权清理。')
    : small(`${counts.working}/${members.length} 工作中 · ${counts.blind_locked} 份隔离草案 · ${counts.verdicts} 条裁决`);
  const goal = card(el('h2', plan.data?.goal.title || state.swarm.goal), el('p', plan.data?.goal.line));
  if (!plan.data) goal.append(small(`plan.json · ${plan.status}，当前显示消息板目标与成员。`));
  const list = $('overview');
  list.replaceChildren(banner, main, goal);
  const threads = plan.data?.threads ?? [{ title: '成员', tasks: members.map(m => m.member_id) }];
  for (const thread of threads) {
    const block = card(el('h2', thread.title), thread.goal && el('p', thread.goal));
    for (const id of thread.tasks) {
      const m = members.find(m => m.member_id === id);
      block.append(styled('div', 'chips', styled('span', 'chip', id, ' · ', m ? dot(m) : '未入队'), plan.data?.tasks[id]));
    }
    list.append(block);
  }
}

function blind(group) {
  const box = card(row(el('strong', group.blind_group), badge(group.locked ? '⛨ 隔离锁定中' : '✓ 已开牌')),
    small(`${group.stage} · R${group.round} · 已提交 ${group.submitted_members.join('、')}`));
  if (group.locked) box.append('隔离中，等待 blind_reveal 开牌');
  else box.append(styled('div', 'compare', ...group.drafts.map(d => {
    const text = d.content ?? '';
    return card(el('strong', d.sender_id), text.length <= 280 ? el('p', text)
      : el('div', el('p', text.slice(0, 280)), el('details', el('summary', '展开全文'), el('p', text.slice(280)))));
  })));
  return box;
}
function verdict(v) {
  return styled('article', `verdict ${v.verdict}`, el('strong', v.verdict),
    small(`${v.stage} · R${v.round} · ${v.finding_ref ?? '—'}`), `${v.reviewer_id} → ${v.target_member_id}`, el('p', v.reason));
}
function renderBoard() {
  const feed = $('feed'), type = $('type').value, stage = $('stage').value;
  feed.replaceChildren();
  if (!board) return feed.append('读取消息…');
  if (!type || type === '盲思') for (const g of board.blind_groups) if (!stage || stage === g.stage) feed.append(blind(g));
  const decisions = new Map(board.verdicts.map(v => [v.id, v]));
  for (const e of board.events) {
    const name = e.event_type, p = e.payload;
    const kind = name.startsWith('blind_') ? '盲思' : name === 'verdict_cast' ? '裁决' : '消息';
    if ((stage && stage !== e.stage) || (type && type !== kind) || name === 'blind_draft') continue;
    if (decisions.has(p.verdict_id) && name === 'verdict_cast') {
      feed.append(verdict(decisions.get(p.verdict_id)));
      decisions.delete(p.verdict_id);
      continue;
    }
    const target = e.target_id ? ` → ${e.target_id}` : '';
    feed.append(card(row(el('strong', e.sender_id + target), badge(name)),
      small(`${e.stage} · R${e.round} · ${e.created_at}`), el('p', p.content ?? p.halted_reason ?? JSON.stringify(p))));
  }
  if (!type || type === '裁决') for (const v of decisions.values()) if (!stage || v.stage === stage) feed.append(verdict(v));
  if (!feed.hasChildNodes()) feed.append('暂无匹配的消息');
  if ($('follow').checked) bottom();
}
function bottom() { requestAnimationFrame(() => { if (selected === 1) window.scrollTo(0, document.body.scrollHeight); }); }
let lastY = 0;
window.onscroll = () => {
  if (selected === 1 && scrollY < lastY) { $('follow').checked = false; $('latest').hidden = false; }
  lastY = scrollY;
};
$('stage').onchange = $('type').onchange = renderBoard;
$('follow').onchange = () => { $('latest').hidden = $('follow').checked; if ($('follow').checked) bottom(); };
$('latest').onclick = () => { $('follow').checked = true; $('follow').onchange(); };

function renderMembers() {
  const panel = $('members');
  state.members.forEach((m, i) => {
    const signature = JSON.stringify([m, state.swarm.status]);
    const old = panel.children[i];
    if (old?.signature === signature) return;
    const session = Object.assign(small(m.session_id?.slice(0, 12) || '未建会话'), { title: m.session_id ?? '' });
    const box = card(row(el('strong', m.member_id), badge(m.role), badge(m.mode), dot(m)),
      row(el('span', [m.driver, m.model || 'default', m.effort || 'default'].join(' · ')), session),
      m.branch_name && small(m.branch_name), m.worktree_path && small(m.worktree_path));
    box.signature = signature;
    const select = (label, values, value) => Object.assign(el('select', ...values.map(v => new Option(v || 'default', v))),
      { value: value ?? '', ariaLabel: label });
    const driver = select('driver', ['agy', 'claude', 'codex'], m.driver);
    const effort = select('effort', ['', 'none', 'low', 'medium', 'high', 'xhigh', 'max'], m.effort);
    const model = Object.assign(el('input'), { value: m.model ?? '', placeholder: '模型（留空用默认值）', ariaLabel: 'model' });
    model.setAttribute('list', 'models');
    const applyButton = el('button', '应用'), hint = small('');
    const fields = el('fieldset', model, driver, effort, applyButton, hint), form = el('form', fields);
    const reason = state.swarm.status !== 'ACTIVE' ? `Swarm ${state.swarm.status}` : m.status === 'working' ? '成员工作中' : '';
    fields.disabled = !!reason;
    hint.textContent = reason ? `${reason}，暂不可切换` : '';
    let modelEdited = false;
    model.oninput = () => { modelEdited = true; };
    driver.onchange = () => {
      const switched = driver.value !== m.driver;
      if (!modelEdited) model.value = switched ? '' : m.model ?? '';
      hint.textContent = switched ? '换厂商将清空旧会话与旧模型（留空使用默认值）' : '';
    };
    form.onsubmit = async e => {
      e.preventDefault();
      const repo_root = state.repo_root, swarm_id = state.swarm.id;
      const body = JSON.stringify({ repo_root, swarm_id, member_id: m.member_id,
        driver: driver.value, model: model.value.trim() || null, effort: effort.value || null });
      applyButton.disabled = true;
      let message;
      try {
        const result = await request('/member', { method: 'POST', body });
        message = `${m.member_id} · ${result.session_cleared ? '换厂商已清空旧会话' : '已更新'} ${result.notice ?? ''}`;
      } catch (error) { message = error.message; }
      applyButton.disabled = false;
      if (repo_root === state?.repo_root && swarm_id === state?.swarm?.id) $('notice').textContent = message;
    };
    box.append(form);
    if (old) old.replaceWith(box); else panel.append(box);
  });
  while (panel.childElementCount > state.members.length) panel.lastChild.remove();
}

function closeRaw() {
  rawRequest = null;
  $('drawer').hidden = true;
  $('raw').setAttribute('aria-expanded', 'false');
  $('json').textContent = '';
}
$('close').onclick = closeRaw;
$('raw').onclick = async () => {
  if (!$('drawer').hidden) return closeRaw();
  const ticket = rawRequest = {};
  $('raw').setAttribute('aria-expanded', 'true');
  $('drawer').hidden = false;
  $('copy').textContent = '复制';
  try {
    const raw = await request('/raw?' + (state?.swarm ? query() : watch?.query.slice(1) ?? ''));
    if (ticket === rawRequest) $('json').textContent = JSON.stringify(raw, null, 2);
  } catch (e) { if (ticket === rawRequest) $('json').textContent = e.message; }
};
$('copy').onclick = async () => {
  try { await navigator.clipboard.writeText($('json').textContent); $('copy').textContent = '已复制'; }
  catch { $('copy').textContent = '请手动复制'; }
};
if (params.has('repo_root') || !host?.getWorkspaceUris) connect([]);
else {
  host.onWorkspaceChange(connect);
  host.getWorkspaceUris().then(uris => { if (!watch) connect(uris); });
}
window.addEventListener('pagehide', () => {
  resetMessages();
  watch?.stop();
});
