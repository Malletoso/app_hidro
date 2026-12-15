'use strict';
/* Visualização 3D (WebGL2, sem bibliotecas):
   - malha do terreno a partir da grade da superfície ativa (MDT ou MDS), com exagero vertical ajustável;
   - textura = o mesmo mapa da vista 2D (ortomosaico ou relevo, força da água, comparação, área de
     contribuição e linhas de escoamento);
   - superfície d'água em 3D, no nível calculado de cada poça, atualizada a cada mudança da simulação;
   - câmera orbital: arrastar gira, botão direito (ou Shift) desloca, roda aproxima. */

const v3 = {
  open: false, gl: null, cv: null, prog: null, wprog: null,
  lyr: null, mesh: null, tex: null, texDirty: true, waterDirty: true, raf: 0,
  cam: { yaw: 0, pitch: 0.6, dist: 100, tx: 0, ty: 0, tz: 0 },
  exag: 1, water: true, shade: true,
};

/* ---------------------------------------------------------------- shaders */
const V3_VS = `#version 300 es
in vec3 aPos; in vec2 aGrad; in vec2 aUV;
uniform mat4 uMVP; uniform float uExag;
out vec2 vUV; out vec3 vN;
void main() {
  vUV = aUV;
  vN = normalize(vec3(-aGrad.x * uExag, 1.0, -aGrad.y * uExag));
  gl_Position = uMVP * vec4(aPos.x, aPos.y * uExag, aPos.z, 1.0);
}`;
const V3_FS = `#version 300 es
precision highp float;
in vec2 vUV; in vec3 vN; uniform sampler2D uTex; uniform float uShade; uniform vec3 uLight;
out vec4 o;
void main() {
  vec3 c = texture(uTex, vUV).rgb;
  float l = max(dot(normalize(vN), uLight), 0.0);
  c *= mix(1.0, 0.55 + 0.6 * l, uShade);
  o = vec4(c, 1.0);
}`;
const W3_VS = `#version 300 es
in vec3 aPos; in vec2 aW;
uniform mat4 uMVP; uniform float uExag; uniform vec3 uEye;
out float vD; out vec3 vP;
void main() {
  vD = aW.y;
  vec3 p = vec3(aPos.x, aW.x * uExag + 0.004, aPos.z);
  vP = p;
  gl_Position = uMVP * vec4(p, 1.0);
}`;
const W3_FS = `#version 300 es
precision highp float;
in float vD; in vec3 vP; uniform float uDmax; uniform float uAlpha; uniform vec3 uEye;
out vec4 o;
vec3 ramp(float t) {
  vec3 c0 = vec3(173., 226., 255.) / 255., c1 = vec3(72., 166., 236.) / 255., c2 = vec3(25., 98., 196.) / 255., c3 = vec3(10., 38., 122.) / 255.;
  if (t < 0.35) return mix(c0, c1, t / 0.35);
  if (t < 0.7) return mix(c1, c2, (t - 0.35) / 0.35);
  return mix(c2, c3, (t - 0.7) / 0.3);
}
void main() {
  if (vD <= 0.0005) discard;
  vec3 c = ramp(clamp(vD / uDmax, 0.0, 1.0));
  vec3 v = normalize(uEye - vP);
  float fres = pow(1.0 - max(v.y, 0.0), 3.0);
  c = mix(c, vec3(0.85, 0.92, 1.0), 0.35 * fres);
  float a = clamp(uAlpha * (0.55 + 0.45 * clamp(vD / 0.05, 0.0, 1.0)), 0.0, 1.0);
  o = vec4(c * a, a);
}`;

