'use strict';
/* Leitor de GeoTIFF mínimo, sem dependências.
   Suporta: TIFF clássico e BigTIFF, strips e tiles, planar 1/2,
   compressão none / LZW / Deflate / PackBits / JPEG (baseline), predictor 1/2/3,
   amostras uint/int/float de 8-64 bits. Lê o arquivo em pedaços (File.slice), sem carregar tudo na memória. */
const GeoTIFF = (() => {
  const TYPE_SIZE = { 1: 1, 2: 1, 3: 2, 4: 4, 5: 8, 6: 1, 7: 1, 8: 2, 9: 4, 10: 8, 11: 4, 12: 8, 13: 4, 16: 8, 17: 8, 18: 8 };

  async function readBytes(file, off, len) {
    return new Uint8Array(await file.slice(off, off + len).arrayBuffer());
  }

  function readValues(dv, o, type, count, le) {
    const out = [];
    switch (type) {
      case 2: {
        let s = '';
        for (let i = 0; i < count; i++) { const c = dv.getUint8(o + i); if (c) s += String.fromCharCode(c); }
        return s;
      }
      case 1: case 6: case 7:
        return new Uint8Array(dv.buffer.slice(dv.byteOffset + o, dv.byteOffset + o + count));
      case 3: for (let i = 0; i < count; i++) out.push(dv.getUint16(o + 2 * i, le)); break;
      case 8: for (let i = 0; i < count; i++) out.push(dv.getInt16(o + 2 * i, le)); break;
      case 4: case 13: for (let i = 0; i < count; i++) out.push(dv.getUint32(o + 4 * i, le)); break;
      case 9: for (let i = 0; i < count; i++) out.push(dv.getInt32(o + 4 * i, le)); break;
      case 11: for (let i = 0; i < count; i++) out.push(dv.getFloat32(o + 4 * i, le)); break;
      case 12: for (let i = 0; i < count; i++) out.push(dv.getFloat64(o + 8 * i, le)); break;
      case 5: for (let i = 0; i < count; i++) out.push(dv.getUint32(o + 8 * i, le) / dv.getUint32(o + 8 * i + 4, le)); break;
      case 10: for (let i = 0; i < count; i++) out.push(dv.getInt32(o + 8 * i, le) / dv.getInt32(o + 8 * i + 4, le)); break;
      case 16: case 18: for (let i = 0; i < count; i++) out.push(Number(dv.getBigUint64(o + 8 * i, le))); break;
      case 17: for (let i = 0; i < count; i++) out.push(Number(dv.getBigInt64(o + 8 * i, le))); break;
      default: return null;
    }
    return out;
  }

  async function open(file) {
    const hdr = await readBytes(file, 0, 16);
    if (hdr.length < 8) throw new Error(`${file.name}: arquivo vazio`);
    const le = hdr[0] === 0x49;
    if (!le && hdr[0] !== 0x4d) throw new Error(`${file.name}: não é um arquivo TIFF`);
    const hv = new DataView(hdr.buffer);
    const magic = hv.getUint16(2, le);
    const big = magic === 43;
    if (magic !== 42 && !big) throw new Error(`${file.name}: cabeçalho TIFF inválido`);
    const ifdOff = big ? Number(hv.getBigUint64(8, le)) : hv.getUint32(4, le);
    const cntSize = big ? 8 : 2, entSize = big ? 20 : 12, inl = big ? 8 : 4;
    const cb = await readBytes(file, ifdOff, cntSize);
    const cdv = new DataView(cb.buffer);
    const n = big ? Number(cdv.getBigUint64(0, le)) : cdv.getUint16(0, le);
    const ents = await readBytes(file, ifdOff + cntSize, n * entSize);
    const ed = new DataView(ents.buffer);
    const tags = {};
    for (let i = 0; i < n; i++) {
      const o = i * entSize;
      const tag = ed.getUint16(o, le), type = ed.getUint16(o + 2, le);
      const count = big ? Number(ed.getBigUint64(o + 4, le)) : ed.getUint32(o + 4, le);
      const size = (TYPE_SIZE[type] || 1) * count;
      const vo = o + (big ? 12 : 8);
      if (size <= inl) tags[tag] = readValues(ed, vo, type, count, le);
      else {
        const off = big ? Number(ed.getBigUint64(vo, le)) : ed.getUint32(vo, le);
        const b = await readBytes(file, off, size);
        tags[tag] = readValues(new DataView(b.buffer), 0, type, count, le);
      }
    }
    return makeInfo(file, tags, le);
  }

  function parseGeoKeys(k) {
    const keys = {};
    if (!k) return keys;
    for (let i = 4; i + 3 < k.length; i += 4) if (k[i + 1] === 0) keys[k[i]] = k[i + 3];
    return keys;
  }

  function makeInfo(file, tags, le) {
    const g = (t, d) => (tags[t] !== undefined && tags[t] !== null ? tags[t] : d);
    const width = g(256)[0], height = g(257)[0];
    const tiled = tags[322] !== undefined;
    const info = {
      file, le, tags, width, height,
      bps: g(258, [1])[0],
      compression: g(259, [1])[0],
      photometric: g(262, [1])[0],
      spp: g(277, [1])[0],
      planar: g(284, [1])[0],
      predictor: g(317, [1])[0],
      sampleFormat: g(339, [1])[0],
      tiled,
      tw: tiled ? g(322)[0] : width,
      th: tiled ? g(323)[0] : Math.min(height, g(278, [height])[0]),
      offsets: tiled ? g(324) : g(273),
      counts: tiled ? g(325) : g(279),
      extraSamples: g(338, []),
      jpegTables: g(347, null),
      nodata: tags[42113] !== undefined ? parseFloat(tags[42113]) : null,
    };
    if (!info.offsets) throw new Error(`${file.name}: TIFF sem dados de imagem`);
    const geo = parseGeoKeys(g(34735, null));
    info.epsg = geo[3072] || geo[2048] || null;
    info.projected = !!geo[3072] || geo[1024] === 1;
    info.geographic = !geo[3072] && (geo[1024] === 2 || !!geo[2048]);
    const scale = g(33550, null), tie = g(33922, null), mt = g(34264, null);
    let x0, y0, sx, sy;
    if (scale && tie) {
      sx = scale[0]; sy = scale[1];
      x0 = tie[3] - tie[0] * sx; y0 = tie[4] + tie[1] * sy;
    } else if (mt) {
      if (Math.abs(mt[1]) > 1e-12 || Math.abs(mt[4]) > 1e-12) throw new Error(`${file.name}: raster rotacionado não suportado`);
      sx = mt[0]; sy = -mt[5]; x0 = mt[3]; y0 = mt[7];
    } else throw new Error(`${file.name}: arquivo sem georreferenciamento (não é GeoTIFF)`);
    if (geo[1025] === 2) { x0 -= sx / 2; y0 += sy / 2; } // PixelIsPoint
    info.geo = { x0, y0, sx, sy, x1: x0 + width * sx, y1: y0 - height * sy };
    info.chunksAcross = Math.ceil(width / info.tw);
    info.chunksDown = Math.ceil(height / info.th);
    return info;
  }

  /* -------------------------------------------------- descompressão */
  async function inflate(bytes) {
    const s = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate'));
    return new Uint8Array(await new Response(s).arrayBuffer());
  }

  function lzw(input) {
    const pre = new Int32Array(4096), suf = new Uint8Array(4096), len = new Int32Array(4096), first = new Uint8Array(4096);
    for (let i = 0; i < 256; i++) { pre[i] = -1; suf[i] = i; len[i] = 1; first[i] = i; }
    let out = new Uint8Array(Math.max(1024, input.length * 4)), op = 0;
    let bitPos = 0, nbits = 9, next = 258, prev = -1;
    const totalBits = input.length * 8;
    const write = (code) => {
      const l = len[code];
      if (op + l > out.length) { const o2 = new Uint8Array((out.length + l) * 2); o2.set(out); out = o2; }
      let c = code;
      for (let k = l - 1; k >= 0; k--) { out[op + k] = suf[c]; c = pre[c]; }
      op += l;
    };
    const add = (p, b) => {
      if (next >= 4096) return;
      pre[next] = p; suf[next] = b; len[next] = len[p] + 1; first[next] = first[p]; next++;
    };
    while (bitPos + nbits <= totalBits) {
      const by = bitPos >> 3;
      const w24 = (input[by] << 16) | ((input[by + 1] || 0) << 8) | (input[by + 2] || 0);
      const code = (w24 >>> (24 - (bitPos & 7) - nbits)) & ((1 << nbits) - 1);
      bitPos += nbits;
      if (code === 257) break;
      if (code === 256) { nbits = 9; next = 258; prev = -1; continue; }
      if (prev === -1) { write(code); prev = code; continue; }
      if (code < next) { write(code); add(prev, first[code]); } else { add(prev, first[prev]); write(code); }
      prev = code;
      if (next >= (1 << nbits) - 1 && nbits < 12) nbits++;
    }
    return out.subarray(0, op);
  }

  function packbits(input) {
    const out = [];
    for (let i = 0; i < input.length;) {
      const n = (input[i++] << 24) >> 24;
      if (n >= 0) { for (let k = 0; k <= n; k++) out.push(input[i++]); }
      else if (n !== -128) { const b = input[i++]; for (let k = 0; k < 1 - n; k++) out.push(b); }
    }
    return new Uint8Array(out);
  }

  /* -------------------------------------------------- leitura de um bloco (strip/tile) */
  function typedFor(bps, fmt, buf, len) {
    if (fmt === 3) return bps === 64 ? new Float64Array(buf, 0, len) : new Float32Array(buf, 0, len);
    if (fmt === 2) return bps === 8 ? new Int8Array(buf, 0, len) : bps === 16 ? new Int16Array(buf, 0, len) : new Int32Array(buf, 0, len);
    return bps === 8 ? new Uint8Array(buf, 0, len) : bps === 16 ? new Uint16Array(buf, 0, len) : new Uint32Array(buf, 0, len);
  }

  let jpegDec = null, jpegFor = null;

  async function readChunk(info, idx) {
    const off = info.offsets[idx], cnt = info.counts[idx];
    const ci = idx % (info.chunksAcross * info.chunksDown);
    const cx = ci % info.chunksAcross, cy = Math.floor(ci / info.chunksAcross);
    const x0 = cx * info.tw, y0 = cy * info.th;
    const spc = info.planar === 1 ? info.spp : 1;
    const rowsMax = info.tiled ? info.th : Math.min(info.th, info.height - y0);
    const raw = await readBytes(info.file, off, cnt);

    if (info.compression === 7) {
      if (jpegFor !== info) { jpegDec = new JpegDecoder(); if (info.jpegTables) jpegDec.parse(info.jpegTables); jpegFor = info; }
      const img = jpegDec.parse(raw, info.photometric === 6);
      return { x0, y0, w: img.width, h: Math.min(img.height, rowsMax), stride: img.width, spc: img.nc, data: img.data };
    }

    let bytes;
    switch (info.compression) {
      case 1: bytes = raw; break;
      case 5: bytes = lzw(raw); break;
      case 8: case 32946: bytes = await inflate(raw); break;
      case 32773: bytes = packbits(raw); break;
      default: throw new Error(`${info.file.name}: compressão TIFF ${info.compression} não suportada`);
    }
    const bpsB = info.bps / 8;
    const stride = info.tw;
    const rows = Math.min(rowsMax, Math.floor(bytes.length / (stride * spc * bpsB)));
    const nS = stride * rows * spc;
    let buf;
    if (info.predictor === 3) {
      const rowBytes = stride * spc * bpsB, n = stride * spc;
      const out = new Uint8Array(rows * rowBytes);
      for (let r = 0; r < rows; r++) {
        const base = r * rowBytes;
        for (let i = spc; i < rowBytes; i++) bytes[base + i] = (bytes[base + i] + bytes[base + i - spc]) & 255;
        for (let k = 0; k < n; k++) for (let b = 0; b < bpsB; b++) out[base + k * bpsB + b] = bytes[base + (bpsB - 1 - b) * n + k];
      }
      buf = out.buffer;
    } else {
      const cp = new Uint8Array(nS * bpsB);
      cp.set(bytes.subarray(0, nS * bpsB));
      if (!info.le && bpsB > 1) {
        for (let i = 0; i < cp.length; i += bpsB) for (let a = 0, b = bpsB - 1; a < b; a++, b--) { const t = cp[i + a]; cp[i + a] = cp[i + b]; cp[i + b] = t; }
      }
      buf = cp.buffer;
      if (info.predictor === 2) {
        const v = bpsB === 1 ? new Uint8Array(buf) : bpsB === 2 ? new Uint16Array(buf) : bpsB === 4 ? new Uint32Array(buf) : null;
        if (!v) throw new Error('predictor 2 com 64 bits não suportado');
        const rl = stride * spc;
        for (let r = 0; r < rows; r++) for (let i = r * rl + spc, e = (r + 1) * rl; i < e; i++) v[i] += v[i - spc];
      }
    }
    return { x0, y0, w: stride, h: rows, stride, spc, data: typedFor(info.bps, info.sampleFormat, buf, nS) };
  }

  /** Percorre todos os blocos; cb(chunk, sample0) — sample0 = índice da 1ª banda contida no bloco. */
  async function forEachChunk(info, cb, onProgress) {
    const per = info.chunksAcross * info.chunksDown;
    const planes = info.planar === 2 ? info.spp : 1;
    const total = per * planes;
    for (let i = 0; i < total; i++) {
      const ch = await readChunk(info, i);
      cb(ch, info.planar === 2 ? Math.floor(i / per) : 0);
      if (onProgress) await onProgress((i + 1) / total);
    }
  }

  return { open, forEachChunk };
})();

