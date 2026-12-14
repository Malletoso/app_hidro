'use strict';
/* Ferramentas sobre o mapa:
   - Perfil transversal: dois cliques, mostra as cotas de todas as superfícies e a lâmina d'água.
   - Desenhar carreador / canaleta: o terreno é rebaixado ao longo da linha (canal com declive contínuo,
     da ponta mais alta para a mais baixa) e toda a análise é refeita — técnica de "stream burning". */

const tool = { mode: null, pts: [], hover: null, prof: null, profHover: null };
let burns = [];
const SVGNS = 'http://www.w3.org/2000/svg';

/* ---------------------------------------------------------------- coordenadas */
function mapPoint(e) {
  const r = $('main').getBoundingClientRect();
  return [(e.clientX - r.left - state.view.x) / state.view.s, (e.clientY - r.top - state.view.y) / state.view.s];
}
const res = () => state.project.grid.res;
const lenM = (pts) => { let s = 0; for (let k = 1; k < pts.length; k++) s += Math.hypot(pts[k][0] - pts[k - 1][0], pts[k][1] - pts[k - 1][1]); return s * res(); };
function zAt(z, W, H, x, y) {            // bilinear em coordenadas de grade (centro da célula = +0,5)
  const fx = x - 0.5, fy = y - 0.5, c = Math.floor(fx), r = Math.floor(fy), tx = fx - c, ty = fy - r;
  let s = 0, w = 0;
  for (const [dr, dc, ww] of [[0, 0, (1 - tx) * (1 - ty)], [0, 1, tx * (1 - ty)], [1, 0, (1 - tx) * ty], [1, 1, tx * ty]]) {
    const rr = Math.min(H - 1, Math.max(0, r + dr)), cc = Math.min(W - 1, Math.max(0, c + dc)), v = z[rr * W + cc];
    if (v === v && ww > 0) { s += v * ww; w += ww; }
  }
  return w > 0 ? s / w : NaN;
}

/* ---------------------------------------------------------------- desenho no mapa (SVG em unidades da grade) */
function el(tag, attrs, parent) {
  const e = document.createElementNS(SVGNS, tag);
  for (const k in attrs) e.setAttribute(k, attrs[k]);
  parent.appendChild(e); return e;
}
function renderSvg() {
  const svg = $('toolsSvg'), lyr = state.layers[state.active];
  if (!lyr) return;
  svg.setAttribute('viewBox', `0 0 ${lyr.W} ${lyr.H}`);
  svg.innerHTML = '';
  const px = 1 / state.view.s;            // 1 pixel de tela em unidades da grade
  const line = (pts, color, w, dash) => {
    const d = pts.map((p) => p.join(',')).join(' ');
    el('polyline', { points: d, fill: 'none', stroke: 'rgba(20,10,0,.65)', 'stroke-width': (w + 2) * px, 'stroke-linejoin': 'round', 'stroke-linecap': 'round' }, svg);
    el('polyline', { points: d, fill: 'none', stroke: color, 'stroke-width': w * px, 'stroke-linejoin': 'round', 'stroke-linecap': 'round', ...(dash ? { 'stroke-dasharray': `${6 * px},${4 * px}` } : {}) }, svg);
  };
  const dot = (p, color, rr = 4) => el('circle', { cx: p[0], cy: p[1], r: rr * px, fill: color, stroke: '#1a1a1a', 'stroke-width': 1.2 * px }, svg);
  const label = (p, t) => {
    const g = el('text', { x: p[0] + 6 * px, y: p[1] - 6 * px, 'font-size': 13 * px, 'font-weight': 700, fill: '#fff', stroke: '#000', 'stroke-width': 3 * px, 'paint-order': 'stroke' }, svg);
    g.textContent = t;
  };
  burns.forEach((b, k) => { line(b.pts, '#d9822b', 4); label(b.pts[0], String(k + 1)); });
  if (tool.mode === 'burn' && tool.pts.length) {
    line(tool.hover ? [...tool.pts, tool.hover] : tool.pts, '#ffb366', 3, true);
    tool.pts.forEach((p) => dot(p, '#ffb366', 3));
  }
  if (tool.prof) {
    const { a, b } = tool.prof;
    if (b) line([a, b], '#ffe14d', 2.5, true);
    else if (tool.hover) line([a, tool.hover], '#ffe14d', 2, true);
    dot(a, '#ffe14d'); label(a, 'A');
    if (b) { dot(b, '#ffe14d'); label(b, 'B'); }
    if (b && tool.profHover !== null) {
      const t = tool.profHover;
      dot([a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t], '#ff3b30', 4.5);
    }
  }
}

