# App de empoçamento hídrico — V1 (bathtub / fill & spill)

```
preprocess/
  preprocess.py          pré-processamento (roda 1x por projeto)
  gerar_dados_teste.py   gera DTM/DSM/Ortho sintéticos para testes
  requirements.txt
app/
  index.html, app.js     app web (Canvas2D, sem dependências)
  data/<projeto>/        saída do pré-processamento (data/demo = exemplo sintético)
```

## Jeito mais simples: direto no app

Abra o app (seção 2 abaixo) e clique em **Novo projeto (MDT, MDS e ortomosaico)…**, ou arraste os
três `.tif` para a janela. O processamento roda no próprio navegador (nada é enviado para a internet)
e leva poucos segundos. MDT e MDS precisam ser GeoTIFF de uma banda com cotas em metros
("raw"/float32), não o relevo colorido.

Formatos de GeoTIFF suportados pelo leitor do app (`app/tiff.js`): strips ou tiles, TIFF ou BigTIFF,
sem compressão / LZW / Deflate / PackBits / JPEG baseline, preditores 2 e 3.

## 1. Pré-processar em Python (opcional — gera uma pasta reaproveitável)

```powershell
python -m pip install -r preprocess\requirements.txt
python preprocess\preprocess.py --dtm DTM.tif --dsm DSM.tif --ortho Ortho.tif --out app\data\meu_projeto --res 0.5
```

Opções úteis: `--crs EPSG:31983` (se o raster estiver em graus), `--min-depth 0.02` / `--min-volume 0.05`
(descarta micro-depressões, a água passa por elas), `--step 0.01` (passo das curvas, m),
`--resampling average` (alternativa ao bilinear ao reduzir de cm para 0,5 m).

Saída por camada (`mdt`, `mds`): `heightmap_*.png` (16-bit, `z = zmin + (v-1)*scale`, 0 = sem dado),
`labels_*.png` (16-bit, id da bacia por pixel), `basins_*.json` (curvas cota×área×volume, área de
contribuição, bacia de jusante), mais `ortho.png` e `project.json`.

## 2. Abrir o app

```powershell
python -m http.server 8765 --directory app
```

Abra `http://localhost:8765/?p=data/meu_projeto` (sem `?p=` abre `data/demo`).
Sem servidor, abra `app/index.html` direto e use **Abrir pasta…** para escolher a pasta do projeto.

## Modelo

1. Priority-Flood (Barnes 2014) em cada superfície, guardando a árvore de inundação.
2. Bacias = componentes 8-conectados de (preenchido − original) > 0.
3. A árvore de inundação define para onde cada célula drena: dá a **área de contribuição** de cada bacia
   e a **bacia de jusante** para onde ela extravasa.
4. No app, a carga hídrica (mm × C × área de contribuição) entra em cada bacia, de montante para jusante;
   o que passa da capacidade extravasa para a bacia de jusante ou sai da área. O nível vem da curva
   cota×volume, e os pixels abaixo do nível são pintados pela lâmina.

### Caminhos da água

A direção de escoamento de cada célula é a descida mais íngreme sobre a superfície preenchida
(em áreas planas, inclusive o fundo das depressões preenchidas, segue a ordem do Priority-Flood).
O app desenha:

- **linhas azuis** — rede de escoamento até as poças (células com área drenada acima do limiar
  "Detalhe da rede"), continuando dentro da poça até a lâmina d'água atual;
- **linhas laranja** — caminho de transbordamento de cada poça cheia até a próxima (ou para fora);
- **área amarela** — ao clicar numa poça, a área que escoa para ela.

Limitações conhecidas da V1: depressões aninhadas usam um nível único para a bacia composta (os poços
internos não enchem separadamente); sem tempo, infiltração variável nem dinâmica de escoamento; no MDS,
copas de árvore viram superfícies sólidas (podem criar "poças" falsas sobre a vegetação).
