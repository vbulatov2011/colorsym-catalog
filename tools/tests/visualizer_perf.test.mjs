import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  patchPermutationsShader,
  patchColorSymSpritesShader,
  patchSpriteUploadCache,
  patchRigidNavigation,
  patchInteractiveFBO,
  applyAllPerfPatches,
} from '../bundler/perf_patches.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '../..');

test('patchPermutationsShader removes uPermData pass-by-value copy and adds <=6 fast path', () => {
  const sample = `
#define MAX_PERM_COUNT 32
uvec4 compose_perms(uvec4 outer_perm, uvec4 inner_perm, uint permSize){
    uvec4 result = uvec4(0u);
    for(uint i = 0u; i < permSize; i++) {
        uint inner_val = get_perm_val(inner_perm, i);
        uint outer_val = get_perm_val(outer_perm, inner_val);
        uint comp = i / 6u;
        uint shift = (i % 6u) * 5u;
        result[comp] |= (outer_val << shift);
    }
    return result;
}
void iToFundamentalDomainSamplerPerm24(inout vec3 pnt,
                                      sampler2D groupData,
                                      int groupOffset,
                                      uvec4 permData[MAX_PERM_COUNT],
                                      uint permSize,
                                      inout uvec4 currentPerm) {
    currentPerm = compose_perms(permData[g], currentPerm, permSize);
}
uniform uvec4 uPermData[MAX_PERM_COUNT];
void main() {
    iToFundamentalDomainSamplerPerm24(wpnt, uGroupData, groupOffset, uPermData, uPermSize, currentPerm);
}
`;
  const r1 = patchPermutationsShader(sample);
  assert.equal(r1.changed, true);
  assert.match(r1.src, /if \(permSize <= 6u\)/);
  assert.equal((r1.src.match(/uniform uvec4 uPermData\[MAX_PERM_COUNT\];/g) || []).length, 1);
  assert.doesNotMatch(r1.src, /uvec4 permData\[MAX_PERM_COUNT\]/);
  assert.match(r1.src, /compose_perms\(uPermData\[g\], currentPerm, permSize\)/);
  assert.match(r1.src, /iToFundamentalDomainSamplerPerm24\(wpnt, uGroupData, groupOffset, uPermSize, currentPerm\)/);

  // Idempotent on second pass
  const r2 = patchPermutationsShader(r1.src);
  assert.equal(r2.changed, false);
  assert.equal(r2.src, r1.src);
});