/* ====================================================================== JPEG baseline */
class JpegDecoder {
  constructor() { this.qt = []; this.dc = []; this.ac = []; this.restart = 0; }

  static ZZ = new Int32Array([0, 1, 8, 16, 9, 2, 3, 10, 17, 24, 32, 25, 18, 11, 4, 5, 12, 19, 26, 33, 40, 48, 41, 34, 27, 20, 13, 6, 7, 14, 21, 28,
    35, 42, 49, 56, 57, 50, 43, 36, 29, 22, 15, 23, 30, 37, 44, 51, 58, 59, 52, 45, 38, 31, 39, 46, 53, 60, 61, 54, 47, 55, 62, 63]);
  static COS = (() => {
    const c = new Float32Array(64);
    for (let x = 0; x < 8; x++) for (let u = 0; u < 8; u++) c[x * 8 + u] = ((u === 0 ? Math.SQRT1_2 : 1) * Math.cos(((2 * x + 1) * u * Math.PI) / 16)) / 2;
    return c;
  })();

  static buildHuff(counts, syms) {
    const lut = new Uint32Array(65536);
    let code = 0, k = 0;
    for (let l = 1; l <= 16; l++) {
      for (let i = 0; i < counts[l - 1]; i++) {
        const sh = 16 - l;
        lut.fill((l << 8) | syms[k++], code << sh, (code + 1) << sh);
        code++;
      }
      code <<= 1;
    }
    return lut;
  }

