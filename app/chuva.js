'use strict';
/* Chuva no tempo: perdas por infiltração (Horton), reprodução da chuva com relógio,
   gotas animadas escorrendo pelo terreno e mapa de força da água (risco de erosão). */

/* ====================================================================== infiltração (Horton) */
// valores típicos de capacidade de infiltração final (solo saturado), mm/h — ordens de grandeza
const SOILS = {
  arenoso: { label: 'Arenoso', fc: 25 },
  arenoArg: { label: 'Areno-argiloso ou siltoso', fc: 12 },
  argiloso: { label: 'Argiloso', fc: 5 },
  argila: { label: 'Argila plástica / rocha alterada', fc: 1.5 },
};
const COMPACT = {
  natural: { label: 'Natural, sem compactação', m: 1 },
  leve: { label: 'Leve (pisoteio, trilhas)', m: 0.6 },
  compactado: { label: 'Compactado (aterro, estrada de terra)', m: 0.25 },
  pavimentado: { label: 'Pavimentado / telhado', m: 0 },
};
const VEG = {
  exposto: { label: 'Sem vegetação (solo exposto)', m: 1, ia: 0 },
  grama: { label: 'Gramínea / pastagem', m: 1.4, ia: 1 },
  arbustiva: { label: 'Arbustiva / cultivo', m: 1.7, ia: 2 },
  mata: { label: 'Mata / arbórea', m: 2.2, ia: 4 },
};
const loss = Object.assign({ mode: 'C', soil: 'arenoArg', compact: 'natural', veg: 'exposto', fc: 12, k: 2 },
  JSON.parse(localStorage.getItem('loss') || '{}'));
const rain = Object.assign({ i: 35, D: 60, speed: 60 }, JSON.parse(localStorage.getItem('rain') || '{}'));
const saveLoss = () => { localStorage.setItem('loss', JSON.stringify(loss)); localStorage.setItem('rain', JSON.stringify({ i: rain.i, D: rain.D, speed: rain.speed })); };

const hortonFc = () => SOILS[loss.soil].fc * COMPACT[loss.compact].m * VEG[loss.veg].m;
const interception = () => (COMPACT[loss.compact].m === 0 ? 0.5 : VEG[loss.veg].ia);

/* lâmina escoada (mm) depois de chover P mm com intensidade constante i (mm/h) */
function hortonRunoff(P, i, fc, k, Ia) {
  if (P <= Ia || i <= 0) return 0;
  const f0 = 3 * fc;
  if (i <= fc) return 0;
  const t = P / i, t0 = Ia / i;                                   // horas
  const tp = i >= f0 ? 0 : Math.log((f0 - fc) / (i - fc)) / k;    // empoçamento: f(tp) = i
  const a = Math.max(t0, tp);
  if (t <= a) return 0;
  return Math.max(0, (i - fc) * (t - a) - ((f0 - fc) / k) * (Math.exp(-k * a) - Math.exp(-k * t)));
}
function lossRunoff(P) {
  if (loss.mode !== 'horton') return P * state.C;
  return hortonRunoff(P, rain.i, loss.fc, loss.k, interception());
}
function lossNote() {
  if (loss.mode !== 'horton') return state.C < 1 ? ` (C = ${state.C})` : '';
  return ` (infiltração: ${SOILS[loss.soil].label.toLowerCase()}, chuva de ${fmt(rain.i)} mm/h)`;
}
function renderLoss() {
  for (const b of document.querySelectorAll('#lossSeg button')) b.classList.toggle('on', b.dataset.loss === loss.mode);
  $('cRow').classList.toggle('hidden', loss.mode !== 'C');
  $('hortonBox').classList.toggle('hidden', loss.mode !== 'horton');
  $('soilSel').value = loss.soil; $('compSel').value = loss.compact; $('vegSel').value = loss.veg;
  $('fcInput').value = +loss.fc.toFixed(2);
  const fc = loss.fc, Ia = interception();
  const P = (rain.i * rain.D) / 60, R = hortonRunoff(P, rain.i, fc, loss.k, Ia);
  $('hortonInfo').innerHTML = fc > 0
    ? `Infiltra até <b>${fmt(3 * fc, 1)} mm/h</b> com o solo seco, caindo para <b>${fmt(fc, 1)} mm/h</b> saturado` +
      `${Ia ? `; a vegetação retém ${fmt(Ia, 1)} mm` : ''}.<br>Chuva de ${fmt(rain.i)} mm/h por ${fmt(rain.D)} min (${fmt(P, 1)} mm): ` +
      `escoam <b>${fmt(R, 1)} mm</b> (${fmt(P > 0 ? (100 * R) / P : 0)}%).` +
      (rain.i <= fc ? ' <span style="color:#b54708">Com essa intensidade o solo absorve tudo.</span>' : '')
    : `Superfície impermeável: escoa quase tudo (retém ${fmt(Ia, 1)} mm).`;
}
function lossChanged(resetFc) {
  if (resetFc) loss.fc = hortonFc();
  saveLoss(); renderLoss();
  if (state.layers[state.active]) {
    const need = Math.max(...Object.keys(state.layers).map((k) => mmToFill(state.layers[k])));
    if (need > state.maxMM && need < 1e5) state.maxMM = niceCeil(need * 1.1);
    syncSlider(); update();
  }
}

