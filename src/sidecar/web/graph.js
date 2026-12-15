function svg(tag, attrs, text) {
  const node = document.createElementNS('http://www.w3.org/2000/svg', tag);
  for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, value);
  if (text != null) node.textContent = text;
  return node;
}

export function drawGraph(container, members, board, selected, onSelect) {
  const nodes = new Map(), edges = new Map();
  let y = 44;
  for (const role of ['coordinator', 'worker', 'verifier']) {
    const layer = members.filter(m => m.role === role);
    for (let i = 0; i < layer.length; i += 2) {
      const pair = layer.slice(i, i + 2);
      pair.forEach((m, j) => nodes.set(m.member_id, { m, x: pair.length === 1 ? 168 : j ? 250 : 86, y }));
      y += 116;
    }
  }
  function add(from, to, verdict) {
    if (!nodes.has(from) || !nodes.has(to)) return;
    const key = `${from}:${to}:${!!verdict}`;
    edges.set(key, { from, to, verdict, count: (edges.get(key)?.count ?? 0) + 1 });
  }
  for (const e of board.events) if (e.event_type === 'message' || e.event_type === 'user_feedback') add(e.sender_id, e.target_id);
  for (const v of board.verdicts) add(v.reviewer_id, v.target_member_id, v.verdict);
  const graph = svg('svg', { viewBox: `0 0 336 ${Math.max(90, y - 62)}`, 'aria-label': '成员协作关系' });
  const arrow = svg('marker', { id: 'arrow', markerWidth: 6, markerHeight: 6, refX: 5, refY: 3, orient: 'auto' });
  arrow.append(svg('path', { d: 'M0 0 L6 3 0 6 Z', fill: 'var(--muted)' }));
  graph.append(arrow);
  const legend = document.createElement('small'), info = document.createElement('div');
  legend.textContent = '━━▶ 定向消息　┄┄▶ 裁决 · 数字为次数';
  info.setAttribute('role', 'status');
  const details = document.createElement('details'), summary = document.createElement('summary'), table = document.createElement('table');
  summary.textContent = '关系明细';
  details.append(summary, table);
  for (const edge of edges.values()) {
    const { from, to, verdict, count } = edge, a = nodes.get(from), b = nodes.get(to);
    const g = edge.node = svg('g', { class: verdict ? `edge verdict ${verdict}` : 'edge' });
    const dir = Math.sign(b.y - a.y), offset = (verdict ? 23 : 7) * (dir || 1);
    let x = (a.x + b.x) / 2 + offset, mid = (a.y + b.y) / 2, d;
    if (from === to) {
      mid += 40;
      d = `M${a.x - 35} ${a.y + 24} q35 37 70 2`;
    } else if (!dir) {
      const side = Math.sign(b.x - a.x);
      mid -= side * (33 + offset / 2);
      d = `M${a.x + 30*side} ${a.y - 24*side} Q168 ${2*mid - a.y + 24*side} ${b.x - 30*side} ${b.y - 26*side}`;
    } else if (Math.abs(b.y - a.y) > 116) {
      // Route long edges outside the intermediate member rows.
      x = dir > 0 ? (verdict ? 16 : 7) : (verdict ? 320 : 329);
      d = `M${a.x + offset} ${a.y + 24*dir} L${x} ${a.y + 54*dir} V${b.y - 54*dir} L${b.x + offset} ${b.y - 27*dir}`;
    } else {
      d = `M${a.x + offset} ${a.y + 24*dir} L${b.x + offset} ${b.y - 27*dir}`;
    }
    const kind = verdict ? `裁决 · 最近 ${verdict}` : '消息';
    g.append(svg('title', {}, `${from} → ${to} · ${kind} × ${count}`),
      svg('path', { d, 'marker-end': 'url(#arrow)' }), svg('text', { x, y: mid + 4 }, count));
    graph.append(g);
    const tr = table.insertRow();
    for (const item of [from, '→', to, kind, count]) tr.insertCell().textContent = item;
  }
  function highlight(id) {
    selected = id;
    let mentions = 0, verdicts = 0;
    for (const e of edges.values()) {
      const active = !id || id === e.from || id === e.to;
      e.node.classList.toggle('dim', !active);
      if (active) { if (e.verdict) verdicts += e.count; else mentions += e.count; }
    }
    for (const [key, node] of nodes) node.element.setAttribute('aria-pressed', id === key);
    info.textContent = `${id || '全队'} · 点名 ${mentions} · 裁决 ${verdicts}`;
  }
  for (const [id, node] of nodes) {
    const { m, x, y } = node;
    const g = node.element = svg('g', { transform: `translate(${x} ${y})`, class: m.status, role: 'button', tabindex: 0 });
    g.append(svg('title', {}, `${id} · ${m.role} · ${m.status}`), svg('rect', { x: -62, y: -24, width: 124, height: 48, rx: 22 }),
      svg('circle', { cx: -47, cy: -6, r: 4 }), svg('text', { x: 5, y: -2 }, id.length > 13 ? id.slice(0, 12) + '…' : id),
      svg('text', { x: 0, y: 13, class: 'sub' }, `${m.driver} · ${m.status}`));
    g.onclick = () => { highlight(selected === id ? null : id); onSelect(selected); };
    g.onkeydown = e => { if (['Enter', ' '].includes(e.key)) { e.preventDefault(); g.onclick(); } };
    graph.append(g);
  }
  highlight(selected);
  container.replaceChildren(legend, graph, info, details);
  for (const group of board.blind_groups) {
    const label = document.createElement('small');
    label.textContent = `${group.locked ? '⛨ 隔离' : '✓ 开牌'} · ${group.blind_group} · ${group.submitted_members.join(' / ')}`;
    container.append(label);
  }
}
