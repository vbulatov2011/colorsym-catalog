/*
  make_spherical_v2_presets.mjs — generates spherical-projection presets:
    1. New axial preset family (centered=false, finite FD inside unit circle):
         presets/axial/ax2/ax_<fam>_<n>_<stem>.json  (35 groups, 7 families x n = 2..6)
       Uses curved tileFromDomain (exact finite lune / half-lune / quarter-lune
       inside |z| <= 1), a 4-node black asymmetric comma motif (p9) centered at
       each domain's largest inscribed circle, spherical projection enabled,
       spherical navigation mode, and a 3D globe camera tilt showing both the
       n-fold pole and equator clearly.
    2. Polyhedral spherical preset family (preserving hand-edited ph-* artwork):
         presets/polyhedral/ph2/ph2-<stem>.json  (7 groups)
       Clones each presets/polyhedral/ph/ph-<stem>.json motif/palette verbatim
       and enables spherical projection (zoom = 0.92) + spherical navigation.
*/
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { CAT, SYMMHUB_URL } from './catalog_paths.mjs';

const { Group_Spherical } = await import(SYMMHUB_URL + '/lib/grouplib/grouplib.js');
const { tileFromDomain } = await import(SYMMHUB_URL + '/lib/drawlib/Tiles.js');
const { flattenNodes } = await import(SYMMHUB_URL + '/lib/drawlib/Paths.js');
const { iPlane, iSphere, iFactorizeU4 } = await import(SYMMHUB_URL + '/lib/invlib/invlib.js');

const PALETTE_8 = {
  '0': '#ffe6a7', // warm cream
  '1': '#cf8439', // warm amber
  '2': '#632001', // deep espresso
  '3': '#a14b12', // terracotta
  '4': '#cffaf6', // pale aqua
  '5': '#63b2ee', // sky blue
  '6': '#0d4392', // deep cobalt
  '7': '#8db87a', // sage green
};

const STROKE_RGBA = [0.12549019607843137, 0.18823529411764706, 0.2901960784313726, 1]; // #20304a
const FILL_WHITE = [1, 1, 1, 1];
const ID_MAP = { map: (x, y) => [x, y] };

// Load template + hand-drawn 4-node black comma motif (p9) from ph-s432.json
const PH_TEMPLATE = JSON.parse(readFileSync(join(CAT, 'presets', 'polyhedral', 'ph', 'ph-s432.json'), 'utf8'));
const COMMA_SRC = PH_TEMPLATE.params.pattern.patternParams.params.layers.params.children[0].params.items
  .find(it => it.id === 'p9');
if (!COMMA_SRC || !COMMA_SRC.nodes) {
  throw new Error('Could not find hand-drawn comma p9 in presets/polyhedral/ph/ph-s432.json');
}

// Normalize comma around its bounding-box center with unit outer radius
function normalizeComma(src) {
  const pts = src.points;
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  for (let i = 0; i < pts.length; i += 2) {
    minX = Math.min(minX, pts[i]); maxX = Math.max(maxX, pts[i]);
    minY = Math.min(minY, pts[i + 1]); maxY = Math.max(maxY, pts[i + 1]);
  }
  const cx = 0.5 * (minX + maxX);
  const cy = 0.5 * (minY + maxY);
  let maxR = 0;
  for (let i = 0; i < pts.length; i += 2) {
    maxR = Math.max(maxR, Math.hypot(pts[i] - cx, pts[i + 1] - cy));
  }
  const normPt = p => p ? [(p[0] - cx) / maxR, (p[1] - cy) / maxR] : null;
  const nodes = src.nodes.map(nd => ({
    p: normPt(nd.p),
    h1: normPt(nd.h1),
    h2: normPt(nd.h2),
    ...(nd.smooth ? { smooth: true } : {}),
  }));
  return { nodes, baseStrokeRatio: (src.style?.strokeWidth || 0.001) / maxR };
}
const NORM_COMMA = normalizeComma(COMMA_SRC);