/* ====================================================================== chuva no tempo */
const play = { on: false, t: 0, last: 0 };       // t em minutos
function rainSetEvent(i, D) {
  rain.i = Math.round(i * 10) / 10; rain.D = Math.round(D);
  $('rainI').value = rain.i; $('rainD').value = rain.D;
  saveLoss(); renderLoss();
}
function renderClock() {
  const P = state.mm, R = runoffMM(P);
  const tShow = play.on || play.t > 0 ? play.t : (P / rain.i) * 60;
  const done = tShow >= rain.D - 1e-6;
  $('rainClock').innerHTML = `⏱ <b>${fmt(Math.min(tShow, rain.D), 0)} min</b> de ${fmt(rain.D)} · choveu ${fmt(P, 1)} mm · ` +
    `escoou ${fmt(R, 1)} mm · infiltrou/retido ${fmt(Math.max(0, P - R), 1)} mm${done && !play.on && play.t > 0 ? ' · <b>fim da chuva</b>' : ''}`;
  $('rainPlay').textContent = play.on ? '❚❚ Pausar' : play.t > 0 && play.t < rain.D ? '▶ Continuar' : '▶ Iniciar chuva';
}
function rainStep(now) {
  if (!play.on) return;
  const dt = Math.min(1, (now - play.last) / 1000);              // s reais
  play.last = now;
  play.t = Math.min(rain.D, play.t + (dt * rain.speed) / 60);    // min simulados
  state.mm = (rain.i * play.t) / 60;
  state.event = `${fmt(rain.i)} mm/h, ${fmt(play.t, 0)} de ${fmt(rain.D)} min`;
  if (state.mm > state.maxMM) state.maxMM = niceCeil(state.mm * 1.2);
  syncSlider(); update();
  if (play.t >= rain.D) { play.on = false; renderClock(); return; }
  requestAnimationFrame(rainStep);
}
function togglePlay() {
  if (play.on) { play.on = false; renderClock(); return; }
  if (play.t >= rain.D - 1e-6) play.t = 0;
  const P = (rain.i * rain.D) / 60;
  if (P > state.maxMM) { state.maxMM = niceCeil(P * 1.1); syncSlider(); }
  play.on = true; play.last = performance.now();
  if (!$('dropsChk').checked) { $('dropsChk').checked = true; drops.on = true; $('dropsLeg').classList.remove('hidden'); }
  requestAnimationFrame(rainStep);
  renderClock();
}
function resetPlay() { play.on = false; play.t = 0; state.mm = 0; state.event = ''; syncSlider(); update(); }