function v3Program(gl, vs, fs) {
  const mk = (t, s) => { const sh = gl.createShader(t); gl.shaderSource(sh, s); gl.compileShader(sh); if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(sh)); return sh; };
  const p = gl.createProgram();
  gl.attachShader(p, mk(gl.VERTEX_SHADER, vs)); gl.attachShader(p, mk(gl.FRAGMENT_SHADER, fs));
  gl.linkProgram(p);
  if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p));
  const u = {}, a = {};
  for (let k = 0, n = gl.getProgramParameter(p, gl.ACTIVE_UNIFORMS); k < n; k++) { const nm = gl.getActiveUniform(p, k).name; u[nm] = gl.getUniformLocation(p, nm); }
  for (let k = 0, n = gl.getProgramParameter(p, gl.ACTIVE_ATTRIBUTES); k < n; k++) { const nm = gl.getActiveAttrib(p, k).name; a[nm] = gl.getAttribLocation(p, nm); }
  return { p, u, a };
}

/* ---------------------------------------------------------------- matrizes */
function m4persp(fovy, asp, n, f) {
  const t = 1 / Math.tan(fovy / 2), m = new Float32Array(16);
  m[0] = t / asp; m[5] = t; m[10] = (f + n) / (n - f); m[11] = -1; m[14] = (2 * f * n) / (n - f);
  return m;
}
function m4look(e, c, up) {
  let zx = e[0] - c[0], zy = e[1] - c[1], zz = e[2] - c[2], l = Math.hypot(zx, zy, zz); zx /= l; zy /= l; zz /= l;
  let xx = up[1] * zz - up[2] * zy, xy = up[2] * zx - up[0] * zz, xz = up[0] * zy - up[1] * zx; l = Math.hypot(xx, xy, xz); xx /= l; xy /= l; xz /= l;
  const yx = zy * xz - zz * xy, yy = zz * xx - zx * xz, yz = zx * xy - zy * xx;
  return new Float32Array([xx, yx, zx, 0, xy, yy, zy, 0, xz, yz, zz, 0,
    -(xx * e[0] + xy * e[1] + xz * e[2]), -(yx * e[0] + yy * e[1] + yz * e[2]), -(zx * e[0] + zy * e[1] + zz * e[2]), 1]);
}
function m4mul(a, b) {
  const o = new Float32Array(16);
  for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) { let s = 0; for (let k = 0; k < 4; k++) s += a[k * 4 + r] * b[c * 4 + k]; o[c * 4 + r] = s; }
  return o;
}
function v3Eye() {
  const c = v3.cam, cp = Math.cos(c.pitch);
  return [c.tx + c.dist * cp * Math.sin(c.yaw), c.ty + c.dist * Math.sin(c.pitch), c.tz + c.dist * cp * Math.cos(c.yaw)];
}