function makeCommaItem(cx, cy, radius, rotRad = 0) {
  const c = Math.cos(rotRad), s = Math.sin(rotRad);
  const xf = p => p ? [cx + radius * (p[0] * c - p[1] * s), cy + radius * (p[0] * s + p[1] * c)] : null;
  const nodes = NORM_COMMA.nodes.map(nd => ({
    p: xf(nd.p),
    h1: xf(nd.h1),
    h2: xf(nd.h2),
    ...(nd.smooth ? { smooth: true } : {}),
  }));
  const points = flattenNodes(nodes, true, 0.0008);
  return {
    type: 'path',
    id: 'p9',
    closed: true,
    points,
    style: {
      stroke: { rgba: STROKE_RGBA },
      strokeWidth: Math.max(0.001, Math.min(0.004, NORM_COMMA.baseStrokeRatio * radius)),
      lineCap: 'round',
      lineJoin: 'round',
      fill: { rgba: [0, 0, 0, 1] },
      opacity: 1,
    },
    pivot: [cx, cy],
    axes: [c, s, -s, c],
    nodes,
  };
}

// Great-circle reflection in plane normal to unit vector (a, b, c) on S^2
function greatCircleSplane(n) {
  const len = Math.hypot(n[0], n[1], n[2]);
  const a = n[0] / len, b = n[1] / len, c = n[2] / len;
  if (Math.abs(c) < 1e-9) return iPlane([a, b, 0, 0]);
  return iSphere([a / c, b / c, 0, 1 / Math.abs(c)]);
}

function axisAngleSplanes(axis, angle) {
  const len = Math.hypot(axis[0], axis[1], axis[2]);
  const u = [axis[0] / len, axis[1] / len, axis[2] / len];
  const ref = Math.abs(u[2]) < 0.9 ? [0, 0, 1] : [1, 0, 0];
  let v1 = [u[1]*ref[2] - u[2]*ref[1], u[2]*ref[0] - u[0]*ref[2], u[0]*ref[1] - u[1]*ref[0]];
  const l1 = Math.hypot(v1[0], v1[1], v1[2]);
  v1 = [v1[0]/l1, v1[1]/l1, v1[2]/l1];
  const w = [u[1]*v1[2] - u[2]*v1[1], u[2]*v1[0] - u[0]*v1[2], u[0]*v1[1] - u[1]*v1[0]];
  const ha = angle / 2;
  const v2 = [
    v1[0]*Math.cos(ha) + w[0]*Math.sin(ha),
    v1[1]*Math.cos(ha) + w[1]*Math.sin(ha),
    v1[2]*Math.cos(ha) + w[2]*Math.sin(ha),
  ];
  return [greatCircleSplane(v1), greatCircleSplane(v2)];
}

function composeSphereRotations(rotList) {
  const splanes = [];
  for (const [axis, deg] of rotList) {
    splanes.push(...axisAngleSplanes(axis, deg * Math.PI / 180));
  }
  return JSON.parse(JSON.stringify(iFactorizeU4(splanes)));
}

// Point-in-polygon + distance to boundary for finding the largest inscribed circle
function pointInPoly(x, y, pts) {
  const m = pts.length / 2;
  let inside = false;
  for (let i = 0, j = m - 1; i < m; j = i++) {
    const xi = pts[2*i], yi = pts[2*i + 1];
    const xj = pts[2*j], yj = pts[2*j + 1];
    const intersect = ((yi > y) !== (yj > y)) && (x < (xj - xi) * (y - yi) / (yj - yi) + xi);
    if (intersect) inside = !inside;
  }
  return inside;
}

function distToBoundary(x, y, pts) {
  const m = pts.length / 2;
  let minD = Infinity;
  for (let i = 0; i < m; i++) {
    const x0 = pts[2*i], y0 = pts[2*i + 1];
    const x1 = pts[2*((i + 1) % m)], y1 = pts[2*((i + 1) % m) + 1];
    const dx = x1 - x0, dy = y1 - y0;
    const len2 = dx*dx + dy*dy;
    const t = len2 > 1e-12 ? Math.max(0, Math.min(1, ((x - x0)*dx + (y - y0)*dy) / len2)) : 0;
    minD = Math.min(minD, Math.hypot(x - (x0 + t*dx), y - (y0 + t*dy)));
  }
  return minD;
}