/* ====================================================================== gotas escorrendo */
const drops = { on: false, n: 0, x: null, y: null, age: null, lyr: null, last: 0 };
/* próximo passo de cada célula: fora das poças segue a rede (superfície preenchida);
   dentro, a maior declividade do terreno real (até a água ou o fundo) */
function particleField(lyr) {
  if (lyr.part) return lyr.part;
  const { W, H, z, lab } = lyr, n = W * H, rec = lyr.flow.rec, acc = lyr.flow.acc, A = lyr.meta.cell_area_m2, res = Math.sqrt(A);
  const next = new Int32Array(n).fill(-1), speed = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    if (z[i] !== z[i]) continue;
    const r = (i / W) | 0, c = i - r * W;
    let best = 0, bj = -1;
    for (let dr = -1; dr <= 1; dr++) for (let dc = -1; dc <= 1; dc++) {
      if (!dr && !dc) continue;
      const rr = r + dr, cc = c + dc;
      if (rr < 0 || cc < 0 || rr >= H || cc >= W) continue;
      const j = rr * W + cc;
      if (z[j] !== z[j]) continue;
      const s = (z[i] - z[j]) / ((dr && dc ? Math.SQRT2 : 1) * res);
      if (s > best) { best = s; bj = j; }
    }
    next[i] = lab[i] ? bj : rec[i];
    // velocidade visual (células/s): cresce com a declividade e com a água acumulada (≈ Manning)
    speed[i] = Math.min(14, 1.2 + 9 * Math.sqrt(best) * Math.pow(acc[i] / A, 0.22));
  }
  lyr.part = { next, speed };
  return lyr.part;
}
function dropsReset(lyr) {
  const N = Math.min(9000, Math.max(800, Math.round((lyr.W * lyr.H) / 40)));
  drops.n = N; drops.lyr = lyr;
  drops.x = new Float32Array(N); drops.y = new Float32Array(N); drops.age = new Float32Array(N); drops.v = new Float32Array(N);
  for (let k = 0; k < N; k++) spawn(k, lyr, true);
}
function spawn(k, lyr, initial) {
  for (let tries = 0; tries < 20; tries++) {
    const x = Math.random() * lyr.W, y = Math.random() * lyr.H, i = (y | 0) * lyr.W + (x | 0);
    if (lyr.z[i] === lyr.z[i]) { drops.x[k] = x; drops.y[k] = y; drops.age[k] = initial ? -Math.random() * 6 : 0; return; }
  }
  drops.age[k] = -1e9;
}
function wetAt(lyr, i) {
  const id = lyr.lab[i]; if (!id || !state.result) return false;
  const zl = state.result.level[id];
  return zl > lyr.z[i] && lyr.thr[i] <= zl;
}
function dropsFrame(now) {
  requestAnimationFrame(dropsFrame);
  const cv = $('drops'), lyr = state.layers[state.active];
  if (!drops.on || !lyr) { if (cv.width !== 1) { cv.width = 1; cv.height = 1; } drops.last = now; return; }
  if (drops.lyr !== lyr) dropsReset(lyr);
  const dt = Math.min(0.1, (now - drops.last) / 1000 || 0.016); drops.last = now;
  const { next, speed } = particleField(lyr), W = lyr.W;
  const raining = play.on || state.mm > 0;
  for (let k = 0; k < drops.n; k++) {
    if (drops.age[k] < 0) { drops.age[k] += dt; if (drops.age[k] >= 0 && !raining) drops.age[k] = -Math.random() * 2; continue; }
    drops.age[k] += dt;
    const i = (drops.y[k] | 0) * W + (drops.x[k] | 0);
    const j = next[i];
    if (j < 0 || drops.age[k] > 25 || wetAt(lyr, i)) { spawn(k, lyr, false); drops.age[k] = -Math.random() * 1.5; continue; }
    const tx = (j % W) + 0.5, ty = ((j / W) | 0) + 0.5, dx = tx - drops.x[k], dy = ty - drops.y[k];
    const d = Math.hypot(dx, dy), v = speed[i], step = v * dt;
    drops.v[k] = v;
    if (step >= d) { drops.x[k] = tx; drops.y[k] = ty; } else { drops.x[k] += (dx / d) * step; drops.y[k] += (dy / d) * step; }
  }
  const kk = flowK(lyr);
  if (cv.width !== lyr.W * kk || cv.height !== lyr.H * kk) { cv.width = lyr.W * kk; cv.height = lyr.H * kk; }
  const ctx = cv.getContext('2d');
  ctx.clearRect(0, 0, cv.width, cv.height);
  // tamanho fixo na tela (~2,5 px), independente do zoom
  const sz = Math.max(1.5, Math.min(kk * 1.6, (2.6 * kk) / Math.max(0.2, state.view.s)));
  const cols = ['rgba(90,185,255,0.95)', 'rgba(170,225,255,0.97)', 'rgba(255,255,255,1)'];
  for (let b = 0; b < 3; b++) {
    const path = new Path2D();
    for (let k = 0; k < drops.n; k++) {
      if (drops.age[k] < 0) continue;
      const v = drops.v[k], bk = v < 3 ? 0 : v < 7 ? 1 : 2;
      if (bk !== b) continue;
      path.rect(drops.x[k] * kk - sz / 2, drops.y[k] * kk - sz / 2, sz, sz);
    }
    ctx.lineWidth = sz * 0.35; ctx.strokeStyle = 'rgba(5,30,60,0.55)'; ctx.stroke(path);
    ctx.fillStyle = cols[b]; ctx.fill(path);
  }
}

