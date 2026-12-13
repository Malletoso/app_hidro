'use strict';
/* App de empoçamento V1 — bathtub com fill & spill sobre curvas cota×volume pré-computadas. */

const $ = (id) => document.getElementById(id);
const fmt = (v, d = 0) => v.toLocaleString('pt-BR', { minimumFractionDigits: d, maximumFractionDigits: d });
const fmtVol = (v) => (v >= 1000 ? fmt(v, 0) : v >= 10 ? fmt(v, 1) : fmt(v, 2)) + ' m³';
const fmtArea = (v) => (v >= 10000 ? fmt(v / 10000, 2) + ' ha' : fmt(v, 0) + ' m²');

const state = {
  src: null,          // { json(name), buf(name), url(name) }
  project: null,
  layers: {},         // cache por camada
  active: null,
  unit: 'mm',
  C: 1,
  maxMM: 100,
  mm: 0,
  dmax: 0.5,
  alpha: 0.85,
  bg: 'ortho',
  result: null,
  view: { x: 0, y: 0, s: 1 },
};

/* ---------------------------------------------------------------- PNG 16-bit */
async function decodePNG16(buf) {
  const dv = new DataView(buf);
  const sig = [137, 80, 78, 71, 13, 10, 26, 10];
  for (let i = 0; i < 8; i++) if (dv.getUint8(i) !== sig[i]) throw new Error('não é PNG');
  let p = 8, w = 0, h = 0, bd = 0, ct = 0, il = 0;
  const idat = [];
  while (p < buf.byteLength) {
    const len = dv.getUint32(p);
    const type = String.fromCharCode(dv.getUint8(p + 4), dv.getUint8(p + 5), dv.getUint8(p + 6), dv.getUint8(p + 7));
    if (type === 'IHDR') {
      w = dv.getUint32(p + 8); h = dv.getUint32(p + 12);
      bd = dv.getUint8(p + 16); ct = dv.getUint8(p + 17); il = dv.getUint8(p + 20);
    } else if (type === 'IDAT') idat.push(new Uint8Array(buf, p + 8, len));
    else if (type === 'IEND') break;
    p += 12 + len;
  }
  if (bd !== 16 || ct !== 0 || il !== 0) throw new Error(`PNG esperado: cinza 16-bit sem entrelaçamento (veio bd=${bd} ct=${ct})`);
  const stream = new Blob(idat).stream().pipeThrough(new DecompressionStream('deflate'));
  const raw = new Uint8Array(await new Response(stream).arrayBuffer());
  const bpp = 2, stride = w * bpp;
  const out = new Uint8Array(h * stride);
  for (let y = 0; y < h; y++) {
    const f = raw[y * (stride + 1)];
    const si = y * (stride + 1) + 1, di = y * stride, pi = di - stride;
    for (let x = 0; x < stride; x++) {
      const r = raw[si + x];
      const a = x >= bpp ? out[di + x - bpp] : 0;
      const b = y > 0 ? out[pi + x] : 0;
      const c = x >= bpp && y > 0 ? out[pi + x - bpp] : 0;
      let v;
      switch (f) {
        case 0: v = r; break;
        case 1: v = r + a; break;
        case 2: v = r + b; break;
        case 3: v = r + ((a + b) >> 1); break;
        case 4: { const pp = a + b - c, pa = Math.abs(pp - a), pb = Math.abs(pp - b), pc = Math.abs(pp - c);
          v = r + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c); break; }
        default: throw new Error('filtro PNG inválido ' + f);
      }
      out[di + x] = v & 255;
    }
  }
  const res = new Uint16Array(w * h);
  for (let i = 0; i < w * h; i++) res[i] = (out[2 * i] << 8) | out[2 * i + 1];
  return { w, h, data: res };
}

