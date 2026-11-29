/* Orthographic, offline file map. World coordinates and picking use the same projection. */
'use strict';
const FileCity = (() => {
  const palette = {
    backend: ['#b7d5c7', '#69a58e', '#487b6b'],
    frontend: ['#bdcfe5', '#839fbd', '#637e9d'],
    deploy: ['#ead8b1', '#bba579', '#95815b'],
    other: ['#d0c9d8', '#a599ad', '#82768c'],
    muted: ['#d9e3de', '#b4c6bc', '#94ac9f'],
    focus: ['#8ed8b8', '#318e74', '#206e5a'],
    selected: ['#ffcf73', '#d38c38', '#9c6628'],
  };
  const pitch = 0.49;
  const street = 1.45;
  const lot = 0.78;
  function by(items, keyFn) {
    const groups = new Map();
    for (const item of items) {
      const key = keyFn(item);
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(item);
    }
    return groups;
  }
  // Place equal-footprint lots in blocks and blocks in districts, with wider streets between districts.
  function pack(blocks, gap, aspect) {
    const area = blocks.reduce((sum, b) => sum + (b.w + gap) * (b.d + gap), 0);
    const limit = Math.max(
      Math.sqrt(area * aspect),
      ...blocks.map((b) => b.w),
      1,
    );
    let x = 0,
      z = 0,
      rowDepth = 0,
      w = 0;
    for (const b of blocks) {
      if (x > 0 && x + b.w > limit) {
        z += rowDepth + gap;
        x = 0;
        rowDepth = 0;
      }
      b.x = x;
      b.z = z;
      rowDepth = Math.max(rowDepth, b.d);
      w = Math.max(w, x + b.w);
      x += b.w + gap;
    }
    return { w, d: z + rowDepth };
  }
  function sitePlan(files, local, grouped) {
    const districts = by(files, (f) => {
      if (grouped) return f.sector;
      const p = f.path.split('/');
      return local
        ? p.at(-2) || '根目录'
        : p.length > 2
          ? p.slice(0, 2).join('/')
          : p[0];
    });
    const areas = [];
    for (const [name, members] of districts) {
      const streets = by(members, (f) =>
        grouped
          ? name
          : local
            ? f.path.slice(0, f.path.lastIndexOf('/'))
            : f.pkg || f.path.split('/').slice(0, 4).slice(0, -1).join('/'),
      );
      const blocks = [...streets.entries()]
        .map(([name, items]) => {
          const w = Math.ceil(Math.sqrt(items.length));
          return { name, items, w, d: Math.ceil(items.length / w) };
        })
        .sort((a, b) => b.d - a.d || a.name.localeCompare(b.name));
      areas.push({
        name,
        blocks,
        count: members.length,
        ...pack(blocks, 0.8, 1.35),
      });
    }
    areas.sort((a, b) => b.d - a.d || a.name.localeCompare(b.name));
    const { w, d } = pack(areas, street, 1.45);
    const buildings = [];
    for (const a of areas) {
      for (const b of a.blocks)
        b.items.forEach((f, i) => {
          buildings.push({
            file: f,
            x: a.x + b.x + (i % b.w) + 0.5 - w / 2,
            z: a.z + b.z + Math.floor(i / b.w) + 0.5 - d / 2,
          });
        });
    }
    return {
      areas,
      buildings,
      w,
      d,
      max: Math.max(1, ...files.map((f) => f.rloc)),
    };
  }
  function inside(x, y, poly) {
    let hit = false;
    for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
      const a = poly[i],
        b = poly[j];
      if (
        a.y > y !== b.y > y &&
        x < ((b.x - a.x) * (y - a.y)) / (b.y - a.y) + a.x
      )
        hit = !hit;
    }
    return hit;
  }
  function mount(canvas, files, options) {
    if (!files.length) return { destroy() {}, command() {} };
    const plan = sitePlan(files, options.local, options.grouped);
    const camera = options.camera;
    const context = canvas.getContext('2d');
    const tip = canvas.parentElement.querySelector('.city-tooltip');
    let targets = [],
      labels = [],
      hoverId = null,
      frame = 0,
      drag = null;
    function paint() {
      frame = 0;
      const width = canvas.clientWidth,
        height = canvas.clientHeight;
      if (!width || !height) return;
      const dpr = Math.min(2, window.devicePixelRatio || 1);
      const px = Math.round(width * dpr),
        py = Math.round(height * dpr);
      if (canvas.width !== px || canvas.height !== py) {
        canvas.width = px;
        canvas.height = py;
      }
      context.setTransform(dpr, 0, 0, dpr, 0, 0);
      context.clearRect(0, 0, width, height);
      const cs = Math.cos(camera.angle),
        sn = Math.sin(camera.angle);
      const tallest = Math.max(1.5, Math.max(plan.w, plan.d) * 0.3);
      const blocks = plan.buildings.map((b) => ({
        ...b,
        depth: b.x * sn + b.z * cs,
        ht: (b.file.rloc / plan.max) * tallest,
      }));
      blocks.sort((a, b) => a.depth - b.depth);
      const spanX = Math.abs(cs) * plan.w + Math.abs(sn) * plan.d;
      const spanZ = Math.abs(sn) * plan.w + Math.abs(cs) * plan.d;
      const ceiling = Math.min(
        ...blocks.map((b) => (b.depth - 0.7) * pitch - b.ht),
        (-spanZ * pitch) / 2,
      );
      const floor = (spanZ * pitch) / 2;
      const scale =
        Math.min(
          (width - 40) / Math.max(spanX + 1, 1),
          (height - 62) / Math.max(floor - ceiling + 0.8, 1),
        ) * camera.zoom;
      const midX = width / 2 + camera.panX,
        midY = height / 2 + 3 - ((ceiling + floor) * scale) / 2 + camera.panY;
      const project = (x, z, h = 0) => ({
        x: midX + (x * cs - z * sn) * scale,
        y: midY + ((x * sn + z * cs) * pitch - h) * scale,
      });
      function poly(points, fill, stroke = '') {
        context.beginPath();
        context.moveTo(points[0].x, points[0].y);
        for (const p of points.slice(1)) context.lineTo(p.x, p.y);
        context.closePath();
        context.fillStyle = fill;
        context.fill();
        if (stroke) {
          context.lineWidth = 0.8;
          context.strokeStyle = stroke;
          context.stroke();
        }
      }
      for (const a of plan.areas) {
        const x = a.x - plan.w / 2 - 0.24,
          z = a.z - plan.d / 2 - 0.24,
          w = a.w + 0.48,
          d = a.d + 0.48;
        poly(
          [
            project(x, z),
            project(x + w, z),
            project(x + w, z + d),
            project(x, z + d),
          ],
          '#dce8df',
          '#bdcec3',
        );
      }
      targets = [];
      for (const b of blocks) {
        const f = b.file;
        const category = f.path.split('/')[0];
        const colors =
          f.id === options.file
            ? palette.selected
            : options.mark
              ? options.mark(f)
                ? palette.focus
                : palette.muted
              : palette[category] || palette.other;
        const corners = [
          [-1, -1],
          [1, -1],
          [1, 1],
          [-1, 1],
        ].map(([x, z]) => [b.x + (x * lot) / 2, b.z + (z * lot) / 2]);
        const bottom = corners.map(([x, z]) => project(x, z)),
          top = corners.map(([x, z]) => project(x, z, b.ht));
        const faces = [];
        if (b.ht > 0) {
          for (const i of [cs > 0 ? 2 : 0, sn > 0 ? 1 : 3]) {
            const j = (i + 1) % 4,
              face = [top[i], top[j], bottom[j], bottom[i]];
            poly(face, colors[(i % 2) + 1]);
            faces.push(face);
          }
        }
        const hovered = f.id === hoverId;
        poly(
          top,
          hovered ? '#ffe1a0' : colors[0],
          f.id === options.file || hovered ? '#855621' : '',
        );
        faces.push(top);
        const xs = bottom.map((p) => p.x),
          ys = top.map((p) => p.y);
        targets.push({
          f,
          faces,
          peak: project(b.x, b.z, b.ht),
          left: Math.min(...xs),
          right: Math.max(...xs),
          up: Math.min(...ys),
          down: Math.max(...bottom.map((p) => p.y)),
        });
      }
      // Keep annotations sparse so the street plan remains legible on rotation.
      const occupied = [];
      labels = [];
      function annotate(text, point, primary, item) {
        context.font = `${primary ? '600' : '500'} 11px ui-monospace, monospace`;
        const w = context.measureText(text).width + 12,
          h = 19;
        for (const [dx, dy] of [
          [9, -22],
          [-w - 9, -22],
          [9, 5],
          [-w - 9, 5],
        ]) {
          const x = point.x + dx,
            y = point.y + dy;
          if (x < 4 || y < 4 || x + w > width - 4 || y + h > height - 4)
            continue;
          if (
            occupied.some(
              (r) =>
                x < r.x + r.w + 5 &&
                x + w + 5 > r.x &&
                y < r.y + r.h + 4 &&
                y + h + 4 > r.y,
            )
          )
            continue;
          context.strokeStyle = primary ? '#41695a' : '#7c978a';
          context.lineWidth = 1;
          context.beginPath();
          context.moveTo(point.x, point.y);
          context.lineTo(dx > 0 ? x : x + w, y + h / 2);
          context.stroke();
          context.fillStyle = primary ? '#164c40' : '#f4f9f5e8';
          context.fillRect(x, y, w, h);
          context.fillStyle = primary ? '#fff' : '#395f4f';
          context.fillText(text, x + 6, y + 13);
          occupied.push({ x, y, w, h });
          if (item) labels.push({ x, y, w, h, item });
          break;
        }
      }
      const candidates = options.mark
        ? targets.filter((t) => options.mark(t.f))
        : targets;
      const featured =
        targets.find((t) => t.f.id === options.file) ||
        (options.mark &&
          candidates.reduce(
            (best, t) => (!best || t.f.rloc > best.f.rloc ? t : best),
            null,
          ));
      if (featured)
        annotate(
          `${featured.f.label || featured.f.path.split('/').at(-1)} · ${featured.f.rloc} ${options.metric}`,
          featured.peak,
          true,
          featured.f,
        );
      if (options.grouped) {
        for (const t of targets
          .slice()
          .sort((a, b) => b.f.rloc - a.f.rloc)
          .slice(0, width < 450 ? 3 : 5)) {
          if (t !== featured) annotate(t.f.label, t.peak, false, t.f);
        }
      }
      const major = plan.areas
        .slice()
        .sort((a, b) => b.count - a.count)
        .slice(0, width < 480 ? 2 : 4);
      for (const a of options.grouped ? [] : major) {
        const center = project(
          a.x + a.w * 0.5 - plan.w / 2,
          a.z + a.d - plan.d / 2,
        );
        annotate(a.name, center, false);
      }
    }
    function schedule() {
      if (!frame) frame = requestAnimationFrame(paint);
    }
    function pick(ev) {
      const rect = canvas.getBoundingClientRect(),
        x = ev.clientX - rect.left,
        y = ev.clientY - rect.top;
      const label = labels.find(
        (p) => x >= p.x && x <= p.x + p.w && y >= p.y && y <= p.y + p.h,
      );
      if (label) return label.item;
      let closest = null,
        best = (ev.pointerType === 'touch' ? 16 : 9) ** 2;
      for (let i = targets.length - 1; i >= 0; i--) {
        const t = targets[i];
        if (
          x >= t.left &&
          x <= t.right &&
          y >= t.up &&
          y <= t.down &&
          t.faces.some((p) => inside(x, y, p))
        )
          return t.f;
        if (
          x < t.left - 16 ||
          x > t.right + 16 ||
          y < t.up - 16 ||
          y > t.down + 16
        )
          continue;
        for (const face of t.faces) {
          for (let j = 0; j < face.length; j++) {
            const a = face[j],
              b = face[(j + 1) % face.length],
              dx = b.x - a.x,
              dy = b.y - a.y;
            const u = Math.max(
              0,
              Math.min(
                1,
                ((x - a.x) * dx + (y - a.y) * dy) / (dx * dx + dy * dy || 1),
              ),
            );
            const d = (x - a.x - u * dx) ** 2 + (y - a.y - u * dy) ** 2;
            if (d < best) {
              best = d;
              closest = t.f;
            }
          }
        }
      }
      return closest;
    }
    canvas.onpointerdown = (ev) => {
      if (ev.button !== 0) return;
      drag = {
        start: ev.clientX,
        y: ev.clientY,
        angle: camera.angle,
        panX: camera.panX,
        panY: camera.panY,
        rotate: ev.shiftKey,
        hit: pick(ev),
        moved: false,
      };
      canvas.setPointerCapture(ev.pointerId);
      tip.hidden = true;
    };
    canvas.onpointermove = (ev) => {
      if (drag) {
        if (
          Math.hypot(ev.clientX - drag.start, ev.clientY - drag.y) >
          (ev.pointerType === 'touch' ? 12 : 8)
        )
          drag.moved = true;
        if (drag.moved) {
          if (drag.rotate)
            camera.angle = drag.angle + (ev.clientX - drag.start) * 0.009;
          else {
            camera.panX = drag.panX + ev.clientX - drag.start;
            camera.panY = drag.panY + ev.clientY - drag.y;
          }
          schedule();
        }
        return;
      }
      const f = pick(ev);
      if (hoverId !== f?.id) {
        hoverId = f?.id;
        schedule();
      }
      tip.hidden = !f;
      if (f) {
        tip.textContent =
          (f.label || f.path) + ' · ' + f.rloc + ' ' + options.metric;
        canvas.style.cursor = 'pointer';
      } else canvas.style.cursor = 'grab';
    };
    canvas.onpointerleave = () => {
      tip.hidden = true;
      hoverId = null;
      schedule();
    };
    canvas.onpointercancel = () => {
      drag = null;
    };
    canvas.onpointerup = (ev) => {
      if (!drag) return;
      const f = !drag.moved && (drag.hit || pick(ev));
      drag = null;
      if (canvas.hasPointerCapture(ev.pointerId))
        canvas.releasePointerCapture(ev.pointerId);
      if (f) options.pick(f.id);
    };
    function command(action) {
      if (action === 'in') camera.zoom = Math.min(3, camera.zoom * 1.25);
      if (action === 'out') camera.zoom = Math.max(0.6, camera.zoom / 1.25);
      if (action === 'rotate') camera.angle += Math.PI / 8;
      if (action === 'reset') {
        camera.angle = 0.55;
        camera.zoom = 1;
        camera.panX = 0;
        camera.panY = 0;
      }
      schedule();
    }
    const observer = new ResizeObserver(schedule);
    observer.observe(canvas);
    paint();
    return {
      command,
      destroy() {
        observer.disconnect();
        cancelAnimationFrame(frame);
      },
    };
  }
  return { mount };
})();
