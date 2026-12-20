(() => {
  const FIXED_HUE = { coordinator: 46 };
  const PALETTE = [12, 150, 262, 330, 196, 228, 96, 28, 290, 175, 350, 60];
  const HEX_PATTERN = encodeURIComponent(
    "<svg xmlns='http://www.w3.org/2000/svg' width='28' height='24.25' viewBox='0 0 28 24.25'>" +
    "<path d='M14 0l12.12 7v14l-12.12 7L1.88 21V7z' fill='none' stroke='rgba(255,255,255,0.08)' stroke-width='1.2'/></svg>"
  ).replace(/'/g, '%27');

  function hashName(str) {
    let h = 7;
    for (let i = 0; i < str.length; i++) h = (h * 31 + str.charCodeAt(i)) >>> 0;
    return h;
  }

  function hueOf(name) {
    const key = String(name || 'member');
    return FIXED_HUE[key] ?? PALETTE[hashName(key) % PALETTE.length];
  }

  function hsl2hex(h, s, l) {
    h = ((h % 360) + 360) % 360;
    s /= 100;
    l /= 100;
    const a = s * Math.min(l, 1 - l);
    const channel = n => {
      const k = (n + h / 30) % 12;
      const v = l - a * Math.max(-1, Math.min(k - 3, Math.min(9 - k, 1)));
      return Math.round(v * 255).toString(16).padStart(2, '0');
    };
    return '#' + channel(0) + channel(8) + channel(4);
  }

  function shiftHue(h, target, amt) {
    const d = ((target - h + 540) % 360) - 180;
    return h + d * amt;
  }

  const rampCache = new Map();
  function ramp(name) {
    const key = String(name || 'member');
    let r = rampCache.get(key);
    if (!r) {
      if (rampCache.size > 128) rampCache.clear();
      const h = hueOf(key);
      r = {
        spec: hsl2hex(shiftHue(h, 55, 0.28), 96, 90),
        hi: hsl2hex(shiftHue(h, 55, 0.18), 90, 74),
        mid: hsl2hex(h, 78, 60),
        sh: hsl2hex(shiftHue(h, 265, 0.22), 58, 44),
        ol: hsl2hex(shiftHue(h, 265, 0.35), 42, 19),
        skh: hsl2hex(shiftHue(h, 265, 0.15), 20, 30),
        sk: hsl2hex(shiftHue(h, 265, 0.3), 24, 18),
        skd: hsl2hex(shiftHue(h, 265, 0.45), 32, 10),
      };
      rampCache.set(key, r);
    }
    return r;
  }

  function colorOf(name) {
    return hsl2hex(hueOf(name), 78, 60);
  }

  function tileBackground(name) {
    if (name === 'coordinator') {
      return `url("data:image/svg+xml,${HEX_PATTERN}"), radial-gradient(circle at 35% 28%, #342c24 0%, #191824 62%, #11121a 100%)`;
    }
    const c = colorOf(name);
    return `radial-gradient(circle at 30% 24%, color-mix(in srgb, ${c} 36%, var(--sw-card, #ffffff)), color-mix(in srgb, ${c} 14%, var(--sw-card, #ffffff)))`;
  }

  function beePose(status) {
    if (status === 'working') return 'working';
    if (status === 'error') return 'needs_you';
    if (status === 'waiting') return 'parked';
    return 'landed';
  }

  // Pre-compute invariant 22x18 body shading & outline masks once at module load.
  const W = 22;
  const H = 18;
  const N4 = [[1, 0], [-1, 0], [0, 1], [0, -1]];
  const BODY_PIXELS = [];
  const OUTLINE_PIXELS = [];
  (() => {
    const cx = 11, cy = 10.5, rx = 7.3, ry = 4.8;
    const inside = (x, y) => {
      const nx = (x + 0.5 - cx) / rx, ny = (y + 0.5 - cy) / ry;
      return nx * nx + ny * ny <= 1;
    };
    const stripe = (x, y) => {
      const ny = (y + 0.5 - cy) / ry;
      const u = x + 0.5 + 1.15 * ny * ny;
      return (u > 10.6 && u < 12.5) || (u > 14.3 && u < 16.1) || (u > 17.9);
    };
    const rawL = [-0.42, -0.62, 0.66];
    const lenL = Math.hypot(...rawL);
    const L = rawL.map(v => v / lenL);
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        if (inside(x, y)) {
          const nx = (x + 0.5 - cx) / rx, ny = (y + 0.5 - cy) / ry;
          const nz = Math.sqrt(1 - Math.min(1, nx * nx + ny * ny));
          const I = nx * L[0] + ny * L[1] + nz * L[2];
          const slot = stripe(x, y)
            ? (I > 0.80 ? 'skh' : I > 0.30 ? 'sk' : 'skd')
            : (I > 0.965 ? 'spec' : I > 0.78 ? 'hi' : I > 0.26 ? 'mid' : 'sh');
          BODY_PIXELS.push([x, y, slot]);
        } else {
          const nbs = N4.filter(([dx, dy]) => inside(x + dx, y + dy));
          if (!nbs.length) continue;
          const nx = (x + 0.5 - cx) / rx, ny = (y + 0.5 - cy) / ry;
          const n = Math.hypot(nx, ny) || 1;
          const d = (nx / n) * L[0] + (ny / n) * L[1];
          const nextToStripe = nbs.some(([dx, dy]) => stripe(x + dx, y + dy));
          OUTLINE_PIXELS.push([x, y, (d > 0.5 && !nextToStripe) ? 'sh' : 'ol']);
        }
      }
    }
  })();

  function buildWing(spec, glint) {
    const pts = [];
    for (const [y, x0, x1] of spec) for (let x = x0; x <= x1; x++) pts.push([x, y]);
    const set = new Set(pts.map(p => `${p[0]},${p[1]}`));
    const out = pts.map(([x, y]) => {
      const edge = N4.some(([dx, dy]) => !set.has(`${x + dx},${y + dy}`));
      return [x, y, edge ? 'rgba(140,160,192,0.9)' : 'rgba(255,255,255,0.72)'];
    });
    if (glint) {
      const inner = pts
        .filter(([x, y]) => !N4.some(([dx, dy]) => !set.has(`${x + dx},${y + dy}`)))
        .sort((a, b) => (a[1] - b[1]) || (a[0] - b[0]));
      if (inner[0]) out.push([inner[0][0], inner[0][1], '#FFFFFF']);
    }
    return out;
  }
  const WING_LANDED_FRONT = buildWing([[5, 14, 17], [6, 13, 18]], true);
  const WING_F0_BACK = buildWing([[1, 16, 17], [2, 16, 18], [3, 15, 18], [4, 15, 17], [5, 15, 16]], false);
  const WING_F0_FRONT = buildWing([[0, 13, 14], [1, 12, 15], [2, 11, 15], [3, 11, 14], [4, 11, 13], [5, 11, 12]], true);
  const WING_F1_BACK = buildWing([[3, 16, 18], [4, 15, 19], [5, 16, 18]], false);
  const WING_F1_FRONT = buildWing([[3, 13, 16], [4, 12, 17], [5, 12, 17], [6, 13, 15]], true);

  function drawBee(cv, name, pose, frame) {
    cv.width = W;
    cv.height = H;
    const ctx = cv.getContext?.('2d');
    if (!ctx) return;
    ctx.imageSmoothingEnabled = false;
    ctx.clearRect(0, 0, W, H);

    const R = ramp(name);
    const queen = name === 'coordinator';
    const landed = pose === 'parked' || pose === 'landed';
    const asleep = pose === 'parked';

    const px = (x, y, col) => {
      ctx.fillStyle = col;
      ctx.fillRect(x, y, 1, 1);
    };

    const back = landed ? null : (frame === 0 ? WING_F0_BACK : WING_F1_BACK);
    const front = landed ? WING_LANDED_FRONT : (frame === 0 ? WING_F0_FRONT : WING_F1_FRONT);

    if (back) for (const [x, y, col] of back) px(x, y, col);
    for (const [x, y, slot] of BODY_PIXELS) px(x, y, R[slot]);
    for (const [x, y, slot] of OUTLINE_PIXELS) px(x, y, R[slot]);

    // Stinger
    px(19, 10, R.ol);
    px(20, 10, R.ol);

    // Face
    if (asleep) {
      px(6, 10, R.ol);
      px(7, 10, R.ol);
    } else {
      px(6, 9, '#FFFFFF');
      px(7, 9, R.skd);
      px(6, 10, R.skd);
      px(7, 10, R.skd);
    }
    px(5, 11, 'rgba(255,128,150,0.55)');
    px(4, 11, 'rgba(255,128,150,0.35)');

    // Crown for coordinator, antennae for others
    if (queen) {
      const g1 = '#F7CE5B';
      const g2 = '#FFE9A6';
      const g3 = '#C98A2B';
      for (const [x, y] of [[5, 5], [6, 5], [7, 5], [8, 5], [9, 5]]) px(x, y, g1);
      px(5, 4, g2); px(7, 4, g2); px(9, 4, g2); px(7, 3, g2);
      px(5, 5, g3); px(9, 5, g3); px(7, 5, '#E4566A');
    } else {
      for (const [x, y] of [[7, 5], [6, 4], [5, 3]]) px(x, y, R.ol);
      px(4, 3, R.sk);
      for (const [x, y] of [[9, 5], [9, 4], [9, 3]]) px(x, y, R.ol);
      px(8, 2, R.sk);
    }

    for (const [x, y, col] of front) px(x, y, col);

    if (asleep) {
      const z = '#8C90A6';
      for (const [x, y] of [[0, 0], [1, 0], [2, 0], [3, 0], [2, 1], [1, 2], [0, 3], [1, 3], [2, 3], [3, 3]]) {
        px(x, y, z);
      }
    }
  }

  const spriteCanvases = new Map();
  const imgCache = new Map();

  function getSpriteCanvas(name, pose, frame) {
    if (typeof document === 'undefined' || !document.createElement) return null;
    const key = `${name}\0${pose}\0${frame}`;
    let cv = spriteCanvases.get(key);
    if (!cv) {
      if (spriteCanvases.size > 512) spriteCanvases.clear();
      cv = document.createElement('canvas');
      drawBee(cv, name, pose, frame);
      spriteCanvases.set(key, cv);
    }
    return cv;
  }

  function blitSprite(dst, name, pose, frame) {
    const src = getSpriteCanvas(name, pose, frame);
    if (!src || !dst?.getContext) return;
    if (dst.width !== src.width) dst.width = src.width;
    if (dst.height !== src.height) dst.height = src.height;
    const ctx = dst.getContext('2d');
    if (!ctx) return;
    ctx.imageSmoothingEnabled = false;
    ctx.clearRect(0, 0, src.width, src.height);
    ctx.drawImage(src, 0, 0);
  }

  function beeImgUrl(name, pose = 'landed') {
    const key = `${name}\0${pose}`;
    if (!imgCache.has(key)) {
      const cv = getSpriteCanvas(name, pose, 0);
      try {
        imgCache.set(key, cv && typeof cv.toDataURL === 'function' ? cv.toDataURL() : '');
      } catch {
        imgCache.set(key, '');
      }
    }
    return imgCache.get(key);
  }

  const isFlappingPose = pose => pose === 'working' || pose === 'needs_you' || pose === 'waiting_on';

  function createBeeSprite(name, pose = 'landed') {
    const box = document.createElement('span');
    box.className = 'beebox';
    box.dataset.state = pose;

    const wrap = document.createElement('span');
    wrap.className = 'beewrap';
    wrap.dataset.bee = String(name);
    wrap.dataset.state = pose;

    const c0 = document.createElement('canvas');
    let c1 = null;
    blitSprite(c0, name, pose, 0);
    wrap.append(c0);
    if (isFlappingPose(pose)) {
      c1 = document.createElement('canvas');
      blitSprite(c1, name, pose, 1);
      wrap.append(c1);
    }

    const shadow = document.createElement('i');
    shadow.className = 'gsh';

    box.append(wrap, shadow);
    box._setPose = nextPose => {
      if (box.dataset.state === nextPose) return;
      box.dataset.state = nextPose;
      wrap.dataset.state = nextPose;
      blitSprite(c0, name, nextPose, 0);
      if (isFlappingPose(nextPose)) {
        if (!c1) {
          c1 = document.createElement('canvas');
          wrap.append(c1);
        }
        blitSprite(c1, name, nextPose, 1);
      }
    };
    return box;
  }

  function createBeeAvatar(name, cls = 'msg-av bee', pose = 'landed') {
    const wrap = document.createElement('span');
    wrap.className = cls;
    wrap.setAttribute('aria-hidden', 'true');
    if (name === 'user' || name === 'system') {
      wrap.className = 'msg-av letter';
      wrap.style.setProperty('--av', name === 'user' ? 'var(--sw-primary)' : 'var(--sw-secondary)');
      wrap.style.color = name === 'user' ? 'var(--sw-primary-fg)' : 'var(--sw-fg-muted)';
      wrap.textContent = name === 'user' ? 'You' : 'Sys';
      return wrap;
    }
    wrap.style.background = tileBackground(name);
    const url = beeImgUrl(name, pose);
    if (url) {
      const img = document.createElement('img');
      img.src = url;
      img.alt = '';
      img.width = 22;
      img.height = 18;
      wrap.append(img);
    } else {
      wrap.textContent = String(name).slice(0, 2).toUpperCase();
    }
    return wrap;
  }

  function createBeeTile(name, size = 'sm', status = 'waiting') {
    const tile = document.createElement('span');
    tile.className = `o2-tile ${size}`;
    tile.style.background = tileBackground(name);
    tile.append(createBeeSprite(name, beePose(status)));
    return tile;
  }

  function snapBees() {
    if (typeof document === 'undefined' || !document.querySelectorAll) return;
    const dpr = globalThis.devicePixelRatio || 1;
    const boxes = [...document.querySelectorAll('.beebox')];
    const items = [];
    for (const b of boxes) {
      const r = b.getBoundingClientRect();
      if (!r.width && !r.height) continue;
      const m = /translate\(([-\d.]+)px,\s*([-\d.]+)px\)/.exec(b.style.transform || '');
      items.push({ b, x: r.left - (m ? Number(m[1]) : 0), y: r.top - (m ? Number(m[2]) : 0) });
    }
    for (const { b, x, y } of items) {
      const fx = ((x * dpr) % 1 + 1) % 1;
      const fy = ((y * dpr) % 1 + 1) % 1;
      const dx = (fx > 0.5 ? 1 - fx : -fx) / dpr;
      const dy = (fy > 0.5 ? 1 - fy : -fy) / dpr;
      b.style.transform = (Math.abs(dx) > 0.01 || Math.abs(dy) > 0.01)
        ? `translate(${dx}px,${dy}px)` : '';
    }
  }

  let snapQueued = false;
  function queueSnapBees() {
    if (snapQueued || typeof requestAnimationFrame !== 'function') return;
    snapQueued = true;
    requestAnimationFrame(() => {
      snapQueued = false;
      snapBees();
    });
  }
  if (typeof globalThis.addEventListener === 'function') {
    globalThis.addEventListener('scroll', queueSnapBees, { passive: true, capture: true });
    globalThis.addEventListener('resize', queueSnapBees);
  }

  globalThis.xSwarmBees = {
    colorOf,
    tileBackground,
    beePose,
    beeImgUrl,
    createBeeSprite,
    createBeeAvatar,
    createBeeTile,
    snapBees: queueSnapBees,
  };
})();