/* ====================================================================== força da água (SPI) */
function forceField(lyr) {
  if (lyr.force) return lyr.force;
  const { W, H, z } = lyr, n = W * H, A = lyr.meta.cell_area_m2, res = Math.sqrt(A), acc = lyr.flow.accMFD || lyr.flow.acc;
  const spi = new Float32Array(n);
  const at = (r, c, d) => { if (r < 0 || c < 0 || r >= H || c >= W) return d; const v = z[r * W + c]; return v === v ? v : d; };
  const vals = [];
  for (let r = 0; r < H; r++) for (let c = 0; c < W; c++) {
    const i = r * W + c, zc = z[i];
    if (zc !== zc || acc[i] < 8 * A) continue;
    const dzdx = ((at(r - 1, c + 1, zc) + 2 * at(r, c + 1, zc) + at(r + 1, c + 1, zc)) - (at(r - 1, c - 1, zc) + 2 * at(r, c - 1, zc) + at(r + 1, c - 1, zc))) / (8 * res);
    const dzdy = ((at(r + 1, c - 1, zc) + 2 * at(r + 1, c, zc) + at(r + 1, c + 1, zc)) - (at(r - 1, c - 1, zc) + 2 * at(r - 1, c, zc) + at(r - 1, c + 1, zc))) / (8 * res);
    const s = Math.hypot(dzdx, dzdy);
    spi[i] = (acc[i] / res) * s;               // área específica × tan(declividade)
    if (spi[i] > 0) vals.push(spi[i]);
  }
  vals.sort((a, b) => a - b);
  const q = (p) => vals[Math.min(vals.length - 1, Math.floor(p * vals.length))] || 1;
  const lo = Math.log(q(0.6)), hi = Math.log(q(0.995));
  const img = new ImageData(W, H), d32 = new Uint32Array(img.data.buffer);
  for (let i = 0; i < n; i++) {
    if (!(spi[i] > 0)) continue;
    const t = (Math.log(spi[i]) - lo) / (hi - lo || 1);
    if (t <= 0) continue;
    const u = Math.min(1, t);
    // amarelo -> laranja -> vermelho
    const r = u < 0.5 ? 255 : Math.round(255 - (u - 0.5) * 2 * 40), g = u < 0.5 ? Math.round(225 - u * 2 * 87) : Math.round(138 - (u - 0.5) * 2 * 113), b = u < 0.5 ? Math.round(77 - u * 2 * 46) : Math.round(31 - (u - 0.5) * 2 * 3);
    d32[i] = (Math.round(110 + 140 * u) << 24) | (b << 16) | (g << 8) | r;
  }
  const levels = [q(0.6), q(0.85), q(0.97)];
  lyr.force = { spi, img, levels };
  return lyr.force;
}
function drawForce() {
  const cv = $('forceCv'), lyr = state.layers[state.active];
  const on = $('forceChk').checked && lyr;
  $('forceLeg').classList.toggle('hidden', !on);
  if (!on) { cv.width = 1; cv.height = 1; return; }
  const f = forceField(lyr);
  cv.width = lyr.W; cv.height = lyr.H;
  cv.getContext('2d').putImageData(f.img, 0, 0);
}
/* linhas extras no balão do mouse: força da água e vazão estimada no ponto */
function tipExtra(i, lyr) {
  const acc = lyr.flow.acc[i];
  let q;   // mm/h que escoa no fim da chuva
  if (loss.mode === 'horton') q = Math.max(0, rain.i - loss.fc);
  else q = rain.i * state.C;
  const Q = (q / 3.6e6) * acc * 1000;     // L/s (regime permanente, sem amortecimento)
  let html = `<br>Vazão estimada aqui (${fmt(rain.i)} mm/h): <b>${Q >= 10 ? fmt(Q, 0) : fmt(Q, 1)} L/s</b>`;
  if ($('forceChk').checked) {
    const f = forceField(lyr), s = f.spi[i], L = f.levels;
    const cls = !(s > L[0]) ? 'baixa' : s < L[1] ? 'moderada' : s < L[2] ? 'alta' : 'muito alta';
    html += ` · força da água: <b>${cls}</b>`;
  }
  return html;
}

