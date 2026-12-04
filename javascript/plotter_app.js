/* plotter_app.js — Plotter : état unique + câblage DOM + exports.
   Dépend de plotter_parse.js (window.plotterParse) et plotter_chart.js (window.plotterChart).
   Chaque contrôle écrit dans `state`, puis scheduleRender() -> buildPlotData(state) -> render.
   Les exports lisent `lastPD` (données tracées), jamais le DOM.
*/
(function () {
  'use strict';
  const $ = id => document.getElementById(id);
  const P = window.plotterParse, C = window.plotterChart;

  const state = {
    text: '', source: 'table', table: null, touchstone: null,
    sources: [],  // {name, text} : fichiers importés et collages gardés, comparés avec le collage en cours
    x: 0,
    series: [],   // {col, name0, label, color, colorAuto, k, on, dash, mark}
    axes: { title: '', x: { title: '', min: null, max: null, step: null, unitIn: 1, unitOut: 1 }, y: { title: '', min: null, max: null, step: null, scale: 1 } },
    ann: [],      // {id, kind:'v'|'h'|'m', x, y, series, label, color, read:'none'|'all'|'sel', readCols:[col]}
    legend: { show: true, fx: null, fy: null, cols: 1, frame: true },   // fx/fy : coin haut-gauche en fraction de la zone de tracé (null = haut-droit)
    palette: 'standard', latexMaxPoints: 2000,
    theme: 'light',   // 'light' | 'dark' : affichage + PNG / SVG
    fonts: { family: 'plex', items: C.fontDefaults() }   // items[k] = {size, b, i, u} ; k = title, xTitle, yTitle, xTicks, yTicks, legend, ann, hits
  };
  let annSeq = 0, lastPD = null, chart = null;
  const UNIT_LABEL = { HZ: 'Hz', KHZ: 'kHz', MHZ: 'MHz', GHZ: 'GHz', THZ: 'THz' };
  const touched = { xTitle: false, yTitle: false };

  /* ---------- helpers ---------- */
  function setStatus(msg, ms = 2500) {
    const s = $('status'); if (!s) return;
    s.textContent = msg || ''; clearTimeout(setStatus._t);
    if (ms && msg) setStatus._t = setTimeout(() => { s.textContent = ''; }, ms);
  }
  function debounce(fn, ms) { let t; return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); }; }
  function el(tag, attrs, ...children) {
    const e = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (k === 'class') e.className = v;
      else if (k === 'text') e.textContent = v;
      else if (v !== null && v !== undefined) e.setAttribute(k, v);
    }
    for (const c of children) if (c !== null && c !== undefined) e.append(c);
    return e;
  }
  function download(name, content, mime) {
    const url = URL.createObjectURL(new Blob([content], { type: mime }));
    const a = el('a', { href: url, download: name }); document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
  function copyText(text) {
    if (navigator.clipboard && navigator.clipboard.writeText) return navigator.clipboard.writeText(text);
    return new Promise((res, rej) => {
      const ta = el('textarea'); ta.value = text; document.body.appendChild(ta); ta.select();
      try { document.execCommand('copy') ? res() : rej(new Error('copy')); } catch (e) { rej(e); }
      ta.remove();
    });
  }
  const baseName = () => (state.axes.title || 'plot').trim().replace(/[^\w\-]+/g, '_').replace(/^_+|_+$/g, '') || 'plot';
  const fmt6 = v => Number.isFinite(v) ? +v.toPrecision(6) : null;

  /* ---------- rendu graphe ---------- */
  function renderNow() {
    lastPD = C.buildPlotData(state);
    $('chartEmpty').hidden = lastPD.series.length > 0;
    if (!window.Chart) { setStatus('Chart.js non chargé (CDN) — CSV et LaTeX restent disponibles', 6000); return; }
    chart = C.render(lastPD, $('chartCanvas'), { onRangeChange: setAxisRange, panAllowed: () => !drag });
    renderReadouts();
  }
  // relevé des lectures sous chaque ligne du panneau (valeurs calculées par buildPlotData)
  function renderReadouts() {
    for (const box of document.querySelectorAll('.readout')) {
      const a = lastPD && lastPD.ann.find(z => z.id === Number(box.dataset.ann));
      box.innerHTML = '';
      if (!a || !a.hits.length) { box.hidden = true; continue; }
      box.hidden = false;
      for (const h of a.hits) box.append(el('span', null, el('i', { style: `background:${h.color}` }), el('span', { text: h.label }), el('b', { text: C.fmtNum(+(a.kind === 'v' ? h.y : h.x).toPrecision(5)) })));
    }
  }
  const scheduleRender = debounce(renderNow, 100);

  // appelé après zoom/pan : la vue devient les limites d'axes (donc celles des exports)
  function setAxisRange(r) {
    state.axes.x.min = fmt6(r.xMin); state.axes.x.max = fmt6(r.xMax);
    state.axes.y.min = fmt6(r.yMin); state.axes.y.max = fmt6(r.yMax);
    $('xMin').value = state.axes.x.min ?? ''; $('xMax').value = state.axes.x.max ?? '';
    $('yMin').value = state.axes.y.min ?? ''; $('yMax').value = state.axes.y.max ?? '';
  }
  function resetZoom() {
    state.axes.x.min = state.axes.x.max = state.axes.y.min = state.axes.y.max = null;
    ['xMin', 'xMax', 'yMin', 'yMax'].forEach(id => { $(id).value = ''; });
    scheduleRender(); setStatus('Échelle automatique');
  }

  /* ---------- données ---------- */
  function setChip(msg, err) { const c = $('infoChip'); c.textContent = msg; c.classList.toggle('err', !!err); }

  function tableOpts() {
    const sepSel = $('sepSelect').value;
    return { sep: sepSel === 'custom' ? ($('customSep').value || 'auto') : sepSel, header: $('headerMode').value };
  }

  function parseNow() {
    const text = $('inputText').value; state.text = text;
    if (state.sources.length) { mergeNow(); return; }
    if (!text.trim()) { state.touchstone = null; $('tsBanner').hidden = true; clearTable(); return; }
    const ts = P.detectTouchstone(text);
    state.touchstone = ts;
    $('tsBanner').hidden = !ts;
    if (ts) { const u = (ts.options && ts.options.freqUnit) || 'HZ'; $('tsInfo').textContent = `${ts.nPorts} port${ts.nPorts > 1 ? 's' : ''}, ${ts.format}, ${UNIT_LABEL[u] || u}, ${ts.rows.length} points`; }
    else state.source = 'table';
    if (ts && state.source === 'touchstone') { const r = P.touchstoneToTable(ts); applyTable(r.table, r.suggest); return; }
    const t = P.parseTable(text, tableOpts());
    if (!t.ok) { setChip(t.message, true); clearTable(false); return; }
    applyTable(t, null);
  }
  const parseSoon = debounce(parseNow, 250);

  function showSParams() {
    if (!state.touchstone) return;
    state.source = 'touchstone';
    const r = P.touchstoneToTable(state.touchstone);
    applyTable(r.table, r.suggest);
    setStatus('Paramètres S affichés');
  }

  /* ---------- comparaison : sources gardées (fichiers, collages) + collage en cours, fusionnées sur un X commun ---------- */
  let pasteSeq = 0;
  const collapsed = new Set();   // sources dont le bloc de séries est replié
  const pasteName = () => `Collage ${pasteSeq + 1}`;   // nom du collage en cours (gardé tel quel par « Garder ce collage »)
  function uniqueName(n) { let u = n, i = 2; while (state.sources.some(s => s.name === u)) u = `${n} (${i++})`; return u; }

  function sourceTable(name, text) {
    const ts = P.detectTouchstone(text);
    if (ts) return Object.assign({ name }, P.touchstoneToTable(ts));
    const t = P.parseTable(text, tableOpts());
    return t.ok ? { name, table: t, suggest: null } : null;
  }

  function mergeNow() {
    const list = [], bad = [];
    for (const s of state.sources) { const r = sourceTable(s.name, s.text); if (r) list.push(r); else bad.push(s.name); }
    if (state.text.trim()) { const r = sourceTable(pasteName(), state.text); if (r) list.push(r); else bad.push('collage en cours'); }
    state.touchstone = null; state.source = 'table'; $('tsBanner').hidden = true;
    if (!list.length) { setChip('Aucune source lisible', true); clearTable(false); return; }
    // les noms fusionnés (« source · colonne ») sont uniques : réglages et marqueurs sont retrouvés par nom
    const old = new Map(state.series.map(s => [s.name0, s]));
    const nameOf = col => (state.series.find(s => s.col === col) || {}).name0;
    const annNames = state.ann.map(a => a.series === null ? null : nameOf(a.series));
    const readNames = state.ann.map(a => (a.readCols || []).map(nameOf));
    const m = P.mergeTables(list);
    applyTable(m.table, m.suggest);
    const pal = C.palettes[state.palette] || C.palettes.standard, used = new Set();
    for (const s of state.series) {
      const o = old.get(s.name0);
      if (o && o !== s) Object.assign(s, { on: o.on, color: o.color, colorAuto: o.colorAuto, custom: o.custom, label: o.label, k: o.k, dash: o.dash, mark: o.mark });
      if (o && s.on) used.add(s.color);
    }
    for (const s of state.series) if (s.on && s.col !== state.x && !old.has(s.name0)) {
      s.color = pal.find(c => !used.has(c)) || s.color; s.colorAuto = false; used.add(s.color);
    }
    const colOf = n => { const s = state.series.find(z => z.name0 === n); return s ? s.col : null; };
    state.ann.forEach((a, i) => {
      if (annNames[i]) a.series = colOf(annNames[i]);
      a.readCols = readNames[i].map(colOf).filter(c => c !== null);
    });
    renderSeriesList(); renderAnnList(); scheduleRender();
    if (bad.length) setStatus('Illisible : ' + bad.join(', '), 6000);
  }

  // passage collage seul -> comparaison : le collage devient « Collage N », ses réglages suivent le nouveau nom
  function enterMerge() {
    if (state.sources.length || !state.text.trim()) return;
    const p = pasteName();
    for (const s of state.series) s.name0 = `${p} · ${s.name0}`;
  }

  function addSources(items) {
    state.text = $('inputText').value; enterMerge();
    for (const it of items) state.sources.push({ name: uniqueName(it.name), text: it.text });
    parseNow();
  }

  async function loadFiles(fileList) {
    const files = [...fileList]; if (!files.length) return;
    const texts = await Promise.all(files.map(f => f.text()));
    addSources(files.map((f, i) => ({ name: f.name.replace(/\.[^.]+$/, ''), text: texts[i] })));
    setStatus(files.length > 1 ? `${files.length} fichiers ajoutés` : 'Fichier ajouté : ' + files[0].name);
  }

  // « garder chaque collage » coché : un collage devient une source (la zone reste vide pour le suivant)
  function onPaste(e) {
    if (!$('autoKeep').checked) return;
    const text = e.clipboardData && e.clipboardData.getData('text');
    if (!text || !text.trim()) return;
    e.preventDefault();
    const name = pasteName(); pasteSeq++;
    addSources([{ name, text }]);
    setStatus(name + ' ajouté — colle la courbe suivante');
  }

  function removeSource(name) { state.sources = state.sources.filter(z => z.name !== name); parseNow(); }

  function clearTable(resetChip = true) {
    state.table = null; state.series = [];
    renderXSelect(); renderSeriesList(); renderAnnList(); renderPreview();
    if (resetChip) setChip('Colle des données pour commencer');
    scheduleRender();
  }

  function applyTable(t, suggest) {
    const old = new Map(state.series.map(s => [s.name0, s]));
    const sameHeader = old.size === t.names.length && t.names.every(n => old.has(n)); // même fichier ré-analysé : on garde les réglages
    const pal = C.palettes[state.palette] || C.palettes.standard;
    // comparaison : la légende affiche le nom de colonne seul (« T_ame_moy_C »), sans la source ; renommable dans le panneau
    const short = t.short || t.names;
    state.table = t;
    state.series = t.names.map((name, i) => {
      const o = sameHeader ? old.get(name) : null;
      return o ? Object.assign(o, { col: i })
               : { col: i, name0: name, label: short[i], color: pal[Math.max(0, i - 1) % pal.length], colorAuto: true, k: 0, on: false, dash: 'solid', mark: 'none' };
    });
    if (suggest) { state.x = suggest.x; suggest.on.forEach(i => { if (state.series[i]) state.series[i].on = true; }); }
    else if (!sameHeader || state.x >= t.nCols) state.x = 0;
    if (!state.series.some(s => s.on && s.col !== state.x)) { const f = state.series.find(s => s.col !== state.x); if (f) f.on = true; }
    if (suggest) {
      const ax = state.axes.x;
      ax.unitIn = suggest.unitIn; ax.unitOut = suggest.unitOut;
      $('unitIn').value = String(suggest.unitIn); $('unitOut').value = String(suggest.unitOut);
      if (!touched.xTitle || !ax.title) { ax.title = suggest.xTitle; $('xTitle').value = ax.title; }
      if (!touched.yTitle || !state.axes.y.title) { state.axes.y.title = suggest.yTitle; $('yTitle').value = suggest.yTitle; }
    }
    // une annotation accrochée à une série disparue redevient libre
    for (const a of state.ann) {
      if (a.series !== null && !state.series.some(s => s.col === a.series)) a.series = null;
      if (a.readCols) a.readCols = a.readCols.filter(c => state.series.some(s => s.col === c));
    }
    setChip('✔ ' + t.info);
    renderXSelect(); renderSeriesList(); renderAnnList(); renderPreview(); scheduleRender();
  }

  /* ---------- panneaux ---------- */
  function renderXSelect() {
    const sel = $('xSelect'); sel.innerHTML = '';
    if (!state.table) { sel.append(el('option', { text: '—' })); sel.disabled = true; return; }
    sel.disabled = false;
    state.table.names.forEach((n, i) => sel.append(el('option', { value: String(i), text: n })));
    sel.value = String(state.x);
  }

  function renderSeriesList() {
    const list = $('seriesList'); list.innerHTML = '';
    if (!state.table) { list.append(el('div', { class: 'muted', text: 'Aucune donnée' })); return; }
    const src = state.table.src;   // comparaison : un bloc repliable par source
    let box = list, cur;
    for (const s of state.series) {
      if (s.col === state.x) continue;
      if (src && src[s.col] !== cur) {
        cur = src[s.col];
        const name = cur, mine = state.series.filter(z => src[z.col] === name && z.col !== state.x);
        const first = mine.find(z => z.on);
        const g = el('details', { class: 'group' }); g.open = !collapsed.has(name);
        g.style.borderLeftColor = first ? first.color : '';
        g.addEventListener('toggle', () => { g.open ? collapsed.delete(name) : collapsed.add(name); });
        const sum = el('summary', null, el('strong', { text: name }), el('span', { class: 'muted small', text: `  ${mine.filter(z => z.on).length}/${mine.length} tracée(s)` }));
        if (state.sources.some(z => z.name === name)) {
          const del = el('button', { type: 'button', class: 'btn ghost icon del', title: 'Retirer cette source du graphe', text: '✕' });
          del.addEventListener('click', e => { e.preventDefault(); e.stopPropagation(); removeSource(name); });
          sum.append(del);
        } else sum.append(el('span', { class: 'muted small', text: ' (zone de texte)' }));
        box = el('div', { class: 'list' });
        g.append(sum, box); list.append(g);
      }
      const cb = el('input', { type: 'checkbox', title: 'Tracer cette colonne' }); cb.checked = s.on;
      cb.addEventListener('change', () => {
        s.on = cb.checked;
        if (s.on && src && s.colorAuto) {   // comparaison : couleur pas encore utilisée par une autre courbe tracée
          const used = new Set(state.series.filter(z => z.on && z !== s).map(z => z.color));
          const pal = C.palettes[state.palette] || C.palettes.standard;
          s.color = pal.find(c => !used.has(c)) || s.color; s.colorAuto = false;
        }
        renderSeriesList(); renderAnnList(); scheduleRender();
      });
      // comparaison : une colonne non tracée tient sur une ligne (case + nom), les réglages n'apparaissent qu'une fois cochée
      if (src && !s.on) { box.append(el('label', { class: 'item compact' }, cb, el('span', { text: s.label }))); continue; }
      const color = el('input', { type: 'color', value: s.color, title: 'Couleur' });
      color.addEventListener('input', () => { s.color = color.value; s.colorAuto = false; s.custom = true; scheduleRender(); });
      const label = el('input', { type: 'text', value: s.label, title: 'Nom (légende et exports)' });
      label.addEventListener('input', () => { s.label = label.value; scheduleRender(); });
      const range = el('input', { type: 'range', min: 0, max: 50, step: 1, value: s.k, title: 'Lissage : moyenne glissante sur ±k points' });
      const kLab = el('span', { class: 'small val', text: s.k ? `±${s.k} pts` : 'brut' });
      range.addEventListener('input', () => { s.k = Number(range.value); kLab.textContent = s.k ? `±${s.k} pts` : 'brut'; scheduleRender(); });
      const dash = optSelect(DASH_OPTS, s.dash, 'Style de trait', v => { s.dash = v; scheduleRender(); });
      const mark = optSelect(MARK_OPTS, s.mark, 'Symbole sur la courbe', v => { s.mark = v; scheduleRender(); });
      box.append(el('div', { class: 'item' }, cb, color, label, el('span', { class: 'break' }), dash, mark, el('span', { class: 'break' }), el('span', { class: 'small', text: 'lissage' }), range, kLab));
    }
  }

  const DASH_OPTS = [['solid', '──── continu'], ['dashed', '– – – tirets'], ['dotted', '······ pointillé'], ['dashdot', '–·–·– tiret-point']];
  const MARK_OPTS = [['none', 'sans symbole'], ['circle', '● rond'], ['rect', '■ carré'], ['triangle', '▲ triangle'], ['rectRot', '◆ losange'], ['crossRot', '✕ croix']];
  function optSelect(opts, value, title, onChange) {
    const sel = el('select', { title });
    for (const [v, t] of opts) sel.append(el('option', { value: v, text: t }));
    sel.value = value || opts[0][0];
    sel.addEventListener('change', () => onChange(sel.value));
    return sel;
  }
  function seriesSelect(a) {
    const sel = el('select', { title: 'Accrocher le marqueur à une série (y calculé)' });
    sel.append(el('option', { value: '', text: '— libre —' }));
    for (const s of state.series) if (s.on && s.col !== state.x) sel.append(el('option', { value: String(s.col), text: s.label }));
    sel.value = a.series === null ? '' : String(a.series);
    if (sel.value === '' && a.series !== null) a.series = null;
    return sel;
  }
  function renderAnnList() {
    const list = $('annList'); list.innerHTML = '';
    if (!state.ann.length) { list.append(el('div', { class: 'muted', text: 'Aucune ligne ni marqueur' })); return; }
    const KIND = { v: ['│', 'Ligne verticale'], h: ['─', 'Ligne horizontale'], m: ['●', 'Marqueur'] };
    for (const a of state.ann) {
      const numIn = (key, ph) => {
        const i = el('input', { type: 'number', step: 'any', placeholder: ph, title: ph, value: a[key] ?? '' });
        i.addEventListener('input', () => { a[key] = i.value === '' ? null : Number(i.value); scheduleRender(); });
        return i;
      };
      const parts = [el('span', { class: 'kind', text: KIND[a.kind][0], title: KIND[a.kind][1] })];
      let extra = null;
      if (a.kind === 'v' || a.kind === 'h') {
        parts.push(numIn(a.kind === 'v' ? 'x' : 'y', a.kind === 'v' ? 'x' : 'y'));
        const plotted = state.series.filter(s => s.on && s.col !== state.x);
        const read = optSelect([['none', 'sans lecture'], ['all', 'toutes les courbes'], ['sel', 'quelques courbes']], a.read, 'Afficher la valeur de chaque courbe sur cette ligne', v => {
          a.read = v; if (v === 'sel' && !(a.readCols || []).length) a.readCols = plotted.map(s => s.col);
          renderAnnList(); scheduleRender();
        });
        parts.push(read);
        if (a.read === 'sel') {
          extra = el('div', { class: 'picks' });
          for (const s of plotted) {
            const c = el('input', { type: 'checkbox' }); c.checked = (a.readCols || []).includes(s.col);
            c.addEventListener('change', () => { const set = new Set(a.readCols || []); c.checked ? set.add(s.col) : set.delete(s.col); a.readCols = [...set]; scheduleRender(); });
            extra.append(el('label', { class: 'pick' }, c, el('i', { style: `background:${s.color}` }), el('span', { text: s.label })));
          }
        }
      } else {
        const xi = numIn('x', 'x'), sel = seriesSelect(a), yi = numIn('y', 'y');
        yi.disabled = a.series !== null;
        sel.addEventListener('change', () => { a.series = sel.value === '' ? null : Number(sel.value); yi.disabled = a.series !== null; scheduleRender(); });
        parts.push(xi, sel, yi);
      }
      const label = el('input', { type: 'text', placeholder: 'texte', title: 'Texte affiché', value: a.label || '' });
      label.addEventListener('input', () => { a.label = label.value; scheduleRender(); });
      const color = el('input', { type: 'color', value: a.color || '#e11d48', title: 'Couleur' });
      color.addEventListener('input', () => { a.color = color.value; a.custom = true; scheduleRender(); });
      const del = el('button', { type: 'button', class: 'btn ghost icon', title: 'Supprimer', text: '✕' });
      del.addEventListener('click', () => { state.ann = state.ann.filter(z => z !== a); renderAnnList(); scheduleRender(); });
      list.append(el('div', { class: 'item ann' }, ...parts, el('span', { class: 'break' }), label, color, del, extra, el('div', { class: 'readout', 'data-ann': a.id, hidden: '' })));
    }
  }
  function currentRange() {
    if (chart && chart.scales && chart.scales.x) return { x0: chart.scales.x.min, x1: chart.scales.x.max, y0: chart.scales.y.min, y1: chart.scales.y.max };
    return { x0: 0, x1: 1, y0: 0, y1: 1 };
  }
  function addAnn(kind) {
    const r = currentRange(); const mid = (a, b) => +((a + b) / 2).toPrecision(4);
    const first = state.series.find(s => s.on && s.col !== state.x);
    const onSeries = kind === 'm' && !!first;
    state.ann.push({
      id: ++annSeq, kind,
      x: kind === 'h' ? null : mid(r.x0, r.x1),
      y: (kind === 'v' || onSeries) ? null : mid(r.y0, r.y1),
      series: onSeries ? first.col : null,
      label: '', color: onSeries ? first.color : '#e11d48', custom: onSeries && !!first.custom,
      read: kind === 'm' ? 'none' : 'all', readCols: []
    });
    renderAnnList(); scheduleRender();
  }

  function renderPreview() {
    const wrap = $('previewWrap'), t = state.table;
    $('previewMeta').textContent = t ? `(${t.nRows} lignes × ${t.nCols} colonnes)` : '';
    wrap.innerHTML = '';
    if (!t || !$('previewDetails').open) return;
    const tbl = el('table', { class: 'preview-table' });
    tbl.append(el('thead', null, el('tr', null, ...t.names.map(n => el('th', { text: n })))));
    const tb = el('tbody'); const max = Math.min(200, t.rows.length);
    for (let r = 0; r < max; r++) tb.append(el('tr', null, ...t.rows[r].map(c => el('td', { text: c }))));
    tbl.append(tb); wrap.append(tbl);
    if (t.rows.length > max) wrap.append(el('div', { class: 'muted', text: `… ${t.rows.length - max} lignes non affichées` }));
  }

  /* ---------- exports (toujours sur les données tracées) ---------- */
  function ensurePlot() { renderNow(); if (!lastPD || !lastPD.series.length) { setStatus('Rien à exporter — coche au moins une série'); return false; } return true; }
  function exportPNG() {
    if (!ensurePlot()) return;
    if (!chart) { setStatus('PNG indisponible sans Chart.js'); return; }
    const a = el('a', { href: C.toPNG(chart, 2), download: baseName() + '.png' });
    document.body.appendChild(a); a.click(); a.remove(); setStatus('PNG téléchargé');
  }
  function exportSVG() {
    if (!ensurePlot()) return;
    if (!chart) { setStatus('SVG indisponible sans Chart.js'); return; }
    download(baseName() + '.svg', C.toSVG(chart, lastPD), 'image/svg+xml;charset=utf-8'); setStatus('SVG téléchargé');
  }
  function exportLatex() {
    if (!ensurePlot()) return;
    const tex = C.toLaTeX(lastPD, { maxPoints: state.latexMaxPoints });
    download(baseName() + '.tex', tex, 'text/x-tex;charset=utf-8');
    copyText(tex).then(() => setStatus('LaTeX copié et téléchargé'), () => setStatus('LaTeX téléchargé'));
  }
  function exportCSV() { if (!ensurePlot()) return; download(baseName() + '.csv', C.toCSV(lastPD, ','), 'text/csv;charset=utf-8'); setStatus('CSV téléchargé'); }
  // légende seule, pour la poser (et l'agrandir) sur une diapo
  function exportLegend(kind) {
    if (!ensurePlot()) return;
    const bg = $('legendBg').value;
    if (kind === 'png') { const a = el('a', { href: C.legendPNG(lastPD, bg, 4), download: baseName() + '_legende.png' }); document.body.appendChild(a); a.click(); a.remove(); }
    else download(baseName() + '_legende.svg', C.legendSVG(lastPD, bg), 'image/svg+xml;charset=utf-8');
    setStatus(`Légende ${kind.toUpperCase()} téléchargée`);
  }
  function copyTSV() { if (!ensurePlot()) return; copyText(C.toCSV(lastPD, '\t')).then(() => setStatus('Données copiées (TSV)'), () => setStatus('Échec de la copie')); }

  /* ---------- légende : réglages + glisser-déposer sur le graphe ---------- */
  let drag = null;   // {dx, dy} : décalage pointeur / coin de la légende pendant le glisser
  const legendBox = () => chart && chart.$layout && chart.$layout.legend;
  function canvasPoint(e) { const r = $('chartCanvas').getBoundingClientRect(); return { x: e.clientX - r.left, y: e.clientY - r.top }; }
  function inLegend(p) { const b = legendBox(); return !!b && p.x >= b.x && p.x <= b.x + b.w && p.y >= b.y && p.y <= b.y + b.h; }
  $('chartCanvas').addEventListener('pointerdown', e => {
    const p = canvasPoint(e); if (!inLegend(p)) return;
    const b = legendBox(); drag = { dx: p.x - b.x, dy: p.y - b.y };
    $('chartCanvas').setPointerCapture(e.pointerId); e.stopPropagation();
  }, true);
  $('chartCanvas').addEventListener('pointermove', e => {
    const p = canvasPoint(e), cv = $('chartCanvas');
    if (!drag) { cv.style.cursor = inLegend(p) ? 'move' : ''; return; }
    const ca = chart.chartArea, b = legendBox();
    // la légende reste dans le canvas ; position mémorisée relative à la zone de tracé (suit le redimensionnement et pgfplots)
    const x = Math.min(Math.max(p.x - drag.dx, 0), chart.width - b.w), y = Math.min(Math.max(p.y - drag.dy, 0), chart.height - b.h);
    state.legend.fx = (x - ca.left) / (ca.right - ca.left); state.legend.fy = (y - ca.top) / (ca.bottom - ca.top);
    lastPD.legend.fx = state.legend.fx; lastPD.legend.fy = state.legend.fy;
    chart.draw();
  });
  const endDrag = () => { if (drag) { drag = null; scheduleRender(); } };
  $('chartCanvas').addEventListener('pointerup', endDrag);
  $('chartCanvas').addEventListener('pointercancel', endDrag);
  $('legendShow').addEventListener('change', e => { state.legend.show = e.target.checked; scheduleRender(); });
  $('legendFrame').addEventListener('change', e => { state.legend.frame = e.target.checked; scheduleRender(); });
  $('legendCols').addEventListener('input', e => { state.legend.cols = Math.min(8, Math.max(1, Number(e.target.value) || 1)); scheduleRender(); });
  $('btnLegendPNG').addEventListener('click', () => exportLegend('png'));
  $('btnLegendSVG').addEventListener('click', () => exportLegend('svg'));
  $('btnLegendReset').addEventListener('click', () => { state.legend.fx = state.legend.fy = null; scheduleRender(); setStatus('Légende en haut à droite'); });

  /* ---------- texte du graphe : police, taille, gras / italique / souligné par élément ---------- */
  const FONT_ROWS = [['title', 'Titre du graphe'], ['xTitle', 'Titre axe X'], ['yTitle', 'Titre axe Y'], ['xTicks', 'Graduations X'], ['yTicks', 'Graduations Y'],
    ['legend', 'Légende'], ['ann', 'Lignes et points'], ['hits', 'Valeurs lues']];
  const FX = [['b', 'G', 'Gras'], ['i', 'I', 'Italique'], ['u', 'S', 'Souligné']];
  const clampSize = v => Math.min(72, Math.max(6, Math.round(v)));
  // la police (et sa variante gras / italique) est chargée avant de re-mesurer la légende et sa zone de glisser
  function fontChanged() {
    scheduleRender();
    if (!document.fonts) return;
    const fam = C.FAMILIES[state.fonts.family] || C.FAMILIES.plex;
    Promise.all(Object.values(state.fonts.items).map(f => document.fonts.load(C.cssFont(f, fam)).catch(() => null))).then(scheduleRender);
  }
  function renderFontPanel() {
    const list = $('fontList'); list.innerHTML = '';
    for (const [key, name] of FONT_ROWS) {
      const f = state.fonts.items[key];
      const n = el('input', { type: 'number', min: 6, max: 72, step: 1, value: f.size, title: 'Taille en pixels', 'aria-label': `Taille : ${name}` });
      const set = v => { f.size = clampSize(v); n.value = f.size; fontChanged(); };
      n.addEventListener('input', () => { const v = Number(n.value); if (n.value !== '' && v >= 6 && v <= 72) { f.size = Math.round(v); fontChanged(); } });
      n.addEventListener('change', () => set(n.value === '' ? f.size : Number(n.value)));
      const step = (d, txt, title) => { const b = el('button', { type: 'button', text: txt, title, 'aria-label': `${title} : ${name}` }); b.addEventListener('click', () => set(f.size + d)); return b; };
      const fx = el('div', { class: 'fx-group' });
      for (const [k, letter, title] of FX) {
        if (k === 'u' && (key === 'xTicks' || key === 'yTicks')) { fx.append(el('span', { class: 'fx-gap' })); continue; }   // pas de souligné sur des graduations
        const b = el('button', { type: 'button', class: `fx fx-${k}`, text: letter, title, 'aria-label': `${title} : ${name}`, 'aria-pressed': String(f[k]) });
        b.addEventListener('click', () => { f[k] = !f[k]; b.setAttribute('aria-pressed', String(f[k])); fontChanged(); });
        fx.append(b);
      }
      list.append(el('span', { class: 'font-name', text: name, title: name }), el('div', { class: 'stepper' }, step(-1, '−', 'Plus petit'), n, step(1, '+', 'Plus grand')), fx);
    }
  }
  function bumpAllFonts(d) {
    for (const f of Object.values(state.fonts.items)) f.size = clampSize(f.size + d);
    renderFontPanel(); fontChanged();
    setStatus(`Texte du graphe ${d > 0 ? 'agrandi' : 'réduit'} (titre ${state.fonts.items.title.size} px)`);
  }
  $('fontFamily').addEventListener('change', e => { state.fonts.family = e.target.value; fontChanged(); });
  $('btnFontDown').addEventListener('click', () => bumpAllFonts(-1));
  $('btnFontUp').addEventListener('click', () => bumpAllFonts(1));

  /* ---------- câblage ---------- */
  function bindAxis(id, obj, key, isNum) {
    const e = $(id);
    e.addEventListener('input', () => {
      obj[key] = isNum ? (e.value === '' ? null : Number(e.value)) : e.value;
      if (id === 'xTitle') touched.xTitle = true;
      if (id === 'yTitle') touched.yTitle = true;
      scheduleRender();
    });
  }
  bindAxis('chartTitle', state.axes, 'title', false);
  bindAxis('xTitle', state.axes.x, 'title', false); bindAxis('xMin', state.axes.x, 'min', true); bindAxis('xMax', state.axes.x, 'max', true); bindAxis('xStep', state.axes.x, 'step', true);
  bindAxis('yTitle', state.axes.y, 'title', false); bindAxis('yMin', state.axes.y, 'min', true); bindAxis('yMax', state.axes.y, 'max', true); bindAxis('yStep', state.axes.y, 'step', true);
  $('unitIn').addEventListener('change', e => { state.axes.x.unitIn = Number(e.target.value); scheduleRender(); });
  $('unitOut').addEventListener('change', e => { state.axes.x.unitOut = Number(e.target.value); scheduleRender(); });
  $('yScale').addEventListener('change', e => { state.axes.y.scale = Number(e.target.value); scheduleRender(); });
  $('latexMaxPoints').addEventListener('input', e => { state.latexMaxPoints = Number(e.target.value) || 2000; });
  $('paletteSelect').addEventListener('change', e => {
    state.palette = e.target.value;
    const pal = C.palettes[state.palette] || C.palettes.standard;
    for (const s of state.series) if (s.colorAuto) s.color = pal[Math.max(0, s.col - 1) % pal.length];
    renderSeriesList(); renderAnnList(); scheduleRender();
  });

  $('inputText').addEventListener('input', parseSoon);
  $('inputText').addEventListener('keydown', e => { if (e.ctrlKey && e.key === 'Enter') { e.preventDefault(); parseNow(); } });
  $('sepSelect').addEventListener('change', () => { $('customSep').hidden = $('sepSelect').value !== 'custom'; parseNow(); });
  $('customSep').addEventListener('input', parseSoon);
  $('headerMode').addEventListener('change', parseNow);
  $('btnShowS').addEventListener('click', showSParams);
  $('btnFiles').addEventListener('click', () => $('fileInput').click());
  $('inputText').addEventListener('paste', onPaste);
  $('fileInput').addEventListener('change', e => { loadFiles(e.target.files); e.target.value = ''; });
  $('inputText').addEventListener('dragover', e => { if (e.dataTransfer.types.includes('Files')) e.preventDefault(); });
  $('inputText').addEventListener('drop', e => { if (e.dataTransfer.files.length) { e.preventDefault(); loadFiles(e.dataTransfer.files); } });
  $('btnClear').addEventListener('click', () => {
    $('inputText').value = ''; state.ann = []; state.touchstone = null; state.source = 'table'; $('tsBanner').hidden = true;
    state.sources = []; pasteSeq = 0; collapsed.clear();
    clearTable(); setStatus('Effacé');
  });
  $('xSelect').addEventListener('change', e => {
    state.x = Number(e.target.value);
    if (!state.series.some(s => s.on && s.col !== state.x)) { const f = state.series.find(s => s.col !== state.x); if (f) f.on = true; }
    renderSeriesList(); renderAnnList(); scheduleRender();
  });
  $('btnAddV').addEventListener('click', () => addAnn('v'));
  $('btnAddH').addEventListener('click', () => addAnn('h'));
  $('btnAddM').addEventListener('click', () => addAnn('m'));
  $('btnResetZoom').addEventListener('click', resetZoom);
  $('btnPNG').addEventListener('click', exportPNG);
  $('btnSVG').addEventListener('click', exportSVG);
  $('themeSelect').addEventListener('change', e => {
    state.theme = e.target.value; $('chartWrap').classList.toggle('dark', state.theme === 'dark'); scheduleRender();
  });
  $('btnLatex').addEventListener('click', exportLatex);
  $('btnCSV').addEventListener('click', exportCSV);
  $('btnCopy').addEventListener('click', copyTSV);
  $('previewDetails').addEventListener('toggle', renderPreview);

  /* ---------- init ---------- */
  renderXSelect(); renderSeriesList(); renderAnnList(); renderPreview(); renderFontPanel();
  if (!window.Chart) setStatus('Chart.js non chargé (CDN) — CSV et LaTeX restent disponibles', 6000);
  if ($('inputText').value.trim()) parseNow();   // contenu restauré par le navigateur après rechargement
  if (document.fonts) document.fonts.ready.then(scheduleRender);   // la légende est mesurée avec la police chargée

  window.plotterApp = { state, parseNow, loadFiles, removeSource, renderNow, showSParams, addAnn, setAxisRange, resetZoom, exportPNG, exportLatex, exportCSV, copyTSV, getPlotData: () => lastPD };
})();
