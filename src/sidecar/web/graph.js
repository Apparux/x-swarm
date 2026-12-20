(() => {
  function svgEl(tag, attrs = {}, text) {
    const node = document.createElementNS('http://www.w3.org/2000/svg', tag);
    for (const [key, value] of Object.entries(attrs)) {
      if (value != null) node.setAttribute(key, String(value));
    }
    if (text != null) node.textContent = String(text);
    return node;
  }

  function dom(tag, cls = '', ...children) {
    const node = document.createElement(tag);
    if (cls) node.className = cls;
    node.append(...children.filter(c => c != null && c !== false));
    return node;
  }

  function prefersReducedMotion() {
    try {
      return Boolean(globalThis.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches);
    } catch {
      return false;
    }
  }

  function buildTimeline(board, memberSet) {
    const verdictById = new Map((board.verdicts ?? []).map(v => [v.id, v]));
    const seenVerdicts = new Set();
    const frames = [];

    for (const e of board.events ?? []) {
      const p = e.payload ?? {};
      if (e.event_type === 'message') {
        const targets = [];
        const push = id => { if (id && memberSet.has(id) && !targets.includes(id)) targets.push(id); };
        push(e.target_id);
        if (Array.isArray(p.mentions)) for (const id of p.mentions) push(id);
        const edges = targets.map(to => ({ from: e.sender_id, to, verdict: null }));
        const preview = String(p.content ?? '').replace(/\s+/g, ' ').trim();
        frames.push({
          kind: 'message', stage: e.stage, round: e.round, edges,
          sender: e.sender_id, targets, text: preview,
          summary: `${e.sender_id}${targets.length ? ` → ${targets.join(', ')}` : ''}：${preview.slice(0, 56) || '消息'}`,
        });
      } else if (e.event_type === 'verdict_cast') {
        const v = verdictById.get(p.verdict_id);
        if (v) seenVerdicts.add(v.id);
        const from = v?.reviewer_id ?? e.sender_id;
        const to = v?.target_member_id ?? e.target_id;
        const verdict = v?.verdict ?? p.verdict ?? 'APPROVE';
        const reason = v?.reason ?? '';
        frames.push({
          kind: 'verdict', stage: e.stage, round: e.round,
          sender: from, targets: to ? [to] : [], verdict, text: reason,
          edges: from && to && memberSet.has(from) && memberSet.has(to) ? [{ from, to, verdict }] : [],
          summary: `${from} 裁决 ${to} · ${verdict}`,
        });
      } else if (e.event_type === 'blind_draft') {
        frames.push({
          kind: 'blind_draft', stage: e.stage, round: e.round, edges: [],
          blindGroup: e.blind_group, sender: e.sender_id, targets: [],
          text: `向盲思组 ${e.blind_group} 提交隔离草案`,
          summary: `${e.sender_id} 提交盲思草案（${e.blind_group}）`,
        });
      } else if (e.event_type === 'blind_revealed') {
        frames.push({
          kind: 'blind_revealed', stage: e.stage, round: e.round, edges: [],
          blindGroup: e.blind_group, sender: e.sender_id, targets: [],
          text: `盲思组 ${e.blind_group} 原子开牌，草案互相可见`,
          summary: `盲思组 ${e.blind_group} 原子开牌`,
        });
      } else if (e.event_type === 'member_switched') {
        frames.push({
          kind: 'member_switched', stage: e.stage, round: e.round, edges: [],
          sender: p.member_id ?? e.target_id, targets: [],
          text: `已切换至 ${p.driver ?? ''}${p.model ? ` / ${p.model}` : ''}`,
          summary: `${p.member_id ?? e.target_id} 切换至 ${p.driver ?? ''}`,
        });
      } else if (e.event_type === 'swarm_halted') {
        frames.push({
          kind: 'swarm_halted', stage: e.stage, round: e.round, edges: [],
          sender: e.sender_id, targets: [],
          text: String(p.halted_reason ?? ''),
          summary: `熔断 HALTED：${p.halted_reason ?? ''}`,
        });
      }
    }
    for (const v of board.verdicts ?? []) {
      if (seenVerdicts.has(v.id)) continue;
      frames.push({
        kind: 'verdict', stage: v.stage, round: v.round,
        sender: v.reviewer_id, targets: [v.target_member_id], verdict: v.verdict, text: v.reason ?? '',
        edges: memberSet.has(v.reviewer_id) && memberSet.has(v.target_member_id)
          ? [{ from: v.reviewer_id, to: v.target_member_id, verdict: v.verdict }] : [],
        summary: `${v.reviewer_id} 裁决 ${v.target_member_id} · ${v.verdict}`,
      });
    }
    return frames;
  }

  /* ---------- Honeycomb geometry (aligned with native hive.js) ---------- */
  const HV_RING = [[0, -1], [1, -1], [1, 0], [0, 1], [-1, 1], [-1, 0]];
  const HV_FEW = { 1: [0], 2: [5, 1], 3: [0, 2, 4], 4: [5, 1, 4, 2], 5: [5, 0, 1, 4, 2] };

  function hiveSlots(n) {
    if (n < 1) return [];
    if (n < 6) return HV_FEW[n].map(k => HV_RING[k]);
    const out = [];
    const dirs = [[1, 0], [0, 1], [-1, 1], [-1, 0], [0, -1], [1, -1]];
    for (let k = 1; out.length < n; k++) {
      let q = 0;
      let r = -k;
      for (const [dq, dr] of dirs) {
        for (let j = 0; j < k; j++) {
          out.push([q, r]);
          q += dq;
          r += dr;
        }
      }
    }
    return out.slice(0, n);
  }

  function hexPath(x, y, r, a0 = 0) {
    let d = '';
    for (let k = 0; k < 6; k++) {
      const a = ((a0 + 60 * k) * Math.PI) / 180;
      d += `${k ? 'L' : 'M'}${(x + r * Math.cos(a)).toFixed(1)} ${(y + r * Math.sin(a)).toFixed(1)}`;
    }
    return d + 'Z';
  }

  function clipText(str, max) {
    const s = String(str || '');
    return s.length > max ? s.slice(0, Math.max(1, max - 1)) + '…' : s;
  }

  function buildHiveCells(members, plan) {
    const nonLead = members.filter(m => m.role !== 'coordinator');
    const byId = new Map(members.map(m => [m.member_id, m]));
    const threads = plan?.data?.threads;
    if (Array.isArray(threads) && threads.length) {
      const cells = [];
      const homed = new Set();
      for (const t of threads) {
        const taskIds = (t.tasks ?? []).filter(id => byId.has(id) && byId.get(id).role !== 'coordinator');
        for (const id of taskIds) homed.add(id);
        cells.push({
          id: t.id || t.title,
          title: t.title,
          goal: t.goal || '',
          members: taskIds.map(id => byId.get(id)),
        });
      }
      const rest = nonLead.filter(m => !homed.has(m.member_id));
      if (rest.length) {
        cells.push({ id: '_other', title: '其他成员', goal: '尚未归入具体工作线', members: rest });
      }
      return cells;
    }

    const workers = nonLead.filter(m => m.role === 'worker');
    const verifiers = nonLead.filter(m => m.role === 'verifier');
    const cells = [];
    if (workers.length) {
      cells.push({ id: '_workers', title: 'Workers', goal: '隔离执行与方案构建', members: workers });
    }
    if (verifiers.length) {
      cells.push({ id: '_verifiers', title: 'Verifiers', goal: '独立预审与终审证伪', members: verifiers });
    }
    if (!cells.length) {
      cells.push({ id: '_standby', title: '待编队', goal: '主控将按任务复杂度拉起成员', members: [] });
    }
    return cells;
  }

  // Exact ray intersection with a rounded rectangle box so arrows stop neatly at borders.
  function boxEdgePoint(cx, cy, hw, hh, tx, ty) {
    const dx = tx - cx;
    const dy = ty - cy;
    if (!dx && !dy) return { x: cx, y: cy };
    const sx = dx ? hw / Math.abs(dx) : Infinity;
    const sy = dy ? hh / Math.abs(dy) : Infinity;
    const s = Math.min(sx, sy);
    return { x: cx + dx * s, y: cy + dy * s };
  }

  function createFlyingDot(pathD, endX, endY, cls, animate) {
    const circle = svgEl('circle', { class: cls, r: 3 });
    if (animate && !prefersReducedMotion()) {
      const anim = svgEl('animateMotion', {
        class: 'hv-fly',
        dur: '0.72s',
        begin: 'indefinite',
        fill: 'freeze',
        calcMode: 'spline',
        keyTimes: '0;1',
        keySplines: '.3 0 .2 1',
        path: pathD,
      });
      circle.append(anim);
      return { circle, anim };
    }
    circle.setAttribute('cx', endX.toFixed(1));
    circle.setAttribute('cy', endY.toFixed(1));
    return { circle, anim: null };
  }

  function drawGraph(container, members, board, selected, onSelect, extra = {}) {
    container._stopReplay?.();
    const memberSet = new Set(members.map(m => m.member_id));
    const frames = buildTimeline(board, memberSet);
    const total = frames.length;
    let step = total;
    let timer = null;
    let speed = Number(extra.speed) || 1;
    let viewMode = extra.defaultView === 'hive' ? 'hive' : 'mentions';
    let selectedCellId = null;
    let hiveZoom = 1;
    let lastHiveZoom = 1;
    let lastAnimStep = -1;
    let hiveShell = null;

    const stopTimer = () => {
      if (timer != null) {
        clearInterval(timer);
        timer = null;
      }
    };
    container._stopReplay = stopTimer;

    // Native-style replay player bar
    const player = dom('div', 'player');
    const rowMain = dom('div', 'player-row');
    const btnGroup = dom('div', 'btn-group');
    btnGroup.setAttribute('role', 'group');
    btnGroup.setAttribute('aria-label', '回放控制');

    const mkBtn = (text, title, cls = 'icon-btn') => Object.assign(
      document.createElement('button'),
      { type: 'button', textContent: text, title, className: cls },
    );

    const firstBtn = mkBtn('⏮', '起点');
    const prevBtn = mkBtn('◀', '上一步');
    const playBtn = mkBtn('▶ 回放', '自动播放协作时间轴', 'ghost-btn play-btn');
    const nextBtn = mkBtn('▶', '下一步');
    const slider = Object.assign(document.createElement('input'), {
      type: 'range',
      min: '0',
      max: String(total),
      value: String(step),
      className: 'slider',
      ariaLabel: '关系图回放进度',
    });
    const liveDot = dom('span', 'live-dot');
    const liveBtn = Object.assign(document.createElement('button'), {
      type: 'button',
      title: '跳到最新全量',
      className: 'pill-btn on',
    });
    liveBtn.append(liveDot, 'Live');

    btnGroup.append(firstBtn, prevBtn, playBtn, nextBtn);
    rowMain.append(btnGroup, slider, liveBtn);

    const rowSub = dom('div', 'player-row sub');
    const caption = dom('span', 'replay-label');

    const speedSel = Object.assign(document.createElement('select'), { ariaLabel: '回放倍速', title: '回放倍速' });
    for (const s of [0.5, 1, 2, 4, 8]) {
      const o = document.createElement('option');
      o.value = String(s);
      o.textContent = `${s}×`;
      if (s === speed) o.selected = true;
      speedSel.append(o);
    }
    speedSel.value = String(speed);
    const speedWrap = dom('span', 'select sm', speedSel);

    const viewSeg = dom('div', 'segmented');
    viewSeg.setAttribute('role', 'group');
    viewSeg.setAttribute('aria-label', '图谱视图');
    const hiveBtn = mkBtn('Hive', '蜂巢视图：按工作线排布像素蜜蜂', 'gview-btn');
    const mentionsBtn = mkBtn('Mentions', '关系图：定向消息与红队裁决连线', 'gview-btn');
    viewSeg.append(hiveBtn, mentionsBtn);

    rowSub.append(caption, speedWrap, viewSeg);
    player.append(rowMain, rowSub);

    const stageHost = dom('div', 'graph-stage');
    container.replaceChildren(player, stageHost);

    function syncViewButtons() {
      hiveBtn.className = viewMode === 'hive' ? 'gview-btn on' : 'gview-btn';
      hiveBtn.setAttribute('aria-pressed', String(viewMode === 'hive'));
      mentionsBtn.className = viewMode === 'mentions' ? 'gview-btn on' : 'gview-btn';
      mentionsBtn.setAttribute('aria-pressed', String(viewMode === 'mentions'));
    }

    function updateSliderVisual() {
      const pct = total > 0 ? Math.round((step / total) * 100) : 100;
      slider.style?.setProperty?.('--pct', `${pct}%`);
    }

    function buildBlindSummary(isLive, blindState) {
      const groups = isLive
        ? (board.blind_groups ?? []).map(g => ({ name: g.blind_group, locked: g.locked, members: g.submitted_members }))
        : Array.from(blindState, ([name, g]) => ({ name, locked: g.locked, members: [...g.members] }));
      return groups.map(group => {
        const label = document.createElement('small');
        label.className = 'blind-pill-line';
        label.textContent = `${group.locked ? '⛨ 隔离' : '✓ 开牌'} · ${group.name} · ${group.members.join(' / ')}`;
        return label;
      });
    }

    function buildStepCaption(isLive) {
      if (isLive || step === 0 || !frames[step - 1]) return null;
      const f = frames[step - 1];
      const box = dom('div', 'replay-caption');
      const head = dom('div', '', dom('b', '', `${f.stage} R${f.round}`), ` · ${f.summary}`);
      box.append(head);
      if (f.text && f.text !== f.summary) {
        box.append(dom('div', '', f.text.slice(0, 180) + (f.text.length > 180 ? '…' : '')));
      }
      return box;
    }

    /* ---------- Circular Mentions Graph (weighted curves + pulse) ---------- */
    function renderMentions(isLive, blindState) {
      hiveShell = null;
      const nodes = new Map();
      const edges = new Map();

      // Circular layout: coordinator at top (12 o'clock), peers evenly around ellipse
      const ordered = [
        ...members.filter(m => m.role === 'coordinator'),
        ...members.filter(m => m.role === 'worker'),
        ...members.filter(m => m.role === 'verifier'),
      ];
      const W = 468;
      const n = ordered.length;
      const H = n <= 2 ? 196 : n <= 4 ? 286 : n <= 6 ? 326 : 368;
      const cx = W / 2;
      const cy = H / 2;
      const rx = n <= 2 ? 120 : Math.min(156, 108 + n * 7);
      const ry = n <= 2 ? 34 : Math.min(122, 76 + n * 7);
      const HW = 74;
      const HH = 23;

      if (n === 1) {
        nodes.set(ordered[0].member_id, { m: ordered[0], x: cx, y: cy });
      } else {
        ordered.forEach((m, idx) => {
          const angle = -Math.PI / 2 + (idx * 2 * Math.PI) / n;
          nodes.set(m.member_id, {
            m,
            x: cx + rx * Math.cos(angle),
            y: cy + ry * Math.sin(angle),
          });
        });
      }

      const activeEdgeKeys = new Set();
      const addEdge = (from, to, verdict, isCurrent) => {
        if (!nodes.has(from) || !nodes.has(to)) return;
        const key = `${from}:${to}:${!!verdict}`;
        edges.set(key, { from, to, verdict, count: (edges.get(key)?.count ?? 0) + 1 });
        if (isCurrent) activeEdgeKeys.add(key);
      };
      for (let i = 0; i < step; i++) {
        const f = frames[i];
        const isCurrent = !isLive && i === step - 1;
        for (const e of f.edges) addEdge(e.from, e.to, e.verdict, isCurrent);
      }

      const graph = svgEl('svg', {
        class: 'graph-svg',
        viewBox: `0 0 ${W} ${H}`,
        'aria-label': '成员协作关系',
      });
      const defs = svgEl('defs');
      const arrow = svgEl('marker', {
        id: 'arrow', markerWidth: 7, markerHeight: 7, refX: 6, refY: 3.5, orient: 'auto', markerUnits: 'userSpaceOnUse',
      });
      arrow.append(svgEl('path', { d: 'M0 0.8 L6.5 3.5 L0 6.2 L1.4 3.5 Z', class: 'arrow-head' }));
      defs.append(arrow);
      graph.append(defs);

      const legend = dom('small', 'graph-legend', '━━▶ @mention（线宽 = 次数）　┄┄▶ 红队裁决 · 点击节点聚焦');
      const info = dom('div', 'graph-info');
      info.setAttribute('role', 'status');
      const details = dom('details', 'graph-details');
      const summary = dom('summary', '', '关系明细');
      const table = document.createElement('table');
      details.append(summary, table);

      const anims = [];
      const shouldAnim = step !== lastAnimStep;

      for (const [key, edge] of edges.entries()) {
        const { from, to, verdict, count } = edge;
        const a = nodes.get(from);
        const b = nodes.get(to);
        const isActive = activeEdgeKeys.has(key);
        const weightCls = count >= 6 ? 'w4' : count >= 4 ? 'w3' : count >= 2 ? 'w2' : 'w1';
        const cls = [verdict ? `edge verdict ${verdict}` : 'edge', weightCls, isActive ? 'active pulse' : '']
          .filter(Boolean)
          .join(' ');
        const g = edge.node = svgEl('g', { class: cls });

        let d;
        let lx;
        let ly;
        let endX;
        let endY;

        if (from === to) {
          d = `M${(a.x - 24).toFixed(1)} ${(a.y + HH).toFixed(1)} q24 34 48 0`;
          lx = a.x;
          ly = a.y + HH + 26;
          endX = a.x + 24;
          endY = a.y + HH;
        } else {
          const dx = b.x - a.x;
          const dy = b.y - a.y;
          const len = Math.hypot(dx, dy) || 1;
          const nx = -dy / len;
          const ny = dx / len;
          const hasReverse = edges.has(`${to}:${from}:false`) || edges.has(`${to}:${from}:true`);
          const hasSiblingKind = edges.has(`${from}:${to}:${!verdict}`);
          const curveBase = hasReverse ? 24 : 14;
          const curve = verdict ? (hasSiblingKind ? curveBase + 26 : curveBase + 6) : curveBase;
          const qx = (a.x + b.x) / 2 + nx * curve;
          const qy = (a.y + b.y) / 2 + ny * curve;
          const p0 = boxEdgePoint(a.x, a.y, HW + 2, HH + 2, qx, qy);
          const p1 = boxEdgePoint(b.x, b.y, HW + 5, HH + 5, qx, qy);
          d = `M${p0.x.toFixed(1)} ${p0.y.toFixed(1)} Q${qx.toFixed(1)} ${qy.toFixed(1)} ${p1.x.toFixed(1)} ${p1.y.toFixed(1)}`;
          // Midpoint on quadratic Bezier at t=0.5
          lx = 0.25 * p0.x + 0.5 * qx + 0.25 * p1.x;
          ly = 0.25 * p0.y + 0.5 * qy + 0.25 * p1.y;
          endX = p1.x;
          endY = p1.y;
        }

        const pathEl = svgEl('path', { d, 'marker-end': 'url(#arrow)' });
        const kind = verdict ? `裁决 · 最近 ${verdict}` : '消息';
        g.append(
          svgEl('title', {}, `${from} → ${to} · ${kind} × ${count}`),
          pathEl,
          svgEl('text', { x: lx.toFixed(1), y: (ly + 3.5).toFixed(1) }, count),
        );
        if (isActive) {
          const { circle, anim } = createFlyingDot(d, endX, endY, 'msg-dot', shouldAnim);
          g.append(circle);
          if (anim) anims.push(anim);
        }
        graph.append(g);
        const tr = table.insertRow();
        for (const item of [from, '→', to, kind, count]) tr.insertCell().textContent = String(item);
      }

      function highlight(id) {
        selected = id;
        let mentions = 0;
        let verdicts = 0;
        for (const e of edges.values()) {
          const active = !id || id === e.from || id === e.to;
          e.node.classList.toggle('dim', !active);
          if (active) {
            if (e.verdict) verdicts += e.count;
            else mentions += e.count;
          }
        }
        for (const [key, node] of nodes) node.element.setAttribute('aria-pressed', String(id === key));
        info.textContent = `${id || '全队'} · 点名 ${mentions} · 裁决 ${verdicts}`;
      }

      const beeApi = globalThis.xSwarmBees;
      for (const [id, node] of nodes) {
        const { m, x, y } = node;
        const g = node.element = svgEl('g', {
          transform: `translate(${x.toFixed(1)} ${y.toFixed(1)})`,
          class: m.status,
          role: 'button',
          tabindex: 0,
        });
        const beeSrc = beeApi?.beeImgUrl?.(id, 'landed');
        g.append(
          svgEl('title', {}, `${id} · ${m.role} (${m.mode}) · ${m.status}`),
          svgEl('rect', { class: 'node-box', x: -HW, y: -HH, width: HW * 2, height: HH * 2, rx: 13 }),
        );
        if (beeSrc) {
          g.append(
            svgEl('image', { class: 'node-bee', href: beeSrc, x: -HW + 8, y: -9, width: 22, height: 18 }),
            svgEl('circle', { class: 'node-dot', cx: -HW + 27, cy: 8, r: 3.1 }),
            svgEl('text', { x: 14, y: -1 }, clipText(id, 15)),
            svgEl('text', { x: 14, y: 12, class: 'sub' }, `${m.driver} · ${m.status}`),
          );
        } else {
          g.append(
            svgEl('circle', { class: 'node-dot', cx: -HW + 14, cy: -4, r: 3.6 }),
            svgEl('text', { x: 5, y: -1 }, clipText(id, 16)),
            svgEl('text', { x: 0, y: 12, class: 'sub' }, `${m.driver} · ${m.status}`),
          );
        }
        g.onclick = () => { highlight(selected === id ? null : id); onSelect?.(selected); };
        g.onkeydown = e => { if (['Enter', ' '].includes(e.key)) { e.preventDefault(); g.onclick(); } };
        graph.append(g);
      }

      highlight(selected);
      const out = [legend, graph, info];
      const stepCap = buildStepCaption(isLive);
      if (stepCap) out.push(stepCap);
      out.push(details, ...buildBlindSummary(isLive, blindState));
      stageHost.replaceChildren(...out);

      for (const a of anims) {
        try { a.beginElement?.(); } catch { /* Ignore in non-SMIL environments. */ }
      }
      lastAnimStep = step;
    }

    /* ---------- Smooth Hive Honeycomb (persistent bees + flying dots + zoom/pan) ---------- */
    function ensureHiveShell() {
      if (hiveShell && hiveShell.root.parentNode === stageHost) return hiveShell;
      const root = dom('div', 'hv');
      const bar = dom('div', 'hv-bar');
      const meta = dom('span', 'hv-bar-meta', '点击蜂房查看成员，点击蜜蜂直达配置');
      const zGroup = dom('div', 'btn-group hv-zoom');
      zGroup.setAttribute('role', 'group');
      zGroup.setAttribute('aria-label', '蜂巢缩放');
      const zOut = mkBtn('−', '缩小');
      const zIn = mkBtn('+', '放大');
      const zFit = mkBtn('1:1', '恢复适应画布', 'ghost-btn');
      zGroup.append(zOut, zIn, zFit);
      bar.append(meta, zGroup);

      const view = dom('div', 'hv-view');
      const stage = dom('div', 'hv-stage');
      const svg = svgEl('svg', { class: 'hv-svg', role: 'img', 'aria-label': '蜂巢工作线分布' });
      const beeLayer = dom('div', 'hv-bees');
      stage.append(svg, beeLayer);
      view.append(stage);

      const keyLegend = dom(
        'div',
        'hv-key',
        dom('span', '', dom('i', 'hv-kd'), '阶段进度'),
        dom('span', '', dom('i', ''), '最新 @mention 光束'),
        dom('span', '', dom('i', 'hv-kw'), '红队裁决连线'),
      );
      const detailCard = dom('section', 'hv-card');
      detailCard.hidden = true;
      const stepCapHost = dom('div');
      const blindHost = dom('div', 'stack');

      root.append(bar, view, keyLegend, detailCard, stepCapHost, blindHost);
      stageHost.replaceChildren(root);

      const setZoom = next => {
        const clamped = Math.max(1, Math.min(2.2, Number(next.toFixed(2))));
        if (clamped === hiveZoom) return;
        hiveZoom = clamped;
        renderStep(step);
      };
      zOut.onclick = () => setZoom(hiveZoom / 1.35);
      zIn.onclick = () => setZoom(hiveZoom * 1.35);
      zFit.onclick = () => setZoom(1);

      // Ctrl/Cmd + wheel zoom
      view.addEventListener?.('wheel', e => {
        if (!e.ctrlKey && !e.metaKey) return;
        e.preventDefault();
        setZoom(hiveZoom * Math.exp(-e.deltaY * 0.008));
      }, { passive: false });

      // Drag to pan while zoomed
      view.addEventListener?.('pointerdown', e => {
        if (e.button !== 0 || hiveZoom <= 1.01) return;
        const x0 = e.clientX;
        const y0 = e.clientY;
        const sl = view.scrollLeft;
        const st = view.scrollTop;
        let moved = false;
        const move = ev => {
          const dx = ev.clientX - x0;
          const dy = ev.clientY - y0;
          if (!moved && Math.hypot(dx, dy) < 4) return;
          moved = true;
          view.classList?.add('panning');
          view.scrollLeft = sl - dx;
          view.scrollTop = st - dy;
        };
        const up = () => {
          globalThis.removeEventListener?.('pointermove', move);
          globalThis.removeEventListener?.('pointerup', up);
          globalThis.removeEventListener?.('pointercancel', up);
          view.classList?.remove('panning');
        };
        globalThis.addEventListener?.('pointermove', move);
        globalThis.addEventListener?.('pointerup', up);
        globalThis.addEventListener?.('pointercancel', up);
      });

      hiveShell = {
        root, view, stage, svg, beeLayer, detailCard, stepCapHost, blindHost,
        zOut, zIn, zFit,
        beeNodes: new Map(),
      };
      return hiveShell;
    }

    function renderHive(isLive, blindState) {
      const sh = ensureHiveShell();
      const cells = buildHiveCells(members, extra.plan);
      const slots = hiveSlots(cells.length);
      const K = Math.sqrt(3) / 2;
      const ux = q => 1.5 * q;
      const uy = (q, r) => 2 * K * (r + q / 2);

      const paneW = Math.max(320, Math.min(720, (container.clientWidth || 360) - 32));
      const xs = [0, ...slots.map(([q]) => ux(q))];
      const ys = [0, ...slots.map(([q, r]) => uy(q, r))];
      const spanX = Math.max(...xs) - Math.min(...xs) + 2;
      const spanY = Math.max(...ys) - Math.min(...ys) + 2 * K;
      const gap = 8;
      const baseR = Math.max(46, Math.min(92, (paneW - 12) / spanX - gap / 2));
      const R = Math.min(136, baseR * hiveZoom);
      const G = R + gap / 2;
      const CW = Math.max(paneW, Math.ceil(spanX * G + 12));
      const CH = Math.ceil(spanY * G + 16);
      const ox = CW / 2 - ((Math.max(...xs) + Math.min(...xs)) / 2) * G;
      const oy = 8 + K * R - Math.min(...ys) * G;

      // Track who has spoken/been mentioned up to `step` for replay presence
      const seenAtStep = new Set(['coordinator']);
      const lastLineByMember = new Map();
      for (let i = 0; i < step; i++) {
        const f = frames[i];
        if (f.sender) {
          seenAtStep.add(f.sender);
          if (f.text) lastLineByMember.set(f.sender, f.text);
        }
        for (const t of f.targets ?? []) seenAtStep.add(t);
      }
      const beamFrame = step > 0 ? frames[step - 1] : null;
      const activeActors = new Set();
      if (!isLive && beamFrame) {
        if (beamFrame.sender) activeActors.add(beamFrame.sender);
        for (const t of beamFrame.targets ?? []) activeActors.add(t);
      }

      const zoomed = hiveZoom > 1.01;
      sh.view.classList?.toggle('zoomed', zoomed);
      if (sh.view.style) sh.view.style.maxHeight = zoomed ? '380px' : '';
      sh.zOut.disabled = sh.zFit.disabled = !zoomed;
      sh.zIn.disabled = hiveZoom >= 2.19;

      // Suppress bee fly transition during zoom jump
      if (lastHiveZoom !== hiveZoom) {
        lastHiveZoom = hiveZoom;
        sh.beeLayer.classList?.add('jump');
        globalThis.requestAnimationFrame?.(() => globalThis.requestAnimationFrame?.(() => {
          sh.beeLayer.classList?.remove('jump');
        }));
      }

      if (sh.stage.style) {
        sh.stage.style.width = `${CW}px`;
        sh.stage.style.height = `${CH}px`;
      }
      sh.svg.setAttribute('viewBox', `0 0 ${CW} ${CH}`);
      const shouldAnim = step !== lastAnimStep;
      sh.svg.classList?.toggle('fresh', shouldAnim);

      const svgKids = [];
      const pos = new Map();
      const lead = members.find(m => m.role === 'coordinator');
      const workingCount = members.filter(m => m.status === 'working').length;

      // Center coordinator hexagon
      const centerCell = svgEl('path', {
        class: `hv-cell center${extra.stage?.current === 'COMPLETED' ? ' full' : ''}`,
        d: hexPath(ox, oy, R, 0),
      });
      centerCell.append(svgEl('title', {}, `Coordinator · ${members.length} 成员 · ${workingCount} 工作中`));
      centerCell.onclick = () => { selectedCellId = null; renderStep(step); };
      svgKids.push(centerCell);

      const stageSteps = ['DESIGN_BLIND', 'PRE_AUDIT', 'EXECUTION', 'FINAL_AUDIT', 'COMPLETED'];
      const stageIdx = extra.stage?.current === 'READY_TO_FINISH'
        ? 4
        : Math.max(0, stageSteps.indexOf(extra.stage?.current ?? '') + 1);
      if (stageIdx > 0) {
        svgKids.push(svgEl('path', {
          class: 'hv-prog',
          pathLength: '1',
          'stroke-dasharray': `${(stageIdx / 5).toFixed(3)} 1`,
          d: hexPath(ox, oy, R - 2.5, -120),
        }));
      }

      if (lead) {
        pos.set(lead.member_id, { x: ox, y: oy - R * 0.14, size: R >= 68 ? 'q' : 'm', member: lead });
      }
      svgKids.push(
        svgEl('text', { class: 'hv-t', x: ox.toFixed(1), y: (oy + R * 0.44).toFixed(1) }, 'Coordinator'),
        svgEl('text', { class: 'hv-n', x: ox.toFixed(1), y: (oy + R * 0.44 + 13).toFixed(1) }, `${workingCount}/${members.length} 工作中`),
      );

      let selCell = null;
      cells.forEach((cell, idx) => {
        const [q, r] = slots[idx];
        const x = ox + ux(q) * G;
        const y = oy + uy(q, r) * G;
        const isSel = selectedCellId === cell.id;
        if (isSel) selCell = cell;

        const path = svgEl('path', {
          class: `hv-cell${isSel ? ' sel' : ''}`,
          d: hexPath(x, y, R, 0),
        });
        path.append(svgEl('title', {}, `${cell.title} · ${cell.members.length} 成员`));
        path.onclick = () => {
          selectedCellId = selectedCellId === cell.id ? null : cell.id;
          renderStep(step);
        };
        svgKids.push(path);
        if (isSel) svgKids.push(svgEl('path', { class: 'hv-selring', d: hexPath(x, y, R + 1.5, 0) }));

        const ty = y - K * R + 21;
        svgKids.push(
          svgEl('text', { class: 'hv-t', x: x.toFixed(1), y: ty.toFixed(1) }, clipText(cell.title, R >= 76 ? 13 : 9)),
          svgEl('text', { class: 'hv-n', x: x.toFixed(1), y: (ty + 13).toFixed(1) }, `${cell.members.length} 成员`),
        );

        const show = cell.members;
        const cols = show.length <= 2 ? Math.max(1, show.length)
          : show.length <= 4 ? 2
          : show.length <= 9 ? 3
          : Math.ceil(Math.sqrt(show.length));
        const rows = [];
        for (let i = 0; i < show.length; i += cols) rows.push(show.slice(i, i + cols));
        const top = ty + 20;
        const bot = y + K * R - 14;
        const availH = Math.max(24, bot - top);
        const rg = rows.length > 1 ? Math.min(40, Math.max(20, (availH - 18) / (rows.length - 1))) : 0;
        const y0 = (top + bot) / 2 - ((rows.length - 1) * rg) / 2;

        rows.forEach((rw, ri) => {
          const rowY = y0 + ri * rg;
          const hexHalfW = Math.max(R * 0.45, R * (1 - 0.5 * Math.abs(rowY - y) / (K * R)) - 10);
          const sw = rw.length > 1 ? Math.min(50, (1.8 * hexHalfW) / rw.length) : 0;
          rw.forEach((m, j) => {
            pos.set(m.member_id, {
              x: x + (j - (rw.length - 1) / 2) * sw,
              y: rowY,
              size: R >= 68 && show.length <= 2 ? 'm' : 'xs',
              member: m,
            });
          });
        });
      });

      // Flying beam arcs + animated dots
      const anims = [];
      if (beamFrame?.edges?.length) {
        for (const e of beamFrame.edges) {
          const a = pos.get(e.from);
          const b = pos.get(e.to);
          if (!a || !b || e.from === e.to) continue;
          const dx = b.x - a.x;
          const dy = b.y - a.y;
          const len = Math.hypot(dx, dy) || 1;
          const padA = a.size === 'q' ? 30 : a.size === 'm' ? 22 : 14;
          const padB = b.size === 'q' ? 30 : b.size === 'm' ? 22 : 14;
          if (len < padA + padB + 6) continue;
          const vx = dx / len;
          const vy = dy / len;
          const x1 = a.x + vx * padA;
          const y1 = a.y + vy * padA;
          const x2 = b.x - vx * padB;
          const y2 = b.y - vy * padB;
          const bend = Math.min(26, (len - padA - padB) * 0.22);
          const mx = (x1 + x2) / 2 - vy * bend;
          const my = (y1 + y2) / 2 + vx * bend;
          const d = `M${x1.toFixed(1)} ${y1.toFixed(1)} Q${mx.toFixed(1)} ${my.toFixed(1)} ${x2.toFixed(1)} ${y2.toFixed(1)}`;
          const isVerdict = Boolean(e.verdict);
          svgKids.push(svgEl('path', { class: `hv-ln ${isVerdict ? 'verdict' : 'beam'}`, d }));
          const { circle, anim } = createFlyingDot(d, x2, y2, isVerdict ? 'hv-bd verdict' : 'hv-bd', shouldAnim);
          svgKids.push(circle);
          if (anim) anims.push(anim);
        }
      }

      sh.svg.replaceChildren(...svgKids);
      for (const a of anims) {
        try { a.beginElement?.(); } catch { /* Ignore in non-SMIL environments. */ }
      }
      lastAnimStep = step;

      // Reuse bee button elements so they smoothly fly across cells & keep wing phase
      const beeApi = globalThis.xSwarmBees;
      const keepIds = new Set(pos.keys());
      for (const [id, existing] of sh.beeNodes.entries()) {
        if (!keepIds.has(id)) {
          existing.btn.remove?.();
          sh.beeNodes.delete(id);
        }
      }

      for (const [id, p] of pos.entries()) {
        const m = p.member;
        const unborn = !isLive && !seenAtStep.has(id);
        const livePose = !isLive
          ? (activeActors.has(id) ? 'working' : 'landed')
          : (beeApi?.beePose ? beeApi.beePose(m.status) : 'landed');
        const stCls = unborn ? 'unborn' : (!isLive && activeActors.has(id) ? 'working' : m.status);

        let entry = sh.beeNodes.get(id);
        if (!entry) {
          const btn = dom('button', 'hv-bee');
          btn.type = 'button';
          const sprite = beeApi?.createBeeSprite ? beeApi.createBeeSprite(id, livePose) : null;
          const dotNode = dom('i', 'hv-dot');
          const nameNode = dom('span', 'hv-nm', id);
          if (sprite) btn.append(sprite);
          btn.append(dotNode, nameNode);
          btn.onclick = () => { onSelect?.(id); extra.onMemberClick?.(id); };
          sh.beeLayer.append(btn);
          entry = { btn, sprite, nameNode };
          sh.beeNodes.set(id, entry);
        }

        entry.sprite?._setPose?.(livePose);
        entry.btn.className = `hv-bee ${stCls} sz-${p.size}${m.role === 'coordinator' ? ' q' : ''}`;
        entry.nameNode.hidden = m.role === 'coordinator' || p.size === 'xs';
        const [w, h] = p.size === 'q' ? [58, 48] : p.size === 'm' ? [44, 36] : [22, 18];
        if (entry.btn.style) {
          entry.btn.style.transform = `translate(${Math.round(p.x - w / 2)}px, ${Math.round(p.y - h / 2)}px)`;
        }
        const tip = `@${id} · ${m.driver} · ${unborn ? '尚未登场' : m.status}`;
        entry.btn.title = tip;
        entry.btn.setAttribute('aria-label', tip);
      }

      // Selected thread detail card
      sh.detailCard.hidden = !selCell;
      if (selCell) {
        const closeBtn = mkBtn('×', '关闭', 'icon-btn');
        closeBtn.onclick = () => { selectedCellId = null; renderStep(step); };
        const ch = dom(
          'div',
          'hv-ch',
          dom('div', 'hv-cht', dom('b', '', selCell.title), selCell.goal && dom('span', '', selCell.goal)),
          closeBtn,
        );
        const kids = [ch];
        if (selCell.members.length) {
          const ul = dom('ul', 'hv-rows');
          for (const m of selCell.members) {
            const rowBtn = dom('button', 'hv-row');
            rowBtn.type = 'button';
            const src = beeApi?.beeImgUrl?.(m.member_id, 'landed');
            if (src) {
              const img = document.createElement('img');
              img.src = src;
              img.alt = '';
              rowBtn.append(img);
            }
            const subLine = lastLineByMember.get(m.member_id)
              || extra.plan?.data?.tasks?.[m.member_id]
              || `${m.role} · ${m.driver}`;
            rowBtn.append(
              dom('span', 'hv-rb', dom('b', '', `@${m.member_id}`), dom('small', '', clipText(subLine, 68))),
              dom('span', `hv-rs ${m.status}`, m.status),
            );
            rowBtn.onclick = () => extra.onMemberClick?.(m.member_id);
            ul.append(dom('li', '', rowBtn));
          }
          kids.push(ul);
        } else {
          kids.push(dom('small', '', '该工作线暂未分配成员。'));
        }
        sh.detailCard.replaceChildren(...kids);
      } else {
        sh.detailCard.replaceChildren();
      }

      const stepCap = buildStepCaption(isLive);
      sh.stepCapHost.replaceChildren(...(stepCap ? [stepCap] : []));
      sh.blindHost.replaceChildren(...buildBlindSummary(isLive, blindState));
    }

    function renderStep(nextStep) {
      step = Math.max(0, Math.min(total, nextStep));
      slider.value = String(step);
      updateSliderVisual();
      const isLive = step === total;
      firstBtn.disabled = prevBtn.disabled = step <= 0;
      nextBtn.disabled = liveBtn.disabled = isLive;
      liveBtn.className = isLive ? 'pill-btn on' : 'pill-btn';
      liveBtn.setAttribute('aria-pressed', String(isLive));
      playBtn.disabled = total === 0;
      playBtn.textContent = timer ? '⏸ 暂停' : '▶ 回放';
      syncViewButtons();

      if (total === 0) {
        caption.textContent = '暂无可回放事件';
      } else if (isLive) {
        caption.textContent = `实时全量 · 共 ${total} 步`;
      } else if (step === 0) {
        caption.textContent = `回放 0/${total} · 初始编队态`;
      } else {
        const f = frames[step - 1];
        caption.textContent = `回放 ${step}/${total} · ${f.stage} R${f.round} · ${f.summary}`;
      }

      const blindState = new Map();
      for (let i = 0; i < step; i++) {
        const f = frames[i];
        if (f.kind === 'blind_draft' && f.blindGroup) {
          const g = blindState.get(f.blindGroup) ?? { locked: true, members: new Set() };
          if (f.sender) g.members.add(f.sender);
          blindState.set(f.blindGroup, g);
        } else if (f.kind === 'blind_revealed' && f.blindGroup) {
          const g = blindState.get(f.blindGroup) ?? { locked: false, members: new Set() };
          g.locked = false;
          blindState.set(f.blindGroup, g);
        }
      }

      if (viewMode === 'hive') {
        renderHive(isLive, blindState);
      } else {
        renderMentions(isLive, blindState);
      }
    }

    function startTimer() {
      stopTimer();
      const ms = Math.max(110, Math.round(900 / speed));
      timer = setInterval(() => {
        if (step >= total) {
          stopTimer();
          renderStep(total);
        } else {
          renderStep(step + 1);
        }
      }, ms);
    }

    firstBtn.onclick = () => { stopTimer(); renderStep(0); };
    prevBtn.onclick = () => { stopTimer(); renderStep(step - 1); };
    nextBtn.onclick = () => { stopTimer(); renderStep(step + 1); };
    liveBtn.onclick = () => { stopTimer(); renderStep(total); };
    slider.oninput = () => { stopTimer(); renderStep(Number(slider.value)); };
    speedSel.onchange = () => {
      speed = Number(speedSel.value) || 1;
      extra.onSpeedChange?.(speed);
      if (timer) startTimer();
    };
    hiveBtn.onclick = () => {
      if (viewMode === 'hive') return;
      viewMode = 'hive';
      extra.onViewChange?.('hive');
      lastAnimStep = -1;
      renderStep(step);
    };
    mentionsBtn.onclick = () => {
      if (viewMode === 'mentions') return;
      viewMode = 'mentions';
      extra.onViewChange?.('mentions');
      lastAnimStep = -1;
      renderStep(step);
    };
    playBtn.onclick = () => {
      if (timer) {
        stopTimer();
        renderStep(step);
        return;
      }
      if (step >= total) renderStep(0);
      startTimer();
      renderStep(step);
    };

    renderStep(total);
  }

  globalThis.xSwarmDrawGraph = drawGraph;
})();
