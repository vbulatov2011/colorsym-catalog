/*
  catalog_driver.js — ScriptAPI driver for batch rendering catalog layers.

  Lives in the catalog (tools/render/), and runs inside a SymmHub app: the
  catalog's dev server, tools/serve_symmhub.mjs, serves SymmHub at / and this
  folder at /catalog/, and SymmHub's boot pages load the driver from there -
  /apps/symdraw/catalog_render.html (a symdraw drawing as the motif) and
  /apps/sympix/catalog_render.html (the sympix template), both with
  ?script=<url> to load another driver.  It talks to the app through the
  ScriptAPI it is handed and imports SymmHub's group libraries by absolute
  path (/lib/...), which resolve on the same server.  Moved here from SymmHub's
  apps/sympix/scripts/ (2026-11-14); its earlier history is in SymmHub's git.

  Exposes window.catalog with helpers to load a preset, patch parameters,
  render at an explicit size and POST the PNG to the dev server's /save
  endpoint, which writes into the colorsym catalog tree.

  A job is a plain object:

    {
      outDir: 'wp/632/3/632-632-3/gen',
      size:   800,
      preset: '/catalog/presets/wp_632_632_3.1.json',   // template for all items
      view:   { zoom: 0.45, centerX: 0, centerY: 0 },   // same framing for all
      items: [
        { file:   'group_pattern.png',
          preset: '...',        // optional per item template
          params: { ... },      // nested patch handed to api.setParams
          layers: { arrows: { permIndex: 1, useOrbit: false },
                    overlay: { overlays: { tiling: { enabled: true } } } },
          enable: { arrows: true, overlay: false }   // layer on/off shorthand
        }, ...
      ]
    }

  Run one with:   await catalog.runJob(jobObject)
              or  await catalog.runJobUrl('/catalog/jobs/632_632_3.json')
              or  open the page with ?job=<url>

  A render list - a JSON array of job URLs (tools/version.py build writes one
  per version) - runs them one after another:
                  await catalog.runList('/catalog/versions/wpe/render_list.json',
                                        {done: 'versions/wpe/render_done.json'})
              or  open the page with ?list=<url>&done=<path>
  window.catalogRun shows its progress; `done`, a path under the catalog root,
  gets the run's report when the list is through.
*/

