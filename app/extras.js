'use strict';
/* Recursos adicionais: chuva de projeto (IDF), comparação entre superfícies (antes/depois),
   exportação (GeoTIFF da lâmina, CSV das poças, PNG) e animação (GIF / vídeo). */

/* ====================================================================== chuva de projeto (IDF) */
const IDF_PRESETS = {
  custom: null,
  sp_mirante: {
    label: 'São Paulo — Mirante de Santana (DAEE, Martinez & Magni 1999)',
    form: 'daee', A: 39.3015, B: 20, C: -0.9228, D: 10.1767, E: 20, F: -0.8764, G: -0.4653, H: -0.8407,
  },
};
const IDF_FIELDS = {
  geral: [['K', 'K'], ['a', 'a'], ['b', 'b (min)'], ['c', 'c']],
  daee: [['A', 'A'], ['B', 'B'], ['C', 'C'], ['D', 'D'], ['E', 'E'], ['F', 'F'], ['G', 'G'], ['H', 'H']],
};
const idf = Object.assign({
  form: 'geral', preset: 'custom', T: 10, t: 60,
  K: 1000, a: 0.15, b: 10, c: 0.75,
  A: 39.3015, B: 20, C: -0.9228, D: 10.1767, E: 20, F: -0.8764, G: -0.4653, H: -0.8407,
}, JSON.parse(localStorage.getItem('idf') || '{}'));

/* intensidade em mm/h para período de retorno T (anos) e duração t (min) */
function idfIntensity(p, T, t) {
  if (p.form === 'daee') {
    const y = Math.log(Math.log(T / (T - 1)));
    return 60 * (p.A * Math.pow(t + p.B, p.C) + p.D * Math.pow(t + p.E, p.F) * (p.G + p.H * y));
  }
  return (p.K * Math.pow(T, p.a)) / Math.pow(t + p.b, p.c);
}
function renderIdf() {
  $('idfForm').value = idf.form;
  $('idfPreset').value = idf.preset;
  $('idfEq').innerHTML = idf.form === 'daee'
    ? 'i = A(t+B)<sup>C</sup> + D(t+E)<sup>F</sup>·[G + H·ln ln(T/(T−1))] &nbsp;<span class="opt">(mm/min, t em min)</span>'
    : 'i = K·T<sup>a</sup> / (t + b)<sup>c</sup> &nbsp;<span class="opt">(mm/h, t em min)</span>';
  const box = $('idfParams');
  box.innerHTML = '';
  for (const [k, lab] of IDF_FIELDS[idf.form]) {
    const d = document.createElement('label');
    d.innerHTML = `${lab}<input type="number" step="any" value="${idf[k]}">`;
    d.querySelector('input').onchange = (e) => { idf[k] = parseFloat(e.target.value) || 0; idf.preset = 'custom'; $('idfPreset').value = 'custom'; calcIdf(); };
    box.appendChild(d);
  }
  $('idfT').value = idf.T;
  $('idfT2').value = idf.t;
  calcIdf();
}
function calcIdf() {
  localStorage.setItem('idf', JSON.stringify(idf));
  const i = idfIntensity(idf, idf.T, idf.t), P = (i * idf.t) / 60;
  const ok = isFinite(P) && P > 0;
  $('idfOut').innerHTML = ok
    ? `i = <b>${fmt(i, 1)} mm/h</b> → P = <b>${fmt(P, 1)} mm</b> em ${fmt(idf.t)} min (TR ${idf.T} anos)`
    : '<span style="color:#b42318">Parâmetros inválidos para esta duração/TR.</span>';
  const rows = [2, 5, 10, 25, 50, 100].map((T) => {
    const p = (idfIntensity(idf, T, idf.t) * idf.t) / 60;
    return `<td title="TR ${T} anos">${isFinite(p) && p > 0 ? fmt(p, 0) : '—'}</td>`;
  });
  $('idfTable').innerHTML = '<tr><th>TR (anos)</th><th>2</th><th>5</th><th>10</th><th>25</th><th>50</th><th>100</th></tr>' +
    `<tr><th>P (mm)</th>${rows.join('')}</tr>`;
  $('idfApply').disabled = !ok;
  return ok ? P : 0;
}
function initIdf() {
  const ps = $('idfPreset');
  for (const [k, v] of Object.entries(IDF_PRESETS)) {
    const o = document.createElement('option');
    o.value = k; o.textContent = v ? v.label : 'Personalizada (digite os parâmetros)';
    ps.appendChild(o);
  }
  ps.onchange = () => {
    idf.preset = ps.value;
    const p = IDF_PRESETS[ps.value];
    if (p) Object.assign(idf, p);
    renderIdf();
  };
  $('idfForm').onchange = (e) => { idf.form = e.target.value; idf.preset = 'custom'; renderIdf(); };
  $('idfT').onchange = (e) => { idf.T = parseFloat(e.target.value); calcIdf(); };
  $('idfT2').onchange = (e) => { idf.t = Math.max(1, parseFloat(e.target.value) || 60); e.target.value = idf.t; calcIdf(); };
  $('idfApply').onclick = () => {
    const P = calcIdf(); if (!P) return;
    state.mm = P;
    if (typeof rainSetEvent === 'function') rainSetEvent(idfIntensity(idf, idf.T, idf.t), idf.t);
    if (state.mm > state.maxMM) state.maxMM = niceCeil(state.mm * 1.2);
    state.event = `TR ${idf.T} anos, ${fmt(idf.t)} min`;
    syncSlider(); update();
  };
  renderIdf();
}