/* ---------------------------------------------------------------- malha */
function v3BuildMesh(lyr) {
  const gl = v3.gl, { W, H, z } = lyr, res = state.project.grid.res;
  const MAXV = 1500000, s = Math.max(1, Math.ceil(Math.sqrt((W * H) / MAXV)));
  const nx = Math.floor((W - 1) / s) + 1, ny = Math.floor((H - 1) / s) + 1, nv = nx * ny;
  let zmin = Infinity, zmax = -Infinity;
  for (let i = 0; i < W * H; i++) { const v = z[i]; if (v === v) { if (v < zmin) zmin = v; if (v > zmax) zmax = v; } }
  const zmid = (zmin + zmax) / 2, cx0 = (W * res) / 2, cz0 = (H * res) / 2;
  const pos = new Float32Array(nv * 3), grad = new Float32Array(nv * 2), uv = new Float32Array(nv * 2), cell = new Int32Array(nv);
  const zc = (r, c) => { r = Math.min(H - 1, Math.max(0, r)); c = Math.min(W - 1, Math.max(0, c)); return z[r * W + c]; };
  for (let j = 0; j < ny; j++) for (let k = 0; k < nx; k++) {
    const r = j * s, c = k * s, v = j * nx + k, i = r * W + c, zv = z[i];
    cell[v] = i;
    pos[v * 3] = (c + 0.5) * res - cx0; pos[v * 3 + 1] = zv === zv ? zv - zmid : 0; pos[v * 3 + 2] = (r + 0.5) * res - cz0;
    uv[v * 2] = (c + 0.5) / W; uv[v * 2 + 1] = (r + 0.5) / H;
    let a = zc(r, c - s), b = zc(r, c + s), d = zc(r - s, c), e = zc(r + s, c);
    if (!(a === a)) a = zv; if (!(b === b)) b = zv; if (!(d === d)) d = zv; if (!(e === e)) e = zv;
    grad[v * 2] = zv === zv ? (b - a) / (2 * s * res) : 0; grad[v * 2 + 1] = zv === zv ? (e - d) / (2 * s * res) : 0;
  }
  const idx = new Uint32Array((nx - 1) * (ny - 1) * 6);
  let m = 0;
  const ok = (v) => z[cell[v]] === z[cell[v]];
  for (let j = 0; j < ny - 1; j++) for (let k = 0; k < nx - 1; k++) {
    const a = j * nx + k, b = a + 1, c = a + nx, d = c + 1;
    if (ok(a) && ok(b) && ok(c)) { idx[m++] = a; idx[m++] = c; idx[m++] = b; }
    if (ok(b) && ok(c) && ok(d)) { idx[m++] = b; idx[m++] = c; idx[m++] = d; }
  }
  const mk = (data, target = gl.ARRAY_BUFFER, usage = gl.STATIC_DRAW) => { const bf = gl.createBuffer(); gl.bindBuffer(target, bf); gl.bufferData(target, data, usage); return bf; };
  if (v3.mesh) for (const k of ['bPos', 'bGrad', 'bUV', 'bIdx', 'bW']) gl.deleteBuffer(v3.mesh[k]);
  v3.mesh = {
    lyr, s, nx, ny, nv, cell, zmid, size: Math.max(W, H) * res, relief: zmax - zmin,
    bPos: mk(pos), bGrad: mk(grad), bUV: mk(uv), bIdx: mk(idx.subarray(0, m), gl.ELEMENT_ARRAY_BUFFER), nIdx: m,
    wbuf: new Float32Array(nv * 2), bW: mk(new Float32Array(nv * 2), gl.ARRAY_BUFFER, gl.DYNAMIC_DRAW),
    wetLevel: new Float32Array(W * H),
  };
  v3.lyr = lyr; v3.texDirty = true; v3.waterDirty = true;
}

/* ---------------------------------------------------------------- textura (o mapa 2D) */
function v3UpdateTexture() {
  const gl = v3.gl, lyr = v3.lyr;
  const maxT = Math.min(gl.getParameter(gl.MAX_TEXTURE_SIZE), 6144);
  const bg = $('bg'), want = Math.max(bg.width, bg.height, Math.max(lyr.W, lyr.H) * 4);
  const k = Math.min(maxT, want) / Math.max(lyr.W, lyr.H);
  const Wt = Math.max(1, Math.round(lyr.W * k)), Ht = Math.max(1, Math.round(lyr.H * k));
  const cv = v3.texCv || (v3.texCv = document.createElement('canvas'));
  cv.width = Wt; cv.height = Ht;
  const ctx = cv.getContext('2d');
  ctx.fillStyle = '#8c8f86'; ctx.fillRect(0, 0, Wt, Ht);
  if (bg.width > 1) { ctx.imageSmoothingEnabled = true; ctx.drawImage(bg, 0, 0, Wt, Ht); }
  else { if (!lyr.hill) lyr.hill = hillshade(lyr); const t = document.createElement('canvas'); t.width = lyr.W; t.height = lyr.H; t.getContext('2d').putImageData(lyr.hill, 0, 0); ctx.drawImage(t, 0, 0, Wt, Ht); }
  for (const id of ['cmpCv', 'forceCv', 'catchHL', 'flow']) {
    const c = $(id);
    if (c.width <= 1 || c.classList.contains('hidden') || c.style.display === 'none') continue;
    if (id === 'flow' && !v3.lines) continue;
    ctx.imageSmoothingEnabled = id === 'flow';
    ctx.drawImage(c, 0, 0, Wt, Ht);
  }
  if (!v3.tex) v3.tex = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, v3.tex);
  gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, cv);
  gl.generateMipmap(gl.TEXTURE_2D);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  const an = gl.getExtension('EXT_texture_filter_anisotropic');
  if (an) gl.texParameterf(gl.TEXTURE_2D, an.TEXTURE_MAX_ANISOTROPY_EXT, Math.min(8, gl.getParameter(an.MAX_TEXTURE_MAX_ANISOTROPY_EXT)));
  v3.texDirty = false;
}