// Coarse-to-fine search for the largest inscribed disk inside a closed polygon
function largestInscribedDisk(pts) {
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  for (let i = 0; i < pts.length; i += 2) {
    minX = Math.min(minX, pts[i]); maxX = Math.max(maxX, pts[i]);
    minY = Math.min(minY, pts[i + 1]); maxY = Math.max(maxY, pts[i + 1]);
  }
  let bx = 0.5 * (minX + maxX), by = 0.5 * (minY + maxY), br = -1;
  const scan = (x0, x1, y0, y1, steps) => {
    for (let ix = 0; ix <= steps; ix++) {
      const x = x0 + (x1 - x0) * (ix / steps);
      for (let iy = 0; iy <= steps; iy++) {
        const y = y0 + (y1 - y0) * (iy / steps);
        if (!pointInPoly(x, y, pts)) continue;
        const d = distToBoundary(x, y, pts);
        if (d > br) { br = d; bx = x; by = y; }
      }
    }
  };
  scan(minX, maxX, minY, maxY, 32);
  let rx = (maxX - minX) / 16, ry = (maxY - minY) / 16;
  for (let iter = 0; iter < 4; iter++) {
    scan(bx - rx, bx + rx, by - ry, by + ry, 16);
    rx *= 0.25; ry *= 0.25;
  }
  return { cx: bx, cy: by, inr: Math.max(0, br) };
}

// Tilted globe view for centered=false axial groups (poles at (-1,0) and (+1,0)):
//   1. Roll +15 deg around the pole axis (+X) so y>0 domains face front-center
//   2. Rotate +90 deg around Z to put the n-fold axis vertical (North Pole at +Y)
//   3. Tilt +42 deg around X so the North Pole sits near [0, +0.74] on the front
//      face (all n wedges/colors visible!) while the equator curves across y ~ -0.64
//      showing the lower hemisphere clearly too.
const AXIAL_GLOBE_ITRANS = composeSphereRotations([
  [[1, 0, 0], 15],
  [[0, 0, 1], 90],
  [[1, 0, 0], 42],
]);

// 1. Generate all 35 axial presets (7 families x n = 2..6) -> presets/axial/ax2/ax_<fam>_<n>_<stem>.json
const ax2Dir = join(CAT, 'presets', 'axial', 'ax2');
mkdirSync(ax2Dir, { recursive: true });
const AXIAL_TYPES = ['nn', 'nx', 'n*', '*nn', '22n', '2*n', '*22n'];
let nAx = 0;