/* ====================================================================== comparação (antes/depois) */
const cmp = { key: '', mode: 'none' };

function depthField(lyr, r) {
  const n = lyr.W * lyr.H, d = new Float32Array(n), { z, lab, thr } = lyr;
  for (let i = 0; i < n; i++) {
    const id = lab[i];
    if (!id) continue;
    const zl = r.level[id];
    if (zl > z[i] && thr[i] <= zl) d[i] = zl - z[i];
  }
  return d;
}

function cmpOptions() {
  const sel = $('cmpSel'), cur = state.active, keys = Object.keys(state.project?.layers || {});
  const others = keys.filter((k) => k !== cur);
  $('cmpSec').classList.toggle('hidden', !others.length);
  if (!others.includes(cmp.key)) cmp.key = others.includes('cmp') ? 'cmp' : others[0] || '';
  sel.innerHTML = others.map((k) => `<option value="${k}">${state.project.layers[k].label}</option>`).join('');
  sel.value = cmp.key;
  $('cmpCur').textContent = state.project?.layers[cur]?.label || '';
}

function updateCompare() {
  const cv = $('cmpCv'), lyr = state.layers[state.active], other = state.layers[cmp.key];
  const legend = $('cmpLegend');
  if (!lyr || !other || other.W !== lyr.W || other.H !== lyr.H) { cv.width = 1; cv.height = 1; legend.classList.add('hidden'); $('cmpTable').innerHTML = ''; return; }
  const rA = state.result, rB = simulate(other, state.mm);
  const dA = depthField(lyr, rA), dB = depthField(other, rB), A = lyr.meta.cell_area_m2;
  let wA = 0, wB = 0, mA = 0, mB = 0, onlyA = 0, onlyB = 0;
  for (let i = 0; i < dA.length; i++) {
    if (dA[i] > 0) { wA++; if (dA[i] > mA) mA = dA[i]; }
    if (dB[i] > 0) { wB++; if (dB[i] > mB) mB = dB[i]; }
    if (dA[i] > 0.01 && !(dB[i] > 0.01)) onlyA++;
    if (dB[i] > 0.01 && !(dA[i] > 0.01)) onlyB++;
  }
  // diferença de cota entre as superfícies (comparação − atual)
  let cut = 0, fill = 0, maxAbs = 0;
  const dz = new Float32Array(dA.length);
  for (let i = 0; i < dz.length; i++) {
    const a = lyr.z[i], b = other.z[i];
    if (a !== a || b !== b) { dz[i] = NaN; continue; }
    const d = b - a; dz[i] = d;
    if (d > 0) fill += d * A; else cut -= d * A;
    if (Math.abs(d) > maxAbs) maxAbs = Math.abs(d);
  }
  const labA = state.project.layers[state.active].label, labB = state.project.layers[cmp.key].label;
  const row = (t, a, b) => `<tr><td>${t}</td><td>${a}</td><td>${b}</td></tr>`;
  $('cmpTable').innerHTML =
    `<tr><th></th><th>Atual</th><th>Comparação</th></tr>` +
    row('Retido', fmtVol(rA.totStored), fmtVol(rB.totStored)) +
    row('Escoou p/ fora', fmtVol(rA.lost), fmtVol(rB.lost)) +
    row('Área alagada', fmtArea(wA * A), fmtArea(wB * A)) +
    row('Lâmina máx.', mA > 0 ? fmtDepth(mA) : '—', mB > 0 ? fmtDepth(mB) : '—') +
    row('Poças', fmt(rA.ponds.length), fmt(rB.ponds.length)) +
    row('Capacidade total', fmtVol(lyr.meta.total_capacity_m3), fmtVol(other.meta.total_capacity_m3));
  $('cmpNote').innerHTML = `Alaga só na comparação: <b>${fmtArea(onlyB * A)}</b> · deixa de alagar: <b>${fmtArea(onlyA * A)}</b><br>` +
    `Cota (comparação − atual): <b style="color:#8a5a14">+${fmtVol(fill)}</b> de ganho (aterro/assoreamento) e ` +
    `<b style="color:#5b3fa8">−${fmtVol(cut)}</b> de perda (corte/erosão).`;

  if (cmp.mode === 'none') { cv.width = 1; cv.height = 1; legend.classList.add('hidden'); return; }
  if (cv.width !== lyr.W || cv.height !== lyr.H) { cv.width = lyr.W; cv.height = lyr.H; }
  const ctx = cv.getContext('2d'), img = ctx.createImageData(lyr.W, lyr.H), d32 = new Uint32Array(img.data.buffer);
  const pack = (r, g, b, a) => (a << 24) | (b << 16) | (g << 8) | r;
  legend.classList.remove('hidden');
  if (cmp.mode === 'lamina') {
    const s = state.dmax / 2;
    for (let i = 0; i < d32.length; i++) {
      const a = dA[i], b = dB[i];
      if (!(a > 0.005) && !(b > 0.005)) continue;
      const diff = b - a;
      if (Math.abs(diff) < 0.01) { d32[i] = pack(120, 130, 150, 110); continue; }
      const t = Math.min(1, Math.abs(diff) / s);
      d32[i] = diff > 0 ? pack(255, Math.round(170 - 140 * t), Math.round(120 - 100 * t), Math.round(150 + 100 * t))
        : pack(Math.round(90 - 70 * t), Math.round(200 - 40 * t), Math.round(120 + 40 * t), Math.round(150 + 100 * t));
    }
    legend.innerHTML = `<b>Lâmina: comparação − atual</b>
      <div class="lg"><span class="sw" style="background:#ff2a14"></span>mais água na comparação (até +${fmtDepth(s)})</div>
      <div class="lg"><span class="sw" style="background:#14a0a0"></span>menos água na comparação</div>
      <div class="lg"><span class="sw" style="background:#78829680"></span>sem mudança (±1 cm)</div>`;
  } else {
    // escala simétrica pelo percentil 98 de |Δz|
    const abs = []; for (let i = 0; i < dz.length; i += 7) if (dz[i] === dz[i]) abs.push(Math.abs(dz[i]));
    abs.sort((x, y) => x - y);
    const s = Math.max(0.02, abs[Math.floor(abs.length * 0.98)] || maxAbs || 0.1);
    for (let i = 0; i < d32.length; i++) {
      const d = dz[i];
      if (!(Math.abs(d) >= 0.01)) continue;
      const t = Math.min(1, Math.abs(d) / s), al = Math.round(70 + 170 * t);
      d32[i] = d > 0 ? pack(Math.round(240 - 60 * t), Math.round(200 - 110 * t), Math.round(120 - 100 * t), al)
        : pack(Math.round(170 - 80 * t), Math.round(150 - 100 * t), Math.round(240 - 40 * t), al);
    }
    legend.innerHTML = `<b>Cota: comparação − atual</b>
      <div class="lg"><span class="sw" style="background:#b45a14"></span>mais alto (aterro / assoreamento), até +${fmtDepth(s)}</div>
      <div class="lg"><span class="sw" style="background:#5a32c8"></span>mais baixo (corte / erosão), até −${fmtDepth(s)}</div>
      <div class="note" style="margin:2px 0 0">diferenças &lt; 1 cm ocultas</div>`;
  }
  ctx.putImageData(img, 0, 0);
}