/* ---------------------------------------------------------------- modos */
function setTool(mode) {
  if (tool.mode === mode) mode = null;
  tool.mode = mode; tool.pts = []; tool.hover = null;
  $('toolProfile').classList.toggle('on', mode === 'profile');
  $('toolBurn').classList.toggle('on', mode === 'burn');
  $('burnOpts').classList.toggle('hidden', mode !== 'burn');
  $('main').classList.toggle('tooling', !!mode);
  $('toolHelp').innerHTML = mode === 'profile'
    ? 'Clique no ponto <b>A</b> e depois no <b>B</b> (atravesse o carreador ou a vala). Clique de novo para outro perfil.'
    : mode === 'burn'
      ? 'Clique ao longo do carreador (ou estrada, vala, canaleta). <b>Duplo clique</b> ou <b>Enter</b> conclui; <b>Esc</b> cancela. ' +
        'O sentido do escoamento é deduzido pelas cotas das pontas.'
      : '';
  renderSvg();
}
function toolClick(e) {
  if (!tool.mode || !state.layers[state.active]) return false;
  const p = mapPoint(e);
  if (tool.mode === 'burn') {
    const last = tool.pts[tool.pts.length - 1];
    if (!last || Math.hypot(p[0] - last[0], p[1] - last[1]) > 0.5) tool.pts.push(p);
    renderSvg();
  } else if (tool.mode === 'profile') {
    if (!tool.prof || tool.prof.b) tool.prof = { a: p, b: null };
    else { tool.prof.b = p; drawProfile(); }
    renderSvg();
  }
  return true;
}
function finishBurn() {
  if (tool.mode !== 'burn') return;
  const pts = tool.pts.filter((p, k, arr) => k === 0 || Math.hypot(p[0] - arr[k - 1][0], p[1] - arr[k - 1][1]) > 0.5);
  tool.pts = []; tool.hover = null;
  if (pts.length < 2) { renderSvg(); return; }
  const depth = Math.max(0.01, (parseFloat($('burnDepth').value) || 15) / 100);
  const width = Math.max(0.1, parseFloat($('burnWidth').value) || 0.5);
  burns.push({ pts, depth, width });
  saveBurns(); renderBurnList(); renderSvg();
  rebuildAll();
}