/* ---------------------------------------------------------------- água */
function v3UpdateWater() {
  const gl = v3.gl, M = v3.mesh, lyr = v3.lyr, r = state.result;
  const { W, H, z, start, pix, thr } = lyr, wl = M.wetLevel;
  wl.fill(NaN);
  if (r) for (const b of lyr.basins) {
    const zl = r.level[b.id];
    if (!(zl > b.min_z)) continue;
    for (let j = start[b.id], e = start[b.id + 1]; j < e; j++) { const p = pix[j]; if (zl - z[p] > 0 && thr[p] <= zl) wl[p] = zl; }
  }
  const s = M.s, buf = M.wbuf;
  for (let j = 0; j < M.ny; j++) for (let k = 0; k < M.nx; k++) {
    const v = j * M.nx + k, i = M.cell[v], zi = z[i];
    let h = zi === zi ? zi : M.zmid, d = -1;
    if (wl[i] === wl[i]) { h = wl[i]; d = wl[i] - zi; }
    else if (zi === zi) {
      // vizinho molhado: estende a superfície plana até cortar o terreno (margem correta)
      const rr = j * s, cc = k * s; let L = -Infinity;
      for (let dr = -s; dr <= s; dr += s) for (let dc = -s; dc <= s; dc += s) {
        const r2 = rr + dr, c2 = cc + dc;
        if (r2 < 0 || c2 < 0 || r2 >= H || c2 >= W) continue;
        const q = wl[r2 * W + c2]; if (q === q && q > L) L = q;
      }
      if (L > -Infinity) { h = L; d = L - zi; }
    }
    buf[v * 2] = h - M.zmid; buf[v * 2 + 1] = d;
  }
  gl.bindBuffer(gl.ARRAY_BUFFER, M.bW);
  gl.bufferSubData(gl.ARRAY_BUFFER, 0, buf);
  v3.waterDirty = false;
}

/* ---------------------------------------------------------------- desenho */
function v3Render() {
  v3.raf = 0;
  if (!v3.open) return;
  const gl = v3.gl, cv = v3.cv, lyr = state.layers[state.active];
  if (!lyr) return;
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  const w = Math.round(cv.clientWidth * dpr), h = Math.round(cv.clientHeight * dpr);
  if (cv.width !== w || cv.height !== h) { cv.width = w; cv.height = h; }
  if (v3.lyr !== lyr) v3BuildMesh(lyr);
  if (v3.texDirty) v3UpdateTexture();
  if (v3.waterDirty) v3UpdateWater();
  const M = v3.mesh, c = v3.cam;
  gl.viewport(0, 0, w, h);
  gl.clearColor(0.105, 0.13, 0.17, 1);
  gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
  gl.enable(gl.DEPTH_TEST);
  const eye = v3Eye();
  const near = Math.max(0.02, c.dist * 0.004), far = c.dist * 4 + M.size * 3;
  const mvp = m4mul(m4persp(0.75, w / h, near, far), m4look(eye, [c.tx, c.ty, c.tz], [0, 1, 0]));
  // terreno
  const P = v3.prog;
  gl.useProgram(P.p);
  gl.uniformMatrix4fv(P.u.uMVP, false, mvp); gl.uniform1f(P.u.uExag, v3.exag); gl.uniform1f(P.u.uShade, v3.shade ? 1 : 0);
  const L = [-0.45, 0.8, -0.4], ll = Math.hypot(...L); gl.uniform3f(P.u.uLight, L[0] / ll, L[1] / ll, L[2] / ll);
  gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, v3.tex); gl.uniform1i(P.u.uTex, 0);
  const attr = (loc, buf, n) => { gl.bindBuffer(gl.ARRAY_BUFFER, buf); gl.enableVertexAttribArray(loc); gl.vertexAttribPointer(loc, n, gl.FLOAT, false, 0, 0); };
  gl.bindVertexArray(v3.vaoT);
  attr(P.a.aPos, M.bPos, 3); attr(P.a.aGrad, M.bGrad, 2); attr(P.a.aUV, M.bUV, 2);
  gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, M.bIdx);
  gl.drawElements(gl.TRIANGLES, M.nIdx, gl.UNSIGNED_INT, 0);
  // água
  if (v3.water && state.result && state.result.totStored > 0) {
    const Q = v3.wprog;
    gl.useProgram(Q.p);
    gl.uniformMatrix4fv(Q.u.uMVP, false, mvp); gl.uniform1f(Q.u.uExag, v3.exag);
    gl.uniform1f(Q.u.uDmax, state.dmax); gl.uniform1f(Q.u.uAlpha, Math.max(0.35, state.alpha));
    gl.uniform3f(Q.u.uEye, eye[0], eye[1], eye[2]);
    gl.bindVertexArray(v3.vaoW);
    attr(Q.a.aPos, M.bPos, 3); attr(Q.a.aW, M.bW, 2);
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, M.bIdx);
    gl.enable(gl.BLEND); gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA); gl.depthMask(false);
    gl.drawElements(gl.TRIANGLES, M.nIdx, gl.UNSIGNED_INT, 0);
    gl.depthMask(true); gl.disable(gl.BLEND);
  }
  gl.bindVertexArray(null);
  v3Compass();
}
function v3Draw() { if (v3.open && !v3.raf) v3.raf = requestAnimationFrame(v3Render); }
function v3Compass() {
  const n = $('v3North');
  if (n) n.style.transform = `rotate(${(v3.cam.yaw * 180) / Math.PI}deg)`;
}