/* ====================================================================== exportação */
function saveBlob(blob, name) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 4000);
}
const slug = (s) => (s || 'projeto').normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^\w-]+/g, '_').replace(/^_+|_+$/g, '');
const tagChuva = () => `${String(Math.round(state.mm * 10) / 10).replace('.', ',')}mm`;

function gridGeo() {
  const g = state.project.grid;
  const [left, , , top] = g.bounds;
  const m = /EPSG:(\d+)/i.exec(g.crs || '');
  return { left, top, res: g.res, epsg: g.epsg || (m ? +m[1] : 0) };
}

/* GeoTIFF float32 de uma banda, sem compressão, georreferenciado (lido pelo QGIS/GDAL) */
function geoTiffFloat32(W, H, data, geo, nodata) {
  const tags = [];
  const T = (code, type, count, value) => tags.push({ code, type, count, value });
  const nd = String(nodata) + '\0';
  const keys = [1, 1, 0, 0];
  const addKey = (id, v) => { keys.push(id, 0, 1, v); keys[3]++; };
  addKey(1024, 1); // GTModelType = projetado
  addKey(1025, 1); // GTRasterType = PixelIsArea
  if (geo.epsg) addKey(3072, geo.epsg);
  const imgBytes = W * H * 4;
  T(256, 4, 1, [W]); T(257, 4, 1, [H]); T(258, 3, 1, [32]); T(259, 3, 1, [1]); T(262, 3, 1, [1]);
  T(273, 4, 1, [0]); T(277, 3, 1, [1]); T(278, 4, 1, [H]); T(279, 4, 1, [imgBytes]); T(284, 3, 1, [1]); T(339, 3, 1, [3]);
  T(33550, 12, 3, [geo.res, geo.res, 0]);
  T(33922, 12, 6, [0, 0, 0, geo.left, geo.top, 0]);
  T(34735, 3, keys.length, keys);
  T(42113, 2, nd.length, nd);
  const size = { 2: 1, 3: 2, 4: 4, 12: 8 };
  let extra = 0;
  for (const t of tags) { const b = size[t.type] * t.count; t.bytes = b; if (b > 4) extra += b + (b & 1); }
  const ifdOff = 8, ifdLen = 2 + tags.length * 12 + 4;
  let dataOff = ifdOff + ifdLen;
  const imgOff = dataOff + extra;
  const buf = new ArrayBuffer(imgOff + imgBytes), dv = new DataView(buf);
  dv.setUint16(0, 0x4949); dv.setUint16(2, 42, true); dv.setUint32(4, ifdOff, true);
  dv.setUint16(ifdOff, tags.length, true);
  tags.find((t) => t.code === 273).value = [imgOff];
  const write = (off, t) => {
    for (let k = 0; k < t.count; k++) {
      const v = t.value[k];
      if (t.type === 2) dv.setUint8(off + k, t.value.charCodeAt(k));
      else if (t.type === 3) dv.setUint16(off + 2 * k, v, true);
      else if (t.type === 4) dv.setUint32(off + 4 * k, v, true);
      else dv.setFloat64(off + 8 * k, v, true);
    }
  };
  tags.forEach((t, j) => {
    const e = ifdOff + 2 + j * 12;
    dv.setUint16(e, t.code, true); dv.setUint16(e + 2, t.type, true); dv.setUint32(e + 4, t.count, true);
    if (t.bytes <= 4) write(e + 8, t);
    else { dv.setUint32(e + 8, dataOff, true); write(dataOff, t); dataOff += t.bytes + (t.bytes & 1); }
  });
  new Float32Array(buf, imgOff, W * H).set(data);
  return new Blob([buf], { type: 'image/tiff' });
}