/* ---------------------------------------------------------------- rebaixamento do terreno */
function applyBurns(z0, W, H, rres, lines) {
  const z = Float32Array.from(z0);
  for (const L of lines) {
    // amostras a cada 1/4 de célula ao longo da linha
    const S = [];
    for (let k = 1; k < L.pts.length; k++) {
      const [x0, y0] = L.pts[k - 1], [x1, y1] = L.pts[k], n = Math.max(1, Math.ceil(Math.hypot(x1 - x0, y1 - y0) * 4));
      for (let j = k === 1 ? 0 : 1; j <= n; j++) S.push([x0 + ((x1 - x0) * j) / n, y0 + ((y1 - y0) * j) / n]);
    }
    let zs = S.map(([x, y]) => zAt(z0, W, H, x, y));
    // sentido: da ponta mais alta para a mais baixa (média dos primeiros/últimos metros)
    const m = Math.max(1, Math.round(4 / rres)), avg = (arr) => { const v = arr.filter((q) => q === q); return v.length ? v.reduce((s, q) => s + q, 0) / v.length : NaN; };
    if (avg(zs.slice(0, m)) < avg(zs.slice(-m))) { S.reverse(); zs = zs.reverse(); }
    // fundo do canal: terreno − profundidade, sempre descendo (sem contra-declive)
    const target = new Float64Array(S.length);
    let run = Infinity;
    for (let k = 0; k < S.length; k++) {
      const t = zs[k] === zs[k] ? zs[k] - L.depth : run;
      run = Math.min(t, run - 1e-4);
      target[k] = run;
    }
    const hw = Math.max(L.width / 2 / rres, 0.75), R = Math.ceil(hw);
    for (let k = 0; k < S.length; k++) {
      const [x, y] = S[k], c0 = Math.floor(x), r0 = Math.floor(y);
      for (let dr = -R; dr <= R; dr++) for (let dc = -R; dc <= R; dc++) {
        const r = r0 + dr, c = c0 + dc;
        if (r < 0 || c < 0 || r >= H || c >= W) continue;
        if (Math.hypot(c + 0.5 - x, r + 0.5 - y) > hw) continue;
        const i = r * W + c;
        if (z[i] === z[i] && target[k] < z[i]) z[i] = target[k];
      }
    }
  }
  return z;
}
async function rebuildAll() {
  if (!state.project) return;
  const ov = $('overlay'), box = $('overlayBox');
  ov.classList.remove('hidden');
  box.textContent = burns.length ? `Recalculando com ${burns.length} carreador(es)…` : 'Recalculando o terreno original…';
  await new Promise((r) => setTimeout(r, 30));
  const P = state.project.params || {}, rres = res();
  try {
    for (const [key, lyr] of Object.entries(state.layers)) {
      const z0 = lyr.z0 || lyr.z;
      const z = burns.length ? applyBurns(z0, lyr.W, lyr.H, rres, burns) : z0;
      const r = Hydro.analyseGrid(z, lyr.W, lyr.H, rres, { minDepth: P.min_depth, minVolume: P.min_volume });
      const nl = registerLayer(key, r.meta, lyr.W, lyr.H, z, r.lab, r.flow, r.thr, r.dest);
      nl.z0 = z0;
    }
    state.sel = 0; drawCatch(); renderSelInfo();
    if (typeof drops !== 'undefined') drops.lyr = null;
    drawBackground();
    if (typeof drawForce === 'function') drawForce();
    update();
    ov.classList.add('hidden');
  } catch (e) { showError(e); }
}
const burnKey = () => `burns:${state.project.name}:${state.project.grid.width}x${state.project.grid.height}`;
function saveBurns() { try { localStorage.setItem(burnKey(), JSON.stringify(burns)); } catch (e) { console.warn(e); } }
function renderBurnList() {
  const box = $('burnList');
  if (!burns.length) { box.innerHTML = ''; return; }
  box.innerHTML = burns.map((b, k) => `<div class="bl"><span><b>${k + 1}.</b> ${fmt(lenM(b.pts), 1)} m · canal de ${fmt(b.depth * 100)} cm × ${fmt(b.width, 1)} m</span>` +
    `<button class="x" data-k="${k}" title="Remover">×</button></div>`).join('') +
    '<button class="btn ghost small" id="burnClear" style="margin-top:6px">Remover todos</button>' +
    '<div class="note">Os carreadores ficam salvos neste navegador para este projeto.</div>';
  for (const b of box.querySelectorAll('button[data-k]')) b.onclick = () => { burns.splice(+b.dataset.k, 1); saveBurns(); renderBurnList(); renderSvg(); rebuildAll(); };
  $('burnClear').onclick = () => { burns = []; saveBurns(); renderBurnList(); renderSvg(); rebuildAll(); };
}