/* ---------------------------------------------------------------- abrir / fechar */
function v3Init() {
  if (v3.gl) return true;
  const cv = $('v3cv'), gl = cv.getContext('webgl2', { antialias: true, preserveDrawingBuffer: false });
  if (!gl) { alert('Este navegador não suporta WebGL2, necessário para a vista 3D.'); return false; }
  v3.cv = cv; v3.gl = gl;
  v3.prog = v3Program(gl, V3_VS, V3_FS);
  v3.wprog = v3Program(gl, W3_VS, W3_FS);
  v3.vaoT = gl.createVertexArray(); v3.vaoW = gl.createVertexArray();
  cv.addEventListener('webglcontextlost', (e) => { e.preventDefault(); v3.gl = null; v3.mesh = null; v3.tex = null; v3.lyr = null; });
  v3Controls(cv);
  return true;
}
function v3Open() {
  if (!state.project || !state.layers[state.active]) return;
  $('view3d').classList.remove('hidden');
  if (!v3Init()) { $('view3d').classList.add('hidden'); return; }
  v3.open = true;
  $('zoombtns').classList.add('hidden');
  $('btn3d').classList.add('on');
  const lyr = state.layers[state.active], res = state.project.grid.res;
  if (v3.lyr !== lyr) v3BuildMesh(lyr);
  v3.texDirty = true; v3.waterDirty = true;
  // começa no centro da vista 2D atual
  const m = $('main').getBoundingClientRect(), V = state.view;
  const gx = Math.min(lyr.W, Math.max(0, (m.width / 2 - V.x) / V.s)), gy = Math.min(lyr.H, Math.max(0, (m.height / 2 - V.y) / V.s));
  const span = Math.min(Math.max(lyr.W, lyr.H), m.width / V.s) * res;
  const zi = lyr.z[Math.min(lyr.H - 1, Math.floor(gy)) * lyr.W + Math.min(lyr.W - 1, Math.floor(gx))];
  Object.assign(v3.cam, { tx: gx * res - (lyr.W * res) / 2, tz: gy * res - (lyr.H * res) / 2, ty: zi === zi ? (zi - v3.mesh.zmid) * v3.exag : 0, dist: span * 0.9, yaw: 0, pitch: 0.62 });
  v3Draw();
}
function v3Close() {
  v3.open = false;
  $('view3d').classList.add('hidden');
  $('zoombtns').classList.remove('hidden');
  $('btn3d').classList.remove('on');
}
function v3Top() { Object.assign(v3.cam, { pitch: 1.55, yaw: 0 }); v3Draw(); }
function v3Save() {
  v3Render();
  v3.cv.toBlob((b) => saveBlob(b, `${(state.project.name || 'projeto').replace(/[^\w-]+/g, '_')}_3d.png`), 'image/png');
}