function exportDepthTif() {
  const lyr = state.layers[state.active]; if (!lyr) return;
  const d = depthField(lyr, state.result), ND = -9999;
  for (let i = 0; i < d.length; i++) if (lyr.z[i] !== lyr.z[i]) d[i] = ND;
  const blob = geoTiffFloat32(lyr.W, lyr.H, d, gridGeo(), ND);
  saveBlob(blob, `${slug(state.project.name)}_lamina_${state.active}_${tagChuva()}.tif`);
}

function exportCsv() {
  const lyr = state.layers[state.active], r = state.result; if (!lyr) return;
  const g = gridGeo(), n = (v, d = 3) => (v === v && v !== undefined ? v.toFixed(d).replace('.', ',') : '');
  const head = ['poca', 'tipo', 'contem', 'faz_parte_de', 'x_centro', 'y_centro', 'cota_fundo_m', 'cota_transbordo_m', 'profundidade_max_m',
    'capacidade_m3', 'contribuicao_m2', 'transborda_para', 'visivel_agora', 'volume_atual_m3', 'nivel_atual_m', 'lamina_atual_m', 'area_atual_m2', 'transbordando_m3'];
  const lines = [head.join(';')];
  const vis = new Set(r.ponds.map((b) => b.id));
  for (const b of lyr.basins) {
    const [r0, c0, r1, c1] = b.bbox_rc, zl = r.level[b.id];
    const has = zl === zl;
    lines.push([b.id, b.leaf ? 'simples' : 'composta', b.children.join(' '), b.parent || '',
      n(g.left + ((c0 + c1) / 2) * g.res, 2), n(g.top - ((r0 + r1) / 2) * g.res, 2),
      n(b.min_z), n(b.spill_z), n(b.max_depth), n(b.capacity_m3), n(b.catchment_m2, 1), b.downstream || (b.parent ? '' : 'fora'),
      vis.has(b.id) ? 'sim' : 'nao', n(r.stored[b.id]), has ? n(zl) : '', has ? n(zl - b.min_z) : '',
      has ? n(areaFromLevel(b.curve, zl), 1) : '', n(r.overflow[b.id])].join(';'));
  }
  const meta = `# ${state.project.name} | ${state.project.layers[state.active].label} | chuva ${n(state.mm, 1)} mm, escoou ${n(runoffMM(state.mm), 1)} mm${lossNote()}` +
    `${state.event ? ' | ' + state.event : ''} | ${state.project.grid.crs}`;
  saveBlob(new Blob(['﻿' + meta + '\n' + lines.join('\n')], { type: 'text/csv' }),
    `${slug(state.project.name)}_pocas_${state.active}_${tagChuva()}.csv`);
}

