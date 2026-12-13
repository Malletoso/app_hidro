#!/usr/bin/env python3
"""Gera um projeto sintético (DTM.tif, DSM.tif, Ortho.tif) para testar o pipeline sem dados de drone.
Uso: python gerar_dados_teste.py PASTA_SAIDA [--res 0.08]
"""
import argparse
from pathlib import Path

import numpy as np
import rasterio
from rasterio.transform import from_origin

ap = argparse.ArgumentParser()
ap.add_argument("out", type=Path)
ap.add_argument("--res", type=float, default=0.08)
args = ap.parse_args()
args.out.mkdir(parents=True, exist_ok=True)

W_M, H_M = 220.0, 160.0
res = args.res
w, h = int(W_M / res), int(H_M / res)
x = (np.arange(w) + 0.5) * res
y = (np.arange(h) + 0.5) * res
X, Y = np.meshgrid(x, y)
rng = np.random.default_rng(7)

# --- terreno: rampa suave + ondulações + depressões + aterro de estrada (barragem)
dtm = 100 + 0.015 * X + 0.008 * Y
dtm += 0.35 * np.sin(X / 23) * np.cos(Y / 17) + 0.2 * np.sin((X + Y) / 9.0)
for cx, cy, r, d in [(45, 40, 14, -0.9), (120, 110, 20, -1.2), (170, 45, 9, -0.6), (80, 125, 7, -0.45), (150, 80, 5, -0.3)]:
    dtm += d * np.exp(-((X - cx) ** 2 + (Y - cy) ** 2) / (2 * (r / 2) ** 2))
road = np.exp(-((Y - (0.25 * X + 60)) ** 2) / (2 * 2.5 ** 2))
dtm += 0.7 * road
dtm += rng.normal(0, 0.01, dtm.shape)  # ruído de levantamento

# --- superfície: edificações + copas
dsm = dtm.copy()
kind = np.zeros(dtm.shape, np.uint8)  # 0 solo, 1 prédio, 2 árvore, 3 estrada
kind[road > 0.4] = 3
for x0, y0, bw, bh, ht in [(95, 20, 18, 12, 6), (60, 70, 10, 25, 4), (185, 120, 22, 14, 7), (20, 110, 12, 12, 3.5)]:
    m = (X >= x0) & (X < x0 + bw) & (Y >= y0) & (Y < y0 + bh)
    dsm[m] = dtm[m].max() + ht
    kind[m] = 1
for _ in range(60):
    cx, cy, r, ht = rng.uniform(0, W_M), rng.uniform(0, H_M), rng.uniform(1.5, 4.5), rng.uniform(4, 10)
    d2 = (X - cx) ** 2 + (Y - cy) ** 2
    crown = ht * np.sqrt(np.clip(1 - d2 / r ** 2, 0, 1))
    m = (crown > 0) & (kind != 1)
    dsm[m] = np.maximum(dsm[m], dtm[m] + crown[m] * (1 + rng.normal(0, 0.05, m.sum())))
    kind[m & (crown > 0.3)] = 2

# --- ortomosaico
ortho = np.zeros((3,) + dtm.shape, np.uint8)
shade = np.clip(0.85 + 0.15 * np.gradient(dsm, axis=1) / res, 0.6, 1.1)
palette = {0: (118, 150, 82), 1: (176, 170, 160), 2: (52, 92, 48), 3: (120, 108, 96)}
for k, col in palette.items():
    m = kind == k
    for b in range(3):
        ortho[b][m] = np.clip(col[b] * shade[m] + rng.normal(0, 6, m.sum()), 0, 255)

tr = from_origin(330000.0, 7395000.0, res, res)
prof = dict(driver="GTiff", width=w, height=h, crs="EPSG:31983", transform=tr, compress="deflate", tiled=True)
for name, arr in [("DTM.tif", dtm), ("DSM.tif", dsm)]:
    with rasterio.open(args.out / name, "w", count=1, dtype="float32", nodata=-9999, **prof) as dst:
        dst.write(arr.astype(np.float32), 1)
with rasterio.open(args.out / "Ortho.tif", "w", count=3, dtype="uint8", photometric="RGB", **prof) as dst:
    dst.write(ortho)
print(f"ok: {w}x{h} px @ {res} m -> {args.out}")