export default function catalogDriver(api) {

    const canvas = () => document.querySelector('canvas.layeredCanvas') ||
                         document.querySelector('canvas');

    // catalog images are square; 800 matches the hand built entry's PNGs
    const DEFAULT_SIZE = 800;

    // a preset's texture sidecar loads asynchronously, but only once per job -
    // the image cache keys by content hash, so later loads of the same preset
    // hit it.  Wait for the real signal (no loads in flight, one frame drawn)
    // instead of sleeping a fixed interval.
    const SETTLE_CAP_MS = 4000;

    const sleep = ms => new Promise(r => setTimeout(r, ms));

    /**
     * Resolve once pending texture loads have drained and a frame can be
     * drawn.  Returns the milliseconds waited, for the job report.
     */
    async function waitForIdle(capMs = SETTLE_CAP_MS) {
        const t0 = performance.now();
        const cache = (typeof window !== 'undefined') && window.__symCustomImageCache;
        while (cache && cache.loadingImages.size > 0 &&
               performance.now() - t0 < capMs)
            await sleep(20);
        // yield one frame when the tab is visible - but never wait on it: a
        // hidden tab (batch rendering with the pane closed) fires no
        // animation frames at all, and renderToCanvas draws offscreen anyway.
        await Promise.race([
            new Promise(r => requestAnimationFrame(() => r())),
            sleep(50),
        ]);
        return performance.now() - t0;
    }

    /**
     * Read a live params tree into a plain values object - the mirror of
     * applyParams(), which walks the same shape writing setValue() at leaves.
     */
    function snapshotParams(params) {
        const out = {};
        for (const key of Object.keys(params)) {
            const t = params[key];
            if (!t || typeof t !== 'object') continue;
            if (typeof t.getValue === 'function') {
                if (t.serializable === false) continue;
                try {
                    const v = t.getValue();
                    out[key] = (v === null || typeof v !== 'object') ? v
                             : structuredClone(v);
                } catch (e) { /* not readable: leave this one alone */ }
            } else {
                const sub = snapshotParams(t);
                if (Object.keys(sub).length) out[key] = sub;
            }
        }
        return out;
    }

    /** ids of the renderer's layers, e.g. ['colorTiles', 'arrows', 'overlay'] */
    function layerIds() {
        const root = api.getVisualization();
        const layers = (root && typeof root.getLayers === 'function')
                     ? root.getLayers() : [];
        return layers.map(l => l && l.id).filter(Boolean);
    }

    /**
     * The state a preset reload used to reset: every layer's params.  Taken
     * once, just after the template loads, and restored before each item.
     */
    function snapshotLayers() {
        const out = {};
        for (const id of layerIds()) {
            const layer = api.getVisualization(id);
            if (layer && layer.getParams) out[id] = snapshotParams(layer.getParams());
        }
        return out;
    }

    function restoreLayers(snap) {
        for (const [id, values] of Object.entries(snap)) setLayer(id, values);
    }

    /** flatten a nested patch object into dot paths, for global params */
    function paramPaths(obj, trail = '') {
        const out = [];
        for (const [k, v] of Object.entries(obj)) {
            const path = trail ? trail + '.' + k : k;
            if (v !== null && typeof v === 'object' && !Array.isArray(v))
                out.push(...paramPaths(v, path));
            else out.push(path);
        }
        return out;
    }

    function valueAt(tree, path) {
        let node = tree;
        for (const part of path.split('.')) {
            if (node === null || node === undefined) return undefined;
            node = node[part];
        }
        return node;
    }

    function listParams(path) {
        let node = api.getParams();
        if (path) {
            for (const part of path.split('.')) {
                node = node && (node[part] !== undefined ? node[part]
                              : (node.params ? node.params[part] : undefined));
                if (node === undefined) return 'no node at ' + part;
            }
        }
        return Object.keys(node);
    }

    /**
     * Walk a nested plain object against a live params tree, calling setValue()
     * at the leaves.  Layer params are not reachable through the ScriptAPI dot
     * paths, so this is how per layer settings get applied.
     * Returns the paths that had no matching param, for reporting.
     * With dry set it only checks the paths and sets nothing.
     */
    function applyParams(params, values, trail = '', dry = false) {
        const missing = [];
        for (const key of Object.keys(values)) {
            const target = params[key];
            const value = values[key];
            if (target === undefined) { missing.push(trail + key); continue; }
            if (value !== null && typeof value === 'object' && !Array.isArray(value)
                && typeof target.setValue !== 'function') {
                missing.push(...applyParams(target, value, trail + key + '.', dry));
            } else if (typeof target.setValue === 'function') {
                if (!dry) target.setValue(value);
            } else {
                missing.push(trail + key);
            }
        }
        return missing;
    }

    // ── Subgroup as a group of its own ───────────────────────────────────────
    //
    //  Build H from the current wallpaper group plus a coset table, and install
    //  it as the renderer's group.  Everything that consumes a group then works
    //  on H: the overlay's fundamental domain, its tiling, and its pairing
    //  transforms.  setSubgroup(null) puts G back.

    let mGroupLib = null;
    async function groupLib() {
        if (!mGroupLib) {
            const [sd, wp, gl, inv, dd, pm, dg] = await Promise.all([
                import('/lib/grouplib/SubgroupDomain.js'),
                import('/lib/grouplib/WallpaperGroups.js'),
                import('/lib/grouplib/grouplib.js'),
                import('/lib/invlib/invlib.js'),
                import('/lib/grouplib/DirichletDomain.js'),
                import('/lib/grouplib/Permutations.js'),
                import(new URL('dirichlet_group.mjs', import.meta.url).href),   // beside this file
            ]);
            mGroupLib = { ...sd, ...wp, Group: inv.Group, iPlane: inv.iPlane,
                          Group_Frieze: gl.Group_Frieze,
                          Group_Rosette: gl.Group_Rosette,
                          Group_Spherical: gl.Group_Spherical,
                          Group_KLM: gl.Group_KLM,
                          Group_KLMN: gl.Group_KLMN,
                          dirichlet: { lib: { ...dd, ...pm }, ...dg } };
        }
        return mGroupLib;
    }

    /**
     * Build the base group G0 from the document's symmetry params, dispatching
     * across all catalog group families (Wallpaper, Frieze, Spherical, KLM, or
     * fallback to the renderer's live group). Rebuilding from params avoids
     * applying the document's symmetry transform twice.
     */
    function buildBaseGroup(lib, sym) {
        const gt = sym.groupType || '';
        const cls = sym.group && sym.group.className;
        const gp = (sym.group && sym.group.params) || {};
        if (gt === 'Wallpaper' || cls === 'Group_WP') {
            return new lib.Group(lib.iWallpaperGroup({
                name: gp.type, a: gp.a, b: gp.b, c: gp.c,
                angle_a: (gp.angle_a || 0) * Math.PI / 180,
                angle_b: (gp.angle_b === undefined ? 90 : gp.angle_b) * Math.PI / 180,
                domainShape: gp.domainShape,
            }));
        }
        if (gt === 'Frieze' || cls === 'Group_Frieze') {
            return new lib.Group_Frieze({ type: gp.type, a: gp.a }).getGroup();
        }
        if (gt === 'Rosette' || cls === 'Group_Rosette') {
            return new lib.Group_Rosette({ type: gp.type, n: gp.n }).getGroup();
        }
        if (gt === 'Spherical' || cls === 'Group_Spherical') {
            return new lib.Group_Spherical({
                type: gp.type, n: gp.n, subtype: gp.subtype,
                ...(gp.centered !== undefined ? { centered: gp.centered } : {}),
            }).getGroup();
        }
        if (gt === 'KLM' || cls === 'Group_KLM') {
            const maker = new lib.Group_KLM();
            Object.assign(maker.params, {
                K: gp.K, L: gp.L, M: gp.M, s: gp.s, hasR: gp.hasR,
            });
            return maker.getGroup();
        }
        if (gt === 'KLMN' || cls === 'Group_KLMN') {
            const maker = new lib.Group_KLMN();
            Object.assign(maker.params, {
                K: gp.K, L: gp.L, M: gp.M, N: gp.N, s: gp.s,
                ...(gp.aspect !== undefined ? { aspect: gp.aspect } : {}),
                ...(gp.twist !== undefined ? { twist: gp.twist } : {}),
                ...(gp.shift !== undefined ? { shift: gp.shift } : {}),
                ...(gp.bend !== undefined ? { bend: gp.bend } : {}),
                ...(gp.uhp !== undefined ? { uhp: gp.uhp } : {}),
            });
            return maker.getGroup();
        }
        return api.getGroup();
    }

    /**
     * G as the document draws it: the group of its parameters on its domain
     * shape (G0, whose generators the job's coset tables and words are written
     * in) and, when the document turns on a Dirichlet domain, the group on that
     * domain (DG, built as the renderer builds it: dirichlet_group.mjs).
     * @returns {Promise<{G0, G, DG}>}  G = DG || G0, the group whose cells to draw
     */
    async function documentGroup() {
        const lib = await groupLib();
        const sym = api.getParams().symmetry;
        const G0 = buildBaseGroup(lib, sym);
        const DG = lib.dirichlet.dirichletGroup(lib.dirichlet.lib, G0, sym.dirichlet);
        return { G0, G: DG || G0, DG };
    }

    /**
     * Install the subgroup with the given coset table as the rendered group.
     * @param {string|null} cosets  e.g. 'acb bca cab'; null restores G
     * @returns {Promise<object>}   a short description of what was installed
     */
    async function setSubgroup(cosets) {
        if (!cosets) {
            api.setGroupOverride(null);
            return { group: 'G (override cleared)' };
        }
        const lib = await groupLib();
        const sym = api.getParams().symmetry;
        const gp = (sym.group && sym.group.params) || {};
        const G = buildBaseGroup(lib, sym);
        const H = lib.makeSubgroupGroup({ group: G, cosets });
        api.setGroupOverride(H);
        const dom = H.subgroupDomain;
        return {
            parent: gp.type || sym.groupType,
            index: dom.n,
            sides: H.getFundDomain().length,
            generators: dom.generators.map(gi => dom.pairings[gi].word),
            isometries: dom.generators.map(gi => lib.isometryToString(dom.pairings[gi].isometry)),
        };
    }

    /**
     * Patch SymmHub's native GPU overlay layer to draw a subgroup H directly on
     * any geometry (including non-Euclidean Spherical / Hyperbolic KLM domains
     * where straight-line 2D polygon drawing does not apply).
     */
    function overlaySubgroup(cosets, items = {}) {
        const symPatch = cosets ? { type: 'subgroup', cosets } : { type: 'renderer', cosets: '' };
        const overlays = {};
        for (const [id, cfg] of Object.entries(items)) {
            overlays[id] = cfg === false ? { enabled: false }
                : Object.assign({ enabled: true, symmetry: symPatch }, cfg === true ? {} : cfg);
        }
        return setLayer('overlay', { enabled: true, overlays });
    }

    /**
     * Set params on one visualization layer, addressed by its layer id.
     * The overlay layer's items are patched by item id,
     * {overlays: {tiling: {enabled: true}, ...}}; the layer only warns about
     * an id it lacks and ignores keys an item lacks, so both are checked here
     * and reported with the rest.
     */
    function setLayer(id, values) {
        const layer = api.getVisualization(id);
        if (!layer) return ['layer "' + id + '" not found'];
        const missing = [];
        const items = values.overlays;
        if (items && typeof items === 'object' && !Array.isArray(items)
            && items.className === undefined && items.params === undefined
            && typeof layer.getItem === 'function') {
            for (const [itemId, v] of Object.entries(items)) {
                const item = layer.getItem(itemId);
                if (!item) missing.push('overlays.' + itemId + ' (no such item)');
                else if (v && typeof v === 'object')
                    missing.push(...applyParams(item.getParams(), v, 'overlays.' + itemId + '.', true));
            }
        }
        missing.push(...applyParams(layer.getParams(), values));
        return missing.map(m => id + '.' + m);
    }

    /**
     * Render at an explicit pixel size and POST the PNG to the dev server.
     * @param {string} relPath  path under the catalog root
     * @param {object} [opt]    {size} or {width, height}; defaults to 800x800
     */
    async function save(relPath, opt = {}) {
        const width  = opt.width  || opt.size || DEFAULT_SIZE;
        const height = opt.height || opt.size || DEFAULT_SIZE;
        const cnv = api.renderToCanvas(width, height);
        const blob = await new Promise(r => cnv.toBlob(r, 'image/png'));
        const resp = await fetch('/save?path=' + encodeURIComponent(relPath),
                                 { method: 'POST', body: blob });
        const out = await resp.json();
        return { ...out, width, height };
    }

    /**
     * Apply one configuration block: subgroup selection, param patch, layer
     * enables and layer params.  Returns the params that had no match.
     */
    async function applyConfig(cfg) {
        const missing = [];
        if (cfg.subgroup !== undefined) await setSubgroup(cfg.subgroup);
        if (cfg.params) api.setParams(cfg.params);
        if (cfg.enable)
            for (const [id, on] of Object.entries(cfg.enable))
                missing.push(...setLayer(id, { enabled: on }));
        if (cfg.layers)
            for (const [id, values] of Object.entries(cfg.layers))
                missing.push(...setLayer(id, values));
        if (cfg.overlaySubgroup)
            missing.push(...overlaySubgroup(cfg.overlaySubgroup.subgroup, cfg.overlaySubgroup.overlays || {}));
        return missing;
    }

    /**
     * Render several configurations and stack them into a single image, in the
     * order given.  This is how the catalog's images have always been built:
     * one geometric fact per layer, composited.  Each entry may carry
     * {opacity} to fade its contribution.
     *
     * @returns {HTMLCanvasElement}
     */
    async function composeCanvas(configs, width, height) {
        const out = document.createElement('canvas');
        out.width = width; out.height = height;
        const ctx = out.getContext('2d');
        const missing = [];
        for (const cfg of configs) {
            missing.push(...await applyConfig(cfg));
            const layer = api.renderToCanvas(width, height);
            ctx.globalAlpha = (cfg.opacity === undefined) ? 1 : cfg.opacity;
            ctx.drawImage(layer, 0, 0);
        }
        ctx.globalAlpha = 1;
        return { canvas: out, missing };
    }

    // -- Subgroup geometry, drawn as vectors ---------------------------------
    //
    //  The reduction algorithm needs a convex fundamental domain, and the union
    //  of coset cells usually is not one.  So H's geometry is never handed to
    //  the reducer: G stays the group, and H's domain, tiling and markers are
    //  drawn as plain 2d vectors from the SubgroupDomain data - the transversal
    //  cells (a union of copies of G's domain), the boundary sides, and the
    //  H-translates of the whole union.  Non convex unions come for free.

    const geoCache = new Map();

    async function subgroupGeo(cosets) {
        const sym = api.getParams().symmetry;
        const gp = (sym.group && sym.group.params) || {};
        const dc = sym.dirichlet || {};
        const cacheKey = JSON.stringify([sym.groupType, gp,
                                         dc.enabled ? [dc.baseX, dc.baseY, dc.words] : null, cosets]);
        if (geoCache.has(cacheKey)) return geoCache.get(cacheKey);

        const lib = await groupLib();
        const inv = await import('/lib/invlib/invlib.js');
        const { G, DG } = await documentGroup();
        const D = lib.dirichlet;
        const gWord = w => DG ? D.sourceWord(D.lib, DG, w) : w;
        const apply = (it, v) => {
            const p = it.transform(inv.iPoint([v[0], v[1], 0, 0]));
            return [p.v[0], p.v[1]];
        };

        const fd = G.getFundDomain();
        const curved = fd.some(sp => sp.type === 1);
        const dom = lib.buildSubgroupDomain({ group: G, checkConvex: false,
                                              cosets: DG ? D.sideCosets(D.lib, DG, cosets) : cosets });

        // Curved (Spherical / Hyperbolic KLM) domains cannot be polygon-clipped by
        // linear plane intersections: return the subgroup domain data so callers can
        // use SymmHub's native GPU subgroup overlays (overlaySubgroup).
        if (curved) {
            const gens = dom.generators.map(gi => dom.pairings[gi].itrans);
            const geo = { G, dom, curved: true, cells: [], boundary: [],
                          bbox: { x0: -1, x1: 1, y0: -1, y1: 1 }, center: [0, 0], diam: 2,
                          fdCentroid: [0, 0], hGens: gens.concat(gens.map(g => g.getInverse())),
                          cosetTransversal: (dom.cosetTransversal || []).map(t => ({
                              word: gWord(t.word), itrans: t.itrans })),
                          classify: lib.classifyEuclidean, apply,
                          Identity: () => new inv.ITransform([], '') };
            geoCache.set(cacheKey, geo);
            return geo;
        }

        // vertices of G's (convex) Euclidean fundamental domain, ordered around it.
        // For unbounded strips (Frieze groups), clip y within [-CLIP_Y, +CLIP_Y].
        const EPS = 1e-7;
        const collectVerts = (planes) => {
            const out = [];
            for (let i = 0; i < planes.length; i++) {
                for (let j = i + 1; j < planes.length; j++) {
                    const [a1, b1, d1] = [planes[i].v[0], planes[i].v[1], planes[i].v[3]];
                    const [a2, b2, d2] = [planes[j].v[0], planes[j].v[1], planes[j].v[3]];
                    const det = a1 * b2 - a2 * b1;
                    if (Math.abs(det) < EPS) continue;
                    const x = (d1 * b2 - d2 * b1) / det;
                    const y = (a1 * d2 - a2 * d1) / det;
                    if (planes.every(sp => sp.v[0] * x + sp.v[1] * y - sp.v[3] <= 1e-6))
                        out.push([x, y]);
                }
            }
            return out;
        };
        let planes = fd;
        let verts = collectVerts(planes);
        let unbounded = false;
        let unboundedKind = null;
        if (verts.length < 3) {
            unbounded = true;
            const isRosetteWedge = fd.length > 0 && fd.every(sp => Math.abs(sp.v[3]) < 1e-6);
            if (isRosetteWedge) {
                unboundedKind = 'rosette';
                const CLIP_R = 12.0;
                planes = fd.concat([
                    lib.iPlane([ 1,  0, 0, CLIP_R]),
                    lib.iPlane([-1,  0, 0, CLIP_R]),
                    lib.iPlane([ 0,  1, 0, CLIP_R]),
                    lib.iPlane([ 0, -1, 0, CLIP_R]),
                ]);
                verts = collectVerts(planes);
            } else {
                unboundedKind = 'strip';
                // Extend far past the visible frame so vertical walls run off-canvas cleanly
                // without showing artificial horizontal caps inside the frame.
                const CLIP_Y = 12.0;
                planes = fd.concat([lib.iPlane([0, 1, 0, CLIP_Y]), lib.iPlane([0, -1, 0, CLIP_Y])]);
                verts = collectVerts(planes);
            }
        }
        const cx = verts.reduce((s2, v) => s2 + v[0], 0) / verts.length;
        const cy = verts.reduce((s2, v) => s2 + v[1], 0) / verts.length;
        verts.sort((a, b) => Math.atan2(a[1] - cy, a[0] - cx) - Math.atan2(b[1] - cy, b[0] - cx));

        // label each polygon edge with the fundamental domain side it lies on (-1 for clip cap)
        const edges = verts.map((v, i) => {
            const w = verts[(i + 1) % verts.length];
            const mx = (v[0] + w[0]) / 2, my = (v[1] + w[1]) / 2;
            let side = -1, best = 1e-5;
            fd.forEach((sp, k) => {
                const d = Math.abs(sp.v[0] * mx + sp.v[1] * my - sp.v[3]);
                if (d < best) { best = d; side = k; }
            });
            return { a: v, b: w, side };
        });

        const cells = dom.cells.map(c => ({
            coset: c.coset,
            word: gWord(c.word),
            itrans: c.itrans,
            poly: verts.map(v => apply(c.itrans, v)),
        }));
        const boundary = dom.sides.filter(sd => sd.kind === 'boundary').map(sd => {
            const cell = dom.cells[sd.cell];
            const e = edges.find(ed => ed.side === sd.side);
            return e ? { a: apply(cell.itrans, e.a), b: apply(cell.itrans, e.b) } : null;
        }).filter(Boolean);

        const xs = cells.flatMap(c => c.poly.map(q => q[0]));
        const ys = cells.flatMap(c => c.poly.map(q => q[1]));
        let bbox, center, diam, fdCentroid;
        if (unbounded && unboundedKind === 'rosette') {
            const rDir = Math.hypot(cx, cy) > 1e-6 ? [cx / Math.hypot(cx, cy), cy / Math.hypot(cx, cy)] : [1, 0];
            bbox = { x0: -1, x1: 1, y0: -1, y1: 1 };
            fdCentroid = [0.55 * rDir[0], 0.55 * rDir[1]];
            center = fdCentroid;
            diam = 2.0;
        } else if (unbounded) {
            // Keep anchor / bbox / diam on the visible strip band (y in [0, 0.5] or [-0.5, 0.5])
            // so motion glyphs (f_k, g_k) and hTranslates stay centered on the frieze.
            const hasY0 = fd.some(sp => Math.abs(sp.v[0]) < 1e-6 && Math.abs(sp.v[1] + 1) < 1e-6 && Math.abs(sp.v[3]) < 1e-6);
            bbox = { x0: Math.min(...xs), x1: Math.max(...xs),
                     y0: hasY0 ? 0 : -0.65, y1: 0.65 };
            center = [(bbox.x0 + bbox.x1) / 2, hasY0 ? 0.32 : 0];
            diam = Math.max(bbox.x1 - bbox.x0, bbox.y1 - bbox.y0);
            fdCentroid = [cx, hasY0 ? 0.32 : 0.12];
        } else {
            bbox = { x0: Math.min(...xs), x1: Math.max(...xs),
                     y0: Math.min(...ys), y1: Math.max(...ys) };
            center = [(bbox.x0 + bbox.x1) / 2, (bbox.y0 + bbox.y1) / 2];
            diam = Math.hypot(bbox.x1 - bbox.x0, bbox.y1 - bbox.y0);
            fdCentroid = [cx, cy];
        }

        // H's pairing generators, for enumerating the translates of the domain
        const gens = dom.generators.map(gi => dom.pairings[gi].itrans);
        const hGens = gens.concat(gens.map(g => g.getInverse()));

        const geo = { G, dom, cells, boundary, bbox, center, diam,
                      fdCentroid, hGens,
                      cosetTransversal: (dom.cosetTransversal || []).map(t => ({
                          word: gWord(t.word), itrans: t.itrans })),
                      classify: lib.classifyEuclidean, apply,
                      Identity: () => new inv.ITransform([], '') };
        geoCache.set(cacheKey, geo);
        return geo;
    }

    /** H-translates whose copy of the domain touches a disc of radius R */
    function hTranslates(geo, R) {
        const P0 = [geo.center[0] + 0.1234, geo.center[1] + 0.0567];
        const P1 = [geo.center[0] - 0.0721, geo.center[1] + 0.1618];
        const key = t => {
            const a = geo.apply(t, P0), b = geo.apply(t, P1);
            return [a[0], a[1], b[0], b[1]].map(v => v.toFixed(5)).join(',');
        };
        const id = geo.Identity();
        let frontier = [id];
        const seen = new Map([[key(id), id]]);
        for (let d = 0; d < 40 && seen.size < 1500; d++) {
            const next = [];
            for (const cur of frontier) for (const g of geo.hGens) {
                const t = cur.getCopy().concat(g);
                const p = geo.apply(t, geo.center);
                if (Math.hypot(p[0], p[1]) > R + geo.diam) continue;
                const k = key(t);
                if (!seen.has(k)) { seen.set(k, t); next.push(t); }
            }
            if (next.length === 0) break;
            frontier = next;
        }
        return [...seen.values()];
    }

    function worldMap(width, height, view) {
        const zoom = view.zoom, cx = view.centerX || 0, cy = view.centerY || 0;
        // Matches SymmHub CanvasTransform.world2screen: scale is (width * zoom / 2)
        // pixels per world unit along both x and y, centred at (width/2, height/2).
        return p => [((p[0] - cx) * zoom + 1) * width / 2,
                     height / 2 - (p[1] - cy) * zoom * width / 2];
    }

    /**
     * Draw subgroup geometry onto a 2d context.
     * what = { tiling, fill, cells, outline }, each true or a style override.
     */
    function drawSubgroup(ctx, width, height, view, geo, what = {}) {
        const W = worldMap(width, height, view);
        const path = poly => {
            ctx.beginPath();
            poly.forEach((q, i) => { const s2 = W(q);
                i ? ctx.lineTo(s2[0], s2[1]) : ctx.moveTo(s2[0], s2[1]); });
            ctx.closePath();
        };
        const seg = (a, b) => { const q1 = W(a), q2 = W(b);
            ctx.moveTo(q1[0], q1[1]); ctx.lineTo(q2[0], q2[1]); };
        const st = (v, def) => Object.assign({}, def, v === true ? {} : v);

        if (what.tiling) {
            const o = st(what.tiling, { color: '#000000', width: 1.5 });
            const R = 1.5 / view.zoom;
            ctx.strokeStyle = o.color; ctx.lineWidth = o.width;
            ctx.beginPath();
            for (const h of hTranslates(geo, R))
                for (const s2 of geo.boundary)
                    seg(geo.apply(h, s2.a), geo.apply(h, s2.b));
            ctx.stroke();
        }
        if (what.fill) {
            const o = st(what.fill, { color: 'rgba(255,220,120,0.55)' });
            ctx.fillStyle = o.color;
            for (const c of geo.cells) { path(c.poly); ctx.fill(); }
        }
        if (what.cells) {   // internal walls: the composition out of G's cells
            const o = st(what.cells, { color: 'rgba(140,100,30,0.9)', width: 1.2 });
            ctx.strokeStyle = o.color; ctx.lineWidth = o.width;
            for (const c of geo.cells) { path(c.poly); ctx.stroke(); }
        }
        if (what.outline) {
            const o = st(what.outline, { color: '#b03020', width: 2.5 });
            ctx.strokeStyle = o.color; ctx.lineWidth = o.width;
            ctx.beginPath();
            for (const s2 of geo.boundary) seg(s2.a, s2.b);
            ctx.stroke();
        }
    }

    /**
     * Glyph of one motion, anchored at a point: a rotation as an arc with an
     * arrowhead about its centre, a translation as a straight arrow.
     * The word names a transversal cell of the geometry ('' or 'e' = identity).
     */
    function drawMotionGlyph(ctx, width, height, view, geo, word, anchor, style = {}, kind = 'cell') {
        const W = worldMap(width, height, view);
        const w = (word === 'e') ? '' : word;
        const pool = (kind === 'coset') ? geo.cosetTransversal : geo.cells;
        const cell = pool.find(c => c.word === w) ||
                     geo.cells.find(c => c.word === w) ||
                     (geo.cosetTransversal || []).find(c => c.word === w);
        if (!cell) return 'no word "' + word + '" among cells or coset transversal';
        const cls = geo.classify(cell.itrans);
        const o = Object.assign({ color: '#c02020', width: 3.5, head: 10 }, style);
        ctx.strokeStyle = o.color; ctx.fillStyle = o.color; ctx.lineWidth = o.width;

        const head = (q, ang) => {
            ctx.beginPath();
            ctx.moveTo(q[0], q[1]);
            ctx.lineTo(q[0] - o.head * Math.cos(ang - 0.42), q[1] - o.head * Math.sin(ang - 0.42));
            ctx.lineTo(q[0] - o.head * Math.cos(ang + 0.42), q[1] - o.head * Math.sin(ang + 0.42));
            ctx.closePath(); ctx.fill();
        };

        if (cls.type === 'rotation') {
            const c = W(cls.center), a = W(anchor);
            // a readable arc even when the anchor sits close to the centre
            const r = Math.max(Math.hypot(a[0] - c[0], a[1] - c[1]), 28);
            const a0 = Math.atan2(a[1] - c[1], a[0] - c[0]);
            // dot at the anchor: where the motion starts
            ctx.beginPath(); ctx.arc(a[0], a[1], o.width, 0, 2 * Math.PI); ctx.fill();
            const sweep = -cls.angle;                 // canvas y points down
            ctx.beginPath();
            ctx.arc(c[0], c[1], r, a0, a0 + sweep, sweep < 0);
            ctx.stroke();
            const ae = a0 + sweep;
            head([c[0] + r * Math.cos(ae), c[1] + r * Math.sin(ae)],
                 ae + (sweep > 0 ? Math.PI / 2 : -Math.PI / 2));
            ctx.beginPath(); ctx.arc(c[0], c[1], o.width, 0, 2 * Math.PI); ctx.fill();
        } else if (cls.type === 'translation') {
            const a = W(anchor);
            const b = W([anchor[0] + cls.translation[0], anchor[1] + cls.translation[1]]);
            ctx.beginPath(); ctx.moveTo(a[0], a[1]); ctx.lineTo(b[0], b[1]); ctx.stroke();
            head(b, Math.atan2(b[1] - a[1], b[0] - a[0]));
        } else if (cls.type === 'reflection') {
            const img = geo.apply(cell.itrans, anchor);
            const a = W(anchor), b = W(img);
            const m0 = W(cls.axis.point);
            const m1 = W([cls.axis.point[0] + cls.axis.dir[0], cls.axis.point[1] + cls.axis.dir[1]]);
            const dx = m1[0] - m0[0], dy = m1[1] - m0[1], len = Math.hypot(dx, dy) || 1;
            const ux = dx / len, uy = dy / len;
            const mid = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
            const span = Math.max(48, Math.hypot(b[0] - a[0], b[1] - a[1]) * 0.75);
            ctx.save();
            ctx.setLineDash([7, 5]);
            ctx.lineWidth = Math.max(2, o.width * 0.7);
            ctx.beginPath();
            ctx.moveTo(mid[0] - ux * span, mid[1] - uy * span);
            ctx.lineTo(mid[0] + ux * span, mid[1] + uy * span);
            ctx.stroke();
            ctx.restore();
            ctx.beginPath(); ctx.arc(a[0], a[1], o.width, 0, 2 * Math.PI); ctx.fill();
            ctx.beginPath(); ctx.moveTo(a[0], a[1]); ctx.lineTo(b[0], b[1]); ctx.stroke();
            head(b, Math.atan2(b[1] - a[1], b[0] - a[0]));
        } else if (cls.type === 'identity') {
            const a = W(anchor);
            ctx.beginPath(); ctx.arc(a[0], a[1], o.width * 1.6, 0, 2 * Math.PI); ctx.fill();
        }
        return null;
    }

    // ── Rotation axis markers ────────────────────────────────────────────────
    //
    //  The catalog's axis symbols are hand drawn SVGs; until those are wired in,
    //  a rotation centre is drawn as a filled circle whose colour and size carry
    //  the order of the rotation.  Colours keep the drawings' convention:
    //  6-fold magenta, 3-fold orange, 2-fold blue.  Fills are translucent so the
    //  geometry underneath stays readable.

    const AXIS_STYLE = {
        2:  { fill: 'rgba(255,102,0,0.65)',  stroke: 'rgba(150,55,0,0.95)',   r: 11 },
        3:  { fill: 'rgba(40,60,220,0.55)',  stroke: 'rgba(20,30,160,0.95)',  r: 13 },
        4:  { fill: 'rgba(0,170,212,0.55)',  stroke: 'rgba(0,110,145,0.95)',  r: 14 },
        5:  { fill: 'rgba(234,184,0,0.65)',  stroke: 'rgba(150,115,0,0.95)',  r: 15 },
        6:  { fill: 'rgba(204,0,255,0.55)',  stroke: 'rgba(130,0,165,0.95)',  r: 16 },
        7:  { fill: 'rgba(24,176,104,0.60)', stroke: 'rgba(12,110,65,0.95)',  r: 17 },
        8:  { fill: 'rgba(120,196,20,0.60)', stroke: 'rgba(72,125,10,0.95)',  r: 18 },
        9:  { fill: 'rgba(0,140,122,0.60)',  stroke: 'rgba(0,85,74,0.95)',    r: 19 },
        10: { fill: 'rgba(112,68,232,0.60)', stroke: 'rgba(65,36,150,0.95)',  r: 19 },
        12: { fill: 'rgba(216,72,152,0.60)', stroke: 'rgba(140,36,92,0.95)',  r: 20 },
    };
    // Vector hurricane symbols (2..10, 12 arms); loaded lazily, with a
    // procedural pinwheel fallback for any other order.
    const AXIS_SVG_ORDERS = [2, 3, 4, 5, 6, 7, 8, 9, 10, 12];
    const AXIS_IMG = {};
    let axisImagesReady = null;
    function ensureAxisImages() {
        if (!axisImagesReady) {
            axisImagesReady = Promise.all(AXIS_SVG_ORDERS.map(o => new Promise(res => {
                const img = new Image();
                img.onload = () => { AXIS_IMG[o] = img; res(); };
                img.onerror = () => res();
                img.src = new URL('axis_' + o + '.svg', import.meta.url).href;   // beside this file
            })));
        }
        return axisImagesReady;
    }

    const AXIS_DEFAULT = { fill: 'rgba(138,84,232,0.60)',
                           stroke: 'rgba(60,30,130,0.95)', r: 17 };

    /**
     * All rotation centres of a group, near the origin.
     *
     * The pairing transforms alone are not enough: for 632 they give only the
     * 2-fold centre at an edge midpoint and the 3-fold centre at a vertex, and
     * miss the 6-fold centres at the other two vertices.  So walk short words in
     * the pairing transforms, classify each as an isometry, and collect the
     * distinct rotation centres.  A centre's order is the largest k seen there,
     * i.e. 2*PI over the smallest rotation angle about it.
     *
     * @param {string|null} cosets  coset table for a subgroup, else the parent
     * @returns {Promise<Array<{x,y,order}>>}
     */
    async function axisCenters(cosets, opt = {}) {
        const lib = await groupLib();
        const inv = await import('/lib/invlib/invlib.js');
        const depth = opt.depth || 5;
        const radius = opt.radius === undefined ? 1.2 : opt.radius;

        const G = buildBaseGroup(lib, api.getParams().symmetry);

        // the transforms to walk: G's pairings, or H's pairing generators
        let gens;
        if (cosets) {
            const H = lib.makeSubgroupGroup({ group: G, cosets, checkConvex: false });
            const dom = H.subgroupDomain;
            gens = dom.generators.map(gi => dom.pairings[gi].itrans);
        } else {
            gens = G.transforms.map(t => new inv.ITransform(t.slice(), ''));
        }
        gens = gens.concat(gens.map(g => g.getInverse()));

        // breadth first over short words, deduplicating by action on test points
        const key = t => {
            const a = t.transform(inv.iPoint([0.1234, 0.0567, 0, 0])).v;
            const b = t.transform(inv.iPoint([-0.0721, 0.1618, 0, 0])).v;
            return [a[0], a[1], b[0], b[1]].map(v => v.toFixed(5)).join(',');
        };
        let frontier = [new inv.ITransform([], '')];
        const seen = new Map([[key(frontier[0]), frontier[0]]]);
        for (let d = 0; d < depth && seen.size < 400; d++) {
            const next = [];
            for (const t of frontier) {
                for (const g of gens) {
                    const c = t.getCopy().concat(g);
                    const k = key(c);
                    if (!seen.has(k)) { seen.set(k, c); next.push(c); }
                }
            }
            frontier = next;
        }

        // collect rotation centres, keeping the highest order at each
        const centers = new Map();
        for (const t of seen.values()) {
            const cls = lib.classifyEuclidean(t);
            if (cls.type !== 'rotation') continue;
            const [x, y] = cls.center;
            if (Math.abs(x) > radius || Math.abs(y) > radius) continue;
            const order = Math.round(2 * Math.PI / Math.abs(cls.angle));
            if (!(order >= 2 && order <= 24)) continue;
            // normalise -0 so that it does not key a duplicate centre
            const z = v => (Math.abs(v) < 1e-9 ? 0 : v).toFixed(4);
            const k = z(x) + ',' + z(y);
            const prev = centers.get(k);
            if (!prev || order > prev.order) centers.set(k, { x, y, order, k });
        }

        // equivalence classes: c1 ~ c2 iff some walked group element maps one
        // centre onto the other (same order).  The class count per order must
        // reproduce the orbifold digits of the group's type (2222 -> four 2s).
        const list = [...centers.values()];
        const byKey = new Map(list.map((c, i) => [c.k, i]));
        const parent = list.map((_, i) => i);
        const find = i => { while (parent[i] !== i) { parent[i] = parent[parent[i]]; i = parent[i]; } return i; };
        const z4 = v => (Math.abs(v) < 1e-9 ? 0 : v).toFixed(4);
        for (const t of seen.values()) {
            for (let i = 0; i < list.length; i++) {
                const q = t.transform(inv.iPoint([list[i].x, list[i].y, 0, 0])).v;
                const j = byKey.get(z4(q[0]) + ',' + z4(q[1]));
                if (j !== undefined && list[j].order === list[i].order) {
                    const a = find(i), b = find(j);
                    if (a !== b) parent[a] = b;
                }
            }
        }
        // stable class numbering per order: by the class's centre nearest 0,
        // ties by angle
        const roots = new Map();
        for (let i = 0; i < list.length; i++) {
            const r = find(i);
            if (!roots.has(r)) roots.set(r, []);
            roots.get(r).push(i);
        }
        const classInfo = [...roots.values()].map(members => {
            let best = members[0];
            for (const i of members) {
                const di = Math.hypot(list[i].x, list[i].y), db = Math.hypot(list[best].x, list[best].y);
                if (di < db - 1e-6 ||
                    (Math.abs(di - db) <= 1e-6 &&
                     Math.atan2(list[i].y, list[i].x) < Math.atan2(list[best].y, list[best].x) - 1e-9))
                    best = i;
            }
            return { members, order: list[best].order,
                     d: Math.hypot(list[best].x, list[best].y),
                     a: Math.atan2(list[best].y, list[best].x) };
        });
        const perOrder = new Map();
        for (const ci of classInfo) {
            if (!perOrder.has(ci.order)) perOrder.set(ci.order, []);
            perOrder.get(ci.order).push(ci);
        }
        for (const group of perOrder.values()) {
            group.sort((u, v) => u.d - v.d || u.a - v.a);
            group.forEach((ci, idx) => { for (const i of ci.members) list[i].cls = idx; });
        }
        for (const c of list) delete c.k;
        return list;
    }

    /**
     * Draw axis markers onto a canvas, mapping world to pixels the same way
     * CanvasTransform does (supporting square and rectangular frames).
     */
    async function drawAxisMarkers(ctx, width, height, centers, view, scale = 1) {
        const zoom = view.zoom, cx = view.centerX || 0, cy = view.centerY || 0;
        const toX = x => ((x - cx) * zoom + 1) * width / 2;
        const toY = y => height / 2 - (y - cy) * zoom * width / 2;
        await ensureAxisImages();
        for (const c of centers) {
            const st = AXIS_STYLE[c.order] || AXIS_DEFAULT;
            const r = st.r * scale;
            const img = AXIS_IMG[c.order];
            if (img && img.naturalHeight) {
                const shaded = shadedAxisImage(c.order, img, (c.cls || 0));
                const h = 2.4 * r;
                const w = h * (img.naturalWidth / img.naturalHeight);
                ctx.drawImage(shaded, toX(c.x) - w / 2, toY(c.y) - h / 2, w, h);
                continue;
            }
            // Procedural pinwheel fallback for any rotation order without an SVG
            const cxp = toX(c.x), cyp = toY(c.y);
            const nArms = Math.max(2, c.order | 0);
            const hubR = r * 0.45;
            const tipR = r * 1.12;
            const twist = Math.min(0.65, 3.8 / nArms);
            ctx.save();
            ctx.filter = ['none', 'brightness(1.45)', 'brightness(0.6)',
                          'saturate(0.35)'][(c.cls || 0) % 4];
            ctx.beginPath();
            for (let k = 0; k < nArms; k++) {
                const a0 = -2 * Math.PI * k / nArms;
                const aMid = a0 - 0.55 * (2 * Math.PI / nArms);
                const aTip = a0 - twist;
                const x0 = cxp + hubR * Math.cos(a0), y0 = cyp + hubR * Math.sin(a0);
                const xt = cxp + tipR * Math.cos(aTip), yt = cyp + tipR * Math.sin(aTip);
                const x1 = cxp + hubR * Math.cos(aMid), y1 = cyp + hubR * Math.sin(aMid);
                if (k === 0) ctx.moveTo(x0, y0); else ctx.lineTo(x0, y0);
                ctx.quadraticCurveTo(cxp + tipR * 0.85 * Math.cos(a0 - 0.35 * twist),
                                     cyp + tipR * 0.85 * Math.sin(a0 - 0.35 * twist), xt, yt);
                ctx.quadraticCurveTo(cxp + hubR * 1.15 * Math.cos(aMid),
                                     cyp + hubR * 1.15 * Math.sin(aMid), x1, y1);
            }
            ctx.closePath();
            ctx.fillStyle = st.fill;
            ctx.fill();
            ctx.lineWidth = Math.max(1.2, r * 0.1);
            ctx.strokeStyle = '#000000';
            ctx.stroke();
            ctx.restore();
        }
    }

    // shades of the symbol's base color for inequivalent axis classes: blend
    // white / black / gray INTO the symbol's own alpha (hue preserving - css
    // brightness/saturate filters fail on saturated blues, whose luma is tiny)
    const AXIS_SHADE_OVERLAY = [null, 'rgba(255,255,255,0.55)', 'rgba(0,0,0,0.45)',
                                'rgba(128,128,128,0.62)'];
    const axisShadeCache = new Map();
    function shadedAxisImage(order, img, cls) {
        const mode = cls % AXIS_SHADE_OVERLAY.length;
        const key = order + ':' + mode;
        let cnv = axisShadeCache.get(key);
        if (!cnv) {
            const w = img.naturalWidth * 6, h = img.naturalHeight * 6;
            cnv = document.createElement('canvas');
            cnv.width = w; cnv.height = h;
            const g = cnv.getContext('2d');
            g.drawImage(img, 0, 0, w, h);
            if (AXIS_SHADE_OVERLAY[mode]) {
                g.globalCompositeOperation = 'source-atop';
                g.fillStyle = AXIS_SHADE_OVERLAY[mode];
                g.fillRect(0, 0, w, h);
            }
            axisShadeCache.set(key, cnv);
        }
        return cnv;
    }

    // ── Every symmetry element in the frame ──────────────────────────────────
    //
    //  An entry page shows all symmetry elements of G and of H in its images:
    //  every rotation centre (the hurricane of its highest order), every mirror
    //  (a solid line) and every glide axis (a dashed line), as the International
    //  Tables draw them.  axisCenters walks short words about the origin and so
    //  misses the outer parts of a wide frame; here the walk takes every element
    //  that moves the frame's centre p by less than the frame's reach, and that
    //  holds every element whose centre or axis meets the frame: a rotation about
    //  c moves p by at most 2|p - c|, a reflection in L by 2 dist(p, L), a glide
    //  by that and its step.  A glide on a mirror line is the mirror times a
    //  translation along it, so a mirror line is drawn as a mirror only.

    const symCache = new Map();

    async function symmetryElements(cosets, view) {
        const inv = await import('/lib/invlib/invlib.js');
        const lib = await groupLib();
        const sym = api.getParams().symmetry;
        const gp = sym.group.params, dc = sym.dirichlet || {};
        const zoom = view.zoom, cx = view.centerX || 0, cy = view.centerY || 0;
        const cacheKey = JSON.stringify([sym.groupType, gp.type, gp.n, gp.a, gp.b, gp.c, gp.angle_a, gp.angle_b,
                                         gp.domainShape, dc.enabled ? [dc.baseX, dc.baseY, dc.words] : null,
                                         cosets, zoom, cx, cy]);
        if (symCache.has(cacheKey)) return symCache.get(cacheKey);

        // the generators, with their inverses: H's pairings, or G's
        let gens;
        if (cosets) {
            gens = (await subgroupGeo(cosets)).hGens;
        } else {
            const { G0 } = await documentGroup();
            gens = G0.transforms.map(t => new inv.ITransform(t.slice(), ''));
            gens = gens.concat(gens.map(g => g.getInverse()));
        }
        const P = (t, x, y) => { const v = t.transform(inv.iPoint([x, y, 0, 0])).v; return [v[0], v[1]]; };
        const moves = t => { const q = P(t, cx, cy); return Math.hypot(q[0] - cx, q[1] - cy); };
        const half = 1 / zoom, reach = half * Math.SQRT2;
        const step = gens.length ? Math.max(...gens.map(moves)) : 0;
        const bound = 2 * reach + 2 * step + 1e-6;

        // breadth first over the elements within the bound, told apart by
        // their action on two points
        const keyOf = t => {
            const a = P(t, cx + 0.1234, cy + 0.0567), b = P(t, cx - 0.0721, cy + 0.1618);
            return [a[0], a[1], b[0], b[1]].map(v => v.toFixed(5)).join(',');
        };
        const id = new inv.ITransform([], '');
        const seen = new Map([[keyOf(id), id]]);
        let frontier = [id];
        while (frontier.length && seen.size < 60000) {
            const next = [];
            for (const t of frontier) for (const g of gens) {
                const c = t.getCopy().concat(g);
                if (moves(c) > bound) continue;
                const k = keyOf(c);
                if (!seen.has(k)) { seen.set(k, c); next.push(c); }
            }
            frontier = next;
        }
        if (seen.size >= 60000)
            console.warn('[catalog_driver] symmetryElements: the walk stopped at 60000 elements');

        const z = v => (Math.abs(v) < 5e-7 ? 0 : v);
        const ptKey = (x, y) => z(x).toFixed(4) + ',' + z(y).toFixed(4);
        // centres a little past the frame: their symbols show in part, and the
        // classes below join through them
        const far = 2 * step;
        const near = (x, y, m) => Math.abs(x - cx) <= half + m && Math.abs(y - cy) <= half + m;
        const lineOf = (pt, dir) => {
            let th = Math.atan2(dir[1], dir[0]);
            if (th < 0) th += Math.PI;
            if (th > Math.PI - 1e-6) th -= Math.PI;
            th = z(th);
            const n = [-Math.sin(th), Math.cos(th)];
            const off = n[0] * pt[0] + n[1] * pt[1];
            return { k: th.toFixed(4) + ':' + z(off).toFixed(4), n, off, d: [Math.cos(th), Math.sin(th)] };
        };
        const centers = new Map(), mirrors = new Map(), glides = new Map();
        for (const t of seen.values()) {
            const cls = lib.classifyEuclidean(t);
            if (cls.type === 'rotation') {
                const [x, y] = cls.center;
                if (!near(x, y, far)) continue;
                const order = Math.round(2 * Math.PI / Math.abs(cls.angle));
                if (!(order >= 2 && order <= 24)) continue;
                const k = ptKey(x, y);
                const prev = centers.get(k);
                if (!prev || order > prev.order) centers.set(k, { x, y, order });
            } else if (cls.type === 'reflection' || cls.type === 'glide') {
                const L = lineOf(cls.axis.point, cls.axis.dir);
                if (Math.abs(L.n[0] * cx + L.n[1] * cy - L.off) > reach) continue;   // misses the frame
                (cls.type === 'reflection' ? mirrors : glides).set(L.k, L);
            }
        }
        for (const k of mirrors.keys()) glides.delete(k);

        // classes of centres: joined by the short elements (the lattice's
        // steps and the point group about the frame's centre), which map every
        // centre; the chains run through the centres past the frame
        const list = [...centers.values()];
        const idx = new Map(list.map((c, i) => [ptKey(c.x, c.y), i]));
        const parent = list.map((_, i) => i);
        const find = i => { while (parent[i] !== i) { parent[i] = parent[parent[i]]; i = parent[i]; } return i; };
        for (const t of seen.values()) {
            if (moves(t) > 2 * step + 1e-6) continue;
            for (let i = 0; i < list.length; i++) {
                const q = P(t, list[i].x, list[i].y);
                const j = idx.get(ptKey(q[0], q[1]));
                if (j !== undefined && list[j].order === list[i].order) {
                    const a = find(i), b = find(j);
                    if (a !== b) parent[a] = b;
                }
            }
        }
        // numbered per order by the class's centre nearest the origin, ties by angle
        const roots = new Map();
        list.forEach((c, i) => { const r = find(i); if (!roots.has(r)) roots.set(r, []); roots.get(r).push(i); });
        const perOrder = new Map();
        for (const members of roots.values()) {
            const d = i => Math.hypot(list[i].x, list[i].y), a = i => Math.atan2(list[i].y, list[i].x);
            const best = members.reduce((b, i) => (d(i) < d(b) - 1e-6 ||
                                                   (Math.abs(d(i) - d(b)) <= 1e-6 && a(i) < a(b) - 1e-9)) ? i : b);
            const o = list[best].order;
            if (!perOrder.has(o)) perOrder.set(o, []);
            perOrder.get(o).push({ members, d: d(best), a: a(best) });
        }
        for (const cl of perOrder.values()) {
            cl.sort((u, v) => u.d - v.d || u.a - v.a);
            cl.forEach((c, n) => { for (const i of c.members) list[i].cls = n; });
        }

        const els = { centers: list.filter(c => near(c.x, c.y, 0.06 * half)),
                      mirrors: [...mirrors.values()], glides: [...glides.values()],
                      walked: seen.size };
        symCache.set(cacheKey, els);
        return els;
    }

    // mirrors solid, glide axes dashed; a white halo keeps them apart from
    // the pattern and the tilings underneath
    const MIRROR_STYLE = { color: '#c8102e', width: 4.2, halo: 'rgba(255,255,255,0.9)', haloWidth: 8.5 };
    const GLIDE_STYLE  = { color: '#c8102e', width: 3.4, dash: [16, 11],
                           halo: 'rgba(255,255,255,0.9)', haloWidth: 7.5 };

    async function drawSymmetryElements(ctx, width, height, els, view, scale = 1) {
        const W = worldMap(width, height, view);
        const half = Math.max(1, height / width) / view.zoom, cx = view.centerX || 0, cy = view.centerY || 0;
        const seg = L => {
            // the line's point nearest the frame's centre, and 2 frames each way
            const t0 = (cx - L.n[0] * L.off) * L.d[0] + (cy - L.n[1] * L.off) * L.d[1];
            const p = t => W([L.n[0] * L.off + t * L.d[0], L.n[1] * L.off + t * L.d[1]]);
            const a = p(t0 - 2 * half), b = p(t0 + 2 * half);
            ctx.moveTo(a[0], a[1]); ctx.lineTo(b[0], b[1]);
        };
        ctx.save();
        ctx.lineCap = 'butt';
        for (const pass of ['halo', 'line']) {
            for (const [lines, st] of [[els.glides, GLIDE_STYLE], [els.mirrors, MIRROR_STYLE]]) {
                if (!lines.length) continue;
                ctx.setLineDash(st.dash ? st.dash.map(v => v * scale) : []);
                ctx.strokeStyle = pass === 'halo' ? st.halo : st.color;
                ctx.lineWidth = (pass === 'halo' ? st.haloWidth : st.width) * scale;
                ctx.beginPath();
                for (const L of lines) seg(L);
                ctx.stroke();
            }
        }
        ctx.restore();
        await drawAxisMarkers(ctx, width, height, els.centers, view, scale);
    }

    /**
     * The view actually in effect, for world -> pixel mapping.  getParams()
     * gives the navigator in its document form, the values one level down
     * (tools.transform.params.euclidean) in both sympix and symdraw; the flat
     * tools.transform.euclidean, the form setParams takes, is read as well.
     * Missing both, the overlays were drawn at zoom 1 over a renderer at the
     * document's zoom - unseen while every job carried its own view.
     */
    function currentView() {
        const t = api.getParams().tools.transform || {};
        const e = t.euclidean || (t.params && t.params.euclidean) || {};
        const zoom = Array.isArray(e.zoom) ? e.zoom[0] : e.zoom;
        if (e.angle)    // worldMap() has no rotation
            console.warn('[catalog_driver] the view is rotated (angle ' + e.angle +
                         '); the drawn overlays assume angle 0');
        return { zoom: zoom || 1, centerX: e.centerX || 0, centerY: e.centerY || 0 };
    }

    /**
     * A view framing the subgroup domain: centred on it, zoomed so that it
     * fills `fillRatio` of the image height (the world span is 2 / zoom).
     */
    async function autoView(cosets, fillRatio = 0.42) {
        const geo = await subgroupGeo(cosets);
        const span = Math.max(geo.bbox.x1 - geo.bbox.x0, geo.bbox.y1 - geo.bbox.y0);
        return { zoom: 2 * fillRatio / span,
                 centerX: geo.center[0], centerY: geo.center[1] };
    }

    /**
     * The document view a preset file holds: its frame (SymmHub DocumentView.js,
     * 2026-11-16) is centred at the centre, 2/zoom wide and aspect * 2/zoom
     * high, and a square image at that centre and zoom shows exactly the frame
     * when the aspect is 1.  Loading a preset with an aspect fits the frame into
     * the page's canvas ('contain'), which zooms out on a canvas of another
     * shape - so a job without a view of its own (a group's thumbnail) sets the
     * document view.  The working view of a preset saved before it is the saved
     * view anyway.  null when the file has no view.
     */
    async function presetView(url) {
        const doc = await (await fetch(url)).json();
        const t = ((doc.params || doc).tools || {}).transform || {};
        const e = t.euclidean || (t.params && t.params.euclidean);
        if (!e) return null;
        if (e.aspect !== undefined && Math.abs(e.aspect - 1) > 1e-3)    // as make_entry_job.py
            console.warn('[catalog_driver] the document frame of ' + url + ' is not square (aspect ' +
                         e.aspect + '); the square image shows its width');
        const zoom = Array.isArray(e.zoom) ? e.zoom[0] : e.zoom;
        return { zoom, centerX: e.centerX || 0, centerY: e.centerY || 0 };
    }

    /** apply the shared view, so every image of an entry is framed identically */
    function setView(view) {
        if (!view) return;
        const euclidean = {};
        for (const k of ['zoom', 'centerX', 'centerY'])
            if (view[k] !== undefined) euclidean[k] = view[k];
        if (Object.keys(euclidean).length)
            api.setParams({ tools: { transform: { euclidean } } });
    }

    /**
     * Run a whole job: one image per item.  The template preset is reloaded for
     * every item, so items cannot leak state into one another.
     * @returns {Promise<Array>} one report row per item
     */
    async function runJob(job) {
        const report = [];
        let jobView = job.view || null;

        // Encoding a PNG costs far more than drawing one (~650 ms against
        // ~10 ms) but runs off the main thread, and renderToCanvas hands back
        // a fresh canvas each call - so image n is encoded and uploaded while
        // n+1 is being rendered.  The in-flight cap bounds memory; report rows
        // keep item order through pre-assigned slots, though the '[catalog]'
        // log lines may interleave.
        //
        // Measured at 800x800 (per item, 32 item job): 3 -> 404 ms,
        // 6 -> 238 ms, 10 -> 180 ms, 16 -> 134 ms, 24 -> 134 ms.  16 is the
        // knee, and holds only ~12 MB of heap.
        const maxInFlight = job.maxInFlight || 16;
        const pending = new Set();

        function queueSave(cnv, file, slot, width, height, missing) {
            const task = (async () => {
                const blob = await new Promise(r => cnv.toBlob(r, 'image/png'));
                const resp = await fetch('/save?path=' + encodeURIComponent(file),
                                         { method: 'POST', body: blob });
                const out = await resp.json();
                report[slot] = { file: out.saved, bytes: out.bytes,
                                 size: width + 'x' + height,
                                 ...(missing.length ? { missingParams: missing } : {}) };
                console.log('[catalog]', out.saved, out.bytes, 'bytes',
                            missing.length ? ' MISSING: ' + missing.join(',') : '');
            })().catch(err => {
                report[slot] = { file, error: String(err && err.message || err) };
                console.warn('[catalog] FAILED', file, err);
            });
            const p = task.finally(() => pending.delete(p));
            pending.add(p);
        }

        // The template preset is loaded once (again only when an item names a
        // different one, or job.reloadPerItem forces it).  Between items the
        // layer baseline taken after that load is restored, which is what the
        // reload did - it resets layer params and nothing else the driver
        // relies on.  Global params are restored only where an item's `params`
        // patch touched them.
        let loadedPreset = null;
        let docView = null;         // the loaded preset's document view, for a job without a view
        let layerBaseline = null;
        let globalBaseline = null;
        const touchedGlobals = new Set();

        for (const item of job.items) {
            const preset = item.preset || job.preset;
            if (preset && (preset !== loadedPreset || job.reloadPerItem)) {
                await api.loadPreset(preset);
                await waitForIdle(job.settleMs);
                loadedPreset = preset;
                docView = (job.view || job.autoView) ? null : await presetView(preset);
                layerBaseline = snapshotLayers();
                globalBaseline = api.getParams();
                touchedGlobals.clear();
            } else {
                if (layerBaseline) restoreLayers(layerBaseline);
                for (const path of touchedGlobals) {
                    const v = valueAt(globalBaseline, path);
                    if (v !== undefined) api.setParam(path, v);
                }
            }

            // remember which global params this item disturbs, so the next one
            // starts from the template's values
            for (const cfg of item.compose || [item])
                if (cfg.params) paramPaths(cfg.params).forEach(x => touchedGlobals.add(x));

            // an autoView is resolved after the first preset load, when the
            // group parameters are known, and then shared by every item
            if (!jobView && job.autoView)
                jobView = await autoView(job.autoView.subgroup, job.autoView.fillRatio);

            setView(item.view || jobView || docView);

            const width  = item.width  || item.size || job.width  || job.size || DEFAULT_SIZE;
            const height = item.height || item.size || job.height || job.size || DEFAULT_SIZE;
            const file = (job.outDir ? job.outDir + '/' : '') + item.file;
            const missing = [];

            let cnv;
            if (item.compose) {
                // stacked image: one render per configuration, composited
                const composed = await composeCanvas(item.compose, width, height);
                missing.push(...composed.missing);
                cnv = composed.canvas;
            } else {
                if (item.subgroup !== undefined) await setSubgroup(item.subgroup);
                else if (job.subgroup !== undefined) await setSubgroup(job.subgroup);
                else api.setGroupOverride(null);
                missing.push(...await applyConfig(item));
                cnv = api.renderToCanvas(width, height);
            }

            const effView = item.view || jobView || currentView();

            if (item.draw) {
                const geo = await subgroupGeo(item.draw.subgroup);
                drawSubgroup(cnv.getContext('2d'), width, height, effView, geo, item.draw);
            }
            if (item.glyphs) {
                const geo = await subgroupGeo(item.glyphs.subgroup);
                const anchor = item.glyphs.anchor || geo.fdCentroid;
                for (const g of item.glyphs.list) {
                    const err = drawMotionGlyph(cnv.getContext('2d'), width, height, effView,
                                                geo, g.word, anchor, g.style,
                                                item.glyphs.kind);
                    if (err) missing.push('glyph: ' + err);
                }
            }
            if (item.markers) {
                // every symmetry element in the frame: rotation centres, mirrors, glide axes
                const els = await symmetryElements(item.markers.subgroup, effView);
                await drawSymmetryElements(cnv.getContext('2d'), width, height, els,
                                           effView, item.markers.scale || 1);
            }
            if (item.clipDisk) {
                // Clip Poincare-disk overlays strictly to |z| <= clipDisk so the
                // inverted exterior copy (|z| > 1) never bleeds outside the unit disk.
                const W = worldMap(width, height, effView);
                const [ox, oy] = W([0, 0]);
                const rPx = (item.clipDisk === true ? 1.0 : Number(item.clipDisk)) * effView.zoom * width / 2;
                const ctx = cnv.getContext('2d');
                ctx.save();
                ctx.globalCompositeOperation = 'destination-in';
                ctx.beginPath();
                ctx.arc(ox, oy, rPx, 0, 2 * Math.PI);
                ctx.fillStyle = '#000';
                ctx.fill();
                ctx.restore();
            }

            while (pending.size >= maxInFlight) await Promise.race(pending);
            const slot = report.length;
            report.push(null);
            queueSave(cnv, file, slot, width, height, missing);
        }
        await Promise.all(pending);
        return report;
    }

    async function runJobUrl(url) {
        const job = await (await fetch(url)).json();
        return runJob(job);
    }

    /**
     * Runs the jobs of a render list in order.  The jobs and presets are read
     * past the browser cache: a version's build rewrites them in place, at the
     * same URLs, and a cached copy would render the old ones.  A job that throws
     * is noted and the run goes on.  The report - also POSTed to `done`, a path
     * relative to the catalog root, when given - is {list, done, total, images,
     * errors, secs}.
     */
    async function runList(url, {done} = {}) {
        const list = await (await fetch(url, {cache: 'no-store'})).json();
        const run = window.catalogRun = {list: url, total: list.length, done: 0, images: 0,
                                         errors: [], missingParams: [], t0: performance.now(), finished: false};
        const fresh = new Set();
        for (const u of list) {
            try {
                const job = await (await fetch(u, {cache: 'no-store'})).json();
                for (const p of [job.preset, ...(job.items || []).map(it => it.preset)]) {
                    if (p && !fresh.has(p)) { await fetch(p, {cache: 'reload'}); fresh.add(p); }
                }
                const r = await runJob(job);
                if (Array.isArray(r)) {
                    run.images += r.length;
                    for (const row of r) {
                        if (!row) continue;
                        if (row.error) run.errors.push(u + ' [' + row.file + ']: ' + row.error);
                        if (row.missingParams && row.missingParams.length) {
                            run.missingParams.push({ job: u, file: row.file, params: row.missingParams });
                        }
                    }
                }
            } catch (e) {
                run.errors.push(u + ': ' + (e && e.message || e));
            }
            run.done++;
        }
        run.finished = true;
        run.secs = Math.round((performance.now() - run.t0) / 1000);
        const report = {list: url, done: run.done, total: run.total, images: run.images,
                        errors: run.errors,
                        ...(run.missingParams.length ? { missingParams: run.missingParams } : {}),
                        secs: run.secs};
        if (run.missingParams.length) {
            console.warn('[catalog_driver] list had missingParams:', run.missingParams.length, run.missingParams.slice(0, 5));
        }
        if (done) {
            await fetch('/save?path=' + encodeURIComponent(done),
                        {method: 'POST', body: JSON.stringify(report, null, 1)});
        }
        console.log('[catalog_driver] list finished', report);
        return report;
    }

    const catalog = {
        api,
        canvas,
        listParams,
        setParam: (path, value) => api.setParam(path, value),
        getParam: (path) => api.getParam(path),
        setLayer,
        documentGroup,
        setSubgroup,
        overlaySubgroup,
        composeCanvas,
        axisCenters,
        symmetryElements,
        subgroupGeo,
        drawSubgroup,
        drawMotionGlyph,
        autoView,
        render: () => api.render(),
        renderToCanvas: (w, h) => api.renderToCanvas(w, h),
        getCanvasSize: () => api.getCanvasSize(),
        save,
        runJob,
        runJobUrl,
        runList,
    };

    window.catalog = catalog;
    console.log('[catalog_driver] ready; window.catalog =', Object.keys(catalog));

    const query = new URLSearchParams(location.search);
    const listUrl = query.get('list');
    if (listUrl) {
        runList(listUrl, {done: query.get('done') || undefined});
    }
    const jobUrl = query.get('job');
    if (jobUrl) {
        runJobUrl(jobUrl).then(r => {
            window.catalogJobReport = r;
            console.log('[catalog_driver] job finished', r);
        });
    }

    return {
        setTime(t) { /* no animation */ }
    };
}