/* composição da cena (fundo + água + comparação + caminhos + legenda) num canvas */
function composeFrame(ctx, Wf, Hf, caption) {
  const lyr = state.layers[state.active];
  ctx.fillStyle = '#2a2f36'; ctx.fillRect(0, 0, Wf, Hf);
  ctx.imageSmoothingEnabled = true;
  for (const id of ['bg', 'water', 'cmpCv', 'forceCv', 'catchHL', 'flow', 'drops']) {
    const c = $(id);
    if (c.width <= 1) continue;
    ctx.imageSmoothingEnabled = id === 'bg' || id === 'flow' || id === 'drops';
    ctx.drawImage(c, 0, 0, Wf, Hf);
  }
  if (!caption) return;
  const fs = Math.max(12, Math.round(Wf / 45));
  ctx.font = `600 ${fs}px system-ui, sans-serif`;
  const lines = caption.split('\n');
  const w = Math.max(...lines.map((l) => ctx.measureText(l).width)) + fs;
  ctx.fillStyle = 'rgba(15,18,24,0.72)';
  ctx.fillRect(fs * 0.5, fs * 0.5, w, lines.length * fs * 1.3 + fs * 0.5);
  ctx.fillStyle = '#fff';
  lines.forEach((l, k) => ctx.fillText(l, fs, fs * 0.5 + fs * 1.25 * (k + 1)));
  void lyr;
}
function captionNow() {
  const r = state.result;
  return `${state.project.name} — ${state.project.layers[state.active].label}\n` +
    `Chuva ${fmt(state.mm, state.mm < 10 ? 1 : 0)} mm${state.event ? ' (' + state.event + ')' : ''} · retido ${fmtVol(r.totStored)} · alagado ${fmtArea(r.wetArea)}`;
}
function frameSize(maxSide) {
  const lyr = state.layers[state.active];
  const s = Math.min(maxSide / Math.max(lyr.W, lyr.H), 8);
  return [Math.round(lyr.W * s / 2) * 2, Math.round(lyr.H * s / 2) * 2];
}
function exportPng() {
  const [W, H] = frameSize(2400);
  const cv = document.createElement('canvas'); cv.width = W; cv.height = H;
  composeFrame(cv.getContext('2d'), W, H, captionNow());
  cv.toBlob((b) => saveBlob(b, `${slug(state.project.name)}_${state.active}_${tagChuva()}.png`), 'image/png');
}