/* ---------------------------------------------------------------- fontes de dados */
function httpSource(base) {
  const u = (n) => base.replace(/\/?$/, '/') + n;
  const get = async (n) => { const r = await fetch(u(n)); if (!r.ok) throw new Error(`${n}: HTTP ${r.status}`); return r; };
  return { json: async (n) => (await get(n)).json(), buf: async (n) => (await get(n)).arrayBuffer(), url: async (n) => u(n) };
}
function fileSource(files) {
  const map = {};
  for (const f of files) map[f.name] = f;
  const need = (n) => { if (!map[n]) throw new Error(`arquivo ${n} não está na pasta`); return map[n]; };
  return {
    json: async (n) => JSON.parse(await need(n).text()),
    buf: async (n) => need(n).arrayBuffer(),
    url: async (n) => URL.createObjectURL(need(n)),
  };
}

/* ---------------------------------------------------------------- carga de camada */
async function loadLayer(key) {
  if (state.layers[key]) return state.layers[key];
  const def = state.project.layers[key];
  const [meta, hm, lb] = await Promise.all([
    state.src.json(def.basins), state.src.buf(def.heightmap), state.src.buf(def.labels),
  ]);
  const H = await decodePNG16(hm), L = await decodePNG16(lb);
  const n = H.w * H.h, enc = meta.height_encoding;
  const z = new Float32Array(n);
  for (let i = 0; i < n; i++) z[i] = H.data[i] === 0 ? NaN : enc.zmin + (H.data[i] - 1) * enc.scale;
  return registerLayer(key, meta, H.w, H.h, z, L.data);
}

function registerLayer(key, meta, W, Hh, z, labData) {
  const n = W * Hh;
  const L = { data: labData };
  const basins = meta.basins;
  const nb = basins.length;
  // agrupa pixels por bacia (CSR)
  const count = new Int32Array(nb + 2);
  for (let i = 0; i < n; i++) count[L.data[i] + 1]++;
  const start = new Int32Array(nb + 2);
  for (let b = 1; b <= nb + 1; b++) start[b] = start[b - 1] + count[b];
  const fill = start.slice();
  const pix = new Int32Array(n);
  for (let i = 0; i < n; i++) pix[fill[L.data[i]]++] = i;

  const byId = new Array(nb + 1);
  for (const b of basins) byId[b.id] = b;
  const topo = basins.slice().sort((a, b) => a.topo - b.topo); // montante -> jusante
  const lyr = { key, meta, W, H: Hh, z, lab: L.data, basins, byId, topo, start, pix, hill: null };
  state.layers[key] = lyr;
  return lyr;
}

/* ---------------------------------------------------------------- simulação (fill & spill) */
function levelFromVolume(curve, v) {
  const V = curve.v, Z = curve.z;
  if (v <= 0) return null;
  if (v >= V[V.length - 1]) return Z[Z.length - 1];
  let lo = 0, hi = V.length - 1;
  while (hi - lo > 1) { const m = (lo + hi) >> 1; if (V[m] <= v) lo = m; else hi = m; }
  const t = (v - V[lo]) / (V[hi] - V[lo] || 1);
  return Z[lo] + t * (Z[hi] - Z[lo]);
}
function areaFromLevel(curve, zl) {
  const Z = curve.z, A = curve.a;
  let lo = 0, hi = Z.length - 1;
  if (zl >= Z[hi]) return A[hi];
  while (hi - lo > 1) { const m = (lo + hi) >> 1; if (Z[m] <= zl) lo = m; else hi = m; }
  const t = (zl - Z[lo]) / (Z[hi] - Z[lo] || 1);
  return A[lo] + t * (A[hi] - A[lo]);
}

function simulate(lyr, mm, C, withLevels = true) {
  const nb = lyr.basins.length;
  const depth = (mm / 1000) * C;
  const inflow = new Float64Array(nb + 1);
  const stored = new Float64Array(nb + 1);
  const level = withLevels ? new Float64Array(nb + 1).fill(NaN) : null;
  let lost = depth * lyr.meta.outside_catchment_m2, totStored = 0, full = 0, wet = 0;
  for (const b of lyr.topo) {
    const vin = inflow[b.id] + depth * b.catchment_m2;
    const s = Math.min(vin, b.capacity_m3);
    stored[b.id] = s; totStored += s;
    const over = vin - s;
    if (over > 1e-9) { full++; if (b.downstream > 0) inflow[b.downstream] += over; else lost += over; }
    if (s > 0) wet++;
    if (withLevels && s > 0) { const zl = levelFromVolume(b.curve, s); if (zl !== null) level[b.id] = zl; }
  }
  return { mm, applied: depth * lyr.meta.valid_area_m2, stored, level, totStored, lost, full, wet };
}

