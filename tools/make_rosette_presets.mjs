/*
  make_rosette_presets.mjs — derives the 14 Euclidean rosette presets
  (n and *n for n = 2..8) in presets/rosette/ro/ro-<stem>.json from the
  corresponding axial presets (ax-22..ax-88, ax-s22..ax-s88; reading n = 7, 8
  from git history if no longer on disk).

  Each preset uses:
    - Group_Rosette (Euclidean, same origin-centered wedge/half-plane FD as
      centered spherical nn / *nn)
    - An editable curved tile_fd (tileFromDomain + curvedTile) with wall cutoff
      corners at exact radius 1 and smooth circular-arc Bézier handles along
      the outer unit-circle border so the Tile tool edits corners and petals
      directly
    - The hand-drawn black comma motif (p9) from the matching axial preset,
      uniformly scaled (and for n = 2, 3 gently rotated) to fit comfortably
      inside the finite radius-1 rosette wedge
    - Euclidean navigator framing (zoom = 0.78, aspect = 1) and the catalog
      7-color palette (maxIndex = 6).
*/
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { CAT, SYMMHUB_URL } from './catalog_paths.mjs';

const { Group_Rosette } = await import(SYMMHUB_URL + '/lib/grouplib/grouplib.js');
const { tileFromDomain, curvedTile, wordMap } = await import(SYMMHUB_URL + '/lib/drawlib/Tiles.js');
const { flattenNodes } = await import(SYMMHUB_URL + '/lib/drawlib/Paths.js');

const PALETTE_8 = {
  '0': '#ffe6a7',
  '1': '#cf8439',
  '2': '#632001',
  '3': '#a14b12',
  '4': '#cffaf6',
  '5': '#63b2ee',
  '6': '#0d4392',
  '7': '#8db87a',
};

const STROKE_RGBA = [0.12549019607843137, 0.18823529411764706, 0.2901960784313726, 1]; // #20304a
const FILL_WHITE = [1, 1, 1, 1];
const ID_MAP = { map: (x, y) => [x, y] };

// Load axial source preset (from disk for n <= 6, or git commit 642ab85~1 for n = 7, 8)
function loadAxialSource(axName) {
  const diskPath = join(CAT, 'presets', 'axial', 'ax', axName + '.json');
  if (existsSync(diskPath)) return JSON.parse(readFileSync(diskPath, 'utf8'));
  const txt = execFileSync('git', ['-C', CAT, 'show', `642ab85~1:presets/axial/ax/${axName}.json`], {
    encoding: 'utf8',
  });
  return JSON.parse(txt);
}

// Set cubic Bézier handles on edge (nodeIdxA -> nodeIdxB) to trace the exact
// unit-circle arc from a to b (short CCW/CW way according to cross product).
function setUnitCircleArcHandles(nodes, idxA, idxB) {
  const a = nodes[idxA].p;
  const b = nodes[idxB].p;
  const angA = Math.atan2(a[1], a[0]);
  const angB = Math.atan2(b[1], b[0]);
  let dTheta = angB - angA;
  while (dTheta > Math.PI) dTheta -= 2 * Math.PI;
  while (dTheta < -Math.PI) dTheta += 2 * Math.PI;
  const r = 0.5 * (Math.hypot(a[0], a[1]) + Math.hypot(b[0], b[1]));
  const k = (4 / 3) * Math.tan(Math.abs(dTheta) / 4) * r;
  const sgn = dTheta >= 0 ? 1 : -1;
  // Unit tangent at angle theta in direction sgn is sgn * (-sin(theta), cos(theta))
  nodes[idxA].h2 = [
    a[0] + sgn * (-Math.sin(angA)) * k,
    a[1] + sgn * ( Math.cos(angA)) * k,
  ];
  nodes[idxB].h1 = [
    b[0] - sgn * (-Math.sin(angB)) * k,
    b[1] - sgn * ( Math.cos(angB)) * k,
  ];
}