/* ---------------------------------------------------------------- GIF (codificador próprio) */
function medianCutPalette(samples, nColors) {
  // samples: Uint8Array RGB
  let boxes = [{ idx: Uint32Array.from({ length: samples.length / 3 }, (_, i) => i) }];
  const range = (b) => {
    let mn = [255, 255, 255], mx = [0, 0, 0];
    for (const i of b.idx) for (let c = 0; c < 3; c++) { const v = samples[i * 3 + c]; if (v < mn[c]) mn[c] = v; if (v > mx[c]) mx[c] = v; }
    const r = [mx[0] - mn[0], mx[1] - mn[1], mx[2] - mn[2]];
    b.ch = r.indexOf(Math.max(...r)); b.r = Math.max(...r) * Math.sqrt(b.idx.length);
  };
  boxes.forEach(range);
  while (boxes.length < nColors) {
    boxes.sort((a, b) => b.r - a.r);
    const b = boxes.shift();
    if (!b || b.idx.length < 2 || b.r === 0) { if (b) boxes.push(b); break; }
    const ch = b.ch, arr = Array.from(b.idx).sort((x, y) => samples[x * 3 + ch] - samples[y * 3 + ch]);
    const m = arr.length >> 1;
    const b1 = { idx: Uint32Array.from(arr.slice(0, m)) }, b2 = { idx: Uint32Array.from(arr.slice(m)) };
    range(b1); range(b2); boxes.push(b1, b2);
  }
  const pal = new Uint8Array(nColors * 3);
  boxes.forEach((b, k) => {
    let s = [0, 0, 0];
    for (const i of b.idx) for (let c = 0; c < 3; c++) s[c] += samples[i * 3 + c];
    for (let c = 0; c < 3; c++) pal[k * 3 + c] = Math.round(s[c] / b.idx.length);
  });
  return pal;
}
function makeIndexer(pal) {
  const cache = new Int16Array(32768).fill(-1), n = pal.length / 3;
  return (r, g, b) => {
    const key = ((r >> 3) << 10) | ((g >> 3) << 5) | (b >> 3);
    let v = cache[key];
    if (v >= 0) return v;
    let best = 0, bd = Infinity;
    for (let k = 0; k < n; k++) {
      const dr = pal[k * 3] - r, dg = pal[k * 3 + 1] - g, db = pal[k * 3 + 2] - b, d = 2 * dr * dr + 4 * dg * dg + 3 * db * db;
      if (d < bd) { bd = d; best = k; }
    }
    cache[key] = best;
    return best;
  };
}
function lzwEncode(ix, out) {
  const minCode = 8, clear = 256, eoi = 257;
  let codeSize = 9, next = 258, dict = new Map(), bitBuf = 0, bitCnt = 0;
  const bytes = [];
  const emit = (c) => { bitBuf |= c << bitCnt; bitCnt += codeSize; while (bitCnt >= 8) { bytes.push(bitBuf & 255); bitBuf >>>= 8; bitCnt -= 8; } };
  emit(clear);
  let prefix = ix[0];
  for (let i = 1; i < ix.length; i++) {
    const k = ix[i], key = (prefix << 8) | k, v = dict.get(key);
    if (v !== undefined) { prefix = v; continue; }
    emit(prefix);
    if (next < 4096) {
      dict.set(key, next++);
      if (next > (1 << codeSize) && codeSize < 12) codeSize++;
    } else { emit(clear); dict = new Map(); codeSize = 9; next = 258; }
    prefix = k;
  }
  emit(prefix); emit(eoi);
  if (bitCnt > 0) bytes.push(bitBuf & 255);
  out.push(minCode);
  for (let i = 0; i < bytes.length; i += 255) { const n = Math.min(255, bytes.length - i); out.push(n); for (let j = 0; j < n; j++) out.push(bytes[i + j]); }
  out.push(0);
}
function gifEncode(frames, W, H, pal, delayCs) {
  const out = [];
  const s = (str) => { for (const ch of str) out.push(ch.charCodeAt(0)); };
  const u16 = (v) => out.push(v & 255, (v >> 8) & 255);
  s('GIF89a'); u16(W); u16(H); out.push(0xf7, 0, 0);
  for (const v of pal) out.push(v);
  out.push(0x21, 0xff, 11); s('NETSCAPE2.0'); out.push(3, 1, 0, 0, 0);
  frames.forEach((ix, k) => {
    out.push(0x21, 0xf9, 4, 0); u16(k === frames.length - 1 ? delayCs * 12 : delayCs); out.push(0, 0);
    out.push(0x2c); u16(0); u16(0); u16(W); u16(H); out.push(0);
    lzwEncode(ix, out);
  });
  out.push(0x3b);
  return new Blob([new Uint8Array(out)], { type: 'image/gif' });
}

/* ---------------------------------------------------------------- WebM (WebCodecs + muxer Matroska mínimo) */
const ebml = (() => {
  const cat = (parts) => {
    let n = 0; for (const p of parts) n += p.length;
    const o = new Uint8Array(n); let k = 0; for (const p of parts) { o.set(p, k); k += p.length; } return o;
  };
  const idB = (id) => { const b = []; while (id > 0) { b.unshift(id & 255); id = Math.floor(id / 256); } return Uint8Array.from(b); };
  const sizeB = (n) => { const b = new Uint8Array(8); b[0] = 1; for (let i = 7; i >= 1; i--) { b[i] = n & 255; n = Math.floor(n / 256); } return b; };
  const el = (id, ...payload) => { const p = cat(payload.flat()); return cat([idB(id), sizeB(p.length), p]); };
  const uint = (v) => { const b = []; do { b.unshift(v & 255); v = Math.floor(v / 256); } while (v > 0); return Uint8Array.from(b); };
  const f64 = (v) => { const b = new Uint8Array(8); new DataView(b.buffer).setFloat64(0, v); return b; };
  const str = (s) => new TextEncoder().encode(s);
  return { cat, el, uint, f64, str };
})();