function mmToFill(lyr, C) {
  const cap = lyr.meta.total_capacity_m3;
  if (cap <= 0) return 10;
  let hi = 1;
  while (simulate(lyr, hi, C, false).totStored < 0.995 * cap && hi < 1e7) hi *= 2;
  let lo = 0;
  for (let i = 0; i < 40; i++) { const m = (lo + hi) / 2; if (simulate(lyr, m, C, false).totStored < 0.995 * cap) lo = m; else hi = m; }
  return hi;
}
function niceCeil(v) {
  const e = Math.pow(10, Math.floor(Math.log10(v)));
  for (const k of [1, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10]) if (k * e >= v) return k * e;
  return 10 * e;
}

/* ---------------------------------------------------------------- pintura */
const RAMP = new Uint32Array(256);
function buildRamp() {
  // azul claro -> azul profundo (perceptualmente crescente)
  const stops = [[0, [173, 226, 255]], [0.35, [72, 166, 236]], [0.7, [25, 98, 196]], [1, [10, 38, 122]]];
  const a = Math.round(state.alpha * 255);
  for (let i = 0; i < 256; i++) {
    const t = i / 255;
    let k = 0; while (k < stops.length - 2 && t > stops[k + 1][0]) k++;
    const [t0, c0] = stops[k], [t1, c1] = stops[k + 1];
    const u = (t - t0) / (t1 - t0);
    const r = Math.round(c0[0] + u * (c1[0] - c0[0])), g = Math.round(c0[1] + u * (c1[1] - c0[1])), b = Math.round(c0[2] + u * (c1[2] - c0[2]));
    RAMP[i] = (a << 24) | (b << 16) | (g << 8) | r; // little-endian RGBA
  }
  const lc = $('legendRamp').getContext('2d');
  for (let x = 0; x < 180; x++) {
    const c = RAMP[Math.round((x / 179) * 255)];
    lc.fillStyle = `rgb(${c & 255},${(c >> 8) & 255},${(c >> 16) & 255})`;
    lc.fillRect(x, 0, 1, 10);
  }
  $('legMid').textContent = fmtDepth(state.dmax / 2);
  $('legMax').textContent = '≥ ' + fmtDepth(state.dmax);
}
const fmtDepth = (d) => (d < 1 ? fmt(d * 100, 0) + ' cm' : fmt(d, d < 10 ? 1 : 0) + ' m');

let waterImg = null;
function paint() {
  const lyr = state.layers[state.active];
  const res = state.result;
  const cv = $('water');
  if (cv.width !== lyr.W || cv.height !== lyr.H) { cv.width = lyr.W; cv.height = lyr.H; waterImg = null; }
  const ctx = cv.getContext('2d');
  if (!waterImg) waterImg = ctx.createImageData(lyr.W, lyr.H);
  const d32 = new Uint32Array(waterImg.data.buffer);
  d32.fill(0);
  const k = 255 / state.dmax;
  let wetPx = 0, maxDepth = 0;
  const { z, start, pix } = lyr;
  for (const b of lyr.basins) {
    const zl = res.level[b.id];
    if (!(zl > b.min_z)) continue;
    for (let j = start[b.id], e = start[b.id + 1]; j < e; j++) {
      const p = pix[j], dd = zl - z[p];
      if (dd > 0) {
        d32[p] = RAMP[dd >= state.dmax ? 255 : (dd * k) | 0];
        wetPx++;
        if (dd > maxDepth) maxDepth = dd;
      }
    }
  }
  ctx.putImageData(waterImg, 0, 0);
  res.wetArea = wetPx * lyr.meta.cell_area_m2;
  res.maxDepth = maxDepth;
}

