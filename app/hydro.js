'use strict';
/* Pré-processamento no navegador — mesmo modelo do preprocess.py:
   reamostragem (média por célula), Priority-Flood com árvore de inundação, bacias 8-conectadas,
   área de contribuição, bacia de jusante e curvas cota×área×volume. */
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

  /* Direção de escoamento: vizinho de maior declividade com cota preenchida estritamente menor;
     em áreas planas (inclusive depressões preenchidas) segue a árvore de inundação. Sempre acíclico. */
  function receivers(filled, parent, valid, W, H) {
    const n = W * H, rec = new Int32Array(n);
    for (let r = 0; r < H; r++) for (let c = 0; c < W; c++) {
      const i = r * W + c;
      if (!valid[i]) { rec[i] = -1; continue; }
      const fi = filled[i];
      let best = 0, bj = -1;
      for (let dr = -1; dr <= 1; dr++) for (let dc = -1; dc <= 1; dc++) {
        if (!dr && !dc) continue;
        const rr = r + dr, cc = c + dc;
        if (rr < 0 || cc < 0 || rr >= H || cc >= W) continue;
        const j = rr * W + cc;
        if (!valid[j]) continue;
        const s = (fi - filled[j]) / (dr && dc ? Math.SQRT2 : 1);
        if (s > best) { best = s; bj = j; }
      }
      rec[i] = bj >= 0 ? bj : parent[i];
    }
    return rec;
  }

  /* bacia de destino de cada célula, área de contribuição, exutórios, rede de escoamento e
     caminho de transbordamento de cada bacia. lab = bacias mantidas (1..nb). */
  function flowFields(pf, valid, lab, W, H, A, nb) {
    const { filled, parent, orderList, count } = pf;
    const n = W * H;
    const rec = receivers(filled, parent, valid, W, H);
    // destino seguindo o escoamento (receptores são sempre processados antes, na ordem do Priority-Flood)
    const catchLab = new Uint16Array(n);
    const catchment = new Float64Array(nb + 1);
    const entry = new Int32Array(nb + 1).fill(-1), entryK = new Int32Array(nb + 1).fill(-1);
    for (let k = 0; k < count; k++) {
      const i = orderList[k], l = lab[i], p = parent[i], r = rec[i];
      catchLab[i] = l > 0 ? l : r < 0 ? 0 : catchLab[r];
      catchment[catchLab[i]] += A;
      if (l > 0 && entry[l] < 0 && p >= 0 && lab[p] !== l) { entry[l] = i; entryK[l] = k; }
    }
    const downstream = new Int32Array(nb + 1);
    for (let b = 1; b <= nb; b++) if (entry[b] >= 0) downstream[b] = catchLab[parent[entry[b]]];
    // área acumulada a montante (m²); a água para ao chegar numa bacia
    const acc = new Float32Array(n);
    for (let i = 0; i < n; i++) if (valid[i]) acc[i] = A;
    for (let k = count - 1; k >= 0; k--) {
      const i = orderList[k], r = rec[i];
      if (r >= 0 && !lab[i]) acc[r] += acc[i];
    }
    // caminho de transbordamento: entrada -> ponto de extravasamento -> ... -> próxima bacia ou fora da área
    const spill = new Array(nb + 1).fill(null);
    for (let b = 1; b <= nb; b++) {
      if (entry[b] < 0) continue;
      const path = [entry[b], parent[entry[b]]];
      let c = parent[entry[b]];
      for (let s = 0; s < n; s++) {
        const r = rec[c];
        if (r < 0) break;
        path.push(r);
        if (lab[r] > 0) break;
        c = r;
      }
      spill[b] = Int32Array.from(path);
    }
    return { catchment, entry, entryK, downstream, flow: { rec, acc, catchLab, spill } };
  }

  /* para projetos já processados (carregados do disco): recalcula só o escoamento */
  function flowFor(z, lab, W, H, res) {
    const n = W * H, valid = new Uint8Array(n);
    let nb = 0;
    for (let i = 0; i < n; i++) { if (z[i] === z[i]) valid[i] = 1; if (lab[i] > nb) nb = lab[i]; }
    const pf = priorityFlood(z, valid, W, H);
    return flowFields(pf, valid, lab, W, H, res * res, nb).flow;
  }

  function analyse(z, W, H, res, opt) {
    const n = W * H, A = res * res;
    const valid = new Uint8Array(n);
    let nValid = 0;
    for (let i = 0; i < n; i++) if (z[i] === z[i]) { valid[i] = 1; nValid++; }
    if (!nValid) throw new Error('nenhum pixel válido na grade');
    const { filled, parent, orderList, count } = priorityFlood(z, valid, W, H);

    // componentes 8-conectados de (preenchido - original) > 0
    const lab0 = new Int32Array(n), stack = new Int32Array(n);
    let n0 = 0;
    const isDep = (i) => valid[i] && filled[i] - z[i] > 1e-4;
    for (let s = 0; s < n; s++) {
      if (lab0[s] || !isDep(s)) continue;
      n0++;
      let sp = 0; stack[sp++] = s; lab0[s] = n0;
      while (sp) {
        const i = stack[--sp], r = (i / W) | 0, c = i - r * W;
        for (let dr = -1; dr <= 1; dr++) for (let dc = -1; dc <= 1; dc++) {
          const rr = r + dr, cc = c + dc;
          if (rr < 0 || cc < 0 || rr >= H || cc >= W) continue;
          const j = rr * W + cc;
          if (!lab0[j] && isDep(j)) { lab0[j] = n0; stack[sp++] = j; }
        }
      }
    }
    const cnt = new Float64Array(n0 + 1), cap = new Float64Array(n0 + 1), maxd = new Float64Array(n0 + 1);
    for (let i = 0; i < n; i++) {
      const l = lab0[i]; if (!l) continue;
      const d = filled[i] - z[i];
      cnt[l]++; cap[l] += d * A; if (d > maxd[l]) maxd[l] = d;
    }
    let ids = [];
    for (let l = 1; l <= n0; l++) if (maxd[l] >= opt.minDepth && cap[l] >= opt.minVolume) ids.push(l);
    ids.sort((a, b) => cap[b] - cap[a]);
    ids = ids.slice(0, 65535);
    const remap = new Int32Array(n0 + 1);
    ids.forEach((l, k) => { remap[l] = k + 1; });
    const nb = ids.length;
    const lab = new Uint16Array(n);
    for (let i = 0; i < n; i++) lab[i] = remap[lab0[i]];

    const fl = flowFields({ filled, parent, orderList, count }, valid, lab, W, H, A, nb);
    const { catchment, entry, entryK, downstream } = fl;
    const topoIds = []; for (let b = 1; b <= nb; b++) topoIds.push(b);
    topoIds.sort((a, b) => entryK[b] - entryK[a]);
    const topo = new Int32Array(nb + 1);
    topoIds.forEach((b, k) => { topo[b] = k; });

    // agrupa células por bacia
    const start = new Int32Array(nb + 2);
    for (let i = 0; i < n; i++) start[lab[i] + 1]++;
    for (let b = 1; b <= nb + 1; b++) start[b] += start[b - 1];
    const fillp = start.slice(), cells = new Int32Array(n);
    for (let i = 0; i < n; i++) cells[fillp[lab[i]]++] = i;

    const basins = [];
    for (let b = 1; b <= nb; b++) {
      const s = start[b], e = start[b + 1];
      const zs = new Float64Array(e - s);
      let r0 = H, c0 = W, r1 = 0, c1 = 0;
      for (let j = s; j < e; j++) {
        const i = cells[j]; zs[j - s] = z[i];
        const r = (i / W) | 0, c = i - r * W;
        if (r < r0) r0 = r; if (r > r1) r1 = r; if (c < c0) c0 = c; if (c > c1) c1 = c;
      }
      zs.sort();
      const zmin = zs[0], spill = filled[cells[s]], dz = spill - zmin;
      const npts = Math.min(opt.maxCurvePoints, Math.max(8, Math.ceil(dz / opt.step) + 1));
      const cs = new Float64Array(zs.length + 1);
      for (let k = 0; k < zs.length; k++) cs[k + 1] = cs[k] + zs[k];
      const cz = [], cv = [], ca = [];
      for (let q = 0; q < npts; q++) {
        const L = zmin + (dz * q) / (npts - 1);
        let lo = 0, hi = zs.length;
        while (lo < hi) { const m = (lo + hi) >> 1; if (zs[m] < L) lo = m + 1; else hi = m; }
        cz.push(L); cv.push(q === 0 ? 0 : A * (lo * L - cs[lo])); ca.push(lo * A);
      }
      const ec = entry[b];
      basins.push({
        id: b, spill_z: spill, min_z: zmin, max_depth: dz,
        capacity_m3: cv[cv.length - 1], max_area_m2: zs.length * A, catchment_m2: catchment[b],
        downstream: downstream[b], topo: topo[b],
        spill_rc: ec >= 0 ? [(ec / W) | 0, ec % W] : null,
        bbox_rc: [r0, c0, r1 + 1, c1 + 1],
        curve: { z: cz, v: cv, a: ca },
      });
    }
    return {
      lab,
      flow: fl.flow,
      meta: {
        cell_area_m2: A,
        valid_area_m2: nValid * A,
        outside_catchment_m2: catchment[0],
        total_capacity_m3: basins.reduce((s, b) => s + b.capacity_m3, 0),
        basins,
      },
    };
  }

  /**
   * files: { dtm: File, dsm?: File, ortho?: File }
   * opt: { res, minDepth, minVolume, step, maxCurvePoints, name }
   */
  async function build(files, opt, progress) {
    const say = async (m) => { progress(m); await tick(); };
    await say('Lendo cabeçalhos…');
    const dtmI = await GeoTIFF.open(files.dtm);
    checkDEM(dtmI, 'MDT');
    const dsmI = files.dsm ? await GeoTIFF.open(files.dsm) : null;
    if (dsmI) { checkDEM(dsmI, 'MDS'); checkCRS(dsmI, dtmI, 'MDS'); }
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
      version: 1,
      grid: { width: W, height: H, res, crs, bounds: [grid.left, grid.bottom, grid.right, grid.top] },
      layers: {},
      ortho: null,
    };
    const layers = {};
    const surf = [['mdt', 'Terreno natural (MDT)', dtmI]];
    if (dsmI) surf.push(['mds', 'Superfície real (MDS)', dsmI]);
    for (const [key, label, info] of surf) {
      const tag = key.toUpperCase();
      const z = await resampleDEM(info, grid, say, tag);
      await say(`${tag}: preenchendo depressões e calculando bacias…`);
      const t0 = performance.now();
      const r = analyse(z, W, H, res, opt);
      console.log(`${tag}: ${r.meta.basins.length} bacias em ${(performance.now() - t0).toFixed(0)} ms`);
      layers[key] = { meta: r.meta, W, H, z, lab: r.lab, flow: r.flow };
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

  return { build, flowFor };
})();