  /** Lê marcadores; tabelas persistem entre chamadas (JPEGTables do TIFF). Retorna a imagem se houver frame. */
  parse(d, ycc = false) {
    let p = 0, frame = null, adobe = null;
    this.frame = null;
    while (p < d.length - 1) {
      if (d[p] !== 0xff) { p++; continue; }
      const m = d[p + 1];
      p += 2;
      if (m === 0xd8 || m === 0x01 || (m >= 0xd0 && m <= 0xd7)) continue;
      if (m === 0xff) { p--; continue; }
      if (m === 0xd9) break;
      const len = (d[p] << 8) | d[p + 1];
      const s = d.subarray(p + 2, p + len);
      switch (m) {
        case 0xdb: {
          for (let i = 0; i < s.length;) {
            const pq = s[i] >> 4, tq = s[i] & 15; i++;
            const q = new Int32Array(64);
            for (let k = 0; k < 64; k++) { q[k] = pq ? (s[i] << 8) | s[i + 1] : s[i]; i += pq ? 2 : 1; }
            this.qt[tq] = q;
          }
          break;
        }
        case 0xc4: {
          for (let i = 0; i < s.length;) {
            const tc = s[i] >> 4, th = s[i] & 15; i++;
            const counts = s.subarray(i, i + 16); i += 16;
            let tot = 0; for (const c of counts) tot += c;
            const syms = s.subarray(i, i + tot); i += tot;
            (tc ? this.ac : this.dc)[th] = JpegDecoder.buildHuff(counts, syms);
          }
          break;
        }
        case 0xc0: case 0xc1: {
          if (s[0] !== 8) throw new Error('JPEG com precisão diferente de 8 bits');
          frame = { h: (s[1] << 8) | s[2], w: (s[3] << 8) | s[4], comps: [] };
          for (let i = 0, nc = s[5]; i < nc; i++) {
            const o = 6 + i * 3;
            frame.comps.push({ id: s[o], h: s[o + 1] >> 4, v: s[o + 1] & 15, tq: s[o + 2] });
          }
          frame.hmax = Math.max(...frame.comps.map((c) => c.h));
          frame.vmax = Math.max(...frame.comps.map((c) => c.v));
          frame.mx = Math.ceil(frame.w / (8 * frame.hmax));
          frame.my = Math.ceil(frame.h / (8 * frame.vmax));
          for (const c of frame.comps) {
            c.bpl = frame.mx * c.h; c.bpc = frame.my * c.v;
            c.plane = new Uint8Array(c.bpl * 8 * c.bpc * 8);
          }
          this.frame = frame;
          break;
        }
        case 0xc2: case 0xc3: case 0xc5: case 0xc6: case 0xc7: case 0xc9: case 0xca: case 0xcb: case 0xcd: case 0xce: case 0xcf:
          throw new Error('JPEG progressivo/aritmético/sem perdas não suportado');
        case 0xdd: this.restart = (s[0] << 8) | s[1]; break;
        case 0xee: adobe = s[11]; break;
        case 0xda: {
          const ns = s[0], sc = [];
          for (let i = 0; i < ns; i++) {
            const c = frame.comps.find((cc) => cc.id === s[1 + i * 2]);
            c.td = s[2 + i * 2] >> 4; c.ta = s[2 + i * 2] & 15;
            sc.push(c);
          }
          p = this.decodeScan(d, p + len, sc);
          continue;
        }
        default: break;
      }
      p += len;
    }
    if (!frame) return null;
    return this.output(frame, ycc || adobe === 1);
  }

