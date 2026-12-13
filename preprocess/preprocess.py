#!/usr/bin/env python3
"""
Pré-processamento do app de empoçamento (V1 - bathtub / fill-and-spill).

Para cada superfície (MDT e MDS, independentemente):
  1. Reamostra para a grade de simulação (rasterio.warp.reproject, bilinear por padrão)
  2. Preenche depressões com Priority-Flood (Barnes et al. 2014, variante com fila de poços),
     guardando a árvore de inundação (cada célula aponta para a célula que a inundou).
  3. Isola as bacias (preenchido - original > 0), rotula componentes conectados 8-viz.
     Descarta micro-depressões (profundidade / volume mínimos) — a água atravessa por elas.
  4. Usa a árvore de inundação para obter:
       - área de contribuição (catchment) de cada bacia
       - bacia de jusante para onde cada uma extravasa (0 = sai do domínio)
  5. Gera curva cota x área x volume de cada bacia (passos de --step m)
  6. Exporta heightmap PNG 16-bit + labels PNG 16-bit + JSON de bacias

Ortomosaico: reamostrado para a mesma extensão e exportado como ortho.png (RGBA).

Uso:
  python preprocess.py --dtm DTM.tif --dsm DSM.tif --ortho Ortho.tif --out ../app/data/meu_projeto --res 0.5
"""
from __future__ import annotations

import argparse
import json
import math
import struct
import time
import zlib
from pathlib import Path

import numpy as np
import rasterio
from rasterio.crs import CRS
from rasterio.transform import from_origin
from rasterio.warp import Resampling, reproject, transform_bounds
from scipy import ndimage

try:
    from numba import njit

    HAVE_NUMBA = True
except ImportError:  # fallback em Python puro (lento, mas funciona)
    HAVE_NUMBA = False

    def njit(*args, **kwargs):
        if args and callable(args[0]):
            return args[0]
        return lambda f: f


def log(msg: str) -> None:
    print(f"[{time.strftime('%H:%M:%S')}] {msg}", flush=True)


# ----------------------------------------------------------------------------
# Grade de simulação e reamostragem
# ----------------------------------------------------------------------------

def build_grid(ref_path: Path, res: float, crs_arg: str | None):
    with rasterio.open(ref_path) as src:
        dst_crs = CRS.from_user_input(crs_arg) if crs_arg else src.crs
        if dst_crs is None:
            raise SystemExit(f"{ref_path} não tem CRS; informe --crs (ex.: EPSG:31983)")
        if dst_crs.is_geographic:
            raise SystemExit("CRS geográfico (graus). Informe --crs com um CRS projetado em metros, ex.: EPSG:31983")
        if src.crs != dst_crs:
            left, bottom, right, top = transform_bounds(src.crs, dst_crs, *src.bounds)
        else:
            left, bottom, right, top = src.bounds
    width = int(math.ceil((right - left) / res))
    height = int(math.ceil((top - bottom) / res))
    transform = from_origin(left, top, res, res)
    return dst_crs, transform, width, height


def resample_surface(path: Path, crs, transform, width, height, resampling) -> np.ndarray:
    dst = np.full((height, width), np.nan, dtype=np.float32)
    with rasterio.open(path) as src:
        reproject(
            source=rasterio.band(src, 1),
            destination=dst,
            src_transform=src.transform,
            src_crs=src.crs,
            src_nodata=src.nodata,
            dst_transform=transform,
            dst_crs=crs,
            dst_nodata=np.nan,
            resampling=resampling,
        )
    # valores-sentinela comuns de nodata que às vezes vêm sem metadado
    dst[(dst < -1000) | (dst > 10000)] = np.nan
    return dst


# ----------------------------------------------------------------------------
# Priority-Flood com árvore de inundação (heap binário em arrays -> compila com numba)
# ----------------------------------------------------------------------------

@njit(cache=True)
def _heap_push(hk, hs, hv, size, key, seq, val):
    i = size
    hk[i] = key
    hs[i] = seq
    hv[i] = val
    size += 1
    while i > 0:
        p = (i - 1) // 2
        if hk[i] < hk[p] or (hk[i] == hk[p] and hs[i] < hs[p]):
            hk[i], hk[p] = hk[p], hk[i]
            hs[i], hs[p] = hs[p], hs[i]
            hv[i], hv[p] = hv[p], hv[i]
            i = p
        else:
            break
    return size