// Build an editable curved Euclidean tile for Group_Rosette({ type, n }) whose
// wall cutoff corners sit at radius 1 and whose outer open border is a clean
// unit-circle arc.
function makeRosetteTile(group, type, n, strokeWidth) {
  const style = {
    stroke: { rgba: STROKE_RGBA },
    strokeWidth,
    lineCap: 'round',
    lineJoin: 'round',
    fill: { rgba: FILL_WHITE },
    opacity: 1,
  };
  const polyTile = tileFromDomain(group, ID_MAP, style, null, false);
  if (!polyTile) throw new Error(`tileFromDomain returned null for ${type} n=${n}`);
  const mw = (w) => wordMap(group, w);
  const tile = curvedTile(polyTile, mw, false, null, false);
  if (!tile) throw new Error(`curvedTile returned null for ${type} n=${n}`);

  if (type === 'n' && n === 2) {
    // tile.nodes order for cyclic 2 is: [0,1] (paired), [0,0] (fixed), [0,-1] (paired), [1,-1] (free), [1,1] (free).
    // Place the two free outer corners on the unit circle at -30 deg and +30 deg
    // so the 3 open edges form three equal 60-deg arcs of the unit semicircle!
    const a1 = -Math.PI / 6;
    const a2 =  Math.PI / 6;
    tile.nodes[3].p = [Math.cos(a1), Math.sin(a1)];
    tile.nodes[4].p = [Math.cos(a2), Math.sin(a2)];
    setUnitCircleArcHandles(tile.nodes, 2, 3);
    setUnitCircleArcHandles(tile.nodes, 3, 4);
    setUnitCircleArcHandles(tile.nodes, 4, 0);
  } else {
    // For *n (n >= 2) and n (n >= 3): nodes are [0,0], p1 (r=1), p2 (r=1);
    // open cap edge is edge 1 (node 1 -> node 2).
    const openIdx = tile.tile.edges.findIndex(e => !e.locked && e.pair == null);
    if (openIdx < 0) throw new Error(`no open edge for ${type} n=${n}`);
    const nextIdx = (openIdx + 1) % tile.nodes.length;
    setUnitCircleArcHandles(tile.nodes, openIdx, nextIdx);
  }

  // Re-flatten points cleanly from the updated cubic nodes
  tile.points = flattenNodes(tile.nodes, true, 0.001);
  tile.id = 'tile_fd';
  delete tile.geodesic;
  return tile;
}

// Rotate + uniformly scale a DrawingLayer path item (e.g. p9) around the origin
function transformPathItem(item, scale, rotRad = 0) {
  const copy = JSON.parse(JSON.stringify(item));
  const c = Math.cos(rotRad), s = Math.sin(rotRad);
  const xf = (p) => [
    scale * (p[0] * c - p[1] * s),
    scale * (p[0] * s + p[1] * c),
  ];
  if (copy.nodes) {
    for (const nd of copy.nodes) {
      nd.p = xf(nd.p);
      if (nd.h1) nd.h1 = xf(nd.h1);
      if (nd.h2) nd.h2 = xf(nd.h2);
    }
    copy.points = flattenNodes(copy.nodes, copy.closed !== false, 0.001);
  } else if (copy.points) {
    for (let i = 0; i + 1 < copy.points.length; i += 2) {
      const [nx, ny] = xf([copy.points[i], copy.points[i + 1]]);
      copy.points[i] = nx;
      copy.points[i + 1] = ny;
    }
  }
  if (copy.pivot) copy.pivot = xf(copy.pivot);
  if (copy.axes && copy.axes.length === 4) {
    const u = [copy.axes[0] * c - copy.axes[1] * s, copy.axes[0] * s + copy.axes[1] * c];
    const v = [copy.axes[2] * c - copy.axes[3] * s, copy.axes[2] * s + copy.axes[3] * c];
    copy.axes = [u[0], u[1], v[0], v[1]];
  }
  if (copy.style && copy.style.strokeWidth) {
    copy.style.strokeWidth = copy.style.strokeWidth * scale;
  }
  return copy;
}

function measurePath(item) {
  let rMin = Infinity, rMax = 0, aMin = Infinity, aMax = -Infinity;
  const pts = item.points || [];
  for (let i = 0; i + 1 < pts.length; i += 2) {
    const x = pts[i], y = pts[i + 1];
    const r = Math.hypot(x, y);
    const a = Math.atan2(y, x);
    if (r < rMin) rMin = r;
    if (r > rMax) rMax = r;
    if (a < aMin) aMin = a;
    if (a > aMax) aMax = a;
  }
  return { rMin, rMax, aMin, aMax };
}