/* ---------------------------------------------------------------- perfil transversal */
const PROF_COLORS = { mdt: '#8a5a14', mds: '#2e8b57', cmp: '#6a3fb5' };
function profileData() {
  const { a, b } = tool.prof, L = Math.hypot(b[0] - a[0], b[1] - a[1]), N = Math.max(40, Math.min(900, Math.round(L * 6)));
  const d = [], series = {};
  for (let k = 0; k <= N; k++) d.push((L * res() * k) / N);
  for (const [key, lyr] of Object.entries(state.layers)) {
    const pts = []; for (let k = 0; k <= N; k++) { const t = k / N; pts.push(zAt(lyr.z, lyr.W, lyr.H, a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t)); }
    series[key] = pts;
    if (lyr.z0 && lyr.z0 !== lyr.z && key === state.active) {
      const o = []; for (let k = 0; k <= N; k++) { const t = k / N; o.push(zAt(lyr.z0, lyr.W, lyr.H, a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t)); }
      series._orig = o;
    }
  }
  // lâmina d'água da superfície ativa
  const lyr = state.layers[state.active], water = [];
  for (let k = 0; k <= N; k++) {
    const t = k / N, x = a[0] + (b[0] - a[0]) * t, y = a[1] + (b[1] - a[1]) * t;
    const c = Math.floor(x), r = Math.floor(y);
    let lv = NaN;
    if (r >= 0 && c >= 0 && r < lyr.H && c < lyr.W && state.result) {
      const i = r * lyr.W + c, id = lyr.lab[i], zl = id ? state.result.level[id] : NaN;
      if (zl > lyr.z[i] && lyr.thr[i] <= zl) lv = zl;
    }
    water.push(lv);
  }
  return { d, series, water, N };
}
function drawProfile() {
  if (!tool.prof || !tool.prof.b) return;
  const P = profileData(), cv = $('profCv'), ctx = cv.getContext('2d'), Wc = cv.width, Hc = cv.height;
  $('profilePanel').classList.remove('hidden');
  ctx.clearRect(0, 0, Wc, Hc);
  const all = [];
  for (const s of Object.values(P.series)) for (const v of s) if (v === v) all.push(v);
  for (const v of P.water) if (v === v) all.push(v);
  if (!all.length) { $('profInfo').textContent = 'fora da área'; return; }
  let lo = Math.min(...all), hi = Math.max(...all);
  const pad = Math.max(0.05, (hi - lo) * 0.08); lo -= pad; hi += pad;
  const m = { l: 52, r: 10, t: 10, b: 26 }, L = P.d[P.d.length - 1];
  const X = (d) => m.l + ((Wc - m.l - m.r) * d) / L, Y = (z) => m.t + ((Hc - m.t - m.b) * (hi - z)) / (hi - lo);
  // grade
  ctx.font = '11px system-ui'; ctx.fillStyle = '#667085'; ctx.strokeStyle = '#eceef1'; ctx.lineWidth = 1;
  const step = niceStep((hi - lo) / 5), dstep = niceStep(L / 8);
  for (let z = Math.ceil(lo / step) * step; z <= hi; z += step) { ctx.beginPath(); ctx.moveTo(m.l, Y(z)); ctx.lineTo(Wc - m.r, Y(z)); ctx.stroke(); ctx.fillText(fmt(z, step < 1 ? 2 : 1), 2, Y(z) + 4); }
  for (let d = 0; d <= L + 1e-9; d += dstep) { ctx.beginPath(); ctx.moveTo(X(d), m.t); ctx.lineTo(X(d), Hc - m.b); ctx.stroke(); ctx.fillText(fmt(d, dstep < 1 ? 1 : 0) + ' m', X(d) - 10, Hc - 8); }
  // água
  const act = P.series[state.active];
  ctx.fillStyle = 'rgba(40,130,230,.55)';
  for (let k = 0; k < P.N; k++) {
    const w0 = P.water[k], w1 = P.water[k + 1];
    if (!(w0 === w0) && !(w1 === w1)) continue;
    const a0 = w0 === w0 ? w0 : act[k], a1 = w1 === w1 ? w1 : act[k + 1];
    ctx.beginPath(); ctx.moveTo(X(P.d[k]), Y(a0)); ctx.lineTo(X(P.d[k + 1]), Y(a1)); ctx.lineTo(X(P.d[k + 1]), Y(act[k + 1])); ctx.lineTo(X(P.d[k]), Y(act[k])); ctx.closePath(); ctx.fill();
  }
  const plot = (s, color, w, dash) => {
    ctx.strokeStyle = color; ctx.lineWidth = w; ctx.setLineDash(dash || []); ctx.beginPath();
    let pen = false;
    s.forEach((v, k) => { if (v !== v) { pen = false; return; } if (pen) ctx.lineTo(X(P.d[k]), Y(v)); else { ctx.moveTo(X(P.d[k]), Y(v)); pen = true; } });
    ctx.stroke(); ctx.setLineDash([]);
  };
  if (P.series._orig) plot(P.series._orig, '#98a2b3', 1.5, [5, 4]);
  for (const [k, s] of Object.entries(P.series)) if (k !== '_orig' && k !== state.active) plot(s, PROF_COLORS[k] || '#555', 1.3);
  plot(act, PROF_COLORS[state.active] || '#333', 2.2);
  // rebaixo máximo em relação à reta entre as pontas (profundidade de sulco/vala atravessada)
  const zA = act.find((v) => v === v), zB = [...act].reverse().find((v) => v === v);
  let dep = 0, kd = -1;
  act.forEach((v, k) => { if (v !== v) return; const ref = zA + ((zB - zA) * k) / P.N, dd = ref - v; if (dd > dep) { dep = dd; kd = k; } });
  if (kd >= 0 && dep > 0.01) {
    ctx.strokeStyle = '#d92d20'; ctx.setLineDash([3, 3]); ctx.beginPath(); ctx.moveTo(X(P.d[kd]), Y(act[kd])); ctx.lineTo(X(P.d[kd]), Y(zA + ((zB - zA) * kd) / P.N)); ctx.stroke(); ctx.setLineDash([]);
  }
  ctx.strokeStyle = '#d0d5dd'; ctx.lineWidth = 1; ctx.strokeRect(m.l, m.t, Wc - m.l - m.r, Hc - m.t - m.b);
  // cursor
  if (tool.profHover !== null) { const x = X(tool.profHover * L); ctx.strokeStyle = '#ff3b30'; ctx.beginPath(); ctx.moveTo(x, m.t); ctx.lineTo(x, Hc - m.b); ctx.stroke(); }
  const leg = Object.keys(P.series).filter((k) => k !== '_orig').map((k) => `<span style="color:${PROF_COLORS[k]}">■</span> ${state.project.layers[k]?.label || k}`).join(' &nbsp; ');
  $('profInfo').innerHTML = `${fmt(L, 1)} m · desnível ${fmt(Math.abs(zB - zA), 2)} m · grade ${fmt(res(), 2)} m · ` +
    (dep > 0.01 ? `<b style="color:#d92d20">rebaixo máx. ${fmt(dep * 100)} cm</b> a ${fmt(P.d[kd], 1)} m de A` : 'sem rebaixo') +
    `<br>${leg}${P.series._orig ? ' &nbsp; <span style="color:#98a2b3">- - terreno sem carreadores</span>' : ''} &nbsp; <span style="color:#2882e6">■</span> lâmina d'água`;
  tool.lastProf = { P, L, X, m, Wc };
}
function niceStep(v) { const e = Math.pow(10, Math.floor(Math.log10(v))); for (const k of [1, 2, 2.5, 5, 10]) if (k * e >= v) return k * e; return 10 * e; }
function profHoverAt(e) {
  const lp = tool.lastProf; if (!lp) return;
  const r = $('profCv').getBoundingClientRect(), x = ((e.clientX - r.left) / r.width) * lp.Wc;
  const t = Math.max(0, Math.min(1, (x - lp.m.l) / (lp.Wc - lp.m.l - lp.m.r)));
  tool.profHover = t; drawProfile(); renderSvg();
  const k = Math.round(t * lp.P.N), parts = [`d = ${fmt(lp.P.d[k], 2)} m`];
  for (const [key, s] of Object.entries(lp.P.series)) if (key !== '_orig' && s[k] === s[k]) parts.push(`${key.toUpperCase()} ${fmt(s[k], 2)} m`);
  if (lp.P.series._orig && lp.P.series._orig[k] === lp.P.series._orig[k]) parts.push(`sem carreador ${fmt(lp.P.series._orig[k], 2)} m`);
  const w = lp.P.water[k]; if (w === w) parts.push(`lâmina ${fmtDepth(w - lp.P.series[state.active][k])}`);
  $('profRead').textContent = parts.join(' · ');
}