@njit(cache=True)
def _heap_pop(hk, hs, hv, size):
    top = hv[0]
    size -= 1
    if size > 0:
        hk[0] = hk[size]
        hs[0] = hs[size]
        hv[0] = hv[size]
        i = 0
        while True:
            l = 2 * i + 1
            r = l + 1
            m = i
            if l < size and (hk[l] < hk[m] or (hk[l] == hk[m] and hs[l] < hs[m])):
                m = l
            if r < size and (hk[r] < hk[m] or (hk[r] == hk[m] and hs[r] < hs[m])):
                m = r
            if m == i:
                break
            hk[i], hk[m] = hk[m], hk[i]
            hs[i], hs[m] = hs[m], hs[i]
            hv[i], hv[m] = hv[m], hv[i]
            i = m
    return top, size


@njit(cache=True)
def priority_flood(z, valid, h, w):
    """z, valid: arrays 1D (h*w). Retorna (filled, parent, order).
    parent[i] = célula que inundou i (-1 = semente na borda/nodata).
    order[i]  = ordem em que i foi processada (pais sempre antes dos filhos)."""
    n = h * w
    filled = z.copy()
    parent = np.full(n, -1, np.int64)
    order = np.full(n, -1, np.int64)
    closed = np.zeros(n, np.bool_)
    for i in range(n):
        if not valid[i]:
            closed[i] = True
    hk = np.empty(n, np.float64)
    hs = np.empty(n, np.int64)
    hv = np.empty(n, np.int64)
    size = 0
    pitq = np.empty(n, np.int64)
    ph = 0
    pt = 0
    seq = 0
    dr = np.array([-1, -1, -1, 0, 0, 1, 1, 1])
    dc = np.array([-1, 0, 1, -1, 1, -1, 0, 1])

    # sementes: borda da grade e vizinhos de nodata (a água sai por ali)
    for r in range(h):
        for c in range(w):
            i = r * w + c
            if not valid[i]:
                continue
            edge = r == 0 or c == 0 or r == h - 1 or c == w - 1
            if not edge:
                for k in range(8):
                    if not valid[(r + dr[k]) * w + (c + dc[k])]:
                        edge = True
                        break
            if edge:
                closed[i] = True
                size = _heap_push(hk, hs, hv, size, z[i], seq, i)
                seq += 1

    cnt = 0
    while size > 0 or ph < pt:
        if ph < pt:
            i = pitq[ph]
            ph += 1
        else:
            i, size = _heap_pop(hk, hs, hv, size)
        order[i] = cnt
        cnt += 1
        r = i // w
        c = i - r * w
        for k in range(8):
            rr = r + dr[k]
            cc = c + dc[k]
            if rr < 0 or cc < 0 or rr >= h or cc >= w:
                continue
            j = rr * w + cc
            if closed[j]:
                continue
            closed[j] = True
            parent[j] = i
            if z[j] <= filled[i]:
                filled[j] = filled[i]
                pitq[pt] = j
                pt += 1
            else:
                size = _heap_push(hk, hs, hv, size, z[j], seq, j)
                seq += 1
    return filled, parent, order


def d8_receivers(filled, valid, parent, h, w):
    """Vizinho de maior declividade com cota preenchida estritamente menor; senão, o pai na árvore de inundação.
    Acíclico: passos D8 baixam a cota, passos pelo pai respeitam a ordem de processamento."""
    f = np.where(valid, filled, np.inf).reshape(h, w)
    fp = np.pad(f, 1, constant_values=np.inf)
    best = np.zeros((h, w))
    rec = parent.reshape(h, w).copy()
    rr, cc = np.indices((h, w))
    for dr, dc in [(-1, -1), (-1, 0), (-1, 1), (0, -1), (0, 1), (1, -1), (1, 0), (1, 1)]:
        nb = fp[1 + dr:1 + dr + h, 1 + dc:1 + dc + w]
        slope = (f - nb) / (math.sqrt(2) if dr and dc else 1.0)
        better = np.isfinite(nb) & (slope > best)
        best = np.where(better, slope, best)
        rec = np.where(better, (rr + dr) * w + (cc + dc), rec)
    rec = rec.ravel()
    rec[~valid] = -1
    return rec


def pointer_jump(g: np.ndarray) -> np.ndarray:
    for _ in range(80):
        nxt = g[g]
        if np.array_equal(nxt, g):
            return g
        g = nxt
    raise RuntimeError("pointer jumping não convergiu")


# ----------------------------------------------------------------------------
# Bacias
# ----------------------------------------------------------------------------

