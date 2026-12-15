# App de empoçamento hídrico — V1 (bathtub / fill & spill)

```
preprocess/
  preprocess.py          pré-processamento (roda 1x por projeto)
  gerar_dados_teste.py   gera DTM/DSM/Ortho sintéticos para testes
  requirements.txt
app/
  index.html, app.js     app web (Canvas2D, sem dependências)
  hydro.js               motor: hierarquia de depressões, escoamento, simulação
  extras.js              chuva IDF, comparação antes/depois, exportações e animação
  chuva.js               infiltração (Horton), chuva no tempo, gotas animadas, força da água
  tiff.js                leitor de GeoTIFF
  data/<projeto>/        saída do pré-processamento (data/demo = exemplo sintético)
```

## Jeito mais simples: direto no app

Abra o app (seção 2 abaixo) e clique em **Novo projeto (MDT, MDS e ortomosaico)…**, ou arraste os
três `.tif` para a janela (opcionalmente um **2º MDT**, de outra data, para comparar antes/depois). O processamento roda no próprio navegador (nada é enviado para a internet)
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

## Modelo (fill-spill-merge)

1. As células são varridas da mais baixa para a mais alta (union-find). Cada mínimo local abre uma
   poça; quando duas poças se encontram numa sela, cada uma vira um nó "cheio até a sela" e nasce uma
   poça composta acima dela (**hierarquia de depressões**, como no richdem / Barnes 2020). Poças que
   alcançam a borda da área extravasam para fora. Micro-depressões abaixo de `min-depth`/`min-volume`
   são absorvidas (a água passa por elas).
2. Cada célula escoa pela maior declividade até um fundo de poça: isso dá a **área de contribuição** de
   cada poça (D8, usado nos volumes). O transbordamento de uma poça cheia segue morro abaixo a partir da sela até a próxima poça.
3. Para uma chuva (mm × C), cada poça recebe a água da sua área; cheia, o excedente vai para a vizinha
   (se ela ainda tem espaço) ou, quando as duas estão cheias, as duas se unem e passam a subir juntas.
   Assim, poços internos enchem separadamente e só depois formam um lago único.
4. O nível de cada poça vem da curva cota×volume, e os pixels abaixo do nível são pintados pela lâmina.

O pré-processamento em Python continua gerando a grade e o ortomosaico; a hierarquia é montada no app
a partir do `heightmap` (os `labels_*.png` antigos são ignorados).

### Caminhos da água

As linhas usam **fluxo em múltiplas direções** (MFD, Freeman 1991, expoente 1,1): cada célula divide a
água entre todas as vizinhas mais baixas, na proporção da declividade. Em encostas e cristas a água se
espalha e é recolhida pelos sulcos (carreadores, trilhas de roda), que o D8 (uma única vizinha) ignorava:
num carreador real com sulcos de 10–20 cm numa encosta de 42%, o D8 traçava uma linha reta pelo capim a
até 5 m do carreador; com o MFD a linha segue o carreador. As linhas seguem a vizinha mais baixa com maior
área drenada; o mapa de força da água usa a área drenada do MFD.

Precisão: o app só enxerga o relevo do MDT. Sulcos que não aparecem no modelo (poucos centímetros, ou
alisados na geração do MDT) não guiam a água, e o efeito de compactação/rugosidade do solo exposto não
entra no traçado das linhas. Para esses casos use as ferramentas abaixo.

### Ferramentas

- **Perfil transversal**: clique em dois pontos (A e B) do mapa. O gráfico mostra as cotas do MDT, do MDS
  (e do 2º MDT, se houver), a lâmina d'água da simulação e o maior rebaixo em relação à reta A–B (a
  profundidade do sulco ou vala atravessada). Passe o mouse no gráfico para ler as cotas ponto a ponto.
- **Desenhar carreador**: clique ao longo de um carreador, estrada, vala ou canaleta e conclua com duplo
  clique ou Enter. O terreno é rebaixado ao longo da linha (profundidade e largura escolhidas), com fundo
  sempre descendo da ponta mais alta para a mais baixa ("stream burning"), e toda a análise — poças, linhas,
  áreas de contribuição — é refeita. As linhas ficam salvas no navegador para aquele projeto e podem ser
  removidas a qualquer momento; o perfil mostra o terreno original tracejado.