function drawBackground() {
  const lyr = state.layers[state.active];
  const cv = $('bg');
  const ctx = cv.getContext('2d');
  if (state.bg === 'ortho' && state.orthoImg) {
    cv.width = state.orthoImg.naturalWidth || state.orthoImg.width;
    cv.height = state.orthoImg.naturalHeight || state.orthoImg.height;
    ctx.drawImage(state.orthoImg, 0, 0);
  } else if (state.bg === 'hill') {
    if (!lyr.hill) lyr.hill = hillshade(lyr);
    cv.width = lyr.W; cv.height = lyr.H;
    ctx.putImageData(lyr.hill, 0, 0);
  } else {
    cv.width = 1; cv.height = 1; ctx.clearRect(0, 0, 1, 1);
  }
}

function hillshade(lyr) {
  const { W, H, z } = lyr, r = state.project.grid.res;
  const img = new ImageData(W, H), d = img.data;
  const az = (315 * Math.PI) / 180, alt = (45 * Math.PI) / 180;
  const zen = Math.PI / 2 - alt;
  const at = (x, y) => { x = Math.max(0, Math.min(W - 1, x)); y = Math.max(0, Math.min(H - 1, y)); const v = z[y * W + x]; return v; };
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const i = y * W + x, c = z[i];
    if (Number.isNaN(c)) continue;
    const g = (xx, yy) => { const v = at(xx, yy); return Number.isNaN(v) ? c : v; };
    const a = g(x - 1, y - 1), b = g(x, y - 1), cc = g(x + 1, y - 1), dd = g(x - 1, y), f = g(x + 1, y), gg = g(x - 1, y + 1), h = g(x, y + 1), ii = g(x + 1, y + 1);
    const dzdx = ((cc + 2 * f + ii) - (a + 2 * dd + gg)) / (8 * r);
    const dzdy = ((gg + 2 * h + ii) - (a + 2 * b + cc)) / (8 * r);
    const slope = Math.atan(Math.hypot(dzdx, dzdy));
    const aspect = Math.atan2(dzdy, -dzdx);
    let s = Math.cos(zen) * Math.cos(slope) + Math.sin(zen) * Math.sin(slope) * Math.cos(az - aspect);
    const v = Math.max(0, Math.min(255, Math.round(255 * s)));
    d[i * 4] = d[i * 4 + 1] = d[i * 4 + 2] = v; d[i * 4 + 3] = 255;
  }
  return img;
}

/* ---------------------------------------------------------------- UI */
function currentLoadValue() {
  const lyr = state.layers[state.active];
  return state.unit === 'mm' ? state.mm : (state.mm / 1000) * state.C * lyr.meta.valid_area_m2;
}
function sliderMax() {
  const lyr = state.layers[state.active];
  return state.unit === 'mm' ? state.maxMM : (state.maxMM / 1000) * state.C * lyr.meta.valid_area_m2;
}
function setFromLoadValue(v) {
  const lyr = state.layers[state.active];
  state.mm = state.unit === 'mm' ? v : (v / Math.max(1e-12, state.C * lyr.meta.valid_area_m2)) * 1000;
}
function syncSlider() {
  const t = Math.sqrt(Math.min(1, state.mm / state.maxMM)); // escala quadrática: mais resolução em chuvas pequenas
  $('slider').value = Math.round(t * 1000);
  $('maxInput').value = +sliderMax().toPrecision(4);
}