  decodeScan(d, pos, sc) {
    const f = this.frame, ZZ = JpegDecoder.ZZ, COS = JpegDecoder.COS;
    const end = d.length;
    let buf = 0, cnt = 0;
    const fill = () => {
      while (cnt <= 24) {
        let b = 0;
        if (pos < end) {
          b = d[pos];
          if (b === 0xff) { const nb = d[pos + 1]; if (nb === 0) pos += 2; else b = 0; } else pos++;
        }
        buf = ((buf << 8) | b) >>> 0; cnt += 8;
      }
    };
    const huff = (lut) => {
      fill();
      const e = lut[(buf >>> (cnt - 16)) & 0xffff];
      if (!e) throw new Error('JPEG corrompido (código Huffman inválido)');
      cnt -= e >> 8;
      return e & 255;
    };
    const recv = (s) => { fill(); const v = (buf >>> (cnt - s)) & ((1 << s) - 1); cnt -= s; return v < 1 << (s - 1) ? v - (1 << s) + 1 : v; };
    const blk = new Float32Array(64), tmp = new Float32Array(64);
    for (const c of sc) c.pred = 0;

    const block = (c, br, bc) => {
      const q = this.qt[c.tq], dcT = this.dc[c.td], acT = this.ac[c.ta];
      blk.fill(0);
      const t = huff(dcT);
      c.pred += t ? recv(t) : 0;
      blk[0] = c.pred * q[0];
      for (let k = 1; k < 64;) {
        const rs = huff(acT), s = rs & 15, r = rs >> 4;
        if (!s) { if (r < 15) break; k += 16; continue; }
        k += r;
        if (k > 63) break;
        blk[ZZ[k]] = recv(s) * q[k];
        k++;
      }
      // IDCT separável
      for (let v = 0; v < 8; v++) for (let x = 0; x < 8; x++) {
        let a = 0; const ro = v * 8;
        for (let u = 0; u < 8; u++) a += COS[x * 8 + u] * blk[ro + u];
        tmp[ro + x] = a;
      }
      if (br >= c.bpc || bc >= c.bpl) return;
      const stride = c.bpl * 8, base = br * 8 * stride + bc * 8;
      for (let y = 0; y < 8; y++) for (let x = 0; x < 8; x++) {
        let a = 0;
        for (let v = 0; v < 8; v++) a += COS[y * 8 + v] * tmp[v * 8 + x];
        a = Math.round(a + 128);
        c.plane[base + y * stride + x] = a < 0 ? 0 : a > 255 ? 255 : a;
      }
    };

    const single = sc.length === 1;
    let total, bw = 0;
    if (single) {
      const c = sc[0];
      bw = Math.ceil(Math.ceil((f.w * c.h) / f.hmax) / 8);
      total = bw * Math.ceil(Math.ceil((f.h * c.v) / f.vmax) / 8);
    } else total = f.mx * f.my;

    for (let mcu = 0; mcu < total; mcu++) {
      if (this.restart && mcu > 0 && mcu % this.restart === 0) {
        buf = 0; cnt = 0;
        while (pos < end - 1 && !(d[pos] === 0xff && d[pos + 1] >= 0xd0 && d[pos + 1] <= 0xd7)) pos++;
        pos += 2;
        for (const c of sc) c.pred = 0;
      }
      if (single) block(sc[0], Math.floor(mcu / bw), mcu % bw);
      else {
        const my = Math.floor(mcu / f.mx), mx = mcu % f.mx;
        for (const c of sc) for (let v = 0; v < c.v; v++) for (let h = 0; h < c.h; h++) block(c, my * c.v + v, mx * c.h + h);
      }
    }
    while (pos < end - 1 && !(d[pos] === 0xff && d[pos + 1] !== 0 && !(d[pos + 1] >= 0xd0 && d[pos + 1] <= 0xd7))) pos++;
    return pos;
  }

  output(f, ycc) {
    const nc = f.comps.length, W = f.w, H = f.h;
    const out = new Uint8Array(W * H * nc);
    f.comps.forEach((c, ci) => {
      const stride = c.bpl * 8, sx = c.h / f.hmax, sy = c.v / f.vmax;
      for (let y = 0; y < H; y++) {
        const ro = Math.floor(y * sy) * stride;
        for (let x = 0, o = y * W * nc + ci; x < W; x++, o += nc) out[o] = c.plane[ro + (sx === 1 ? x : Math.floor(x * sx))];
      }
    });
    if (ycc && nc >= 3) {
      for (let i = 0; i < out.length; i += nc) {
        const Y = out[i], Cb = out[i + 1] - 128, Cr = out[i + 2] - 128;
        const r = Y + 1.402 * Cr, g = Y - 0.344136 * Cb - 0.714136 * Cr, b = Y + 1.772 * Cb;
        out[i] = r < 0 ? 0 : r > 255 ? 255 : r; out[i + 1] = g < 0 ? 0 : g > 255 ? 255 : g; out[i + 2] = b < 0 ? 0 : b > 255 ? 255 : b;
      }
    }
    return { width: W, height: H, nc, data: out };
  }
}