/* ---------------------------------------------------------------- ganchos */
async function toolsOnOpen() {
  tool.prof = null; tool.pts = []; $('profilePanel').classList.add('hidden');
  try { burns = JSON.parse(localStorage.getItem(burnKey()) || '[]'); } catch { burns = []; }
  renderBurnList();
  if (burns.length) await rebuildAll(); else renderSvg();
}
(function initTools() {
  // embrulha funções do app para manter o desenho sincronizado
  const _applyView = applyView;
  applyView = function () { _applyView(); renderSvg(); };
  const _update = update;
  update = function () { _update(); if (tool.prof && tool.prof.b) drawProfile(); };
  $('toolProfile').onclick = () => setTool('profile');
  $('toolBurn').onclick = () => setTool('burn');
  $('burnFinish').onclick = finishBurn;
  $('burnCancel').onclick = () => { tool.pts = []; tool.hover = null; renderSvg(); };
  $('profClose').onclick = () => { tool.prof = null; tool.profHover = null; $('profilePanel').classList.add('hidden'); renderSvg(); };
  $('profCv').addEventListener('mousemove', profHoverAt);
  $('profCv').addEventListener('mouseleave', () => { tool.profHover = null; drawProfile(); renderSvg(); $('profRead').innerHTML = '&nbsp;'; });
  const main = $('main');
  main.addEventListener('dblclick', (e) => { if (tool.mode === 'burn') { e.preventDefault(); finishBurn(); } });
  main.addEventListener('pointermove', (e) => {
    if ((tool.mode === 'burn' && tool.pts.length) || (tool.mode === 'profile' && tool.prof && !tool.prof.b)) { tool.hover = mapPoint(e); renderSvg(); }
  });
  for (const id of ['profilePanel']) $(id).addEventListener('pointerdown', (e) => e.stopPropagation());
  window.addEventListener('keydown', (e) => {
    if (e.target.matches('input, select, textarea')) return;
    if (e.key === 'Escape') { if (tool.pts.length) { tool.pts = []; tool.hover = null; renderSvg(); } else setTool(null); }
    if (e.key === 'Enter' && tool.mode === 'burn') finishBurn();
  });
})();