function update() {
  const lyr = state.layers[state.active];
  if (!lyr) return;
  state.result = simulate(lyr, state.mm, state.C);
  paint();
  const r = state.result, cap = lyr.meta.total_capacity_m3;
  const v = currentLoadValue();
  $('loadVal').textContent = state.unit === 'mm' ? fmt(v, v < 10 ? 1 : 0) : fmt(v, 0);
  $('loadUnit').textContent = state.unit === 'mm' ? 'mm' : 'm³';
  $('loadEquiv').textContent = state.unit === 'mm'
    ? `≈ ${fmt(r.applied, 0)} m³ escoando sobre ${fmtArea(lyr.meta.valid_area_m2)}${state.C < 1 ? ` (C = ${state.C})` : ''}`
    : `≈ ${fmt(state.mm, 1)} mm de chuva equivalente${state.C < 1 ? ` (C = ${state.C})` : ''}`;
  if (document.activeElement !== $('loadInput')) $('loadInput').value = +v.toPrecision(5);
  $('sApplied').textContent = fmtVol(r.applied);
  $('sStored').textContent = fmtVol(r.totStored);
  $('sLost').textContent = fmtVol(r.lost);
  $('sArea').textContent = fmtArea(r.wetArea);
  $('sDepth').textContent = r.maxDepth > 0 ? fmtDepth(r.maxDepth) : '—';
  $('sBasins').textContent = `${fmt(r.wet)} / ${fmt(r.full)}  de ${fmt(lyr.basins.length)}`;
  $('capBar').style.width = (cap > 0 ? (100 * r.totStored) / cap : 0) + '%';
  renderTop(lyr, r);
}

function renderTop(lyr, r) {
  const rows = [];
  for (const b of lyr.basins) if (r.stored[b.id] > 0) rows.push(b);
  rows.sort((a, b) => r.stored[b.id] - r.stored[a.id]);
  const tb = $('topBody');
  tb.innerHTML = '';
  for (const b of rows.slice(0, 8)) {
    const zl = r.level[b.id];
    const tr = document.createElement('tr');
    tr.className = 'click';
    const fullTag = r.stored[b.id] >= b.capacity_m3 - 1e-6 ? ' <span class="tag">cheia</span>' : '';
    tr.innerHTML = `<td>#${b.id}${fullTag}</td><td>${fmt(r.stored[b.id], r.stored[b.id] < 10 ? 2 : 0)}</td>` +
      `<td>${fmt(zl - b.min_z, 2)}</td><td>${fmt(areaFromLevel(b.curve, zl), 0)}</td>`;
    tr.onclick = () => zoomToBasin(lyr, b);
    tb.appendChild(tr);
  }
  if (!rows.length) tb.innerHTML = '<tr><td colspan="4" style="color:var(--muted);text-align:left">Sem água acumulada.</td></tr>';
}

async function setLayer(key) {
  if (!state.project.layers[key]) return;
  $('overlay').classList.remove('hidden');
  $('overlayBox').textContent = 'Carregando ' + state.project.layers[key].label + '…';
  try {
    const lyr = await loadLayer(key);
    state.active = key;
    for (const b of document.querySelectorAll('#layerSeg button')) b.classList.toggle('on', b.dataset.layer === key);
    const stage = $('stage');
    stage.style.width = lyr.W + 'px';
    stage.style.height = lyr.H + 'px';
    drawBackground();
    update();
    $('overlay').classList.add('hidden');
  } catch (e) {
    showError(e);
  }
}

/* ---------------------------------------------------------------- navegação (zoom/pan) */
function applyView() {
  const v = state.view;
  $('stage').style.transform = `translate(${v.x}px,${v.y}px) scale(${v.s})`;
}
function fitView() {
  const lyr = state.layers[state.active]; if (!lyr) return;
  const m = $('main').getBoundingClientRect();
  const s = 0.94 * Math.min(m.width / lyr.W, m.height / lyr.H);
  state.view = { s, x: (m.width - lyr.W * s) / 2, y: (m.height - lyr.H * s) / 2 };
  applyView();
}
function zoomAt(f, cx, cy) {
  const v = state.view;
  const ns = Math.max(0.05, Math.min(200, v.s * f));
  v.x = cx - ((cx - v.x) * ns) / v.s;
  v.y = cy - ((cy - v.y) * ns) / v.s;
  v.s = ns;
  applyView();
}
function zoomToBasin(lyr, b) {
  const [r0, c0, r1, c1] = b.bbox_rc;
  const m = $('main').getBoundingClientRect();
  const bw = Math.max(c1 - c0, 20), bh = Math.max(r1 - r0, 20);
  const s = Math.min(60, 0.5 * Math.min(m.width / bw, m.height / bh));
  state.view = { s, x: m.width / 2 - ((c0 + c1) / 2) * s, y: m.height / 2 - ((r0 + r1) / 2) * s };
  applyView();
}