def analyse_surface(z2d: np.ndarray, res: float, args, name: str):
    h, w = z2d.shape
    cell_area = res * res
    valid2d = np.isfinite(z2d)
    if not valid2d.any():
        raise SystemExit(f"{name}: nenhum pixel válido após reamostragem")
    z = np.where(valid2d, z2d, 0).astype(np.float64).ravel()
    valid = valid2d.ravel()

    t0 = time.time()
    filled, parent, order = priority_flood(z, valid, h, w)
    log(f"{name}: Priority-Flood {h}x{w} em {time.time() - t0:.1f}s" + ("" if HAVE_NUMBA else " (sem numba)"))

    depth = np.where(valid, filled - z, 0.0)
    mask = (depth > 1e-4).reshape(h, w)
    lab0, n0 = ndimage.label(mask, structure=np.ones((3, 3), bool))
    lab0 = lab0.ravel()
    log(f"{name}: {n0} depressões brutas")

    if n0 == 0:
        lab = np.zeros(h * w, np.int32)
        basins = []
    else:
        cnt = np.bincount(lab0, minlength=n0 + 1)
        cap = np.bincount(lab0, weights=depth, minlength=n0 + 1) * cell_area
        maxd = np.zeros(n0 + 1)
        np.maximum.at(maxd, lab0, depth)
        keep = (maxd >= args.min_depth) & (cap >= args.min_volume) & (cnt * cell_area >= args.min_area)
        keep[0] = False
        old_ids = np.flatnonzero(keep)
        old_ids = old_ids[np.argsort(-cap[old_ids], kind="stable")][:65535]
        remap = np.zeros(n0 + 1, np.int32)
        remap[old_ids] = np.arange(1, len(old_ids) + 1)
        lab = remap[lab0]
        nb = len(old_ids)
        log(f"{name}: {nb} bacias mantidas (min_depth={args.min_depth} m, min_volume={args.min_volume} m³, min_area={args.min_area} m²)")

        # --- direção de escoamento: descida mais íngreme na superfície preenchida;
        #     em áreas planas (inclusive depressões preenchidas) segue a árvore de inundação.
        rec = d8_receivers(filled, valid, parent, h, w)
        # --- primeira bacia encontrada seguindo o escoamento
        idx = np.arange(h * w, dtype=np.int64)
        g = np.where((lab > 0) | (rec < 0), idx, rec)
        g = pointer_jump(g)
        catch_lab = lab[g]
        catch_lab[~valid] = 0
        catchment = np.bincount(catch_lab[valid], minlength=nb + 1) * cell_area

        # --- ponto de entrada da inundação em cada bacia = seu exutório (spill)
        pc = np.where(parent >= 0, parent, 0)
        ent = np.flatnonzero((lab > 0) & (parent >= 0) & (lab[pc] != lab))
        ent = ent[np.lexsort((order[ent], lab[ent]))]
        ent_lab, first = np.unique(lab[ent], return_index=True)
        entry = np.full(nb + 1, -1, np.int64)
        entry[ent_lab] = ent[first]
        downstream = np.zeros(nb + 1, np.int64)
        has = entry >= 0
        downstream[has] = lab[g[parent[entry[has]]]]
        entry_order = np.full(nb + 1, -1, np.int64)
        entry_order[has] = order[entry[has]]

        # --- curvas cota x volume x área
        cells = np.flatnonzero(lab > 0)
        cl = lab[cells]
        srt = np.lexsort((z[cells], cl))
        cells = cells[srt]
        cl = cl[srt]
        zs_all = z[cells]
        starts = np.searchsorted(cl, np.arange(1, nb + 2))
        slices = ndimage.find_objects(lab.reshape(h, w))
        # ordem topológica: bacia de jusante sempre tem entry_order menor
        topo_rank = np.empty(nb + 1, np.int64)
        topo_rank[np.argsort(-entry_order[1:], kind="stable") + 1] = np.arange(nb)

        basins = []
        for b in range(1, nb + 1):
            zs = zs_all[starts[b - 1]:starts[b]]
            zmin = float(zs[0])
            spill = float(filled[cells[starts[b - 1]]])
            dz = spill - zmin
            npts = int(min(args.max_curve_points, max(8, math.ceil(dz / args.step) + 1)))
            levels = np.linspace(zmin, spill, npts)
            k = np.searchsorted(zs, levels, side="left")
            cs = np.concatenate([[0.0], np.cumsum(zs)])
            vol = cell_area * (k * levels - cs[k])
            area = k * cell_area
            vol[0] = 0.0
            sl = slices[b - 1]
            rows = (sl[0].start, sl[0].stop)
            cols = (sl[1].start, sl[1].stop)
            ecell = entry[b]
            basins.append({
                "id": b,
                "spill_z": round(spill, 4),
                "min_z": round(zmin, 4),
                "max_depth": round(dz, 4),
                "capacity_m3": round(float(vol[-1]), 3),
                "max_area_m2": round(float(len(zs) * cell_area), 3),
                "catchment_m2": round(float(catchment[b]), 2),
                "downstream": int(downstream[b]),
                "topo": int(topo_rank[b]),
                "spill_rc": [int(ecell // w), int(ecell % w)] if ecell >= 0 else None,
                "bbox_rc": [rows[0], cols[0], rows[1], cols[1]],
                "curve": {
                    "z": [round(float(v), 4) for v in levels],
                    "v": [round(float(v), 4) for v in vol],
                    "a": [round(float(v), 3) for v in area],
                },
            })
        outside = float(catchment[0])

    if n0 == 0:
        outside = float(valid.sum() * cell_area)

    return {
        "lab": lab.reshape(h, w),
        "basins": basins,
        "valid_area_m2": float(valid.sum() * cell_area),
        "outside_catchment_m2": outside,
    }


# ----------------------------------------------------------------------------
# PNG 16-bit (escrita própria: garante 16 bits reais, sem conversões de modo do Pillow)
# ----------------------------------------------------------------------------

def _chunk(tag: bytes, data: bytes) -> bytes:
    return struct.pack(">I", len(data)) + tag + data + struct.pack(">I", zlib.crc32(tag + data) & 0xFFFFFFFF)


def write_png16(path: Path, arr: np.ndarray) -> None:
    h, w = arr.shape
    be = np.ascontiguousarray(arr.astype(">u2")).view(np.uint8).reshape(h, w * 2)
    up = be.copy()
    up[1:] = be[1:] - be[:-1]  # filtro "Up" (uint8 com wraparound)
    raw = np.hstack([np.full((h, 1), 2, np.uint8), up]).tobytes()
    ihdr = struct.pack(">IIBBBBB", w, h, 16, 0, 0, 0, 0)
    with open(path, "wb") as f:
        f.write(b"\x89PNG\r\n\x1a\n")
        f.write(_chunk(b"IHDR", ihdr))
        f.write(_chunk(b"IDAT", zlib.compress(raw, 6)))
        f.write(_chunk(b"IEND", b""))


def encode_heights(z: np.ndarray):
    valid = np.isfinite(z)
    zmin = float(np.nanmin(z))
    zmax = float(np.nanmax(z))
    scale = max((zmax - zmin) / 65534.0, 1e-6)
    q = np.zeros(z.shape, np.uint16)
    q[valid] = np.clip(np.round((z[valid] - zmin) / scale) + 1, 1, 65535).astype(np.uint16)
    return q, {"zmin": zmin, "zmax": zmax, "scale": scale, "nodata": 0,
               "formula": "z = zmin + (valor - 1) * scale ; valor 0 = sem dado"}


# ----------------------------------------------------------------------------
# Ortomosaico
# ----------------------------------------------------------------------------

def export_ortho(path: Path, out: Path, crs, bounds, max_px: int, sim_res: float, factor: float):
    left, bottom, right, top = bounds
    res = sim_res / factor
    width = int(math.ceil((right - left) / res))
    height = int(math.ceil((top - bottom) / res))
    if max(width, height) > max_px:
        res = max(right - left, top - bottom) / max_px
        width = int(math.ceil((right - left) / res))
        height = int(math.ceil((top - bottom) / res))
    transform = from_origin(left, top, res, res)
    rgba = np.zeros((4, height, width), np.uint8)
    with rasterio.open(path) as src:
        for b in range(min(3, src.count)):
            reproject(rasterio.band(src, b + 1), rgba[b], src_transform=src.transform, src_crs=src.crs,
                      dst_transform=transform, dst_crs=crs, resampling=Resampling.average)
        if src.count == 1:
            rgba[1] = rgba[0]
            rgba[2] = rgba[0]
        if src.count >= 4:
            alpha_src = rasterio.band(src, 4)
            reproject(alpha_src, rgba[3], src_transform=src.transform, src_crs=src.crs,
                      dst_transform=transform, dst_crs=crs, resampling=Resampling.nearest)
        else:
            m = src.dataset_mask()
            reproject(m, rgba[3], src_transform=src.transform, src_crs=src.crs,
                      dst_transform=transform, dst_crs=crs, resampling=Resampling.nearest)
    from PIL import Image
    Image.fromarray(np.moveaxis(rgba, 0, -1), "RGBA").save(out, compress_level=6)
    return {"file": out.name, "width": width, "height": height, "res": res}


# ----------------------------------------------------------------------------

def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--dtm", required=True, type=Path)
    ap.add_argument("--dsm", type=Path)
    ap.add_argument("--ortho", type=Path)
    ap.add_argument("--out", required=True, type=Path)
    ap.add_argument("--name", help="nome do projeto (padrão: nome da pasta de saída)")
    ap.add_argument("--res", type=float, default=0.5, help="resolução da grade de simulação em m (0.5-1)")
    ap.add_argument("--crs", help="CRS projetado de saída (padrão: o do DTM)")
    ap.add_argument("--resampling", default="bilinear", choices=["bilinear", "average", "cubic", "nearest"])
    ap.add_argument("--min-depth", type=float, default=0.02, help="profundidade mínima de bacia (m)")
    ap.add_argument("--min-volume", type=float, default=0.05, help="volume mínimo de bacia (m³)")
    ap.add_argument("--min-area", type=float, default=0.0, help="área mínima de bacia (m²)")
    ap.add_argument("--step", type=float, default=0.01, help="passo de nível das curvas (m)")
    ap.add_argument("--max-curve-points", type=int, default=200)
    ap.add_argument("--ortho-factor", type=float, default=4.0, help="ortho com res = res/fator")
    ap.add_argument("--ortho-max", type=int, default=4096, help="maior dimensão do ortho.png (px)")
    args = ap.parse_args()

    out = args.out
    out.mkdir(parents=True, exist_ok=True)
    crs, transform, width, height = build_grid(args.dtm, args.res, args.crs)
    bounds = (transform.c, transform.f - height * args.res, transform.c + width * args.res, transform.f)
    log(f"Grade: {width}x{height} px @ {args.res} m, CRS {crs.to_string()}")
    resampling = getattr(Resampling, args.resampling)

    project = {
        "name": args.name or out.name,
        "version": 1,
        "grid": {"width": width, "height": height, "res": args.res, "crs": crs.to_string(),
                 "transform": list(transform)[:6], "bounds": bounds},
        "layers": {},
        "ortho": None,
    }

    surfaces = [("mdt", "Terreno natural (MDT)", args.dtm)]
    if args.dsm:
        surfaces.append(("mds", "Superfície real (MDS)", args.dsm))

    for key, label, path in surfaces:
        log(f"{key.upper()}: reamostrando {path.name}")
        z = resample_surface(path, crs, transform, width, height, resampling)
        res = analyse_surface(z, args.res, args, key.upper())
        q, enc = encode_heights(z)
        write_png16(out / f"heightmap_{key}.png", q)
        write_png16(out / f"labels_{key}.png", res["lab"].astype(np.uint16))
        total_cap = sum(b["capacity_m3"] for b in res["basins"])
        doc = {
            "surface": key,
            "label": label,
            "source": path.name,
            "cell_area_m2": args.res * args.res,
            "height_encoding": enc,
            "valid_area_m2": res["valid_area_m2"],
            "outside_catchment_m2": res["outside_catchment_m2"],
            "total_capacity_m3": round(total_cap, 3),
            "params": {"min_depth": args.min_depth, "min_volume": args.min_volume, "min_area": args.min_area,
                       "step": args.step, "resampling": args.resampling},
            "basins": res["basins"],
        }
        with open(out / f"basins_{key}.json", "w", encoding="utf-8") as f:
            json.dump(doc, f, ensure_ascii=False, separators=(",", ":"))
        project["layers"][key] = {"label": label, "heightmap": f"heightmap_{key}.png",
                                  "labels": f"labels_{key}.png", "basins": f"basins_{key}.json"}
        log(f"{key.upper()}: {len(res['basins'])} bacias, capacidade total {total_cap:,.1f} m³")

    if args.ortho:
        log("Ortomosaico: reamostrando")
        project["ortho"] = export_ortho(args.ortho, out / "ortho.png", crs, bounds, args.ortho_max, args.res,
                                        args.ortho_factor)

    with open(out / "project.json", "w", encoding="utf-8") as f:
        json.dump(project, f, ensure_ascii=False, indent=1)
    log(f"Pronto: {out.resolve()}")


if __name__ == "__main__":
    main()