for (let ti = 0; ti < AXIAL_TYPES.length; ti++) {
  const type = AXIAL_TYPES[ti];
  for (let n = 2; n <= 6; n++) {
    const gName = type.replace(/n/g, String(n));
    const stem = gName.replace(/\*/g, 's');
    const presetName = `ax_${ti + 1}_${n}_${stem}`;

    const maker = new Group_Spherical({ type, n, subtype: 0, centered: false });
    const group = maker.getGroup();

    const strokeW = Math.max(0.0085, Math.min(0.0155, 0.022 / Math.sqrt(n)));
    const baseStyle = {
      stroke: { rgba: STROKE_RGBA },
      strokeWidth: strokeW,
      lineCap: 'round',
      lineJoin: 'round',
      fill: { rgba: FILL_WHITE },
      opacity: 1,
    };
    const tile = tileFromDomain(group, ID_MAP, baseStyle, null, true);
    if (!tile) throw new Error(`tileFromDomain returned null for ${presetName}`);
    tile.id = 'tile_fd';

    // Fit black comma strictly inside the domain's largest inscribed circle
    const { cx, cy, inr } = largestInscribedDisk(tile.points);
    const commaR = Math.max(0.022, Math.min(0.32, inr * 0.66));
    const comma = makeCommaItem(cx, cy, commaR, 0.35 + ti * 0.25);

    const doc = JSON.parse(JSON.stringify(PH_TEMPLATE));
    doc.name = presetName;
    doc.appInfo = {
      appName: 'SymRenderer.Group_Spherical.PatternDrawing.InversiveNavigator_v1',
      fileFormatRelease: 1,
    };

    const pp = doc.params.pattern.patternParams.params;
    pp.style.stroked = true;
    pp.style.stroke = '#20304a';
    pp.style.width = strokeW;
    pp.style.filled = true;
    pp.style.fill = '#000000';
    pp.style.curvedTiles = true;
    pp.layers.params.children[0].params.items = [tile, comma];

    doc.params.pattern.patternTransform = {
      centerX: 0, centerY: 0, scale: 1, angle: 0,
      pivotX: 0, pivotY: 0, bendX: 0, bendY: 0, geometric: true,
    };

    // Symmetry: centered = false (finite FD inside unit circle)
    doc.params.symmetry.groupType = 'Spherical';
    doc.params.symmetry.group.className = 'Group_Spherical';
    doc.params.symmetry.group.params = { type, n, subtype: 0, centered: false };
    doc.params.symmetry.options.iterations = 40;

    // Visualization: clean 6-color palette (with 8 colors defined), mult coloring
    const drawingLayer = doc.params.visualization.params.layers.params.children
      .find(c => c.params.id === 'drawing').params;
    drawingLayer.useMipmap = true;
    drawingLayer.useCrown = true;
    drawingLayer.coloringType = 'mult';
    drawingLayer.permutations = '';
    drawingLayer.permIndex = 0;
    drawingLayer.useOrbit = false;
    drawingLayer.mask = '';
    drawingLayer.subgroups.params.maxIndex = 8;
    drawingLayer.subgroups.params.subgroup = '[select]';
    drawingLayer.colorTiles.params.count = 6;
    drawingLayer.colorTiles.params.edited = { ...PALETTE_8 };

    // Transform: spherical projection + spherical navigation + globe tilt
    const tr = doc.params.tools.transform.params;
    tr.mode = 'spherical';
    tr.spherical = { enabled: true };
    tr.inversive = {
      enabled: true,
      itrans: JSON.parse(JSON.stringify(AXIAL_GLOBE_ITRANS)),
      poleSet: false,
      poleX: 0,
      poleY: 0,
      anchored: null,
    };
    tr.euclidean = { centerX: 0, centerY: 0, zoom: 0.92, angle: 0, aspect: 1 };
    tr.options = { animation: true, infinite: true };

    writeFileSync(join(ax2Dir, `${presetName}.json`), JSON.stringify(doc, null, 1) + '\n');
    nAx++;
  }
}
console.log(`wrote ${nAx} axial centered=false spherical presets to ${ax2Dir}`);

// 2. Generate all 7 polyhedral spherical presets -> presets/polyhedral/ph2/ph2-<stem>.json
//    Preserves every hand-edited motif & palette from presets/polyhedral/ph/ verbatim.
const phDir = join(CAT, 'presets', 'polyhedral', 'ph');
const ph2Dir = join(CAT, 'presets', 'polyhedral', 'ph2');
mkdirSync(ph2Dir, { recursive: true });
const POLY_GROUPS = ['332', '3*2', '*332', '432', '*432', '532', '*532'];
for (const g of POLY_GROUPS) {
  const stem = g.replace(/\*/g, 's');
  const srcPath = join(phDir, `ph-${stem}.json`);
  const doc = JSON.parse(readFileSync(srcPath, 'utf8'));
  const presetName = `ph2-${stem}`;
  doc.name = presetName;
  doc.appInfo = {
    appName: 'SymRenderer.Group_Spherical.PatternDrawing.InversiveNavigator_v1',
    fileFormatRelease: 1,
  };
  const visChildren = doc.params.visualization.params.layers.params.children;
  const drawingLayer = visChildren.find(c => c.params.id === 'drawing').params;
  drawingLayer.useMipmap = true;
  drawingLayer.useCrown = true;
  drawingLayer.subgroups.params.maxIndex = 12;
  const overlayLayer = visChildren.find(c => c.params.id === 'overlay');
  if (overlayLayer && overlayLayer.params) overlayLayer.params.enabled = false;

  const tr = doc.params.tools.transform.params;
  tr.mode = 'spherical';
  tr.spherical = { enabled: true };
  tr.inversive = {
    enabled: true,
    itrans: [],
    poleSet: false,
    poleX: 0,
    poleY: 0,
    anchored: null,
  };
  tr.euclidean = { centerX: 0, centerY: 0, zoom: 0.92, angle: 0, aspect: 1 };
  tr.options = { animation: true, infinite: true };

  writeFileSync(join(ph2Dir, `${presetName}.json`), JSON.stringify(doc, null, 1) + '\n');
}
console.log(`wrote ${POLY_GROUPS.length} polyhedral spherical presets to ${ph2Dir}`);