function initNav() {
  const main = $('main');
  let drag = null;
  main.addEventListener('wheel', (e) => {
    e.preventDefault();
    const r = main.getBoundingClientRect();
    zoomAt(Math.exp(-e.deltaY * 0.0015), e.clientX - r.left, e.clientY - r.top);
  }, { passive: false });
  main.addEventListener('pointerdown', (e) => {
    if (e.target.closest('#zoombtns, #legend, #overlay')) return;
    drag = { x: e.clientX, y: e.clientY, vx: state.view.x, vy: state.view.y };
    main.setPointerCapture(e.pointerId); main.classList.add('drag');
  });
  main.addEventListener('pointerup', () => { drag = null; main.classList.remove('drag'); });
  main.addEventListener('pointermove', (e) => {
    if (drag) {
      state.view.x = drag.vx + e.clientX - drag.x;
      state.view.y = drag.vy + e.clientY - drag.y;
      applyView();
    }
    showTip(e);
  });
  main.addEventListener('pointerleave', () => { $('tip').style.display = 'none'; });
  $('zIn').onclick = () => { const r = main.getBoundingClientRect(); zoomAt(1.5, r.width / 2, r.height / 2); };
  $('zOut').onclick = () => { const r = main.getBoundingClientRect(); zoomAt(1 / 1.5, r.width / 2, r.height / 2); };
  $('zFit').onclick = fitView;
  window.addEventListener('resize', fitView);
}

function showTip(e) {
  const lyr = state.layers[state.active], tip = $('tip');
  if (!lyr || !state.result) return;
  const r = $('main').getBoundingClientRect();
  const mx = e.clientX - r.left, my = e.clientY - r.top;
  const col = Math.floor((mx - state.view.x) / state.view.s), row = Math.floor((my - state.view.y) / state.view.s);
  if (col < 0 || row < 0 || col >= lyr.W || row >= lyr.H) { tip.style.display = 'none'; return; }
  const i = row * lyr.W + col, zz = lyr.z[i];
  if (Number.isNaN(zz)) { tip.style.display = 'none'; return; }
  const bid = lyr.lab[i];
  let html = `Cota ${fmt(zz, 2)} m`;
  if (bid) {
    const b = lyr.byId[bid], zl = state.result.level[bid], st = state.result.stored[bid];
    const dd = zl > zz ? zl - zz : 0;
    html += `<br>Bacia #${bid} — lâmina aqui: <b>${dd > 0 ? fmtDepth(dd) : 'seco'}</b>`;
    html += `<br>Volume ${fmtVol(st)} de ${fmtVol(b.capacity_m3)} (${fmt((100 * st) / b.capacity_m3, 0)}%)`;
    html += `<br>Contribuição ${fmtArea(b.catchment_m2)} · extravasa → ${b.downstream ? '#' + b.downstream : 'fora da área'}`;
  }
  tip.innerHTML = html;
  tip.style.display = 'block';
  const tx = Math.min(mx + 14, r.width - tip.offsetWidth - 6), ty = Math.min(my + 14, r.height - tip.offsetHeight - 6);
  tip.style.left = tx + 'px'; tip.style.top = ty + 'px';
}

/* ---------------------------------------------------------------- inicialização */
function showError(e) {
  console.error(e);
  $('overlay').classList.remove('hidden');
  $('overlayBox').innerHTML = `<b>Erro ao carregar</b><br>${String(e.message || e)}` +
    `<br><label class="btn" for="dirInput">Abrir pasta do projeto…</label>`;
}
function showPicker(msg) {
  $('overlay').classList.remove('hidden');
  $('overlayBox').innerHTML = `${msg ? msg + '<br><br>' : ''}Selecione a pasta gerada pelo pré-processamento ` +
    `(com <code>project.json</code>, <code>heightmap_*.png</code>, <code>labels_*.png</code>, <code>basins_*.json</code> e <code>ortho.png</code>).` +
    `<br><label class="btn" for="dirInput">Abrir pasta do projeto…</label>`;
}