async function encodeWebM(nF, fps, W, H, drawFrame, hold, onProgress) {
  const cands = [{ codec: 'vp09.00.10.08', id: 'V_VP9' }, { codec: 'vp8', id: 'V_VP8' }];
  let pick = null;
  for (const c of cands) {
    const s = await VideoEncoder.isConfigSupported({ codec: c.codec, width: W, height: H, bitrate: 6e6, framerate: fps });
    if (s.supported) { pick = c; break; }
  }
  if (!pick) throw new Error('Este navegador não codifica VP8/VP9.');
  const frames = [];
  let err = null;
  const enc = new VideoEncoder({
    output: (chunk) => { const b = new Uint8Array(chunk.byteLength); chunk.copyTo(b); frames.push({ t: Math.round(chunk.timestamp / 1000), key: chunk.type === 'key', b }); },
    error: (e) => { err = e; },
  });
  enc.configure({ codec: pick.codec, width: W, height: H, bitrate: 6e6, framerate: fps, latencyMode: 'quality' });
  const total = nF + hold, us = 1e6 / fps;
  for (let k = 0; k < total; k++) {
    if (err) throw err;
    const cv = drawFrame(k);
    const vf = new VideoFrame(cv, { timestamp: Math.round(k * us), duration: Math.round(us) });
    enc.encode(vf, { keyFrame: k % (fps * 2) === 0 });
    vf.close();
    if (enc.encodeQueueSize > 3 || k % 10 === 0) { onProgress((k + 1) / total); await new Promise((r) => setTimeout(r, 0)); }
  }
  await enc.flush(); enc.close();
  if (err) throw err;
  const { el, uint, f64, str } = ebml;
  const header = el(0x1A45DFA3, el(0x4286, uint(1)), el(0x42F7, uint(1)), el(0x42F2, uint(4)), el(0x42F3, uint(8)),
    el(0x4282, str('webm')), el(0x4287, uint(2)), el(0x4285, uint(2)));
  const info = el(0x1549A966, el(0x2AD7B1, uint(1e6)), el(0x4D80, str('app_hidro')), el(0x5741, str('app_hidro')),
    el(0x4489, f64((total * 1000) / fps)));
  const tracks = el(0x1654AE6B, el(0xAE, el(0xD7, uint(1)), el(0x73C5, uint(1)), el(0x86, str(pick.id)), el(0x83, uint(1)),
    el(0x23E383, uint(Math.round(us * 1000))), el(0xE0, el(0xB0, uint(W)), el(0xBA, uint(H)))));
  const clusters = [];
  let cur = null;
  const closeCluster = () => { if (cur) clusters.push(el(0x1F43B675, el(0xE7, uint(cur.t0)), ...cur.blocks)); };
  for (const f of frames) {
    if (!cur || f.key || f.t - cur.t0 > 30000) { closeCluster(); cur = { t0: f.t, blocks: [] }; }
    const rel = f.t - cur.t0, hd = new Uint8Array([0x81, (rel >> 8) & 255, rel & 255, f.key ? 0x80 : 0]);
    cur.blocks.push(el(0xA3, hd, f.b));
  }
  closeCluster();
  return new Blob([header, el(0x18538067, info, tracks, ...clusters)], { type: 'video/webm' });
}

