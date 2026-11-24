/* plotter_chart.js — Plotter : état → points tracés (unités + lissage), rendu Chart.js
   (plugin inline : fond, lignes / marqueurs / lectures, légende déplaçable + chartjs-plugin-zoom),
   exports PNG / SVG / CSV / LaTeX pgfplots.
   API (window.plotterChart) :
     palettes, fmtNum, smooth(points,k), interpolateY(points,x), crossings(points,y), buildPlotData(state),
     render(pd, canvas, {onRangeChange, panAllowed}), toPNG(chart, scale), toSVG(chart, pd), toCSV(pd, sep), toLaTeX(pd, {maxPoints})
   Tolère l'absence de Chart.js (render renvoie null) : parse/CSV/LaTeX restent utilisables.
   La mise en page de la légende et des étiquettes de lecture est calculée au dessin et rangée dans chart.$layout :
   le hit-test du glisser-déposer (plotter_app.js) et toSVG la relisent, donc l'écran et les exports coïncident.
*/
(function () {
  'use strict';
  const root = (typeof window !== 'undefined') ? window : globalThis;

  const palettes = {
    standard: ['#1f5fbf', '#d9480f', '#2b8a3e', '#7048e8', '#c2255c', '#0b7285', '#e67700'],
    pastel:  ['#2b8cc4', '#f2a541', '#9b5de5', '#4cc9f0', '#52b788', '#e76f51'],
    vives:   ['#ef4444', '#f59e0b', '#10b981', '#3b82f6', '#8b5cf6', '#ec4899'],
    sombres: ['#0b1228', '#7f1d1d', '#1e3a8a', '#14532d', '#4b5563', '#78350f'],
    mono:    ['#111827', '#374151', '#6b7280', '#9ca3af', '#d1d5db']
  };
  const FONT = '"IBM Plex Sans", Helvetica, Arial, sans-serif';
  const DASH = { solid: [], dashed: [8, 5], dotted: [2, 4], dashdot: [9, 4, 2, 4] };
  const TEX_DASH = { solid: 'solid', dashed: 'dashed', dotted: 'dotted', dashdot: 'dashdotted' };
  const TEX_MARK = { circle: '*', rect: 'square*', triangle: 'triangle*', rectRot: 'diamond*', crossRot: 'x' };
  // ponytail: densité de symboles fixe (~25 par courbe), ajouter un réglage si besoin
  const markEvery = n => Math.max(1, Math.ceil(n / 25));
  const MARK_R = 4;
  const fmtNum = v => Number.isFinite(v) ? String(+v.toPrecision(10)) : '';
  const fmtShort = v => Number.isFinite(v) ? String(+v.toPrecision(4)) : '';
  const num = v => (v === null || v === undefined || v === '') ? NaN : Number(v);
  const fin = v => Number.isFinite(v) ? v : undefined;

  /* ---------- traitement ---------- */
  // moyenne glissante centrée sur 2k+1 points, fenêtre rétrécie aux bords (sommes préfixes : O(n))
  function smooth(points, k) {
    k = Math.max(0, k | 0); const n = points.length;
    if (!k || n < 3) return points;
    const pre = new Float64Array(n + 1);
    for (let i = 0; i < n; i++) pre[i + 1] = pre[i] + points[i].y;
    const out = new Array(n);
    for (let i = 0; i < n; i++) {
      const lo = Math.max(0, i - k), hi = Math.min(n - 1, i + k);
      out[i] = { x: points[i].x, y: (pre[hi + 1] - pre[lo]) / (hi - lo + 1) };
    }
    return out;
  }
  // interpolation linéaire sur des points triés par x ; null hors plage
  function interpolateY(points, x) {
    const n = points.length;
    if (!n || !(x >= points[0].x && x <= points[n - 1].x)) return null;
    let lo = 0, hi = n - 1;
    while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (points[mid].x <= x) lo = mid; else hi = mid; }
    const a = points[lo], b = points[hi];
    return (b.x === a.x) ? a.y : a.y + (b.y - a.y) * (x - a.x) / (b.x - a.x);
  }
  // abscisses où la courbe (segments linéaires) vaut y ; un sommet exactement à y compte une fois
  function crossings(points, y) {
    const out = [];
    for (let i = 0; i < points.length; i++) {
      const a = points[i];
      if (a.y === y) { out.push(a.x); continue; }
      const b = points[i + 1];
      if (b && b.y !== y && (a.y - y) * (b.y - y) < 0) out.push(a.x + (y - a.y) * (b.x - a.x) / (b.y - a.y));
    }
    return out;
  }

  /* ---------- pipeline unique : state -> données tracées (consommées par Chart.js, SVG, CSV, LaTeX) ---------- */
  function buildPlotData(state) {
    const t = state.table, ax = state.axes;
    const pal = palettes[state.palette] || palettes.standard;
    const kx = (num(ax.x.unitIn) || 1) / (num(ax.x.unitOut) || 1);
    const ky = 1 / (num(ax.y.scale) || 1);
    const series = [];
    if (t) {
      const xs = t.cols[state.x] || [];
      state.series.forEach((s, idx) => {
        if (!s.on || s.col === state.x) return;
        const ys = t.cols[s.col]; if (!ys) return;
        const pts = [];
        for (let r = 0; r < xs.length; r++) {
          const x = xs[r], y = ys[r];
          if (Number.isFinite(x) && Number.isFinite(y)) pts.push({ x: x * kx, y: y * ky });
        }
        pts.sort((a, b) => a.x - b.x);
        series.push({
          col: s.col, label: s.label || t.names[s.col] || `Col ${s.col + 1}`, color: s.color || pal[idx % pal.length], custom: !!s.custom,
          k: s.k | 0, dash: DASH[s.dash] ? s.dash : 'solid', mark: TEX_MARK[s.mark] ? s.mark : 'none', points: smooth(pts, s.k | 0)
        });
      });
    }
    const ann = [];
    for (const a of state.ann) {
      const color = a.color || '#e11d48';
      const read = a.read === 'all' ? series : a.read === 'sel' ? series.filter(s => (a.readCols || []).includes(s.col)) : [];
      const hit = (s, x, y) => ({ x, y, color: s.color, custom: s.custom, label: s.label });
      if (a.kind === 'v') {
        const x = num(a.x); if (!Number.isFinite(x)) continue;
        const hits = [];
        for (const s of read) { const y = interpolateY(s.points, x); if (y !== null) hits.push(hit(s, x, y)); }
        ann.push({ id: a.id, kind: 'v', x, label: a.label || '', color, custom: !!a.custom, hits });
      } else if (a.kind === 'h') {
        const y = num(a.y); if (!Number.isFinite(y)) continue;
        const hits = [];
        for (const s of read) for (const x of crossings(s.points, y)) hits.push(hit(s, x, y));
        ann.push({ id: a.id, kind: 'h', y, label: a.label || '', color, custom: !!a.custom, hits });
      } else {
        const x = num(a.x); let y = num(a.y);
        const bound = (a.series !== null && a.series !== undefined && a.series !== '');
        const sr = bound ? series.find(s => s.col === Number(a.series)) : null;
        if (bound) { if (!sr) continue; const yi = interpolateY(sr.points, x); if (yi === null) continue; y = yi; }
        if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
        ann.push({ kind: 'm', x, y, label: a.label || `${fmtShort(x)} ; ${fmtShort(y)}`, color: a.color || (sr ? sr.color : '#e11d48'), custom: a.color ? !!a.custom : !!(sr && sr.custom), hits: [] });
      }
    }
    const L = state.legend || {};
    return {
      title: ax.title || '',
      x: { title: ax.x.title || '', min: num(ax.x.min), max: num(ax.x.max), step: num(ax.x.step) },
      y: { title: ax.y.title || '', min: num(ax.y.min), max: num(ax.y.max), step: num(ax.y.step) },
      series, ann, theme: state.theme || 'light',
      legend: { show: L.show !== false, fx: Number.isFinite(L.fx) ? L.fx : null, fy: Number.isFinite(L.fy) ? L.fy : null, cols: Math.max(1, L.cols | 0 || 1), frame: L.frame !== false }
    };
  }

  /* ---------- thèmes : fond clair / sombre (affichage, PNG, SVG ; le CSV et le LaTeX l'ignorent) ---------- */
  const THEMES = {
    light: { bg: '#ffffff', fg: '#1b1f24', grid: '#000000', gridOp: 0.14, border: '#3a3f45' },
    dark:  { bg: '#000000', fg: '#e5e7eb', grid: '#ffffff', gridOp: 0.22, border: '#cbd5e1' }
  };
  const themeOf = pd => THEMES[pd && pd.theme] || THEMES.light;
  const rgba = (hex, op) => { const n = parseInt(hex.slice(1), 16); return `rgba(${n >> 16},${(n >> 8) & 255},${n & 255},${op})`; };
  // en sombre, une couleur de palette foncée est mélangée à du blanc jusqu'à une luminance ~0,65 ; une couleur choisie à la main (custom) est appliquée telle quelle
  const shown = (o, th) => o.custom ? o.color : themeColor(o.color, th);
  function themeColor(c, theme) {
    const m = /^#([0-9a-f]{6})$/i.exec(c || '');
    if (theme !== 'dark' || !m) return c;
    const n = parseInt(m[1], 16), rgb = [n >> 16, (n >> 8) & 255, n & 255];
    const L = (0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2]) / 255;
    const f = L >= 0.65 ? 0 : (0.65 - L) / (1 - L);
    return '#' + rgb.map(v => Math.round(v + (255 - v) * f).toString(16).padStart(2, '0')).join('');
  }

  /* ---------- mise en page partagée canvas / SVG ---------- */
  const LG = { sw: 28, gap: 6, padX: 9, padY: 6, rowH: 19, colGap: 16, font: 12 };
  // légende : coin haut-gauche en fraction de la zone de tracé (fx, fy) ; null = coin haut-droit intérieur
  function legendLayout(ctx, pd, ca) {
    const L = pd.legend;
    if (!L || !L.show || !pd.series.length) return null;
    ctx.save(); ctx.font = `${LG.font}px ${FONT}`;
    const n = pd.series.length, cols = Math.min(L.cols, n), rows = Math.ceil(n / cols);
    const colW = new Array(cols).fill(0);
    pd.series.forEach((s, i) => { colW[i % cols] = Math.max(colW[i % cols], LG.sw + LG.gap + ctx.measureText(s.label).width); });
    ctx.restore();
    const w = 2 * LG.padX + colW.reduce((a, b) => a + b, 0) + LG.colGap * (cols - 1), h = 2 * LG.padY + rows * LG.rowH;
    const cw = ca.right - ca.left, chh = ca.bottom - ca.top;
    const x = L.fx === null ? ca.right - w - 8 : ca.left + L.fx * cw;
    const y = L.fy === null ? ca.top + 8 : ca.top + L.fy * chh;
    const items = pd.series.map((s, i) => {
      const c = i % cols, r = Math.floor(i / cols);
      let ox = x + LG.padX; for (let k = 0; k < c; k++) ox += colW[k] + LG.colGap;
      return { x: ox, y: y + LG.padY + r * LG.rowH + LG.rowH / 2, s };
    });
    return { x, y, w, h, items, fx: (x - ca.left) / cw, fy: (y - ca.top) / chh };
  }
  // étiquettes de lecture : valeur Y à droite de la verticale, valeur X au-dessus de l'horizontale, écartées pour ne pas se chevaucher
  function hitLayout(ctx, pd, sx, sy) {
    const out = [];
    ctx.save(); ctx.font = `600 11px ${FONT}`;
    for (const a of pd.ann) {
      if (!a.hits || !a.hits.length) continue;
      const hs = a.hits.map(h => ({ h, px: sx.getPixelForValue(h.x), py: sy.getPixelForValue(h.y), text: fmtShort(a.kind === 'v' ? h.y : h.x) }));
      if (a.kind === 'v') {
        hs.sort((p, q) => p.py - q.py); let last = -Infinity;
        for (const p of hs) { p.ly = Math.max(p.py + 4, last + 14); last = p.ly; p.lx = p.px + 7; p.align = 'left'; }
      } else {
        hs.sort((p, q) => p.px - q.px); let right = -Infinity;
        for (const p of hs) { const w = ctx.measureText(p.text).width; p.lx = Math.max(p.px - w / 2, right + 6); right = p.lx + w; p.ly = p.py - 7; p.align = 'left'; }
      }
      out.push(...hs);
    }
    ctx.restore();
    return out;
  }

  /* ---------- plugin Chart.js : fond, lignes / marqueurs / lectures, légende ---------- */
  function drawSample(ctx, s, x, y, color, bg) {
    ctx.save();
    ctx.strokeStyle = color; ctx.fillStyle = color; ctx.lineWidth = 2; ctx.setLineDash(DASH[s.dash] || []);
    ctx.beginPath(); ctx.moveTo(x, y); ctx.lineTo(x + LG.sw, y); ctx.stroke(); ctx.setLineDash([]);
    if (s.mark !== 'none' && root.Chart) { ctx.lineWidth = 1.5; root.Chart.helpers.drawPoint(ctx, { pointStyle: s.mark, radius: MARK_R, rotation: 0, borderWidth: 1.5 }, x + LG.sw / 2, y); }
    ctx.restore();
  }
  const annPlugin = {
    id: 'ann',
    beforeDraw(chart, _args, opts) {
      const { ctx, width, height } = chart;
      ctx.save(); ctx.fillStyle = (opts && opts.bg) || '#ffffff'; ctx.fillRect(0, 0, width, height); ctx.restore();
    },
    afterDatasetsDraw(chart, _args, opts) {
      const pd = curPd; if (!pd) return;
      const th = pd.theme, T = themeOf(pd);
      const { ctx, chartArea: ca, scales: { x: sx, y: sy } } = chart;
      ctx.save();
      ctx.beginPath(); ctx.rect(ca.left, ca.top, ca.right - ca.left, ca.bottom - ca.top); ctx.clip();
      ctx.font = `12px ${FONT}`; ctx.lineWidth = 1.5;
      for (const a of pd.ann) {
        const c = shown(a, th);
        ctx.strokeStyle = c; ctx.fillStyle = c;
        if (a.kind === 'v') {
          const px = sx.getPixelForValue(a.x);
          ctx.setLineDash([6, 4]); ctx.beginPath(); ctx.moveTo(px, ca.top); ctx.lineTo(px, ca.bottom); ctx.stroke(); ctx.setLineDash([]);
          if (a.label) { ctx.textAlign = 'left'; ctx.textBaseline = 'top'; ctx.fillText(a.label, px + 4, ca.top + 4); }
        } else if (a.kind === 'h') {
          const py = sy.getPixelForValue(a.y);
          ctx.setLineDash([6, 4]); ctx.beginPath(); ctx.moveTo(ca.left, py); ctx.lineTo(ca.right, py); ctx.stroke(); ctx.setLineDash([]);
          if (a.label) { ctx.textAlign = 'left'; ctx.textBaseline = 'bottom'; ctx.fillText(a.label, ca.left + 4, py - 3); }
        } else {
          const px = sx.getPixelForValue(a.x), py = sy.getPixelForValue(a.y);
          ctx.beginPath(); ctx.arc(px, py, 4.5, 0, 2 * Math.PI); ctx.fill();
          ctx.lineWidth = 2; ctx.strokeStyle = T.bg; ctx.stroke(); ctx.lineWidth = 1.5;
          if (a.label) { ctx.textAlign = 'left'; ctx.textBaseline = 'bottom'; ctx.fillText(a.label, px + 7, py - 6); }
        }
      }
      // lectures : un point sur chaque courbe + sa valeur
      const hits = hitLayout(ctx, pd, sx, sy);
      ctx.font = `600 11px ${FONT}`; ctx.textBaseline = 'middle'; ctx.textAlign = 'left';
      for (const p of hits) {
        const c = shown(p.h, th);
        ctx.fillStyle = c; ctx.beginPath(); ctx.arc(p.px, p.py, 3.5, 0, 2 * Math.PI); ctx.fill();
        ctx.lineWidth = 1.5; ctx.strokeStyle = T.bg; ctx.stroke();
        ctx.lineWidth = 3; ctx.strokeStyle = T.bg; ctx.strokeText(p.text, p.lx, p.ly); ctx.fillText(p.text, p.lx, p.ly);
      }
      ctx.restore();
      chart.$layout = Object.assign(chart.$layout || {}, { hits });
    },
    afterDraw(chart, _args, opts) {
      const pd = curPd; if (!pd) return;
      const T = themeOf(pd), { ctx, chartArea: ca } = chart;
      const lg = legendLayout(ctx, pd, ca);
      chart.$layout = Object.assign(chart.$layout || {}, { legend: lg });
      if (!lg) return;
      ctx.save();
      if (pd.legend.frame) {
        ctx.fillStyle = rgba(T.bg, 0.92); ctx.strokeStyle = rgba(T.grid, 0.35); ctx.lineWidth = 1;
        ctx.beginPath(); ctx.rect(Math.round(lg.x) + 0.5, Math.round(lg.y) + 0.5, Math.round(lg.w), Math.round(lg.h)); ctx.fill(); ctx.stroke();
      }
      ctx.font = `${LG.font}px ${FONT}`; ctx.textBaseline = 'middle'; ctx.textAlign = 'left'; ctx.fillStyle = T.fg;
      for (const it of lg.items) { drawSample(ctx, it.s, it.x, it.y, shown(it.s, pd.theme)); ctx.fillStyle = T.fg; ctx.fillText(it.s.label, it.x + LG.sw + LG.gap, it.y); }
      ctx.restore();
    }
  };

  /* ---------- rendu ---------- */
  let chart = null, curPd = null;   // pd courant, lu par annPlugin (évite le proxy d'options de Chart.js)
  // nombre de décimales du pas (0.25 -> 2, 5 -> 0, 1e-7 -> 7) pour libeller les graduations sans arrondi trompeur
  function decimalsOf(step) { const s = String(+step.toPrecision(10)); const e = s.indexOf('e-'); if (e >= 0) return Number(s.slice(e + 2)); const i = s.indexOf('.'); return i < 0 ? 0 : s.length - i - 1; }
  function tickOpts(step, min, max, T) {
    const o = { color: T.fg, includeBounds: false };
    const tooMany = Number.isFinite(min) && Number.isFinite(max) && (max - min) / step > 500;
    if (Number.isFinite(step) && step > 0 && !tooMany) {
      o.stepSize = step; o.maxTicksLimit = 1000; o.autoSkip = false;
      const nf = new Intl.NumberFormat(undefined, { maximumFractionDigits: Math.min(20, decimalsOf(step)) });
      o.callback = v => nf.format(v);
    }
    return o;
  }
  function axisOpts(a, step, T) {
    return {
      type: 'linear', min: fin(a.min), max: fin(a.max),
      title: { display: !!a.title, text: a.title, color: T.fg, font: { size: 13 } },
      ticks: tickOpts(step, a.min, a.max, T),
      grid: { color: rgba(T.grid, T.gridOp) }, border: { color: T.border }
    };
  }
  function render(pd, canvas, hooks) {
    const Chart = root.Chart;
    if (!Chart || !canvas) return null;
    Chart.defaults.font.family = FONT;
    const T = themeOf(pd);
    const datasets = pd.series.map(s => {
      const c = shown(s, pd.theme), ev = markEvery(s.points.length);
      const r = s.mark === 'none' ? 0 : ctx => (ctx.dataIndex % ev === 0 ? MARK_R : 0);
      return {
        label: s.label, data: s.points, borderColor: c, backgroundColor: c, borderWidth: 2, borderDash: DASH[s.dash],
        pointStyle: s.mark === 'none' ? 'circle' : s.mark, pointRadius: r, pointHoverRadius: r, pointBorderWidth: 1.5,
        pointHitRadius: 8, tension: 0, fill: false, parsing: false
      };
    });
    const onRange = () => {
      if (hooks && hooks.onRangeChange && chart) {
        hooks.onRangeChange({ xMin: chart.scales.x.min, xMax: chart.scales.x.max, yMin: chart.scales.y.min, yMax: chart.scales.y.max });
      }
    };
    const options = {
      animation: false, responsive: true, maintainAspectRatio: false, normalized: true,
      interaction: { mode: 'nearest', axis: 'x', intersect: false },
      layout: { padding: { top: 6, right: 12 } },
      plugins: {
        title: { display: !!pd.title, text: pd.title, color: T.fg, font: { size: 15, weight: '600' } },
        legend: { display: false },
        ann: { bg: T.bg },
        zoom: {
          zoom: { wheel: { enabled: true }, pinch: { enabled: true }, mode: 'xy', onZoomComplete: onRange },
          pan: { enabled: true, mode: 'xy', onPanComplete: onRange, onPanStart: () => !(hooks && hooks.panAllowed && !hooks.panAllowed()) }
        }
      },
      scales: { x: axisOpts(pd.x, pd.x.step, T), y: axisOpts(pd.y, pd.y.step, T) }
    };
    curPd = pd;
    if (chart && chart.canvas !== canvas) { chart.destroy(); chart = null; }
    if (!chart) chart = new Chart(canvas.getContext('2d'), { type: 'line', data: { datasets }, options, plugins: [annPlugin] });
    else { chart.data.datasets = datasets; chart.options = options; chart.update('none'); }
    return chart;
  }

  /* ---------- exports ---------- */
  function toPNG(ch, scale) {
    const prev = ch.options.devicePixelRatio;
    ch.options.devicePixelRatio = scale || 2; ch.resize();
    const url = ch.toBase64Image('image/png', 1);
    ch.options.devicePixelRatio = prev; ch.resize();
    return url;
  }

  // SVG vectoriel recomposé depuis la mise en page Chart.js courante (zoom, graduations, légende) : ce qu'on voit est ce qu'on exporte
  const xmlEsc = s => String(s === undefined || s === null ? '' : s).replace(/[<>&"]/g, c => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;' }[c]));
  const rnd = v => Math.round(v * 10) / 10;
  // symboles SVG calqués sur Chart.helpers.drawPoint
  function svgMark(style, x, y, r, c) {
    x = rnd(x); y = rnd(y);
    const poly = pts => `<polygon points="${pts.map(p => p.map(rnd).join(',')).join(' ')}" fill="${c}" stroke="${c}" stroke-width="1.5"/>`;
    if (style === 'circle') return `<circle cx="${x}" cy="${y}" r="${r}" fill="${c}"/>`;
    if (style === 'rect') { const h = r * Math.SQRT1_2; return poly([[x - h, y - h], [x + h, y - h], [x + h, y + h], [x - h, y + h]]); }
    if (style === 'rectRot') return poly([[x, y - r], [x + r, y], [x, y + r], [x - r, y]]);
    if (style === 'triangle') return poly([[x, y - r], [x + r * 0.866, y + r / 2], [x - r * 0.866, y + r / 2]]);
    if (style === 'crossRot') { const h = r * Math.SQRT1_2; return `<path d="M${rnd(x - h)} ${rnd(y - h)}L${rnd(x + h)} ${rnd(y + h)}M${rnd(x + h)} ${rnd(y - h)}L${rnd(x - h)} ${rnd(y + h)}" stroke="${c}" stroke-width="1.5" fill="none"/>`; }
    return '';
  }
  function toSVG(ch, pd) {
    const T = themeOf(pd), th = pd.theme, W = ch.width, H = ch.height, ca = ch.chartArea, sx = ch.scales.x, sy = ch.scales.y;
    const r = rnd, lay = ch.$layout || {};
    const text = (x, y, s, attrs, color) => `<text x="${r(x)}" y="${r(y)}" fill="${color || T.fg}" ${attrs || ''}>${xmlEsc(s)}</text>`;
    const line = (x1, y1, x2, y2, stroke, extra) => `<line x1="${r(x1)}" y1="${r(y1)}" x2="${r(x2)}" y2="${r(y2)}" stroke="${stroke}" ${extra || ''}/>`;
    const o = [
      `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" font-family='${FONT}'>`,
      `<rect width="${W}" height="${H}" fill="${T.bg}"/>`,
      `<defs><clipPath id="plotArea"><rect x="${r(ca.left)}" y="${r(ca.top)}" width="${r(ca.right - ca.left)}" height="${r(ca.bottom - ca.top)}"/></clipPath></defs>`
    ];
    const grid = `stroke-opacity="${T.gridOp}"`;
    for (const t of sx.ticks) {
      const px = sx.getPixelForValue(t.value);
      o.push(line(px, ca.top, px, ca.bottom + 6, T.grid, grid), text(px, ca.bottom + 18, t.label, 'font-size="12" text-anchor="middle"'));
    }
    for (const t of sy.ticks) {
      const py = sy.getPixelForValue(t.value);
      o.push(line(ca.left - 6, py, ca.right, py, T.grid, grid), text(ca.left - 9, py + 4, t.label, 'font-size="12" text-anchor="end"'));
    }
    o.push(line(ca.left, ca.top, ca.left, ca.bottom, T.border), line(ca.left, ca.bottom, ca.right, ca.bottom, T.border));
    // courbes + symboles
    o.push('<g clip-path="url(#plotArea)" stroke-width="2" stroke-linejoin="round">');
    for (const s of pd.series) {
      const c = shown(s, th), px = p => sx.getPixelForValue(p.x), py = p => sy.getPixelForValue(p.y);
      const dash = DASH[s.dash].length ? ` stroke-dasharray="${DASH[s.dash].join(' ')}"` : '';
      o.push(`<polyline fill="none" stroke="${c}"${dash} points="${s.points.map(p => `${r(px(p))},${r(py(p))}`).join(' ')}"/>`);
      if (s.mark !== 'none') { const ev = markEvery(s.points.length); s.points.forEach((p, i) => { if (i % ev === 0) o.push(svgMark(s.mark, px(p), py(p), MARK_R, c)); }); }
    }
    // annotations (même rendu que annPlugin)
    for (const a of pd.ann) {
      const c = shown(a, th);
      if (a.kind === 'v') {
        const px = sx.getPixelForValue(a.x);
        o.push(line(px, ca.top, px, ca.bottom, c, 'stroke-width="1.5" stroke-dasharray="6 4"'));
        if (a.label) o.push(text(px + 4, ca.top + 14, a.label, 'font-size="12"', c));
      } else if (a.kind === 'h') {
        const py = sy.getPixelForValue(a.y);
        o.push(line(ca.left, py, ca.right, py, c, 'stroke-width="1.5" stroke-dasharray="6 4"'));
        if (a.label) o.push(text(ca.left + 4, py - 4, a.label, 'font-size="12"', c));
      } else {
        const px = sx.getPixelForValue(a.x), py = sy.getPixelForValue(a.y);
        o.push(`<circle cx="${r(px)}" cy="${r(py)}" r="4.5" fill="${c}" stroke="${T.bg}" stroke-width="2"/>`);
        if (a.label) o.push(text(px + 7, py - 7, a.label, 'font-size="12"', c));
      }
    }
    for (const p of lay.hits || []) {
      const c = shown(p.h, th);
      o.push(`<circle cx="${r(p.px)}" cy="${r(p.py)}" r="3.5" fill="${c}" stroke="${T.bg}" stroke-width="1.5"/>`,
        text(p.lx, p.ly + 4, p.text, `font-size="11" font-weight="600" stroke="${T.bg}" stroke-width="3" paint-order="stroke"`, c));
    }
    o.push('</g>');
    // titres et légende aux positions calculées au dessin
    if (pd.title && ch.titleBlock) { const b = ch.titleBlock; o.push(text((b.left + b.right) / 2, (b.top + b.bottom) / 2 + 5, pd.title, 'font-size="15" font-weight="600" text-anchor="middle"')); }
    if (pd.x.title) o.push(text((ca.left + ca.right) / 2, sx.bottom - 6, pd.x.title, 'font-size="13" text-anchor="middle"'));
    if (pd.y.title) { const cy = (ca.top + ca.bottom) / 2, x = sy.left + 12; o.push(text(x, cy, pd.y.title, `font-size="13" text-anchor="middle" transform="rotate(-90 ${r(x)} ${r(cy)})"`)); }
    const lg = lay.legend;
    if (lg) {
      if (pd.legend.frame) o.push(`<rect x="${r(lg.x) + 0.5}" y="${r(lg.y) + 0.5}" width="${r(lg.w)}" height="${r(lg.h)}" fill="${T.bg}" fill-opacity="0.92" stroke="${T.grid}" stroke-opacity="0.35"/>`);
      for (const it of lg.items) {
        const c = shown(it.s, th), dash = DASH[it.s.dash].length ? ` stroke-dasharray="${DASH[it.s.dash].join(' ')}"` : '';
        o.push(line(it.x, it.y, it.x + LG.sw, it.y, c, `stroke-width="2"${dash}`));
        if (it.s.mark !== 'none') o.push(svgMark(it.s.mark, it.x + LG.sw / 2, it.y, MARK_R, c));
        o.push(text(it.x + LG.sw + LG.gap, it.y + 4, it.s.label, `font-size="${LG.font}"`));
      }
    }
    o.push('</svg>');
    return o.join('\n');
  }

  function escapeCsv(cell, sep) {
    const s = String(cell === undefined || cell === null ? '' : cell);
    return (s.includes(sep) || s.includes('"') || /[\r\n]/.test(s)) ? '"' + s.replace(/"/g, '""') + '"' : s;
  }
  // colonnes alignées sur l'union des X (cellule vide si une série n'a pas ce X)
  function toCSV(pd, sep) {
    sep = sep || ',';
    const xsSet = new Set();
    const maps = pd.series.map(s => { const m = new Map(); for (const p of s.points) { m.set(p.x, p.y); xsSet.add(p.x); } return m; });
    const xs = Array.from(xsSet).sort((a, b) => a - b);
    const lines = [[pd.x.title || 'x', ...pd.series.map(s => s.label)].map(c => escapeCsv(c, sep)).join(sep)];
    for (const x of xs) lines.push([fmtNum(x), ...maps.map(m => m.has(x) ? fmtNum(m.get(x)) : '')].join(sep));
    return lines.join('\n');
  }

  const TEX_MAP = { '\\': '\\textbackslash{}', '{': '\\{', '}': '\\}', '_': '\\_', '%': '\\%', '&': '\\&', '#': '\\#', '$': '\\$', '^': '\\^{}', '~': '\\~{}' };
  const texEscape = s => String(s === undefined || s === null ? '' : s).replace(/[\\{}_%&#$^~]/g, m => TEX_MAP[m]);
  function texColor(hex) {
    const h = String(hex || '#000000').replace('#', '');
    const f = h.length === 3 ? h.split('').map(c => c + c).join('') : h.padEnd(6, '0');
    const r = parseInt(f.slice(0, 2), 16), g = parseInt(f.slice(2, 4), 16), b = parseInt(f.slice(4, 6), 16);
    return `{rgb,255:red,${r};green,${g};blue,${b}}`;
  }
  function toLaTeX(pd, opts) {
    const maxPts = Math.max(50, (opts && opts.maxPoints) || 2000);
    const L = pd.legend || { show: true, fx: null, fy: null, cols: 1, frame: true };
    const at = L.fx === null ? 'at={(0.98,0.98)},anchor=north east' : `at={(${fmtShort(L.fx)},${fmtShort(1 - L.fy)})},anchor=north west`;
    const ax = [
      'width=12cm', 'height=8cm',
      `title={${texEscape(pd.title)}}`, `xlabel={${texEscape(pd.x.title)}}`, `ylabel={${texEscape(pd.y.title)}}`,
      'grid=both', 'major grid style={gray!25}', 'minor grid style={dotted,gray!40}',
      `legend style={${at},legend columns=${L.cols},font=\\small,${L.frame ? 'draw=gray!60,fill=white,fill opacity=0.92,text opacity=1' : 'draw=none,fill=none'}}`, 'legend cell align=left'
    ];
    if (Number.isFinite(pd.x.min)) ax.push(`xmin=${fmtNum(pd.x.min)}`);
    if (Number.isFinite(pd.x.max)) ax.push(`xmax=${fmtNum(pd.x.max)}`);
    if (Number.isFinite(pd.y.min)) ax.push(`ymin=${fmtNum(pd.y.min)}`);
    if (Number.isFinite(pd.y.max)) ax.push(`ymax=${fmtNum(pd.y.max)}`);
    if (Number.isFinite(pd.x.step) && pd.x.step > 0) ax.push(`xtick distance=${fmtNum(pd.x.step)}`);
    if (Number.isFinite(pd.y.step) && pd.y.step > 0) ax.push(`ytick distance=${fmtNum(pd.y.step)}`);
    const out = [
      '\\documentclass[tikz,border=3mm]{standalone}',
      '\\usepackage[utf8]{inputenc}', '\\usepackage[T1]{fontenc}',
      '\\usepackage{pgfplots}', '\\pgfplotsset{compat=1.17}',
      '\\begin{document}', '\\begin{tikzpicture}', '\\begin{axis}[',
      ...ax.map(o => '  ' + o + ','),
      ']'
    ];
    for (const s of pd.series) {
      const n = s.points.length;
      const stride = Math.max(1, Math.ceil(n / maxPts));
      if (stride > 1) out.push(`% ${texEscape(s.label)} : décimé 1/${stride} (${n} points)`);
      if (s.k) out.push(`% ${texEscape(s.label)} : lissage moyenne glissante ±${s.k} points`);
      const mk = s.mark === 'none' ? 'no markers' : `mark=${TEX_MARK[s.mark]}, mark repeat=${Math.max(1, Math.round(markEvery(n) / stride))}, mark options={solid}`;
      out.push(`\\addplot[color=${texColor(s.color)}, thick, ${TEX_DASH[s.dash]}, ${mk}] table {`, 'x y');
      for (let i = 0; i < n; i += stride) out.push(`${fmtNum(s.points[i].x)} ${fmtNum(s.points[i].y)}`);
      if (n > 1 && (n - 1) % stride !== 0) out.push(`${fmtNum(s.points[n - 1].x)} ${fmtNum(s.points[n - 1].y)}`);
      out.push('};');
      if (L.show) out.push(`\\addlegendentry{${texEscape(s.label)}}`);
    }
    for (const a of pd.ann) {
      const c = texColor(a.color), l = texEscape(a.label);
      if (a.kind === 'v') out.push(`\\draw[dashed, color=${c}] ({axis cs:${fmtNum(a.x)},0}|-{rel axis cs:0,0}) -- ({axis cs:${fmtNum(a.x)},0}|-{rel axis cs:0,1}) node[pos=0.97, anchor=north west, font=\\small, color=${c}] {${l}};`);
      else if (a.kind === 'h') out.push(`\\draw[dashed, color=${c}] ({rel axis cs:0,0}|-{axis cs:0,${fmtNum(a.y)}}) -- ({rel axis cs:1,0}|-{axis cs:0,${fmtNum(a.y)}}) node[pos=0.03, anchor=south west, font=\\small, color=${c}] {${l}};`);
      else out.push(`\\node[circle, fill=${c}, inner sep=1.8pt, label={[font=\\small, color=${c}]above right:{${l}}}] at (axis cs:${fmtNum(a.x)},${fmtNum(a.y)}) {};`);
      for (const h of a.hits || []) {
        const hc = texColor(h.color), v = fmtShort(a.kind === 'v' ? h.y : h.x);
        out.push(`\\node[circle, fill=${hc}, draw=white, inner sep=1.4pt, label={[font=\\scriptsize, color=${hc}]${a.kind === 'v' ? 'right' : 'above'}:{${v}}}] at (axis cs:${fmtNum(h.x)},${fmtNum(h.y)}) {};`);
      }
    }
    out.push('\\end{axis}', '\\end{tikzpicture}', '\\end{document}');
    return out.join('\n');
  }

  root.plotterChart = { palettes, fmtNum, smooth, interpolateY, crossings, buildPlotData, render, toPNG, toSVG, themeColor, toCSV, toLaTeX, texEscape, getChart: () => chart };
})();
