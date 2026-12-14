'use strict';
/* Motor hidrológico no navegador: reamostragem dos GeoTIFFs, hierarquia de depressões
   (fill-spill-merge), escoamento superficial, curvas cota×área×volume e simulação. */
const Hydro = (() => {
  const tick = () => new Promise((r) => setTimeout(r, 0));

  function checkDEM(info, name) {
    if (info.spp > 1 || (info.bps === 8 && info.sampleFormat !== 3)) {
      throw new Error(`${name} (${info.file.name}) tem ${info.spp} banda(s) de ${info.bps} bits: parece um relevo colorido (imagem RGB), ` +
        'não as cotas. Exporte o modelo de elevação como GeoTIFF "raw" / float32, de uma banda.');
    }
    if (info.geographic) throw new Error(`${name} está em coordenadas geográficas (graus). Use um CRS projetado em metros (ex.: UTM).`);
  }
  function checkCRS(info, ref, name) {
    if (info.epsg && ref.epsg && info.epsg !== ref.epsg) {
      throw new Error(`${name} está em EPSG:${info.epsg} e o MDT em EPSG:${ref.epsg}. Reprojete para o mesmo sistema antes.`);
    }
    const g = info.geo, r = ref.geo;
    if (g.x1 < r.x0 || g.x0 > r.x1 || g.y0 < r.y1 || g.y1 > r.y0) throw new Error(`${name} não se sobrepõe ao MDT.`);
  }

  function axisMaps(info, grid, res, W, H) {
    const g = info.geo;
    const cm = new Int32Array(info.width), rm = new Int32Array(info.height);
    for (let c = 0; c < info.width; c++) {
      const t = Math.floor((g.x0 + (c + 0.5) * g.sx - grid.left) / res);
      cm[c] = t >= 0 && t < W ? t : -1;
    }
    for (let r = 0; r < info.height; r++) {
      const t = Math.floor((grid.top - (g.y0 - (r + 0.5) * g.sy)) / res);
      rm[r] = t >= 0 && t < H ? t : -1;
    }
    return { cm, rm };
  }

  /* média dos pixels de origem que caem em cada célula da grade */
  async function resampleDEM(info, grid, progress, label) {
    const { W, H, res } = grid;
    const sum = new Float64Array(W * H), cnt = new Uint32Array(W * H);
    const { cm, rm } = axisMaps(info, grid, res, W, H);
    const nd = info.nodata;
    await GeoTIFF.forEachChunk(info, (ch, s0) => {
      if (s0 !== 0) return;
      const { data, spc, stride } = ch;
      for (let y = 0; y < ch.h; y++) {
        const sy = ch.y0 + y;
        if (sy >= info.height) break;
        const tr = rm[sy];
        if (tr < 0) continue;
        const rowBase = tr * W;
        for (let x = 0; x < ch.w; x++) {
          const sx = ch.x0 + x;
          if (sx >= info.width) break;
          const tc = cm[sx];
          if (tc < 0) continue;
          const v = data[(y * stride + x) * spc];
          if (v !== v || v === nd || v < -1000 || v > 10000) continue;
          sum[rowBase + tc] += v; cnt[rowBase + tc]++;
        }
      }
    }, (f) => progress(`${label}: lendo ${Math.round(f * 100)}%`));
    await progress(`${label}: montando a grade…`);
    const z = new Float32Array(W * H);
    for (let i = 0; i < z.length; i++) z[i] = cnt[i] ? sum[i] / cnt[i] : NaN;
    return z;
  }

  async function resampleOrtho(info, grid, progress) {
    const srcRes = Math.abs(info.geo.sx);
    let res = Math.max(grid.res / 4, srcRes);
    const bw = grid.right - grid.left, bh = grid.top - grid.bottom;
    if (Math.max(bw, bh) / res > 4096) res = Math.max(bw, bh) / 4096;
    const W = Math.ceil(bw / res), H = Math.ceil(bh / res);
    const og = { left: grid.left, top: grid.top };
    const { cm, rm } = axisMaps(info, og, res, W, H);
    const sum = new Uint32Array(W * H * 3), ok = new Uint16Array(W * H), tot = new Uint16Array(W * H);
    const hasAlpha = info.spp >= 4 || (info.spp === 2);
    const aIdx = info.spp === 2 ? 1 : 3;
    const gray = info.spp < 3;
    const shift = info.bps === 16 ? 8 : 0;
    // planar=2: acumula por banda separadamente
    const planar2 = info.planar === 2;
    const band = planar2 ? [new Uint32Array(W * H), new Uint32Array(W * H), new Uint32Array(W * H), new Uint32Array(W * H)] : null;

    await GeoTIFF.forEachChunk(info, (ch, s0) => {
      const { data, spc, stride } = ch;
      for (let y = 0; y < ch.h; y++) {
        const sy = ch.y0 + y;
        if (sy >= info.height) break;
        const tr = rm[sy];
        if (tr < 0) continue;
        for (let x = 0; x < ch.w; x++) {
          const sx = ch.x0 + x;
          if (sx >= info.width) break;
          const tc = cm[sx];
          if (tc < 0) continue;
          const t = tr * W + tc, o = (y * stride + x) * spc;
          if (planar2) { band[s0][t] += data[o] >> shift; if (s0 === 0) tot[t]++; continue; }
          tot[t]++;
          if (hasAlpha && data[o + aIdx] === 0) continue;
          const r = data[o] >> shift, g = gray ? r : data[o + 1] >> shift, b = gray ? r : data[o + 2] >> shift;
          if (!hasAlpha && r === 0 && g === 0 && b === 0) continue;
          sum[t * 3] += r; sum[t * 3 + 1] += g; sum[t * 3 + 2] += b; ok[t]++;
        }
      }
    }, (f) => progress(`Ortomosaico: lendo ${Math.round(f * 100)}%`));

    const cv = document.createElement('canvas');
    cv.width = W; cv.height = H;
    const ctx = cv.getContext('2d');
    const img = ctx.createImageData(W, H), d = img.data;
    for (let t = 0; t < W * H; t++) {
      if (planar2) {
        const n = tot[t]; if (!n) continue;
        const a = info.spp >= 4 ? band[3][t] / n : 255;
        if (a < 128) continue;
        d[t * 4] = band[0][t] / n; d[t * 4 + 1] = band[gray ? 0 : 1][t] / n; d[t * 4 + 2] = band[gray ? 0 : 2][t] / n; d[t * 4 + 3] = 255;
        continue;
      }
      const n = ok[t];
      if (!n || n * 2 < tot[t]) continue;
      d[t * 4] = sum[t * 3] / n; d[t * 4 + 1] = sum[t * 3 + 1] / n; d[t * 4 + 2] = sum[t * 3 + 2] / n; d[t * 4 + 3] = 255;
    }
    ctx.putImageData(img, 0, 0);
    return { canvas: cv, width: W, height: H, res };
  }

  /* ------------------------------------------------ Priority-Flood (Barnes 2014) com árvore de inundação */
  function priorityFlood(z, valid, W, H) {
    const n = W * H;
    const filled = new Float64Array(n);
    for (let i = 0; i < n; i++) filled[i] = valid[i] ? z[i] : 0;
    const parent = new Int32Array(n).fill(-1);
    const orderList = new Int32Array(n);
    const closed = new Uint8Array(n);
    for (let i = 0; i < n; i++) if (!valid[i]) closed[i] = 1;
    const hk = new Float64Array(n), hs = new Int32Array(n), hv = new Int32Array(n);
    let size = 0, seq = 0;
    const pitq = new Int32Array(n);
    let ph = 0, pt = 0;
    const push = (key, val) => {
      let i = size++;
      hk[i] = key; hs[i] = seq++; hv[i] = val;
      while (i > 0) {
        const p = (i - 1) >> 1;
        if (hk[i] < hk[p] || (hk[i] === hk[p] && hs[i] < hs[p])) {
          let t = hk[i]; hk[i] = hk[p]; hk[p] = t;
          t = hs[i]; hs[i] = hs[p]; hs[p] = t;
          t = hv[i]; hv[i] = hv[p]; hv[p] = t;
          i = p;
        } else break;
      }
    };
    const pop = () => {
      const top = hv[0];
      size--;
      if (size > 0) {
        hk[0] = hk[size]; hs[0] = hs[size]; hv[0] = hv[size];
        let i = 0;
        for (;;) {
          const l = 2 * i + 1, r = l + 1;
          let m = i;
          if (l < size && (hk[l] < hk[m] || (hk[l] === hk[m] && hs[l] < hs[m]))) m = l;
          if (r < size && (hk[r] < hk[m] || (hk[r] === hk[m] && hs[r] < hs[m]))) m = r;
          if (m === i) break;
          let t = hk[i]; hk[i] = hk[m]; hk[m] = t;
          t = hs[i]; hs[i] = hs[m]; hs[m] = t;
          t = hv[i]; hv[i] = hv[m]; hv[m] = t;
          i = m;
        }
      }
      return top;
    };
    const DR = [-1, -1, -1, 0, 0, 1, 1, 1], DC = [-1, 0, 1, -1, 1, -1, 0, 1];
    for (let r = 0; r < H; r++) for (let c = 0; c < W; c++) {
      const i = r * W + c;
      if (!valid[i]) continue;
      let edge = r === 0 || c === 0 || r === H - 1 || c === W - 1;
      if (!edge) for (let k = 0; k < 8; k++) if (!valid[(r + DR[k]) * W + c + DC[k]]) { edge = true; break; }
      if (edge) { closed[i] = 1; push(z[i], i); }
    }
    let cnt = 0;
    while (size > 0 || ph < pt) {
      const i = ph < pt ? pitq[ph++] : pop();
      orderList[cnt++] = i;
      const r = (i / W) | 0, c = i - r * W, fi = filled[i];
      for (let k = 0; k < 8; k++) {
        const rr = r + DR[k], cc = c + DC[k];
        if (rr < 0 || cc < 0 || rr >= H || cc >= W) continue;
        const j = rr * W + cc;
        if (closed[j]) continue;
        closed[j] = 1; parent[j] = i;
        if (z[j] <= fi) { filled[j] = fi; pitq[pt++] = j; } else push(z[j], j);
      }
    }
    return { filled, parent, orderList, count: cnt };
  }


  /* ======================================================================
     HIERARQUIA DE DEPRESSÕES (fill-spill-merge)
     Varre as células em ordem crescente de cota com union-find. Cada mínimo local cria uma região;
     quando duas regiões se encontram numa sela, cada uma vira um nó "cheio até a sela" e nasce um
     nó pai que passa a encher acima da sela. Regiões que tocam a borda/nodata ("oceano") extravasam
     para fora — a água segue morro abaixo a partir do ponto de sela até a próxima depressão.
     Micro-depressões (abaixo de profundidade/volume mínimos) são absorvidas: a água passa por elas.
     ====================================================================== */
  function analyse(z, W, H, res, opt = {}) {
    const n = W * H, A = res * res;
    const minDepth = opt.minDepth ?? 0.02, minVol = opt.minVolume ?? 0.05;
    const step = opt.step ?? 0.01, maxPts = opt.maxCurvePoints ?? 200;
    const valid = new Uint8Array(n);
    let nValid = 0, zmin = Infinity, zmax = -Infinity;
    for (let i = 0; i < n; i++) {
      const v = z[i];
      if (v === v) { valid[i] = 1; nValid++; if (v < zmin) zmin = v; if (v > zmax) zmax = v; }
    }
    if (!nValid) throw new Error('nenhum pixel válido na grade');

    // 1) ordem crescente de cota (counting sort, passos de 0,1 mm)
    const range = zmax - zmin;
    const NBK = Math.max(1, Math.min(1 << 24, Math.ceil(range / 1e-4) + 1));
    const sc = range > 0 ? (NBK - 1) / range : 0;
    const bstart = new Uint32Array(NBK + 1);
    for (let i = 0; i < n; i++) if (valid[i]) bstart[((z[i] - zmin) * sc) | 0]++;
    for (let k = 0, acc = 0; k <= NBK; k++) { const c = bstart[k]; bstart[k] = acc; acc += c; }
    const order = new Int32Array(nValid);
    for (let i = 0; i < n; i++) if (valid[i]) order[bstart[((z[i] - zmin) * sc) | 0]++] = i;

    // 2) union-find de regiões (0 = oceano/fora da área)
    let cap = 1 << 15, nComp = 1;
    let ufp = new Int32Array(cap), cn = new Int32Array(cap), cS = new Float64Array(cap), cMin = new Float64Array(cap);
    let rnode = new Int32Array(cap).fill(-1), absTo = new Int32Array(cap).fill(-1), absS = new Float64Array(cap);
    let redir = new Int32Array(cap).fill(-1), compNode = new Int32Array(cap).fill(-1);
    const grow = () => {
      const g = (a, fill) => { const b = new a.constructor(cap * 2); if (fill !== undefined) b.fill(fill); b.set(a); return b; };
      ufp = g(ufp); cn = g(cn); cS = g(cS); cMin = g(cMin); rnode = g(rnode, -1); absTo = g(absTo, -1);
      absS = g(absS); redir = g(redir, -1); compNode = g(compNode, -1); cap *= 2;
    };
    const newComp = (zc) => { if (nComp >= cap) grow(); const k = nComp++; ufp[k] = k; cn[k] = 0; cS[k] = 0; cMin[k] = zc; return k; };
    const find = (x) => { while (ufp[x] !== x) { ufp[x] = ufp[ufp[x]]; x = ufp[x]; } return x; };

    const nodes = [null];
    const newNode = (leaf, base, root) => {
      const id = nodes.length;
      nodes.push({ id, leaf, base, top: NaN, parent: 0, children: [], root, outlet: -1, outletNb: -1, nAll: 0, SAll: 0 });
      return id;
    };
    const finalize = (rt, s, parentId, c, onb) => {
      let id = rnode[rt];
      if (id < 0) { id = newNode(true, cMin[rt], rt); rnode[rt] = id; }
      const N = nodes[id];
      N.top = s; N.parent = parentId; N.outlet = c; N.outletNb = onb; N.nAll = cn[rt]; N.SAll = cS[rt];
      compNode[rt] = id;
      return id;
    };
    const isSig = (r, s) => rnode[r] >= 0 || ((s - cMin[r]) >= minDepth && (cn[r] * s - cS[r]) * A >= minVol);

    const cellComp = new Int32Array(n).fill(-1);
    const roots = new Int32Array(10), nbC = new Int32Array(8), nbR = new Int32Array(8);
    for (let q = 0; q < nValid; q++) {
      const c = order[q], zc = z[c], r = (c / W) | 0, col = c - r * W;
      let nr = 0, nn = 0, boundary = r === 0 || col === 0 || r === H - 1 || col === W - 1;
      for (let dr = -1; dr <= 1; dr++) for (let dc = -1; dc <= 1; dc++) {
        if (!dr && !dc) continue;
        const rr = r + dr, cc = col + dc;
        if (rr < 0 || cc < 0 || rr >= H || cc >= W) continue;
        const j = rr * W + cc;
        if (!valid[j]) { boundary = true; continue; }
        const cj = cellComp[j];
        if (cj < 0) continue;
        const rt = find(cj);
        nbC[nn] = j; nbR[nn++] = rt;
        let dup = false; for (let k = 0; k < nr; k++) if (roots[k] === rt) { dup = true; break; }
        if (!dup) roots[nr++] = rt;
      }
      if (boundary) { let dup = false; for (let k = 0; k < nr; k++) if (roots[k] === 0) dup = true; if (!dup) roots[nr++] = 0; }

      let root;
      if (nr === 0) root = newComp(zc);
      else if (nr === 1) root = roots[0];
      else {
        // ponto de saída de cada região: vizinho mais baixo pertencente a outra região
        const onb = (rt) => { let b = -1, bz = Infinity; for (let k = 0; k < nn; k++) if (nbR[k] !== rt && z[nbC[k]] < bz) { bz = z[nbC[k]]; b = nbC[k]; } return b; };
        const list = []; let ocean = false;
        for (let k = 0; k < nr; k++) if (roots[k] === 0) ocean = true; else list.push(roots[k]);
        const outs = list.map(onb);
        if (ocean) {
          list.forEach((rt, k) => {
            if (isSig(rt, zc)) finalize(rt, zc, 0, c, outs[k]);
            else { absTo[rt] = 0; absS[rt] = zc; redir[rt] = outs[k]; }
            ufp[rt] = 0; cn[0] += cn[rt]; cS[0] += cS[rt];
          });
          root = 0;
        } else {
          const sig = list.filter((rt) => isSig(rt, zc));
          if (sig.length >= 2) {
            const nr2 = newComp(zc);
            const N = newNode(false, zc, nr2);
            rnode[nr2] = N;
            list.forEach((rt, k) => {
              if (sig.includes(rt)) { const ch = finalize(rt, zc, N, c, outs[k]); nodes[N].children.push(ch); }
              else { absTo[rt] = nr2; absS[rt] = zc; }
              ufp[rt] = nr2; cn[nr2] += cn[rt]; cS[nr2] += cS[rt]; if (cMin[rt] < cMin[nr2]) cMin[nr2] = cMin[rt];
            });
            root = nr2;
          } else {
            let surv = sig.length ? sig[0] : list[0];
            if (!sig.length) for (const rt of list) if (cn[rt] > cn[surv]) surv = rt;
            for (const rt of list) {
              if (rt === surv) continue;
              absTo[rt] = surv; absS[rt] = zc; ufp[rt] = surv;
              cn[surv] += cn[rt]; cS[surv] += cS[rt]; if (cMin[rt] < cMin[surv]) cMin[surv] = cMin[rt];
            }
            root = surv;
          }
        }
      }
      cellComp[c] = root; cn[root]++; cS[root] += zc;
    }

    // 3) região -> nó (com limiar de sela para micro-depressões absorvidas) ou oceano + redirecionamento
    const rNode = new Int32Array(nComp).fill(-2), rThr = new Float64Array(nComp), rRed = new Int32Array(nComp).fill(-1);
    const resolve = (g) => {
      if (rNode[g] !== -2) return;
      let cur = g, thr = -Infinity, node = 0, red = -1;
      for (let guard = 0; guard < nComp + 2; guard++) {
        if (compNode[cur] >= 0) { node = compNode[cur]; break; }
        if (cur === 0) break;
        if (absTo[cur] >= 0) {
          if (absS[cur] > thr) thr = absS[cur];
          if (absTo[cur] === 0) { red = redir[cur]; break; }
          cur = absTo[cur]; continue;
        }
        break;
      }
      rNode[g] = node; rThr[g] = thr; rRed[g] = red;
    };
    const M = nodes.length - 1;
    const lab0 = new Int32Array(n), thr = new Float32Array(n).fill(-Infinity);
    for (let i = 0; i < n; i++) {
      if (!valid[i]) continue;
      const g = cellComp[i]; resolve(g);
      lab0[i] = rNode[g]; if (rNode[g] > 0) thr[i] = rThr[g];
    }

    // 4) escoamento superficial: descida mais íngreme no terreno até um mínimo; destino = nó da região
    const rec2 = new Int32Array(n).fill(-1);
    for (let i = 0; i < n; i++) {
      if (!valid[i]) continue;
      const r = (i / W) | 0, col = i - r * W;
      let best = 0, bj = -1;
      for (let dr = -1; dr <= 1; dr++) for (let dc = -1; dc <= 1; dc++) {
        if (!dr && !dc) continue;
        const rr = r + dr, cc = col + dc;
        if (rr < 0 || cc < 0 || rr >= H || cc >= W) continue;
        const j = rr * W + cc;
        if (!valid[j]) continue;
        const s = (z[i] - z[j]) / (dr && dc ? Math.SQRT2 : 1);
        if (s > best) { best = s; bj = j; }
      }
      rec2[i] = bj;
    }
    const dest = new Int32Array(n).fill(-2), stk = new Int32Array(n);
    const destCell = (x) => {
      let cur = x, sp = 0, res = 0;
      for (let guard = 0; guard < 4 * n; guard++) {
        if (dest[cur] !== -2) { res = dest[cur]; break; }
        stk[sp++] = cur;
        const r = rec2[cur];
        if (r >= 0) { cur = r; continue; }
        const g = cellComp[cur]; resolve(g);
        if (rNode[g] > 0) { res = rNode[g]; break; }
        if (rRed[g] < 0) { res = 0; break; }
        cur = rRed[g];
      }
      for (let k = 0; k < sp; k++) dest[stk[k]] = res;
      return res;
    };
    const catchD = new Float64Array(M + 1);
    for (let i = 0; i < n; i++) if (valid[i]) catchD[destCell(i)] += A;
    for (let id = 1; id <= M; id++) {
      const N = nodes[id];
      N.target = N.outletNb >= 0 ? destCell(N.outletNb) : 0;
      if (N.target === id) N.target = 0;
      // caminho do transbordamento: sela -> vizinho -> morro abaixo até a próxima poça (ou mínimo)
      const path = [N.outlet];
      let cur = N.outletNb;
      for (let s = 0; cur >= 0 && s < n; s++) {
        path.push(cur);
        if (lab0[cur] > 0 && lab0[cur] !== id) break;
        cur = rec2[cur];
      }
      N.spillPath = Int32Array.from(path);
    }

    // 5) renumera por capacidade (maior = #1), monta curvas cota×volume×área
    const ownCnt = new Int32Array(M + 2);
    for (let q = 0; q < nValid; q++) { const c = order[q]; const g = cellComp[c]; if (compNode[g] >= 0 && nodes[compNode[g]].root === g) ownCnt[compNode[g] + 1]++; }
    for (let k = 1; k <= M + 1; k++) ownCnt[k] += ownCnt[k - 1];
    const ownStart = ownCnt.slice(), ownZ = new Float64Array(ownCnt[M + 1]), fillp = ownCnt.slice();
    for (let q = 0; q < nValid; q++) { const c = order[q]; const g = cellComp[c]; if (compNode[g] >= 0 && nodes[compNode[g]].root === g) ownZ[fillp[compNode[g]]++] = z[c]; }
    const groups = Array.from({ length: M + 1 }, () => new Map());
    const bbox = Array.from({ length: M + 1 }, () => [H, W, 0, 0]);
    for (let i = 0; i < n; i++) {
      const id = lab0[i]; if (id <= 0) continue;
      const b = bbox[id], r = (i / W) | 0, col = i - r * W;
      if (r < b[0]) b[0] = r; if (col < b[1]) b[1] = col; if (r + 1 > b[2]) b[2] = r + 1; if (col + 1 > b[3]) b[3] = col + 1;
      if (thr[i] > -Infinity) { const m = groups[id]; const g = m.get(thr[i]) || { n: 0, S: 0 }; g.n++; g.S += z[i]; m.set(thr[i], g); }
    }
    // pré-ordem (pais antes dos filhos) a partir das raízes
    const pre = [];
    const rootsList = []; for (let id = 1; id <= M; id++) if (!nodes[id].parent) rootsList.push(id);
    const st = rootsList.slice().reverse();
    while (st.length) { const id = st.pop(); pre.push(id); for (const ch of nodes[id].children) st.push(ch); }
    for (let k = pre.length - 1; k >= 0; k--) { // de baixo para cima
      const N = nodes[pre[k]];
      N.minZ = N.leaf ? N.base : Math.min(...N.children.map((ch) => nodes[ch].minZ));
      N.catchSub = catchD[N.id] + N.children.reduce((s, ch) => s + nodes[ch].catchSub, 0);
      for (const ch of N.children) { const a = bbox[N.id], b = bbox[ch]; a[0] = Math.min(a[0], b[0]); a[1] = Math.min(a[1], b[1]); a[2] = Math.max(a[2], b[2]); a[3] = Math.max(a[3], b[3]); }
      const oz = ownZ.subarray(ownStart[N.id], ownStart[N.id + 1]);
      const cs = new Float64Array(oz.length + 1); for (let k2 = 0; k2 < oz.length; k2++) cs[k2 + 1] = cs[k2] + oz[k2];
      let chN = 0, chS = 0; for (const ch of N.children) { chN += nodes[ch].nAll; chS += nodes[ch].SAll; }
      const gl = [...groups[N.id].entries()].map(([t, g]) => [t, g.n, g.S]);
      const VA = (L) => {
        let nv = chN, sv = chS;
        for (const [t, gn, gs] of gl) if (t <= L) { nv += gn; sv += gs; }
        let lo = 0, hi = oz.length; while (lo < hi) { const m = (lo + hi) >> 1; if (oz[m] < L) lo = m + 1; else hi = m; }
        nv += lo; sv += cs[lo];
        return [Math.max(0, A * (nv * L - sv)), A * nv];
      };
      const dz = N.top - N.base;
      const npts = Math.min(maxPts, Math.max(6, Math.ceil(dz / step) + 1));
      const cz = [], cv = [], ca = [];
      for (let k2 = 0; k2 < npts; k2++) {
        const L = N.base + (dz * k2) / (npts - 1);
        const [v, a] = VA(L);
        cz.push(L); cv.push(k2 && v < cv[k2 - 1] ? cv[k2 - 1] : v); ca.push(a);
      }
      N.curve = { z: cz, v: cv, a: ca };
      N.cap = cv[cv.length - 1];
      N.v0 = cv[0];
      N.band = Math.max(0, N.cap - N.v0);
    }
    // renumeração
    const ids = []; for (let id = 1; id <= M; id++) ids.push(id);
    ids.sort((a, b) => nodes[b].cap - nodes[a].cap);
    const map = new Int32Array(M + 1); ids.forEach((old, k) => { map[old] = k + 1; });
    const lab = new Int32Array(n), destN = new Int32Array(n);
    for (let i = 0; i < n; i++) { lab[i] = lab0[i] > 0 ? map[lab0[i]] : 0; destN[i] = valid[i] ? (dest[i] > 0 ? map[dest[i]] : 0) : 0; }
    const basins = ids.map((old) => {
      const N = nodes[old];
      return {
        id: map[old], leaf: N.leaf, parent: N.parent ? map[N.parent] : 0, children: N.children.map((c) => map[c]),
        base_z: N.base, spill_z: N.top, min_z: N.minZ, max_depth: N.top - N.minZ,
        capacity_m3: N.cap, v0: N.v0, band_m3: N.band, max_area_m2: N.curve.a[N.curve.a.length - 1],
        catch_direct_m2: catchD[old], catchment_m2: N.catchSub,
        downstream: N.target > 0 ? map[N.target] : 0,
        spill_path: N.spillPath, bbox_rc: bbox[old], curve: N.curve,
      };
    });
    const preNew = pre.map((old) => map[old]);
    return {
      lab, thr, dest: destN,
      meta: {
        cell_area_m2: A,
        valid_area_m2: nValid * A,
        outside_catchment_m2: catchD[0],
        total_capacity_m3: basins.reduce((s, b) => s + (b.parent ? 0 : b.capacity_m3), 0),
        basins,
        preorder: preNew,
      },
    };
  }

  /* rede de escoamento para desenho e área drenada.
     Área drenada por fluxo em múltiplas direções (MFD, Freeman 1991, expoente 1,1): cada célula divide a água
     entre todas as vizinhas mais baixas, na proporção da declividade. Em cristas e encostas a água se espalha e
     é recolhida pelos sulcos (carreadores, trilhas de roda), o que o D8 (uma única vizinha) não captura.
     Em planos da superfície preenchida segue a árvore do Priority-Flood. A água para ao entrar numa poça.
     As linhas seguem, a cada passo, a vizinha mais baixa com maior área drenada (o "canal"). */
  const MFD_P = 1.1;
  function flowNet(z, lab, W, H, res) {
    const n = W * H, A = res * res, valid = new Uint8Array(n);
    for (let i = 0; i < n; i++) if (z[i] === z[i]) valid[i] = 1;
    const { filled, parent, orderList, count } = priorityFlood(z, valid, W, H);
    const acc = new Float32Array(n);
    for (let i = 0; i < n; i++) if (valid[i]) acc[i] = A;
    const nb = new Int32Array(8), wt = new Float64Array(8);
    // ordem inversa do Priority-Flood = cota preenchida não crescente; o pai (mesma cota) vem depois
    for (let k = count - 1; k >= 0; k--) {
      const i = orderList[k];
      if (lab[i]) continue;
      const r = (i / W) | 0, c = i - r * W, fi = filled[i];
      let m = 0, tot = 0;
      for (let dr = -1; dr <= 1; dr++) for (let dc = -1; dc <= 1; dc++) {
        if (!dr && !dc) continue;
        const rr = r + dr, cc = c + dc;
        if (rr < 0 || cc < 0 || rr >= H || cc >= W) continue;
        const j = rr * W + cc;
        if (!valid[j]) continue;
        const diag = dr && dc;
        const s = (fi - filled[j]) / ((diag ? Math.SQRT2 : 1) * res);
        if (s <= 0) continue;
        const w = Math.pow(s, MFD_P) * (diag ? 0.354 : 0.5);   // comprimento de contorno
        nb[m] = j; wt[m++] = w; tot += w;
      }
      if (m === 0) { const p = parent[i]; if (p >= 0) acc[p] += acc[i]; continue; }
      const a = acc[i] / tot;
      for (let q = 0; q < m; q++) acc[nb[q]] += a * wt[q];
    }
    // receptor de desenho: vizinha estritamente mais baixa com maior área drenada; sem ela, o pai (acíclico)
    const rec = new Int32Array(n).fill(-1);
    for (let r = 0; r < H; r++) for (let c = 0; c < W; c++) {
      const i = r * W + c;
      if (!valid[i]) continue;
      const fi = filled[i];
      let bj = -1, ba = -1;
      for (let dr = -1; dr <= 1; dr++) for (let dc = -1; dc <= 1; dc++) {
        if (!dr && !dc) continue;
        const rr = r + dr, cc = c + dc;
        if (rr < 0 || cc < 0 || rr >= H || cc >= W) continue;
        const j = rr * W + cc;
        if (valid[j] && filled[j] < fi && acc[j] > ba) { ba = acc[j]; bj = j; }
      }
      rec[i] = bj >= 0 ? bj : parent[i];
    }
    // área acumulada ao longo dos próprios caminhos (árvore): concentra a água nas linhas, que ficam limpas
    // (sem feixes paralelos) e seguem os sulcos indicados pelo MFD
    const accTree = new Float32Array(n);
    for (let i = 0; i < n; i++) if (valid[i]) accTree[i] = A;
    for (let k = count - 1; k >= 0; k--) { const i = orderList[k], r = rec[i]; if (r >= 0 && !lab[i]) accTree[r] += accTree[i]; }
    return { rec, acc: accTree, accMFD: acc };
  }

  /* ======================================================================
     SIMULAÇÃO fill-spill-merge para uma lâmina de chuva efetiva (m)
     ====================================================================== */
  function simulate(meta, depth) {
    const B = meta.basins, M = B.length;
    const byId = meta._byId || (meta._byId = (() => { const a = new Array(M + 1); for (const b of B) a[b.id] = b; return a; })());
    const pending = new Float64Array(M + 1), stored = new Float64Array(M + 1), spill = new Float64Array(M + 1);
    const full = new Uint8Array(M + 1), fullCh = new Int32Array(M + 1);
    let lost = depth * meta.outside_catchment_m2;
    const stack = [];
    for (const b of B) { pending[b.id] = depth * b.catch_direct_m2; if (pending[b.id] > 0) stack.push(b.id); }
    const allFull = (P) => fullCh[P] === byId[P].children.length;
    const firstNonFull = (P) => { for (const c of byId[P].children) if (!full[c]) return c; return 0; };
    const childUnder = (P, T) => { while (T > 0 && byId[T].parent !== P) T = byId[T].parent; return T; };
    const put = (id, w) => { pending[id] += w; stack.push(id); };
    let guard = 0;
    while (stack.length && guard++ < 200 * M + 10000) {
      const X = stack.pop();
      let w = pending[X];
      if (!(w > 0)) continue;
      pending[X] = 0;
      const bx = byId[X];
      if (!bx.leaf && !allFull(X)) { put(firstNonFull(X), w); continue; }
      const take = Math.min(w, bx.band_m3 - stored[X]);
      if (take > 0) { stored[X] += take; w -= take; }
      if (!full[X] && stored[X] >= bx.band_m3 - 1e-9) { full[X] = 1; if (bx.parent) fullCh[bx.parent]++; }
      if (w <= 1e-12) continue;
      const P = bx.parent;
      if (P) {
        if (allFull(P)) { put(P, w); continue; }
        spill[X] += w;
        const T = bx.downstream, S = T ? childUnder(P, T) : 0;
        if (S && !full[S]) put(T, w); else put(firstNonFull(P), w);
      } else {
        spill[X] += w;
        if (bx.downstream) put(bx.downstream, w); else lost += w;
      }
    }
    // níveis: próprio (se o nó tem água "solta") e efetivo (o do ancestral que já uniu os filhos)
    const level = new Float64Array(M + 1).fill(NaN), sub = new Float64Array(M + 1);
    for (const b of B) {
      const id = b.id;
      if (b.leaf) { if (stored[id] > 0) level[id] = levelOf(b.curve, stored[id]); }
      else if (allFull(id)) level[id] = levelOf(b.curve, b.v0 + stored[id]);
    }
    const eff = new Float64Array(M + 1).fill(NaN);
    for (const id of meta.preorder) { const P = byId[id].parent; eff[id] = P && allFull(P) ? eff[P] : level[id]; }
    for (let k = meta.preorder.length - 1; k >= 0; k--) {
      const id = meta.preorder[k]; const b = byId[id];
      sub[id] = stored[id] + (b.leaf ? 0 : b.children.reduce((s, c) => s + sub[c], 0));
      if (!b.leaf && allFull(id)) sub[id] = b.v0 + stored[id];
    }
    let totStored = 0, nFull = 0, nWet = 0;
    for (const b of B) {
      totStored += stored[b.id];
      if (spill[b.id] > 0) nFull++;
      const P = b.parent;
      if (level[b.id] === level[b.id] && !(P && allFull(P))) nWet++;
    }
    return { stored: sub, band: stored, level: eff, own: level, overflow: spill, totStored, lost, full: nFull, wet: nWet, mergedUp: (id) => { const P = byId[id].parent; return !!(P && allFull(P)); } };
  }
  function levelOf(curve, v) {
    const V = curve.v, Z = curve.z;
    if (v <= V[0]) return Z[0];
    if (v >= V[V.length - 1]) return Z[Z.length - 1];
    let lo = 0, hi = V.length - 1;
    while (hi - lo > 1) { const m = (lo + hi) >> 1; if (V[m] <= v) lo = m; else hi = m; }
    return Z[lo] + ((v - V[lo]) / (V[hi] - V[lo] || 1)) * (Z[hi] - Z[lo]);
  }

  /**
   * files: { dtm: File, dsm?: File, cmp?: File, ortho?: File }
   * opt: { res, minDepth, minVolume, step, maxCurvePoints, name }
   */
  async function build(files, opt, progress) {
    const say = async (m) => { progress(m); await tick(); };
    await say('Lendo cabeçalhos…');
    const dtmI = await GeoTIFF.open(files.dtm);
    checkDEM(dtmI, 'MDT');
    const extra = [];
    if (files.dsm) { const i = await GeoTIFF.open(files.dsm); checkDEM(i, 'MDS'); checkCRS(i, dtmI, 'MDS'); extra.push(['mds', 'Superfície real (MDS)', i]); }
    if (files.cmp) { const i = await GeoTIFF.open(files.cmp); checkDEM(i, 'MDT de comparação'); checkCRS(i, dtmI, 'MDT de comparação'); extra.push(['cmp', 'Comparação (2º MDT)', i]); }
    const orthoI = files.ortho ? await GeoTIFF.open(files.ortho) : null;
    if (orthoI) checkCRS(orthoI, dtmI, 'Ortomosaico');

    const g = dtmI.geo;
    const res = Math.max(opt.res, Math.abs(g.sx));
    const W = Math.ceil((g.x1 - g.x0) / res), H = Math.ceil((g.y0 - g.y1) / res);
    if (W * H > 25e6) throw new Error(`Grade muito grande (${W}×${H}). Aumente a resolução (m/px).`);
    const grid = { W, H, res, left: g.x0, top: g.y0, right: g.x0 + W * res, bottom: g.y0 - H * res };
    const crs = dtmI.epsg ? `EPSG:${dtmI.epsg}` : 'CRS do MDT';

    const project = {
      name: opt.name || files.dtm.name.replace(/[-_ ]?(dtm|mdt).*$/i, '') || 'Projeto',
      version: 2,
      grid: { width: W, height: H, res, crs, epsg: dtmI.epsg || null, bounds: [grid.left, grid.bottom, grid.right, grid.top] },
      layers: {},
      ortho: null,
    };
    const layers = {};
    for (const [key, label, info] of [['mdt', 'Terreno natural (MDT)', dtmI], ...extra]) {
      const tag = key.toUpperCase();
      const z = await resampleDEM(info, grid, say, tag);
      await say(`${tag}: montando a hierarquia de depressões…`);
      const t0 = performance.now();
      const r = analyse(z, W, H, res, opt);
      await say(`${tag}: traçando os caminhos da água…`);
      const flow = flowNet(z, r.lab, W, H, res);
      console.log(`${tag}: ${r.meta.basins.length} nós em ${(performance.now() - t0).toFixed(0)} ms`);
      layers[key] = { meta: r.meta, W, H, z, lab: r.lab, thr: r.thr, dest: r.dest, flow };
      project.layers[key] = { label };
    }
    let ortho = null;
    if (orthoI) {
      await say('Ortomosaico: lendo…');
      const o = await resampleOrtho(orthoI, grid, say);
      ortho = o.canvas;
      project.ortho = { width: o.width, height: o.height, res: o.res };
    }
    return { project, layers, ortho };
  }

  /* para projetos já processados em Python: refaz a análise a partir do heightmap */
  function analyseGrid(z, W, H, res, opt) {
    const r = analyse(z, W, H, res, opt);
    return { ...r, flow: flowNet(z, r.lab, W, H, res) };
  }

  return { build, analyseGrid, simulate, levelOf };
})();