async function openProject(src) {
  const P = await src.json('project.json');
  let img = null;
  if (P.ortho) {
    img = new Image();
    img.src = await src.url(P.ortho.file);
    await img.decode();
  }
  state.src = src;
  state.layers = {};
  await finishOpen(P, img);
}

async function finishOpen(P, orthoImg) {
  state.project = P;
  state.mm = 0;
  $('projName').textContent = P.name;
  $('projInfo').textContent = `${P.grid.width}×${P.grid.height} px · ${fmt(P.grid.res, 2)} m/px · ${P.grid.crs}`;
  for (const b of document.querySelectorAll('#layerSeg button')) b.disabled = !P.layers[b.dataset.layer];
  state.orthoImg = orthoImg;
  const bgSel = $('bgSel');
  bgSel.querySelector('option[value=ortho]').disabled = !orthoImg;
  if (!orthoImg && state.bg === 'ortho') state.bg = 'hill';
  if (orthoImg) state.bg = 'ortho';
  bgSel.value = state.bg;

  const first = P.layers.mdt ? 'mdt' : Object.keys(P.layers)[0];
  await setLayer(first);
  // escala do slider: chuva que enche ~todas as bacias (maior entre as camadas)
  const keys = Object.keys(P.layers);
  await Promise.all(keys.map(loadLayer));
  state.maxMM = niceCeil(Math.max(...keys.map((k) => mmToFill(state.layers[k], 1))) * 1.1);
  syncSlider();
  fitView();
  update();
}

function initControls() {
  for (const b of document.querySelectorAll('#layerSeg button')) b.onclick = () => setLayer(b.dataset.layer);
  for (const b of document.querySelectorAll('#unitSeg button')) b.onclick = () => {
    state.unit = b.dataset.unit;
    for (const o of document.querySelectorAll('#unitSeg button')) o.classList.toggle('on', o === b);
    syncSlider(); update();
  };
  $('slider').oninput = (e) => { const t = e.target.value / 1000; state.mm = state.maxMM * t * t; update(); };
  $('loadInput').onchange = (e) => {
    const v = Math.max(0, parseFloat(e.target.value) || 0);
    setFromLoadValue(v);
    if (state.mm > state.maxMM) state.maxMM = niceCeil(state.mm);
    syncSlider(); update();
  };
  $('maxInput').onchange = (e) => {
    const v = parseFloat(e.target.value); if (!(v > 0)) return;
    const lyr = state.layers[state.active];
    state.maxMM = state.unit === 'mm' ? v : (v / (state.C * lyr.meta.valid_area_m2)) * 1000;
    if (state.mm > state.maxMM) state.mm = state.maxMM;
    syncSlider(); update();
  };
  $('cInput').onchange = (e) => {
    state.C = Math.min(1, Math.max(0.01, parseFloat(e.target.value) || 1));
    e.target.value = state.C;
    syncSlider(); update();
  };
  $('bgSel').onchange = (e) => { state.bg = e.target.value; drawBackground(); };
  $('dmaxSel').onchange = (e) => { state.dmax = parseFloat(e.target.value); buildRamp(); update(); };
  $('alphaInput').oninput = (e) => { state.alpha = parseFloat(e.target.value); buildRamp(); update(); };
  $('dirInput').onchange = async (e) => {
    const files = [...e.target.files];
    if (!files.find((f) => f.name === 'project.json')) { showPicker('A pasta escolhida não tem <code>project.json</code>.'); return; }
    try { await openProject(fileSource(files)); } catch (err) { showError(err); }
  };
}

/* ---------------------------------------------------------------- novo projeto a partir de GeoTIFFs */
const newFiles = { dtm: null, dsm: null, ortho: null };