/* ---------------------------------------------------------------- câmera */
function v3Controls(cv) {
  let drag = null; const pts = new Map();
  const pan = (dx, dy) => {
    const c = v3.cam, k = (c.dist * 1.2) / cv.clientHeight;
    const rx = Math.cos(c.yaw), rz = -Math.sin(c.yaw);           // direita na tela
    const fx = -Math.sin(c.yaw), fz = -Math.cos(c.yaw);          // frente (no plano)
    c.tx -= (dx * rx - dy * fx) * k; c.tz -= (dx * rz - dy * fz) * k;
  };
  cv.addEventListener('contextmenu', (e) => e.preventDefault());
  for (const ev of ['pointerdown', 'pointermove', 'pointerup', 'wheel', 'dblclick']) $('view3d').addEventListener(ev, (e) => e.stopPropagation());
  cv.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    cv.setPointerCapture(e.pointerId); pts.set(e.pointerId, [e.clientX, e.clientY]);
    drag = { x: e.clientX, y: e.clientY, mode: e.button === 2 || e.shiftKey || e.button === 1 ? 'pan' : 'rot', d0: 0 };
    if (pts.size === 2) { const [a, b] = [...pts.values()]; drag = { mode: 'pinch', d0: Math.hypot(a[0] - b[0], a[1] - b[1]), dist0: v3.cam.dist, mx: (a[0] + b[0]) / 2, my: (a[1] + b[1]) / 2 }; }
  });
  cv.addEventListener('pointermove', (e) => {
    if (!drag || !pts.has(e.pointerId)) return;
    pts.set(e.pointerId, [e.clientX, e.clientY]);
    const c = v3.cam;
    if (drag.mode === 'pinch' && pts.size === 2) {
      const [a, b] = [...pts.values()], d = Math.hypot(a[0] - b[0], a[1] - b[1]);
      c.dist = Math.max(1, drag.dist0 * (drag.d0 / Math.max(1, d)));
      const mx = (a[0] + b[0]) / 2, my = (a[1] + b[1]) / 2; pan(mx - drag.mx, my - drag.my); drag.mx = mx; drag.my = my;
    } else if (drag.mode === 'rot') {
      v3.ptrActive = true;
      c.yaw -= (e.clientX - drag.x) * 0.006;
      c.pitch = Math.max(0.05, Math.min(1.56, c.pitch + (e.clientY - drag.y) * 0.005));
      drag.x = e.clientX; drag.y = e.clientY;
    } else if (drag.mode === 'pan') { pan(e.clientX - drag.x, e.clientY - drag.y); drag.x = e.clientX; drag.y = e.clientY; }
    v3Draw();
  });
  const up = (e) => { pts.delete(e.pointerId); if (!pts.size) drag = null; };
  cv.addEventListener('pointerup', up); cv.addEventListener('pointercancel', up);
  cv.addEventListener('wheel', (e) => {
    e.preventDefault();
    v3.cam.dist = Math.max(1, Math.min(v3.mesh.size * 4, v3.cam.dist * Math.exp(e.deltaY * 0.0012)));
    v3Draw();
  }, { passive: false });
  cv.addEventListener('dblclick', (e) => {     // centraliza no ponto clicado (aproximação pelo plano do alvo)
    const r = cv.getBoundingClientRect(), dx = e.clientX - r.left - r.width / 2, dy = e.clientY - r.top - r.height / 2;
    pan(-dx, -dy); v3.cam.dist *= 0.6; v3Draw();
  });
}