function buildRosettePreset(type, n) {
  const isDih = type === '*n';
  const groupName = isDih ? `*${n}` : `${n}`;
  const stem = isDih ? `s${n}` : `${n}`;
  const axName = isDih ? `ax-s${n}${n}` : `ax-${n}${n}`;
  const presetName = `ro-${stem}`;

  const doc = loadAxialSource(axName);
  doc.name = presetName;

  const maker = new Group_Rosette({ type, n });
  const group = maker.getGroup();

  // Stroke width gentle scaling so 2n rays meeting at the origin stay crisp at n = 8
  const strokeWidth = Number(Math.max(0.008, Math.min(0.015, 0.026 / Math.sqrt(n))).toFixed(4));
  const tileItem = makeRosetteTile(group, type, n, strokeWidth);

  // Extract hand-drawn comma motif p9 from the axial preset and fit cleanly inside r <= 0.84
  const origItems = doc.params.pattern.patternParams.params.layers.params.children[0].params.items;
  const origP9 = origItems.find(it => it.id === 'p9');
  if (!origP9) throw new Error(`no p9 motif in ${axName}`);

  const m0 = measurePath(origP9);
  const wedgeLo = isDih ? 0 : -Math.PI / n;
  const wedgeHi = Math.PI / n;
  const wedgeMargin = Math.min(0.08, (wedgeHi - wedgeLo) * 0.10);
  // Rotate motif only if it crosses or hugs a straight wedge boundary (happens for ax-22, ax-33 which had curved seams)
  let rotRad = 0;
  if (m0.aMax > wedgeHi - wedgeMargin || m0.aMin < wedgeLo + wedgeMargin) {
    const wedgeMid = 0.5 * (wedgeLo + wedgeHi);
    const motifMid = 0.5 * (m0.aMin + m0.aMax);
    rotRad = wedgeMid - motifMid;
  }
  // Scale uniformly around origin so motif sits nicely inside the unit circle (target rMax ~ 0.82)
  const targetRMax = n <= 3 ? 0.80 : 0.84;
  const scale = targetRMax / m0.rMax;
  const p9 = transformPathItem(origP9, scale, rotRad);

  const m1 = measurePath(p9);
  if (m1.rMax > 0.90 || m1.aMin < wedgeLo + 1e-3 || m1.aMax > wedgeHi - 1e-3) {
    console.warn(`WARNING ${presetName}: p9 close to boundary r=[${m1.rMin.toFixed(2)},${m1.rMax.toFixed(2)}] deg=[${(m1.aMin*180/Math.PI).toFixed(1)},${(m1.aMax*180/Math.PI).toFixed(1)}] wedge=[${(wedgeLo*180/Math.PI).toFixed(1)},${(wedgeHi*180/Math.PI).toFixed(1)}]`);
  }

  // PatternDrawing style & items
  const pp = doc.params.pattern.patternParams.params;
  pp.style.stroked = true;
  pp.style.stroke = '#20304a';
  pp.style.width = strokeWidth;
  pp.style.filled = true;
  pp.style.fill = '#ffffff';
  pp.style.geodesic = false;
  pp.style.curvedTiles = true;
  pp.layers.params.children[0].params.items = [tileItem, p9];

  // Symmetry -> Group_Rosette
  doc.params.symmetry.groupType = 'Rosette';
  doc.params.symmetry.group = {
    className: 'Group_Rosette',
    params: { type, n },
  };
  doc.params.symmetry.transform = { translationX: 0, translationY: 0, rotation: 0, scale: 1 };
  doc.params.symmetry.options = { iterations: 40 };

  // Navigator -> pure Euclidean framing centered on the unit-radius rosette
  const nav = doc.params.tools.transform.params;
  nav.mode = 'euclidean';
  nav.inversive = {
    enabled: true,
    itrans: [],
    poleSet: false,
    poleX: 0,
    poleY: 0,
    anchored: null,
  };
  nav.spherical = { enabled: false };
  nav.euclidean = {
    centerX: 0,
    centerY: 0,
    zoom: 0.78,
    angle: 0,
    aspect: 1,
  };

  // Pick a nice preview coloring from the rosette manifest (2..6 colors, else 1-color for prime 7)
  const manifest = JSON.parse(readFileSync(join(CAT, 'data', 'rosette', `${stem}.json`), 'utf8'));
  const subs28 = manifest.subgroups.filter(s => s.index >= 2 && s.index <= 8);
  const chosen = subs28.length ? subs28[subs28.length - 1] : manifest.subgroups[0];

  const visChildren = doc.params.visualization.params.layers.params.children;
  const drawLayer = visChildren.find(c => c.params && c.params.id === 'drawing');
  if (drawLayer) {
    const dp = drawLayer.params;
    dp.permutations = chosen.cosets;
    dp.permIndex = 0;
    dp.useOrbit = false;
    dp.mask = '';
    dp.coloringType = 'mult';
    dp.useMipmap = true;
    dp.subgroups.params.maxIndex = 8;
    dp.subgroups.params.subgroup = chosen.name;
    dp.colorTiles.params.count = chosen.index;
    dp.colorTiles.params.palette = 'custom';
    dp.colorTiles.params.edited = { ...PALETTE_8 };
  }

  return { presetName, groupName, stem, doc, m1, chosen };
}

const outDir = join(CAT, 'presets', 'rosette', 'ro');
mkdirSync(outDir, { recursive: true });

let count = 0;
for (const type of ['n', '*n']) {
  for (let n = 2; n <= 8; n++) {
    const { presetName, groupName, doc, m1, chosen } = buildRosettePreset(type, n);
    const outPath = join(outDir, `${presetName}.json`);
    writeFileSync(outPath, JSON.stringify(doc, null, 4) + '\n');
    count++;
    console.log(
      `${presetName.padEnd(7)} (${groupName.padEnd(2)})  p9 r=[${m1.rMin.toFixed(2)},${m1.rMax.toFixed(2)}] ` +
      `deg=[${(m1.aMin*180/Math.PI).toFixed(1)},${(m1.aMax*180/Math.PI).toFixed(1)}]  preview=${chosen.name}`
    );
  }
}
console.log(`wrote ${count} rosette presets to ${outDir}`);