/* ---------------------------------------------------------------- animação: varre a chuva de 0 até o valor atual */
let animBusy = false;
async function animate(kind) {
  if (animBusy) return;
  const lyr = state.layers[state.active]; if (!lyr) return;
  const target = state.mm > 0 ? state.mm : state.maxMM;
  const dur = Math.max(2, Math.min(30, parseFloat($('animDur').value) || 6));
  const fps = kind === 'gif' ? 8 : 25;
  const nF = Math.round(dur * fps);
  const [W, H] = frameSize(kind === 'gif' ? 720 : 1440);
  const cv = document.createElement('canvas'); cv.width = W; cv.height = H;
  const ctx = cv.getContext('2d', { willReadFrequently: kind === 'gif' });
  const saveMM = state.mm, saveEvent = state.event, msg = $('animMsg');
  animBusy = true;
  const setMM = (k) => { const t = nF > 1 ? k / (nF - 1) : 1; state.mm = target * t; update(); };
  const ext = { gif: 'gif', webm: 'webm', mp4: 'mp4' }[kind];
  try {
    if (kind === 'gif') {
      // paleta a partir de quadros de amostra (início, meio e fim)
      const samp = [];
      for (const k of [0, Math.floor(nF / 2), nF - 1]) {
        setMM(k); composeFrame(ctx, W, H, captionNow());
        const d = ctx.getImageData(0, 0, W, H).data;
        for (let i = 0; i < d.length; i += 4 * 7) samp.push(d[i], d[i + 1], d[i + 2]);
      }
      const pal = medianCutPalette(Uint8Array.from(samp), 256), index = makeIndexer(pal);
      const frames = [];
      for (let k = 0; k < nF; k++) {
        setMM(k);
        state.flowPhase = (k * 0.35) % 2.5; drawFlow();
        composeFrame(ctx, W, H, captionNow());
        const d = ctx.getImageData(0, 0, W, H).data, ix = new Uint8Array(W * H);
        for (let i = 0, p = 0; i < ix.length; i++, p += 4) ix[i] = index(d[p], d[p + 1], d[p + 2]);
        frames.push(ix);
        msg.textContent = `Gerando GIF… ${Math.round((100 * (k + 1)) / nF)}%`;
        await new Promise((r) => setTimeout(r, 0));
      }
      msg.textContent = 'Compactando…';
      await new Promise((r) => setTimeout(r, 0));
      saveBlob(gifEncode(frames, W, H, pal, Math.round(100 / fps)), `${slug(state.project.name)}_${state.active}_animacao.${ext}`);
    } else if (window.VideoEncoder && kind === 'webm') {
      // WebCodecs: cada quadro tem carimbo de tempo exato (duração independe da velocidade do PC)
      const blob = await encodeWebM(nF, fps, W, H, (k) => {
        if (k < nF) setMM(k);
        state.flowPhase = ((k / fps) * 2.2) % 2.5; drawFlow();
        composeFrame(ctx, W, H, captionNow());
        return cv;
      }, Math.round(fps * 1.5), (f) => { msg.textContent = `Gerando vídeo… ${Math.round(100 * f)}%`; });
      saveBlob(blob, `${slug(state.project.name)}_${state.active}_animacao.webm`);
    } else {
      const types = kind === 'mp4' ? ['video/mp4;codecs=avc1', 'video/mp4'] : ['video/webm;codecs=vp9', 'video/webm;codecs=vp8', 'video/webm'];
      const mime = types.find((t) => window.MediaRecorder && MediaRecorder.isTypeSupported(t));
      if (!mime) throw new Error(kind === 'mp4' ? 'Este navegador não grava MP4. Use WebM ou GIF.' : 'Este navegador não grava vídeo.');
      const stream = cv.captureStream(0), track = stream.getVideoTracks()[0];
      const rec = new MediaRecorder(stream, { mimeType: mime, videoBitsPerSecond: 8e6 });
      const chunks = [];
      rec.ondataavailable = (e) => { if (e.data.size) chunks.push(e.data); };
      const done = new Promise((r) => { rec.onstop = r; });
      // gravação em tempo real (o vídeo dura o tempo que o navegador levar para desenhar)
      rec.start();
      const t0 = performance.now(), hold = Math.round(fps * 1.5);
      for (let k = 0; k < nF + hold; k++) {
        if (k < nF) setMM(k);
        state.flowPhase = ((k / fps) * 2.2) % 2.5; drawFlow();
        composeFrame(ctx, W, H, captionNow());
        track.requestFrame();
        if (k % 5 === 0) msg.textContent = `Gravando vídeo… ${Math.round((100 * (k + 1)) / (nF + hold))}%`;
        const wait = t0 + ((k + 1) * 1000) / fps - performance.now();
        await new Promise((r) => setTimeout(r, Math.max(0, wait)));
      }
      rec.stop(); await done;
      saveBlob(new Blob(chunks, { type: mime.split(';')[0] }), `${slug(state.project.name)}_${state.active}_animacao.${ext}`);
    }
    msg.textContent = 'Pronto — arquivo salvo na pasta de downloads.';
  } catch (e) {
    console.error(e);
    msg.textContent = String(e.message || e);
  } finally {
    state.mm = saveMM; state.event = saveEvent; animBusy = false;
    syncSlider(); update();
  }
}

/* ====================================================================== ganchos chamados pelo app.js */
function extrasAfterUpdate() { if (state.project) updateCompare(); }
function extrasOnOpen() {
  const has = !!state.project?.layers.cmp;
  document.querySelector('#layerSeg button[data-layer=cmp]').classList.toggle('hidden', !has);
  cmp.key = has ? 'cmp' : '';
  cmpOptions();
}
function extrasOnLayer() { cmpOptions(); }

(function initExtras() {
  initIdf();
  $('cmpSel').onchange = (e) => { cmp.key = e.target.value; update(); };
  $('cmpMode').onchange = (e) => { cmp.mode = e.target.value; update(); };
  $('expTif').onclick = exportDepthTif;
  $('expCsv').onclick = exportCsv;
  $('expPng').onclick = exportPng;
  $('expGif').onclick = () => animate('gif');
  $('expWebm').onclick = () => animate('webm');
  const mp4 = window.MediaRecorder && ['video/mp4;codecs=avc1', 'video/mp4'].some((t) => MediaRecorder.isTypeSupported(t));
  $('expMp4').classList.toggle('hidden', !mp4);
  $('expMp4').onclick = () => animate('mp4');
})();