/* ====================================================================== ganchos e UI */
function chuvaAfterUpdate() { renderClock(); }
(function initChuva() {
  const fill = (id, obj) => { $(id).innerHTML = Object.entries(obj).map(([k, v]) => `<option value="${k}">${v.label}</option>`).join(''); };
  fill('soilSel', SOILS); fill('compSel', COMPACT); fill('vegSel', VEG);
  for (const b of document.querySelectorAll('#lossSeg button')) b.onclick = () => { loss.mode = b.dataset.loss; lossChanged(false); };
  $('soilSel').onchange = (e) => { loss.soil = e.target.value; lossChanged(true); };
  $('compSel').onchange = (e) => { loss.compact = e.target.value; lossChanged(true); };
  $('vegSel').onchange = (e) => { loss.veg = e.target.value; lossChanged(true); };
  $('fcInput').onchange = (e) => { loss.fc = Math.max(0, parseFloat(e.target.value) || 0); lossChanged(false); };
  $('rainI').value = rain.i; $('rainD').value = rain.D; $('rainSpeed').value = rain.speed;
  $('rainI').onchange = (e) => { rain.i = Math.max(0.1, parseFloat(e.target.value) || 35); e.target.value = rain.i; lossChanged(false); };
  $('rainD').onchange = (e) => { rain.D = Math.max(1, parseFloat(e.target.value) || 60); e.target.value = rain.D; saveLoss(); renderLoss(); renderClock(); };
  $('rainSpeed').onchange = (e) => { rain.speed = +e.target.value; saveLoss(); };
  $('rainPlay').onclick = togglePlay;
  $('rainReset').onclick = resetPlay;
  $('dropsChk').onchange = (e) => { drops.on = e.target.checked; drops.lyr = null; $('dropsLeg').classList.toggle('hidden', !drops.on); };
  $('forceChk').onchange = drawForce;
  // o slider manual interrompe a reprodução
  $('slider').addEventListener('input', () => { play.on = false; play.t = 0; });
  renderLoss();
  requestAnimationFrame(dropsFrame);
})();
