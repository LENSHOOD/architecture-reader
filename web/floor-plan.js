'use strict';
// Local SVG floor plan inspired by Wirehouse's room/block/port navigation.
// Coordinates use the aisles between rooms so pipes do not run through labels.
const FloorPlan = (() => {
  const colors = { inside: '#187a73', in: '#a75c20', out: '#5669a3' };
  const weight = (count) => 1.4 + 0.95 * Math.log2(Math.max(1, count));
  const kindNames = { inside: '层内', in: '外部导入本层', out: '本层导入外部' };
  function visibleEdges(floor, filter, all, chosen) {
    const matches = floor.edges.filter(
      (e) => filter === 'all' || e.kind === filter,
    );
    const limit = { inside: floor.mode === 'overview' ? 6 : 9, in: 4, out: 3 };
    const used = { inside: 0, in: 0, out: 0 };
    const shown = matches.filter(
      (e) => all || ++used[e.kind] <= limit[e.kind] || e.key === chosen,
    );
    if (!all && floor.mode === 'overview') {
      const visible = new Set(shown.flatMap((e) => [e.from, e.to]));
      for (const edge of matches) {
        if (visible.has(edge.from) && visible.has(edge.to)) continue;
        shown.push(edge);
        visible.add(edge.from);
        visible.add(edge.to);
      }
    }
    return { matches, shown };
  }
  function wrapName(name, limit) {
    if (name.length <= limit) return [name];
    const prefix = name.slice(0, limit);
    const split =
      Math.max(...['/', '_', '.', '-'].map((s) => prefix.lastIndexOf(s))) + 1;
    const at = split >= limit / 2 ? split : limit;
    const rest = name.slice(at);
    return [
      name.slice(0, at),
      rest.length > limit ? rest.slice(0, limit - 1) + '…' : rest,
    ];
  }
  function layout(floor, shown, width) {
    const ports = new Set();
    for (const e of shown) {
      if (e.kind === 'in') ports.add(e.from);
      if (e.kind === 'out') ports.add(e.to);
    }
    const maxCols = width < 555 ? 2 : width < 845 ? 3 : 4;
    const count = floor.internal.length;
    const cols = Math.max(
      1,
      Math.min(
        maxCols,
        count === 4 ? 2 : count < 7 ? Math.min(count, 3) : count,
      ),
    );
    const rail = 20,
      top = 49;
    const cell = (width - 2 * rail) / cols;
    const overview = floor.mode === 'overview';
    const rowHeight = overview ? 124 : 111;
    const positions = new Map();
    function position(path, index, columns, size, start, step, boundary) {
      const col = index % columns,
        row = Math.floor(index / columns);
      const cx = rail + (col + 0.5) * size;
      const w = Math.min(size - (width < 460 ? 24 : 48), boundary ? 205 : 220);
      const h = boundary ? 53 : overview ? 80 : 70;
      positions.set(path, {
        path,
        cx,
        cy: start + row * step + h / 2,
        w,
        h,
        col,
        row,
        size,
        boundary,
      });
    }
    floor.internal.forEach((n, i) =>
      position(n.path, i, cols, cell, top, rowHeight, false),
    );
    const wallEnd =
      top + (Math.ceil(count / cols) - 1) * rowHeight + (overview ? 104 : 94);
    const portCols = Math.max(1, Math.min(maxCols, ports.size));
    const portSize = (width - 2 * rail) / portCols;
    [...ports].forEach((path, i) =>
      position(path, i, portCols, portSize, wallEnd + 47, 76, true),
    );
    const height = ports.size
      ? wallEnd + 42 + Math.ceil(ports.size / portCols) * 76
      : wallEnd + 18;
    return { width, height, wallEnd, ports, positions };
  }
  function rounded(points) {
    const pts = points.filter(
      ([x, y], i) => !i || x !== points[i - 1][0] || y !== points[i - 1][1],
    );
    let d = `M${pts[0]}`;
    for (let i = 1; i + 1 < pts.length; i++) {
      const [ax, ay] = pts[i - 1],
        [x, y] = pts[i],
        [bx, by] = pts[i + 1];
      const a = Math.hypot(x - ax, y - ay),
        b = Math.hypot(bx - x, by - y);
      const r = Math.min(8, a / 2, b / 2);
      d += ` L${x - ((x - ax) * r) / a},${y - ((y - ay) * r) / a} Q${x},${y} ${x + ((bx - x) * r) / b},${y + ((by - y) * r) / b}`;
    }
    return d + ' L' + pts.at(-1);
  }
  // Use a shallow arc when it can clear the other blocks (as in Wirehouse's
  // plan view). Route longer or obstructed pipes through the aisles instead.
  function clearArc(a, b, positions) {
    const dx = b.cx - a.cx,
      dy = b.cy - a.cy;
    const length = Math.hypot(dx, dy);
    const bend = Math.min(44, length * 0.17);
    const mid = [
      (a.cx + b.cx) / 2 - (dy / length) * bend,
      (a.cy + b.cy) / 2 + (dx / length) * bend,
    ];
    function border(node, gap) {
      const vx = mid[0] - node.cx,
        vy = mid[1] - node.cy;
      const scale = Math.min(
        (node.w / 2 + gap) / Math.abs(vx),
        (node.h / 2 + gap) / Math.abs(vy),
      );
      return [node.cx + vx * scale, node.cy + vy * scale];
    }
    const start = border(a, 1),
      end = border(b, 4);
    function point(t) {
      return start.map(
        (v, k) => (1 - t) ** 2 * v + 2 * (1 - t) * t * mid[k] + t * t * end[k],
      );
    }
    const samples = Math.ceil(length / 14);
    const blockers = [...positions.values()].filter(
      (p) =>
        p !== a &&
        p !== b &&
        p.cx + p.w / 2 > Math.min(start[0], mid[0], end[0]) - 6 &&
        p.cx - p.w / 2 < Math.max(start[0], mid[0], end[0]) + 6 &&
        p.cy + p.h / 2 > Math.min(start[1], mid[1], end[1]) - 6 &&
        p.cy - p.h / 2 < Math.max(start[1], mid[1], end[1]) + 6,
    );
    for (let step = 1; blockers.length && step < samples; step++) {
      const [x, y] = point(step / samples);
      if (
        blockers.some(
          (p) =>
            Math.abs(x - p.cx) < p.w / 2 + 5 &&
            Math.abs(y - p.cy) < p.h / 2 + 5,
        )
      )
        return null;
    }
    return { d: `M${start} Q${mid} ${end}`, label: point(0.52) };
  }
  function wire(a, b, i, plan) {
    const arc = clearArc(a, b, plan.positions);
    if (arc) return arc;
    // Try a horizontal or vertical aisle near the endpoints. Keep the shortest
    // unobstructed route; the directory perimeter provides a final escape lane.
    const jitter = ((i * 7) % 13) - 6;
    const shapes = [...plan.positions.values()];
    const boxes = shapes.map((p) => [
      p.cx - p.w / 2,
      p.cy - p.h / 2,
      p.cx + p.w / 2,
      p.cy + p.h / 2,
    ]);
    if (plan.ports.size)
      boxes.push([20, plan.wallEnd + 16, 195, plan.wallEnd + 36]);
    let pts,
      bestLength = Infinity;
    function consider(candidate) {
      let length = 0;
      for (let j = 1; j < candidate.length; j++) {
        const [x, y] = candidate[j - 1],
          [u, v] = candidate[j];
        if (
          boxes.some(
            ([x0, y0, x1, y1]) =>
              Math.max(x, u) > x0 &&
              Math.min(x, u) < x1 &&
              Math.max(y, v) > y0 &&
              Math.min(y, v) < y1,
          )
        )
          return;
        length += Math.hypot(u - x, v - y);
      }
      if (length < bestLength) {
        bestLength = length;
        pts = candidate;
      }
    }
    const vertical = [
      a.cx - a.w / 2 - 14,
      a.cx + a.w / 2 + 14,
      b.cx - b.w / 2 - 14,
      b.cx + b.w / 2 + 14,
      (a.cx + b.cx) / 2,
    ];
    for (const center of vertical) {
      const lane = center + jitter,
        sa = Math.sign(lane - a.cx),
        sb = Math.sign(lane - b.cx);
      if (
        Math.abs(lane - a.cx) < a.w / 2 + 7 ||
        Math.abs(lane - b.cx) < b.w / 2 + 7
      )
        continue;
      const y1 = a.cy + jitter,
        y2 = b.cy - jitter;
      consider([
        [a.cx + sa * (a.w / 2 + 1), y1],
        [lane, y1],
        [lane, y2],
        [b.cx + sb * (b.w / 2 + 4), y2],
      ]);
    }
    const horizontal = [
      a.cy - a.h / 2 - 13,
      a.cy + a.h / 2 + 13,
      b.cy - b.h / 2 - 13,
      b.cy + b.h / 2 + 13,
      (a.cy + b.cy) / 2,
    ];
    for (const center of horizontal) {
      const lane = center + jitter,
        sa = Math.sign(lane - a.cy),
        sb = Math.sign(lane - b.cy);
      if (
        Math.abs(lane - a.cy) < a.h / 2 + 7 ||
        Math.abs(lane - b.cy) < b.h / 2 + 7
      )
        continue;
      const x1 = a.cx + jitter * 2,
        x2 = b.cx - jitter * 2;
      consider([
        [x1, a.cy + sa * (a.h / 2 + 1)],
        [x1, lane],
        [x2, lane],
        [x2, b.cy + sb * (b.h / 2 + 4)],
      ]);
    }
    if (!pts) {
      const sy = Math.sign(b.cy - a.cy) || 1;
      const x1 = a.cx + jitter * 2,
        x2 = b.cx - jitter * 2;
      const y1 = a.cy + sy * (a.h / 2 + 14) + jitter,
        y2 = b.cy - sy * (b.h / 2 + 14) + jitter;
      const lane =
        (a.cx + b.cx) / 2 < plan.width / 2
          ? 15 + jitter
          : plan.width - 15 + jitter;
      pts = [
        [x1, a.cy + (sy * a.h) / 2],
        [x1, y1],
        [lane, y1],
        [lane, y2],
        [x2, y2],
        [x2, b.cy - sy * (b.h / 2 + 4)],
      ];
    }
    let length = 0,
      label;
    for (let j = 1; j < pts.length; j++) {
      const [x, y] = pts[j - 1],
        [u, v] = pts[j];
      const len = Math.hypot(x - u, y - v);
      if (len > length) {
        length = len;
        label = [(x + u) / 2, (y + v) / 2];
      }
    }
    return { d: rounded(pts), label };
  }
  function render(host, options) {
    const { floor, index, shown, chosen, esc, onRoom, onPipe, onZoom, camera } =
      options;
    let svg,
      lastWidth = 0;
    const nameFor = floor.nameFor || index.nameFor;
    const measure =
      floor.mode === 'overview'
        ? document.createElement('canvas').getContext('2d')
        : null;
    if (measure)
      measure.font =
        '680 15px ' + getComputedStyle(host).getPropertyValue('--sans').trim();
    function block(p) {
      const node = floor.nodeFor
          ? floor.nodeFor(p.path)
          : index.tree.get(p.path),
        file = node.file;
      const port = floor.ports.get(p.path);
      const current = !!file && floor.node.path === p.path;
      const colorClass = p.boundary ? 'port' : file ? 'file' : 'folder';
      const name = nameFor(p.path, p.boundary);
      const annotation = floor.annotation?.(p.path);
      const group = node.group;
      const tone =
        annotation?.tone || (floor.spec && !p.boundary ? 'neutral' : '');
      const toneAttr = tone ? ` data-tone="${esc(tone)}"` : '';
      const semanticLabel = group
        ? `${group.members.length} 个包`
        : annotation?.name;
      const x = p.cx - p.w / 2,
        y = p.cy - p.h / 2;
      const lines =
        group && measure && measure.measureText(name).width > p.w - 24
          ? name.split(/(?=与)/u).map((word) => word.trim())
          : wrapName(
              name,
              Math.max(
                9,
                Math.floor(
                  (p.w - (p.boundary ? 34 : 26)) / (p.boundary ? 7.4 : 7.8),
                ),
              ),
            );
      const info = group
        ? group.members[0]
        : p.boundary
          ? [
              port.in.size ? `入 ${port.in.size}` : '',
              port.out.size ? `出 ${port.out.size}` : '',
            ]
              .filter(Boolean)
              .join(' · ')
          : file
            ? file.rloc == null
              ? '源码文件'
              : `${file.rloc} ${options.metric}`
            : `${node.count.toLocaleString('en-US')} 个文件`;
      const limit = Math.floor((p.w - 24) / 7);
      const infoText =
        group && info.length > limit ? info.slice(0, limit - 1) + '…' : info;
      const infoY = p.boundary ? p.h - 7 : p.h - 9;
      const textY = p.boundary
        ? lines.length === 1
          ? 21
          : 14
        : lines.length === 1
          ? group
            ? 45
            : 38
          : 29;
      const caption = lines
        .map(
          (line, i) => `<tspan x="12" dy="${i ? 14 : 0}">${esc(line)}</tspan>`,
        )
        .join('');
      const tag = p.boundary
        ? ''
        : semanticLabel
          ? `<circle class="fp-tone-dot" cx="15" cy="13" r="3.5"/><text class="fp-role" x="23" y="16.5">${esc(semanticLabel)}</text>`
          : `<path class="fp-icon" d="${file ? 'M12 7h7l3 3v6H12z M18 7v4h4' : 'M12 8h5l2 2h6v7H12z'}"/>`;
      const action = current
        ? ''
        : `role="button" tabindex="0" data-room="${esc(p.path)}" aria-label="${p.boundary ? '跟随端口' : '进入'} ${esc(name)}${semanticLabel ? ' · ' + esc(semanticLabel) : ''}"`;
      return `<g class="fp-block ${colorClass}${current ? ' current' : ''}${group ? ' group' : ''}"${toneAttr} transform="translate(${x},${y})" data-path="${esc(p.path)}" ${action}><title>${esc(group ? name + ' · ' + group.why : p.path)}${semanticLabel ? ' · ' + esc(semanticLabel) : ''} · ${esc(info)}</title><rect class="fp-block-bg" width="${p.w}" height="${p.h}" rx="${p.boundary ? 5 : 3}"/>${tag}${current ? '' : `<path class="fp-open" d="M${p.w - 19} 10h7v7m0-7-8 8"/>`}<text class="fp-name" x="12" y="${textY}">${caption}</text><text class="fp-info" x="12" y="${infoY}">${esc(infoText)}</text></g>`;
    }
    function draw() {
      const width = Math.max(335, Math.round(host.clientWidth));
      if (svg && width === lastWidth) return;
      lastWidth = width;
      const plan = layout(floor, shown, width);
      const defs = shown
        .map((edge, i) => {
          const size = Math.max(10, weight(edge.sites.length) * 1.5 + 6);
          return `<marker id="fp-arrow-${i}" markerUnits="userSpaceOnUse" viewBox="0 0 12 12" refX="10" refY="6" markerWidth="${size}" markerHeight="${size}" orient="auto"><path d="M0,0 12,6 0,12 3.3,6Z" fill="${colors[edge.kind]}"/></marker>`;
        })
        .join('');
      const badges = [],
        segments = [];
      const wires = shown
        .map((edge, i) => ({ edge, i }))
        .sort(
          (a, b) =>
            Number(a.edge.key === chosen) - Number(b.edge.key === chosen) ||
            b.edge.sites.length - a.edge.sites.length,
        );
      for (const { edge: e, i } of wires) {
        const a = plan.positions.get(e.from),
          b = plan.positions.get(e.to);
        const { d, label } = wire(a, b, i, plan);
        const w = weight(e.sites.length),
          active = e.key === chosen;
        const title = `${nameFor(e.from, a.boundary)} → ${nameFor(e.to, b.boundary)} · ${e.sites.length} 处导入`;
        segments.push(
          `<g class="fp-wire${active ? ' picked' : ''}" role="button" tabindex="0" aria-label="${esc(title)}" data-pipe="${esc(e.key)}"><title>${esc(title)}</title><path d="${d}" class="fp-wire-ink" fill="none" stroke="${colors[e.kind]}" stroke-width="${w}" marker-end="url(#fp-arrow-${i})"/><path class="fp-wire-hit" d="${d}" stroke="transparent" stroke-width="${Math.max(15, w + 8)}" fill="none"/></g>`,
        );
        if (active || (i < (floor.mode === 'overview' ? 6 : 3) && !chosen)) {
          const [x, y] = label;
          if (
            active ||
            !badges.some(
              (v) => Math.abs(x - v.x) < 32 && Math.abs(y - v.y) < 18,
            )
          ) {
            badges.push({
              x,
              y,
              html: `<g class="fp-weight" data-pipe="${esc(e.key)}" data-for="${esc(e.key)}" transform="translate(${x},${y})"><rect x="-15" y="-8" width="30" height="16" rx="7"/><text y="3.5">${e.sites.length}</text></g>`,
            });
          }
        }
      }
      const floorLabel =
        floor.label || (floor.node.file ? '当前文件' : '当前目录');
      const portLabel =
        floor.portLabel || (floor.node.file ? '相邻文件' : '外部包与目录');
      const portBand = plan.ports.size
        ? `<rect class="fp-port-band" x="9" y="${plan.wallEnd + 12}" width="${width - 18}" height="${plan.height - plan.wallEnd - 21}" rx="4"/>`
        : '';
      host.innerHTML = `<svg class="fp-svg" viewBox="0 0 ${width} ${plan.height}" width="${width * camera.zoom}" height="${plan.height * camera.zoom}" role="group" aria-label="依赖平面图"><defs>${defs}<pattern id="fp-grid" width="15" height="15" patternUnits="userSpaceOnUse"><path d="M15 0H0V15" fill="none" stroke="#cedbd1" stroke-width="0.6"/></pattern></defs><rect class="fp-slab" x="9" y="10" width="${width - 18}" height="${plan.wallEnd - 10}"/><rect x="10" y="11" width="${width - 20}" height="${plan.wallEnd - 12}" fill="url(#fp-grid)"/><path class="fp-corners" d="M9 25V10h16 M${width - 25} 10h16v15 M9 ${plan.wallEnd - 15}v15h16 M${width - 25} ${plan.wallEnd}h16v-15"/>${portBand}<text class="fp-zone-label" x="24" y="32">${floorLabel} · ${esc(floor.group?.name || floor.node.name)}</text>${segments.join('')}${plan.ports.size ? `<text class="fp-zone-label fp-port-label" x="24" y="${plan.wallEnd + 34}">${portLabel} · ${plan.ports.size} / ${floor.ports.size} 个端口</text>` : ''}${[...plan.positions.values()].map(block).join('')}${badges.map((b) => b.html).join('')}</svg>`;
      svg = host.firstElementChild;
      host.scrollLeft = camera.x;
      host.scrollTop = camera.y;
    }
    function command(action) {
      if (!svg) return;
      const old = camera.zoom;
      camera.zoom =
        action === 'reset'
          ? 1
          : Math.max(
              0.5,
              Math.min(2.5, +(old * (action === 'in' ? 1.25 : 0.8)).toFixed(3)),
            );
      const box = svg.viewBox.baseVal;
      const x =
        ((host.scrollLeft + host.clientWidth / 2) * camera.zoom) / old -
        host.clientWidth / 2;
      const y =
        ((host.scrollTop + host.clientHeight / 2) * camera.zoom) / old -
        host.clientHeight / 2;
      svg.setAttribute('width', box.width * camera.zoom);
      svg.setAttribute('height', box.height * camera.zoom);
      host.scrollLeft = action === 'reset' ? 0 : x;
      host.scrollTop = action === 'reset' ? 0 : y;
      onZoom(camera.zoom);
    }
    function highlight(el) {
      if (!svg) return;
      const block = el?.closest('[data-path]')?.dataset.path;
      const pipe =
        el?.closest('[data-pipe]')?.dataset.pipe || (!block && chosen);
      const related = new Set(block ? [block] : []);
      const lit = new Set();
      for (const e of shown)
        if (pipe === e.key || block === e.from || block === e.to) {
          related.add(e.from);
          related.add(e.to);
          lit.add(e.key);
        }
      for (const g of svg.querySelectorAll('[data-pipe]'))
        g.classList.toggle(
          'faded',
          !!(block || pipe) && !lit.has(g.dataset.pipe),
        );
      for (const g of svg.querySelectorAll('[data-path]'))
        g.classList.toggle(
          'quiet',
          !!(block || pipe) && !related.has(g.dataset.path),
        );
      for (const g of svg.querySelectorAll('[data-for]'))
        g.classList.toggle(
          'faded',
          !!(block || pipe) && !lit.has(g.dataset.for),
        );
    }
    function activate(target) {
      const el = target.closest('[data-room], [data-pipe]');
      if (el?.hasAttribute('data-room')) onRoom(el.dataset.room);
      else if (el) onPipe(el.dataset.pipe);
    }
    let drag = null,
      moved = false;
    host.onpointerdown = (e) => {
      moved = false;
      if (e.button || e.pointerType === 'touch') return;
      drag = {
        x: e.clientX,
        y: e.clientY,
        left: host.scrollLeft,
        top: host.scrollTop,
      };
    };
    host.onpointermove = (e) => {
      if (!e.buttons) drag = null;
      if (!drag) return;
      const dx = e.clientX - drag.x,
        dy = e.clientY - drag.y;
      if (!moved && Math.hypot(dx, dy) < 5) return;
      moved = true;
      host.setPointerCapture(e.pointerId);
      host.scrollLeft = drag.left - dx;
      host.scrollTop = drag.top - dy;
    };
    host.onpointerup = host.onpointercancel = () => {
      drag = null;
    };
    host.onclick = (e) => {
      if (!moved) activate(e.target);
    };
    host.onkeydown = (e) => {
      if (
        ['Enter', ' '].includes(e.key) &&
        e.target.closest('[data-room], [data-pipe]')
      ) {
        e.preventDefault();
        activate(e.target);
      }
    };
    host.onpointerover = host.onfocusin = (e) => highlight(e.target);
    host.onpointerleave = host.onfocusout = () => highlight(null);
    host.onscroll = () => {
      camera.x = host.scrollLeft;
      camera.y = host.scrollTop;
    };
    const observer = new ResizeObserver(() => {
      draw();
      highlight(null);
    });
    draw();
    highlight(null);
    observer.observe(host);
    return { command, destroy: () => observer.disconnect() };
  }
  return { visibleEdges, render, weight, kindNames };
})();