- **Vista 3D** (botão "3D" no canto do mapa): o terreno da superfície ativa (MDT ou MDS) em 3D, com o mesmo
  mapa da vista 2D por cima (ortomosaico ou relevo, linhas de escoamento, força da água, área de
  contribuição) e as poças como superfícies d'água no nível calculado, coloridas pela profundidade. A água
  acompanha o slider e a chuva no tempo. Arrastar gira, botão direito ou Shift desloca, roda aproxima,
  duplo clique centraliza; exagero vertical de 1× a 6× para realçar sulcos; "Salvar imagem" exporta PNG.
  É uma superfície tirada da grade (uma cota por ponto), não a malha texturizada do WebODM: paredes
  verticais ficam levemente inclinadas. Precisa de WebGL2 (navegadores atuais).
- **Grade de 0,10 m** no "Novo projeto": mais detalhe para sulcos e trilhas de roda (recomendado para áreas
  até ~2 ha; leva alguns segundos a mais por camada).

- **linhas azuis** — rede de escoamento até as poças (área drenada acima do limiar "Detalhe da rede"),
  continuando dentro da poça até a lâmina d'água atual; as setas indicam o sentido;
- **linhas laranja** — caminho de transbordamento de cada poça cheia até a próxima (ou para fora);
- **área amarela** — ao clicar numa poça, a área que escoa para ela (inclui as sub-poças).

### Chuva de projeto (IDF)

Em *Carga hídrica → Chuva de projeto*, escolha a forma da equação (geral `i = K·T^a/(t+b)^c` ou a do
DAEE-SP), o período de retorno e a duração; o app calcula `P = i·t` e aplica. Vem um exemplo da
equação de São Paulo (Mirante de Santana); para outros locais use a equação do DAEE para o município
ou os parâmetros do Plúvio (UFV). Como o modelo não tem tempo, a chuva do evento entra de uma vez;
use o coeficiente C para descontar a infiltração.

### Comparação antes/depois

Com duas superfícies (MDT × MDS, ou MDT × 2º MDT de outra data) o painel *Comparação* mostra, para a
mesma chuva, volume retido, área alagada e lâmina máxima de cada uma, e pinta no mapa a diferença de
lâmina ou a diferença de cota (Δz, com volumes de aterro/assoreamento e de corte/erosão). Os dois MDTs
são reamostrados na mesma grade; precisam estar no mesmo CRS e bem alinhados (erros de
georreferenciamento aparecem como Δz falso).

### Exportar

- **Lâmina GeoTIFF** — float32, metros, nodata −9999, com CRS; abre direto no QGIS/ArcGIS.
- **Poças CSV** — cotas de fundo e de transbordamento, capacidade, contribuição, situação atual (`;`, vírgula decimal).
- **Imagem PNG** — o mapa como está, com legenda da chuva.
- **GIF / vídeo** — anima a chuva de 0 até o valor atual (WebM via WebCodecs; MP4 quando o navegador grava).

### Infiltração e chuva no tempo

Em *Carga hídrica → Perdas* escolha **Infiltração do solo** no lugar do coeficiente C: tipo de solo,
compactação e vegetação definem a infiltração final `fc` (Horton, `f(t) = fc + (f0 − fc)·e^(−kt)`, com
`f0 = 3·fc` e `k = 2 h⁻¹`: o solo seco absorve 3× mais no começo). A vegetação também retém os primeiros
milímetros. Os valores são ordens de grandeza típicas; se tiver ensaio de infiltração, digite o `fc` medido.

Em *Chuva no tempo* informe intensidade (mm/h) e duração e clique **Iniciar chuva**: o relógio avança
(30× a 600×) e as poças enchem conforme o que escoa a cada instante. **Gotas escorrendo** anima a chuva
pelo terreno (mais claras = mais rápidas), e **Força da água** pinta o índice de potência do escoamento
(área drenada × declividade), que aponta onde a água corre com mais força e há mais risco de erosão.
O balão do mouse mostra a vazão estimada no ponto (escoamento do fim da chuva × área drenada, sem
amortecimento).
Limitações: sem tempo, infiltração variável nem dinâmica de escoamento (V2: simulação de águas rasas);
no MDS, copas de árvore viram superfícies sólidas (podem criar "poças" falsas sobre a vegetação).