/* ---------------------------------------------------------------- ganchos */
(function initView3d() {
  const _update = update;
  update = function () { _update(); if (v3.open) { v3.waterDirty = true; v3.texDirty = true; v3Draw(); } else { v3.waterDirty = true; v3.texDirty = true; } };
  const _bg = drawBackground;
  drawBackground = function () { _bg(); v3.texDirty = true; v3Draw(); };
  if (typeof drawForce === 'function') { const _f = drawForce; drawForce = function () { _f(); v3.texDirty = true; v3Draw(); }; }
  const _catch = drawCatch;
  drawCatch = function () { _catch(); v3.texDirty = true; v3Draw(); };
  $('btn3d').onclick = () => (v3.open ? v3Close() : v3Open());
  $('v3Close').onclick = v3Close;
  $('v3Top').onclick = v3Top;
  $('v3Save').onclick = v3Save;
  $('v3Exag').oninput = (e) => {
    const old = v3.exag; v3.exag = parseFloat(e.target.value);
    v3.cam.ty *= v3.exag / old;
    $('v3ExagVal').textContent = fmt(v3.exag, 1) + '×'; v3Draw();
  };
  $('v3Water').onchange = (e) => { v3.water = e.target.checked; v3Draw(); };
  $('v3Lines').onchange = (e) => { v3.lines = e.target.checked; v3.texDirty = true; v3Draw(); };
  $('v3Shade').onchange = (e) => { v3.shade = e.target.checked; v3Draw(); };
  v3.lines = $('v3Lines').checked;
  window.addEventListener('resize', v3Draw);
  // botões e teclado: giram mesmo sem arrastar (touchpads, navegadores com eventos diferentes)
  const act = (a, k = 1) => {
    const c = v3.cam;
    if (a === 'left') c.yaw += 0.12 * k; else if (a === 'right') c.yaw -= 0.12 * k;
    else if (a === 'tiltUp') c.pitch = Math.min(1.56, c.pitch + 0.08 * k); else if (a === 'tiltDown') c.pitch = Math.max(0.05, c.pitch - 0.08 * k);
    else if (a === 'in') c.dist = Math.max(1, c.dist / 1.25); else if (a === 'out') c.dist = Math.min(v3.mesh.size * 4, c.dist * 1.25);
    v3Draw();
  };
  for (const b of document.querySelectorAll('#v3pad button')) {
    let t = null;
    const stop = () => { clearInterval(t); t = null; };
    b.addEventListener('pointerdown', (e) => { e.preventDefault(); act(b.dataset.a); stop(); t = setInterval(() => act(b.dataset.a, 0.5), 60); });
    b.addEventListener('pointerup', stop); b.addEventListener('pointerleave', stop); b.addEventListener('pointercancel', stop);
  }
  window.addEventListener('keydown', (e) => {
    if (!v3.open || (e.target.matches && e.target.matches('input, select, textarea'))) return;
    const m = { ArrowLeft: 'left', ArrowRight: 'right', ArrowUp: 'tiltUp', ArrowDown: 'tiltDown', '+': 'in', '=': 'in', '-': 'out' }[e.key];
    if (m) { e.preventDefault(); act(m); }
  });
  // reserva com eventos de mouse, caso os eventos de ponteiro não cheguem ao canvas
  let md = null;
  $('v3cv').addEventListener('mousedown', (e) => { md = { x: e.clientX, y: e.clientY, pan: e.button !== 0 || e.shiftKey, moved: false }; });
  window.addEventListener('mousemove', (e) => {
    if (!md || !v3.open || v3.ptrActive) return;
    const dx = e.clientX - md.x, dy = e.clientY - md.y; md.x = e.clientX; md.y = e.clientY;
    if (md.pan) return;
    v3.cam.yaw -= dx * 0.006; v3.cam.pitch = Math.max(0.05, Math.min(1.56, v3.cam.pitch + dy * 0.005)); v3Draw();
  });
  window.addEventListener('mouseup', () => { md = null; });
  window.addEventListener('keydown', (e) => { if (v3.open && e.key === 'Escape' && !e.target.matches('input, select, textarea')) v3Close(); });
})();