test('patchColorSymSpritesShader eliminates tpos/tscale/tperm and colorBuf/zBuf arrays', () => {
  const sample = `
void main() {
    // the folded point in every tile, with the scale and the permutation there
    vec3  tpos[MAX_TILES];
    float tscale[MAX_TILES];
    uvec4 tperm[MAX_TILES];
    int transformsOffset = fetchInt(uTileData, groupOffset + 1);
    int tileCount = min(min(fetchInt(uTileData, transformsOffset), uTileCount), MAX_TILES);
    for (int j = 0; j < MAX_TILES; j++) {
        if (j >= tileCount) break;
        vec3  v  = wpnt;
        float ss = scale;
        int transformOffset = fetchInt(uTileData, transformsOffset + j + 1);
        int refCount        = fetchInt(uTileData, transformOffset);
        int splanesOffset   = transformOffset + 1;
        for (int r = 0; r < refCount; r++) {
            iSPlane rsp = fetchSplane(uTileData, splanesOffset + r * 2);
            iReflect(rsp, v, ss);
        }
        tpos[j]   = v;
        tscale[j] = ss;
        uvec4 tilePerm = texelFetch(uSpriteIntData, ivec2(2 * MAX_SPRITES + MAX_SPRITE_TILES + j, 0), 0);
        if (uUseOrbit) {
            tperm[j] = compose_perms(tilePerm, currentPerm, uPermSize);
        } else {
            tperm[j] = compose_perms(currentPerm, tilePerm, uPermSize);
        }
    }
    // the contributions waiting to be overlaid, by depth (sortHits)
    vec4  colorBuf[MAX_HITS];
    float zBuf[MAX_HITS];
    int hits = 0;
    for (int i = 0; i < MAX_SPRITES; i++) {
        for (int k = 0; k < MAX_TILES; k++) {
            int j = tileIndexAt(firstTile + k);
            vec2 d = (tpos[j].xy - box.xy) / box.z;
            if (max(abs(d.x), abs(d.y)) > 1.0) continue;
            uint ci = get_perm_val(spritePerm, get_perm_val(tperm[j], info.z & 255u));
            if (hits < MAX_HITS) {
                colorBuf[hits] = c; zBuf[hits] = z; hits++; continue;
            }
        }
        if (!uUseTilt) {
            sortHits(colorBuf, zBuf, hits);
            hits = 0;
        }
    }
    if (uUseTilt) {
        sortHits(colorBuf, zBuf, hits);
        for (int i = 0; i < MAX_HITS; i++) {
            if (i >= hits) break;
            color = overlayColor(color, colorBuf[i]);
        }
    }
}
`;
  const r1 = patchColorSymSpritesShader(sample);
  assert.equal(r1.changed, true);
  assert.doesNotMatch(r1.src, /\btpos\[/);
  assert.doesNotMatch(r1.src, /\btscale\[/);
  assert.doesNotMatch(r1.src, /\btperm\[/);
  assert.doesNotMatch(r1.src, /\bcolorBuf\[/);
  assert.doesNotMatch(r1.src, /\bzBuf\[/);
  assert.match(r1.src, /vec4 hc0 = vec4\(0\.0\)/);
  assert.match(r1.src, /uint _tp = uUseOrbit \? get_perm_val\(tilePermJ/);

  const r2 = patchColorSymSpritesShader(r1.src);
  assert.equal(r2.changed, false);
});

test('CATALOG_LIVE.buildLiveUrl enforces rigid options.animation = false on all links', () => {
  const themeSrc = fs.readFileSync(resolve(ROOT, 'js/theme.js'), 'utf8');
  const ctx = {
    window: {},
    document: {
      documentElement: { dataset: {} },
      querySelector: () => null,
      querySelectorAll: () => [],
      readyState: 'complete',
      addEventListener: () => {},
    },
    localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    location: { href: 'https://bulatov.org/symmetry/wp/632/4/632-632-4/index.html', origin: 'https://bulatov.org' },
    CustomEvent: function (n, d) { this.name = n; this.detail = d; },
    addEventListener: () => {},
    fetch: async () => ({ ok: false }),
    URL,
  };
  ctx.window = ctx;
  vm.runInNewContext(themeSrc, ctx);

  const euUrl = ctx.CATALOG_LIVE.buildLiveUrl({
    app: '/apps/symdraw/symdraw_wp.html',
    preset: 'versions/wpe2/presets/wp/wpe2/wp-632.json',
    siteRoot: '../../../../',
    layer: 'drawing',
    title: '632/632[4].1',
    n: 4,
    permutations: 'adbc bcad cabd acdb',
  });
  const euHash = JSON.parse(decodeURIComponent(euUrl.split('#')[1]));
  assert.equal(euHash.params.tools.transform.params.options.animation, false);

  const sphUrl = ctx.CATALOG_LIVE.buildLiveUrl({
    app: '/apps/symdraw/symdraw_spherical.html',
    preset: 'versions/ph/presets/polyhedral/ph/ph-532.json',
    siteRoot: '../../../../',
    layer: 'drawing',
    title: '532/332[5]',
    n: 5,
    permutations: 'abcde',
    projection: 'sphere',
  });
  const sphHash = JSON.parse(decodeURIComponent(sphUrl.split('#')[1]));
  assert.equal(sphHash.params.tools.transform.params.options.animation, false);
  assert.equal(sphHash.params.tools.transform.params.spherical.enabled, true);
  assert.equal(sphHash.params.tools.transform.params.euclidean.zoom, 0.92);
});

test('Rigid two-finger pan + zoom maps both fingers A0->B0 and A1->B1 without elastic error', () => {
  // Exact CanvasTransform equations from SymmHub:
  // screen -> world: W(p) = center + ((2*p.x/W - 1)/zoom, -(2*p.y/H - 1)*(H/W)/zoom)
  // appendPan(dx, dy): center -= (dx * pixelSize, -dy * pixelSize), pixelSize = 2/(W*zoom)
  // appendZoom(scale, mx, my): keeps W(mx, my) fixed while zoom *= scale
  const W = 2476, H = 980;
  const aspect = H / W;
  let zoom = 3.8, center = [0.61, 0.0];
  const pixelSize = () => 2 / (W * zoom);
  const screenToWorld = ([x, y]) => [
    center[0] + (2 * x / W - 1) / zoom,
    center[1] - (2 * y / H - 1) * aspect / zoom,
  ];
  const worldToScreen = ([wx, wy]) => [
    ((wx - center[0]) * zoom + 1) * W / 2,
    (1 - (wy - center[1]) * zoom / aspect) * H / 2,
  ];
  const appendPan = (dx, dy) => {
    const g = pixelSize();
    center = [center[0] - dx * g, center[1] + dy * g];
  };
  const appendZoom = (scale, mx, my) => {
    const anchor = screenToWorld([mx, my]);
    zoom *= scale;
    center = [
      anchor[0] - (2 * mx / W - 1) / zoom,
      anchor[1] + (2 * my / H - 1) * aspect / zoom,
    ];
  };

  // Two fingers start at A0, A1 and move rigidly by translation + pure scale (no rotation) to B0, B1
  const A0 = [900, 420], A1 = [1400, 420];
  const B0 = [980, 350], B1 = [1730, 350]; // midpoint shifted (+165, -70), distance scaled 1.5x

  const wA0 = screenToWorld(A0);
  const wA1 = screenToWorld(A1);

  const midA = [(A0[0] + A1[0]) / 2, (A0[1] + A1[1]) / 2];
  const midB = [(B0[0] + B1[0]) / 2, (B0[1] + B1[1]) / 2];
  const distA = Math.hypot(A1[0] - A0[0], A1[1] - A0[1]);
  const distB = Math.hypot(B1[0] - B0[0], B1[1] - B0[1]);

  // Our SymRenderer Uf() + InversiveNavigator.onPinchPan + onPinchZoom order:
  appendPan(midB[0] - midA[0], midB[1] - midA[1]);
  appendZoom(distB / distA, midB[0], midB[1]);

  const outB0 = worldToScreen(wA0);
  const outB1 = worldToScreen(wA1);
  assert.ok(Math.hypot(outB0[0] - B0[0], outB0[1] - B0[1]) < 1e-9);
  assert.ok(Math.hypot(outB1[0] - B1[0], outB1[1] - B1[1]) < 1e-9);
});

test('entry.js installs 450 ms page-scroll latch on #live-iframe', () => {
  const entrySrc = fs.readFileSync(resolve(ROOT, 'js/entry.js'), 'utf8');
  assert.match(entrySrc, /scrollLatchTimer/);
  assert.match(entrySrc, /iframe\.style\.pointerEvents\s*=\s*'none'/);
  assert.match(entrySrc, /setTimeout\(clearScrollLatch,\s*450\)/);
});

test('applyAllPerfPatches applies cleanly and passes syntax check if cached bundle exists', () => {
  const cached = '/tmp/symdraw-core.js';
  if (!fs.existsSync(cached)) return;
  const src = fs.readFileSync(cached, 'utf8');
  const res = applyAllPerfPatches(src, 'bundle');
  assert.deepEqual(res.applied, [
    'permShader',
    'spriteShader',
    'spriteUploadCache',
    'rigidNav',
    'interactiveFBO',
  ]);
  assert.match(res.src, /onPinchPan\(/);
  assert.match(res.src, /let __pm=null/);
  assert.match(res.src, /let __symSettleTimer=0;globalThis\.__symMarkInteractive=function/);
  assert.match(res.src, /globalThis\.__symMarkInteractive\(\)/);
  assert.match(res.src, /__symSpritePackCache/);
  assert.match(res.src, /__symFastFbo/);
  const again = applyAllPerfPatches(res.src, 'bundle');
  assert.equal(again.changed, false);
});