function guessSlot(name) {
  const n = name.toLowerCase();
  if (/(dtm|mdt|terrain|terreno|dem)/.test(n)) return 'dtm';
  if (/(dsm|mds|surface|superf)/.test(n)) return 'dsm';
  if (/(ortho|orto|rgb|mosaic)/.test(n)) return 'ortho';
  return null;
}
function assignFiles(files) {
  for (const f of files) {
    if (!/\.tiff?$/i.test(f.name)) continue;
    const slot = guessSlot(f.name) || ['dtm', 'dsm', 'ortho'].find((k) => !newFiles[k]);
    if (slot) newFiles[slot] = f;
  }
  renderNewFiles();
}
function renderNewFiles() {
  for (const k of ['dtm', 'dsm', 'ortho']) {
    const f = newFiles[k];
    $('nf_' + k).textContent = f ? `${f.name} (${fmt(f.size / 1048576, 1)} MB)` : 'nenhum arquivo';
    $('nf_' + k).classList.toggle('set', !!f);
  }
  $('npGo').disabled = !newFiles.dtm;
  if (newFiles.dtm && !$('npName').value) $('npName').value = newFiles.dtm.name.replace(/\.tiff?$/i, '').replace(/[-_ ]?(dtm|mdt)$/i, '');
}
function openNewProject() {
  $('npMsg').textContent = '';
  $('npMsg').classList.remove('err');
  $('newProj').classList.remove('hidden');
  renderNewFiles();
}
async function runNewProject() {
  const opt = {
    res: parseFloat($('npRes').value),
    minDepth: parseFloat($('npMinDepth').value) || 0.02,
    minVolume: parseFloat($('npMinVol').value) || 0.05,
    step: 0.01,
    maxCurvePoints: 200,
    name: $('npName').value.trim(),
  };
  const msg = $('npMsg');
  msg.classList.remove('err');
  $('npGo').disabled = true;
  const t0 = performance.now();
  try {
    const out = await Hydro.build({ ...newFiles }, opt, (m) => { msg.textContent = m; });
    msg.textContent = 'Preparando visualização…';
    await new Promise((r) => setTimeout(r, 0));
    state.src = null;
    state.layers = {};
    for (const [k, l] of Object.entries(out.layers)) registerLayer(k, l.meta, l.W, l.H, l.z, l.lab);
    await finishOpen(out.project, out.ortho);
    console.log(`projeto processado em ${((performance.now() - t0) / 1000).toFixed(1)} s`);
    $('newProj').classList.add('hidden');
  } catch (e) {
    console.error(e);
    msg.textContent = String(e.message || e);
    msg.classList.add('err');
  } finally {
    $('npGo').disabled = !newFiles.dtm;
  }
}
function initNewProject() {
  for (const k of ['dtm', 'dsm', 'ortho']) {
    $('nfi_' + k).onchange = (e) => { if (e.target.files[0]) { newFiles[k] = e.target.files[0]; renderNewFiles(); } e.target.value = ''; };
    $('nfx_' + k).onclick = () => { newFiles[k] = null; renderNewFiles(); };
  }
  $('npGo').onclick = runNewProject;
  $('npCancel').onclick = () => $('newProj').classList.add('hidden');
  $('btnNew').onclick = openNewProject;
  // arrastar e soltar em qualquer lugar da janela
  window.addEventListener('dragover', (e) => { e.preventDefault(); document.body.classList.add('dropping'); });
  window.addEventListener('dragleave', (e) => { if (!e.relatedTarget) document.body.classList.remove('dropping'); });
  window.addEventListener('drop', (e) => {
    e.preventDefault();
    document.body.classList.remove('dropping');
    const files = [...(e.dataTransfer?.files || [])];
    if (!files.length) return;
    openNewProject();
    assignFiles(files);
  });
}

(async function main() {
  initControls();
  initNav();
  initNewProject();
  buildRamp();
  $('legend').classList.remove('hidden');
  const p = new URLSearchParams(location.search).get('p') || 'data/demo';
  if (location.protocol === 'file:') { $('overlay').classList.add('hidden'); openNewProject(); return; }
  try {
    await openProject(httpSource(p));
  } catch (e) {
    console.warn(e);
    $('overlay').classList.add('hidden');
    openNewProject();
  }
})();
