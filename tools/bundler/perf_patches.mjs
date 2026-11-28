/**
 * Build-time performance & rigid-interaction patches for SymmHub (SymDraw).
 *
 * Applies the rendering & input lessons from the smooth-hyperbolic-animation work
 * without modifying the upstream SymmHub repository on disk:
 *   1. patchPermutationsShader: eliminates per-pixel uPermData[32] pass-by-value
 *      stack copy in iToFundamentalDomainSamplerPerm24 and adds an O(1) <=6-color
 *      fast path in compose_perms.
 *   2. patchColorSymSpritesShader: removes 2,304 B/pixel thread-local array spill
 *      (tpos[64], tscale[64], tperm[64]), uses O(1) 2-lookup coset resolution per
 *      hit, and replaces colorBuf[16]/zBuf[16] with a zero-array 4-register sorter.
 *   3. patchSpriteUploadCache: caches packed uTileData / uSpriteFloatData /
 *      uSpriteIntData GPU textures across pan/zoom frames (3 -> 0 texImage2D/frame).
 *   4. patchRigidNavigation: disables AnimatedPointer elastic spring coasting on
 *      two-finger trackpad wheel & pointer drag, anchors hyperbolic wheel pan at the
 *      origin, and adds rigid two-finger midpoint panning (onPinchPan) alongside
 *      pinch-zoom so touch gestures match both fingers 1:1.
 *   5. patchInteractiveFBO: renders colorImageSprites into a 0.75x (max 1.25M px)
 *      offscreen RGBA8 FBO with linear blit during active pan/zoom/pinch gestures,
 *      settling cleanly to crisp 1.0x resolution 140 ms after motion stops.
 *
 * All patch functions work on both unbundled SymmHub source files and esbuild
 * bundles (with keepNames: true) for deterministic unit & browser testing.
 */

/**
 * Remove per-pixel uPermData[MAX_PERM_COUNT] pass-by-value copy and add a <=6-color
 * fast path to compose_perms.
 */
export function patchPermutationsShader(src) {
  let out = src;
  let changed = false;

  // 1. Add <=6-color fast path in compose_perms (fits in uvec4.x: zero div/mod, zero dynamic indexing)
  const composeRe = /(uvec4 compose_perms\s*\(\s*uvec4 outer_perm\s*,\s*uvec4 inner_perm\s*,\s*uint permSize\s*\)\s*\{\s*)(uvec4 result\s*=\s*uvec4\(0u\);)/;
  if (composeRe.test(out) && !out.includes('if (permSize <= 6u)')) {
    out = out.replace(
      composeRe,
      `$1if (permSize <= 6u) {\n` +
      `        uint ox = outer_perm.x, ix = inner_perm.x, rx = 0u;\n` +
      `        for (uint i = 0u; i < permSize; i++) {\n` +
      `            uint sh = i * 5u;\n` +
      `            uint iv = (ix >> sh) & 0x1Fu;\n` +
      `            uint ov = (ox >> (iv * 5u)) & 0x1Fu;\n` +
      `            rx |= (ov << sh);\n` +
      `        }\n` +
      `        return uvec4(rx, 0u, 0u, 0u);\n` +
      `    }\n    $2`,
    );
    changed = true;
  }

  // 2. Declare uniform uPermData once above iToFundamentalDomainSamplerPerm24 and drop the
  //    32*16 = 512 B/pixel pass-by-value array argument + downstream duplicate declarations.
  const fnSigRe = /void iToFundamentalDomainSamplerPerm24\s*\(\s*inout vec3 pnt\s*,\s*\n\s*sampler2D groupData\s*,\s*\n\s*int groupOffset\s*,\s*\n\s*uvec4 permData\[MAX_PERM_COUNT\]\s*,\s*\n\s*uint permSize\s*,/;
  if (fnSigRe.test(out)) {
    // Remove downstream declarations first, then declare uniform uPermData once above iToFundamentalDomainSamplerPerm24
    out = out.replace(/\n[ \t]*uniform uvec4 uPermData\[MAX_PERM_COUNT\];/g, '');
    out = out.replace(
      fnSigRe,
      `uniform uvec4 uPermData[MAX_PERM_COUNT];\n` +
      `void iToFundamentalDomainSamplerPerm24(inout vec3 pnt,\n` +
      `                                      sampler2D groupData,\n` +
      `                                      int groupOffset,\n` +
      `                                      uint permSize,`,
    );
    out = out.replaceAll('compose_perms(permData[g],', 'compose_perms(uPermData[g],');
    out = out.replaceAll(', permData[g],', ', uPermData[g],');
    out = out.replace(
      /iToFundamentalDomainSamplerPerm24\(([^;]+?),\s*uPermData\s*,\s*uPermSize\s*,/g,
      'iToFundamentalDomainSamplerPerm24($1, uPermSize,',
    );
    changed = true;
  }

  return { src: out, changed };
}

/**
 * Eliminate local-array thread-local spills in the colorImageSprites fragment shader:
 *   - Evaluate tile reflections lazily per hit instead of tpos[64] / tscale[64] / tperm[64]
 *   - Resolve sprite color index with 2 scalar get_perm_val lookups instead of compose_perms
 *   - Replace colorBuf[16] / zBuf[16] + sortHits with 4 register-resident sorted slots
 */
export function patchColorSymSpritesShader(src) {
  let out = src;
  let changed = false;

  const oldPrecompute =
    `    // the folded point in every tile, with the scale and the permutation there\n` +
    `    vec3  tpos[MAX_TILES];\n` +
    `    float tscale[MAX_TILES];\n` +
    `    uvec4 tperm[MAX_TILES];\n` +
    `    int transformsOffset = fetchInt(uTileData, groupOffset + 1);\n` +
    `    int tileCount = min(min(fetchInt(uTileData, transformsOffset), uTileCount), MAX_TILES);\n` +
    `    for (int j = 0; j < MAX_TILES; j++) {\n` +
    `        if (j >= tileCount) break;\n` +
    `        vec3  v  = wpnt;\n` +
    `        float ss = scale;\n` +
    `        int transformOffset = fetchInt(uTileData, transformsOffset + j + 1);\n` +
    `        int refCount        = fetchInt(uTileData, transformOffset);\n` +
    `        int splanesOffset   = transformOffset + 1;\n` +
    `        for (int r = 0; r < refCount; r++) {\n` +
    `            iSPlane rsp = fetchSplane(uTileData, splanesOffset + r * 2);\n` +
    `            iReflect(rsp, v, ss);\n` +
    `        }\n` +
    `        tpos[j]   = v;\n` +
    `        tscale[j] = ss;\n` +
    `        uvec4 tilePerm = texelFetch(uSpriteIntData, ivec2(2 * MAX_SPRITES + MAX_SPRITE_TILES + j, 0), 0);\n` +
    `        if (uUseOrbit) {\n` +
    `            tperm[j] = compose_perms(tilePerm, currentPerm, uPermSize);\n` +
    `        } else {\n` +
    `            tperm[j] = compose_perms(currentPerm, tilePerm, uPermSize);\n` +
    `        }\n` +
    `    }`;

  const newPrecompute =
    `    int transformsOffset = fetchInt(uTileData, groupOffset + 1);\n` +
    `    int tileCount = min(min(fetchInt(uTileData, transformsOffset), uTileCount), MAX_TILES);`;

  const oldTileUse =
    `            int j = tileIndexAt(firstTile + k);\n` +
    `            vec2 d = (tpos[j].xy - box.xy) / box.z;\n` +
    `            if (max(abs(d.x), abs(d.y)) > 1.0) continue;`;

  const newTileUse =
    `            int j = tileIndexAt(firstTile + k);\n` +
    `            if (j >= tileCount) continue;\n` +
    `            vec3 tv = wpnt;\n` +
    `            float tss = scale;\n` +
    `            int tOff = fetchInt(uTileData, transformsOffset + j + 1);\n` +
    `            int tRef = fetchInt(uTileData, tOff);\n` +
    `            for (int r = 0; r < tRef; r++) {\n` +
    `                iSPlane rsp = fetchSplane(uTileData, tOff + 1 + r * 2);\n` +
    `                iReflect(rsp, tv, tss);\n` +
    `            }\n` +
    `            vec2 d = (tv.xy - box.xy) / box.z;\n` +
    `            if (max(abs(d.x), abs(d.y)) > 1.0) continue;\n` +
    `            uvec4 tilePermJ = texelFetch(uSpriteIntData, ivec2(2 * MAX_SPRITES + MAX_SPRITE_TILES + j, 0), 0);`;

  if (out.includes(oldPrecompute) && out.includes(oldTileUse)) {
    out = out.replace(oldPrecompute, newPrecompute).replace(oldTileUse, newTileUse);
    out = out.replaceAll('tscale[j]', 'tss').replaceAll('tpos[j]', 'tv');
    out = out.replace(
      'uint ci = get_perm_val(spritePerm, get_perm_val(tperm[j], info.z & 255u));',
      'uint _s = info.z & 255u;\n' +
      '                uint _tp = uUseOrbit ? get_perm_val(tilePermJ, get_perm_val(currentPerm, _s))\n' +
      '                                     : get_perm_val(currentPerm, get_perm_val(tilePermJ, _s));\n' +
      '                uint ci = get_perm_val(spritePerm, _tp);',
    );
    out = out.replaceAll(
      'get_perm_val(tperm[j],',
      'get_perm_val(uUseOrbit ? compose_perms(tilePermJ, currentPerm, uPermSize) : compose_perms(currentPerm, tilePermJ, uPermSize),',
    );
    changed = true;
  }

  const oldBufDecl =
    `    // the contributions waiting to be overlaid, by depth (sortHits)\n` +
    `    vec4  colorBuf[MAX_HITS];\n` +
    `    float zBuf[MAX_HITS];\n` +
    `    int hits = 0;`;
  const newBufDecl =
    `    // Register-resident 4-slot depth-sorted accumulator (zero thread-local array spill)\n` +
    `    vec4 hc0 = vec4(0.0), hc1 = vec4(0.0), hc2 = vec4(0.0), hc3 = vec4(0.0);\n` +
    `    float hz0 = -1e30, hz1 = -1e30, hz2 = -1e30, hz3 = -1e30;\n` +
    `    int hits = 0;`;
  const oldInsertStart = `            if (hits < MAX_HITS) {`;
  const oldInsertEnd =
    `    if (uUseTilt) {\n` +
    `        sortHits(colorBuf, zBuf, hits);\n` +
    `        for (int i = 0; i < MAX_HITS; i++) {\n` +
    `            if (i >= hits) break;\n` +
    `            color = overlayColor(color, colorBuf[i]);\n` +
    `        }\n` +
    `    }`;

  if (out.includes(oldBufDecl) && out.includes(oldInsertStart) && out.includes(oldInsertEnd)) {
    out = out.replace(oldBufDecl, newBufDecl);
    const iA = out.indexOf(oldInsertStart);
    const iB = out.indexOf(oldInsertEnd);
    const newTail =
      `            if (hits == 0) { hc0 = c; hz0 = z; hits = 1; }\n` +
      `            else if (hits == 1) {\n` +
      `                if (z < hz0) { hc1 = hc0; hz1 = hz0; hc0 = c; hz0 = z; }\n` +
      `                else { hc1 = c; hz1 = z; }\n` +
      `                hits = 2;\n` +
      `            } else if (hits == 2) {\n` +
      `                if (z < hz0) { hc2 = hc1; hz2 = hz1; hc1 = hc0; hz1 = hz0; hc0 = c; hz0 = z; }\n` +
      `                else if (z < hz1) { hc2 = hc1; hz2 = hz1; hc1 = c; hz1 = z; }\n` +
      `                else { hc2 = c; hz2 = z; }\n` +
      `                hits = 3;\n` +
      `            } else if (hits == 3) {\n` +
      `                if (z < hz0) { hc3 = hc2; hz3 = hz2; hc2 = hc1; hz2 = hz1; hc1 = hc0; hz1 = hz0; hc0 = c; hz0 = z; }\n` +
      `                else if (z < hz1) { hc3 = hc2; hz3 = hz2; hc2 = hc1; hz2 = hz1; hc1 = c; hz1 = z; }\n` +
      `                else if (z < hz2) { hc3 = hc2; hz3 = hz2; hc2 = c; hz2 = z; }\n` +
      `                else { hc3 = c; hz3 = z; }\n` +
      `                hits = 4;\n` +
      `            } else {\n` +
      `                if (z < hz0) { color = overlayColor(color, c); }\n` +
      `                else {\n` +
      `                    color = overlayColor(color, hc0);\n` +
      `                    if (z < hz1) { hc0 = c; hz0 = z; }\n` +
      `                    else if (z < hz2) { hc0 = hc1; hz0 = hz1; hc1 = c; hz1 = z; }\n` +
      `                    else if (z < hz3) { hc0 = hc1; hz0 = hz1; hc1 = hc2; hz1 = hz2; hc2 = c; hz2 = z; }\n` +
      `                    else { hc0 = hc1; hz0 = hz1; hc1 = hc2; hz1 = hz2; hc2 = hc3; hz2 = hz3; hc3 = c; hz3 = z; }\n` +
      `                }\n` +
      `            }\n` +
      `        }\n` +
      `        if (!uUseTilt) {\n` +
      `            if (hits > 0) color = overlayColor(color, hc0);\n` +
      `            if (hits > 1) color = overlayColor(color, hc1);\n` +
      `            if (hits > 2) color = overlayColor(color, hc2);\n` +
      `            if (hits > 3) color = overlayColor(color, hc3);\n` +
      `            hits = 0;\n` +
      `        }\n` +
      `    }\n\n` +
      `    if (uUseTilt) {\n` +
      `        if (hits > 0) color = overlayColor(color, hc0);\n` +
      `        if (hits > 1) color = overlayColor(color, hc1);\n` +
      `        if (hits > 2) color = overlayColor(color, hc2);\n` +
      `        if (hits > 3) color = overlayColor(color, hc3);\n` +
      `    }`;
    out = out.slice(0, iA) + newTail + out.slice(iB + oldInsertEnd.length);
    changed = true;
  }

  return { src: out, changed };
}

/**
 * Cache packed uTileData / uSpriteFloatData / uSpriteIntData textures across pan/zoom frames
 * in VisualizationColorSym.renderSprites() so static gestures incur 0 texImage2D uploads.
 */
export function patchSpriteUploadCache(src) {
  let out = src;
  let changed = false;

  // Match the start of renderSprites(V, ue, _e) up to the tile/buffer declarations `Ue=[],...,Ae=!1,We=!1;`
  const headRe = /function ([A-Za-z0-9_$]+)\(([A-Za-z0-9_$]+),([A-Za-z0-9_$]+),([A-Za-z0-9_$]+)\)\{let ([A-Za-z0-9_$]+)=([A-Za-z0-9_$]+)\.gl,([A-Za-z0-9_$]+)=([A-Za-z0-9_$]+),([A-Za-z0-9_$]+)=\2\.group,([A-Za-z0-9_$]+)=([A-Za-z0-9_$]+)\(\4\),([A-Za-z0-9_$]+)=[^;]+?,([A-Za-z0-9_$]+)=\(\4\.length\?\3\.sprites\.filter\([^;]+?\):\3\.sprites\)\.slice\(-([A-Za-z0-9_$]+)\),([A-Za-z0-9_$]+)=\[\],([^;]+?),([A-Za-z0-9_$]+)=!1,([A-Za-z0-9_$]+)=!1;/;
  const mh = out.match(headRe);
  if (mh && !out.includes('__symSpritePackCache')) {
    const [
      fullHead, fnName, argV, argSprites, argVis,
      vGl, vCtx, vCfg, vStateCfg, vGroup, vFlatLayers, vFlattenFn, vNamesFn,
      vFiltered, vMaxSprites, vTiles, vMidDecls, vAe, vWe,
    ] = mh;

    const bodyAfterHead = out.slice(mh.index + fullHead.length);
    const tailRe = new RegExp(`(${vGl}\\.bindTexture\\(${vGl}\\.TEXTURE_2D,null\\)),(${vCfg}\\.useMipmap\\&\\&${argSprites}\\.ensureMipmaps\\(\\))`);
    const mt = bodyAfterHead.match(tailRe);
    const mPerm = bodyAfterHead.match(/ib\([^,]+,([A-Za-z0-9_$]+),/);
    const mPlacement2 = out.match(/([A-Za-z0-9_$]+)\.getPlacement2\(\)/);
    const mPermSize = out.match(/permSize:([A-Za-z0-9_$]+)/);

    if (mt && mPerm && mPlacement2 && mPermSize) {
      const vSidePerms = mPerm[1];
      const vPlacement2Obj = mPlacement2[1];
      const vPermSize = mPermSize[1];
      const vTileCountDecl = `${vTiles}=__spHit?__spEntry.tiles:[]`;

      // Extract the `namesOf` initializer cleanly from fullHead
      const namesInitMatch = fullHead.match(new RegExp(`,${vNamesFn}=([\\s\\S]+?),${vFiltered}=`));
      const namesInit = namesInitMatch ? namesInitMatch[1] : `($e)=>$e.names||[$e.layerId]`;

      const cacheHeader =
        `function ${fnName}(${argV},${argSprites},${argVis}){` +
        `let ${vGl}=${vCtx}.gl,${vCfg}=${vStateCfg},${vGroup}=${argV}.group,${vFlatLayers}=${vFlattenFn}(${argVis}),${vNamesFn}=${namesInit},${vFiltered}=(${argVis}.length?${argSprites}.sprites.filter($e=>${vNamesFn}($e).some(ct=>${vFlatLayers}.includes(ct))):${argSprites}.sprites).slice(-${vMaxSprites});` +
        `let __spc=${vGl}.__symSpritePackCache||(${vGl}.__symSpritePackCache=new WeakMap()),__spEntry=__spc.get(${vCfg});` +
        `let __spKeyParts=[${vCfg}.useCrown?1:0,${vCfg}.useOrbit?1:0,${vCfg}.permIndex,${vPlacement2Obj}.getPlacement2(),${vPermSize},${vFlatLayers}.join(","),${vFiltered}.length];` +
        `for(let __si=0;__si<${vFiltered}.length;__si++){let __cs=${vFiltered}[__si];__spKeyParts.push(__cs.id,__cs.index,__cs.box.cx,__cs.box.cy,__cs.box.half,__cs.opacity,__cs.depth||0,__cs.heightScale||0,__cs.slot||0,__cs.word||"",(${vNamesFn}(__cs)).join(","));}` +
        `let __spKey=__spKeyParts.join("|"),__spHit=!!(__spEntry&&__spEntry.group===${vGroup}&&__spEntry.sidePerms===${vSidePerms}&&__spEntry.key===__spKey);` +
        `let ${vTileCountDecl},${vAe}=__spHit?__spEntry.Ae:!1,${vWe}=__spHit?__spEntry.We:!1;` +
        `if(!__spHit){let ${vMidDecls};`;

      const bodyPrefix = bodyAfterHead.slice(0, mt.index);
      const bodySuffix = bodyAfterHead.slice(mt.index).replace(
        mt[0],
        `${mt[1]};__spc.set(${vCfg},{group:${vGroup},sidePerms:${vSidePerms},key:__spKey,Ae:${vAe},We:${vWe},tiles:${vTiles}});}${mt[2]}`,
      );

      out = out.slice(0, mh.index) + cacheHeader + bodyPrefix + bodySuffix;
      changed = true;
    }
  }

  return { src: out, changed };
}

/**
 * Make navigation rigid (1:1 finger tracking, zero elastic AnimatedPointer lag)
 * and wire true 2-finger touch pan+pinch in SymRenderer + InversiveNavigator:
 *   - Default options.animation to false in InversiveNavigator
 *   - Bypass AnimatedPointer spring physics on wheel events (rigid 2-finger trackpad drag)
 *   - Anchor hyperbolic/spherical wheel pan at origin to eliminate curvature rotation drift
 *   - Add onPinchPan(dx, dy, px, py, cx, cy) and invoke it alongside onPinchZoom in SymRenderer
 */
export function patchRigidNavigation(src) {
  let out = src;
  let changed = false;

  // 1. Default animation: false in InversiveNavigator constructor
  if (out.includes('options:{animation:!0,infinite:!0}')) {
    out = out.replace('options:{animation:!0,infinite:!0}', 'options:{animation:!1,infinite:!0}');
    changed = true;
  } else if (out.includes('animation: true,') && out.includes('InversiveNavigator')) {
    out = out.replace('animation: true,', 'animation: false,');
    changed = true;
  }

  // 2. Make wheel (trackpad two-finger drag & pinch-zoom) strictly rigid (never spring-damped),
  //    and anchor hyperbolic/spherical wheel pan at [0, 0] to match wheelPanTransform.
  //    Bundled InversiveNavigator.onWheel:
  const wheelBundleRe = /onWheel\(([A-Za-z0-9_$]+)\)\{[^}]*this\.mWheelTimeout&&window\.clearTimeout\(this\.mWheelTimeout\)[^}]*this\.informListener\(\)\}/;
  if (wheelBundleRe.test(out)) {
    out = out.replace(
      wheelBundleRe,
      `onWheel($1){$1.preventDefault();let n=this._normWheelDelta?this._normWheelDelta($1):[$1.deltaX*($1.deltaMode===1?16:$1.deltaMode===2?800:1),$1.deltaY*($1.deltaMode===1?16:$1.deltaMode===2?800:1)];if($1.shiftKey&&!n[0]&&n[1]){n=[n[1],0]}if(!n[0]&&!n[1])return;if($1.altKey)this.mAltGesture=!0;this.onPointerWheel(n,$1);this.informListener();}`,
    );
    changed = true;
  }

  //    Center-anchor hyperbolic/spherical wheel pan at canvas center (zero off-center holonomy rotation)
  const wheelCenterRe = /case"move":\{let d=\[-([A-Za-z0-9_$]+)\[0\]\*([A-Za-z0-9_$]+),\1\[1\]\*\2\],m=([A-Za-z0-9_$]+)\.screenVectorToWorld\?\3\.screenVectorToWorld\(d\):d,h=Math\.hypot\(m\[0\],m\[1\]\);if\(h===0\)break;let g=\[m\[0\]\/h,m\[1\]\/h\],p=this\.modelFrame\(this\.getGeometry\(\)\);if\(p\)\{let y=this\.config\.spherical\.enabled\?\[0,0\]:this\.planePnt\(([A-Za-z0-9_$]+)\),v=this\.config\.spherical\.enabled\?Math\.tan\(h\/2\):h,b=\[y\[0\]\+v\*g\[0\],y\[1\]\+v\*g\[1\]\];this\.appendFramed\(p,([A-Za-z0-9_$]+)\(([A-Za-z0-9_$]+)\(p,y\),\6\(p,b\),([A-Za-z0-9_$]+)\)\)\}else if\(this\.config\.spherical\.enabled\)this\.appendMotion\(([A-Za-z0-9_$]+)\(\[0,0\],g,h,\7\)\);else\{let y=this\.planePnt\(\4\);this\.appendMotion\(\8\(y,g,([A-Za-z0-9_$]+)\(y,h,\7\),\7\)\)\}\}break;/;
  if (wheelCenterRe.test(out)) {
    out = out.replace(
      wheelCenterRe,
      `case"move":{let d=[-$1[0]*$2,$1[1]*$2],m=$3.screenVectorToWorld?$3.screenVectorToWorld(d):d,h=Math.hypot(m[0],m[1]);if(h===0)break;let g=[m[0]/h,m[1]/h],p=this.modelFrame(this.getGeometry());if(p){let y=[0,0],v=this.config.spherical.enabled?Math.tan(h/2):h,b=[v*g[0],v*g[1]];this.appendFramed(p,$5($6(p,y),$6(p,b),$7))}else if(this.config.spherical.enabled)this.appendMotion($8([0,0],g,h,$7));else{this.appendMotion($8([0,0],g,$9([0,0],h,$7),$7))}}break;`,
    );
    changed = true;
  }

  // 3. Add onPinchPan to InversiveNavigator right beside onPinchStart / onPinchZoom
  const pinchZoomRe = /onPinchZoom\(([A-Za-z0-9_$]+),([A-Za-z0-9_$]+),([A-Za-z0-9_$]+)\)\{([^}]+)\}/;
  if (pinchZoomRe.test(out) && !out.includes('onPinchPan(')) {
    // Find helper names from onPointerDrag for geodesic pan when movesGeometry is active
    const mGeo = out.match(/if\(this\.movesGeometry\(r\)\)\{let ([A-Za-z0-9_$]+)=([A-Za-z0-9_$]+)\(this\.getGeometry\(\)\),([A-Za-z0-9_$]+)=this\.modelFrame\(this\.getGeometry\(\)\),([A-Za-z0-9_$]+)=o\(([A-Za-z0-9_$]+)=>([A-Za-z0-9_$]+)\?([A-Za-z0-9_$]+)\(\6,\5\):\5,"model"\);if\(this\.mPointerDown\)\{let f=([A-Za-z0-9_$]+)\(\4\(this\.planePnt\(a\)\),\4\(this\.planePnt\(e\)\),\1\);f&&\(this\.appendFramed\(\3,([A-Za-z0-9_$]+)\(f\.X,f\.V,f\.d,\1\)\)/);
    let panBody = `if(!Number.isFinite(dx)||!Number.isFinite(dy))return;this.canvasTransform.appendPan(dx,dy);this.updateCanvasParams();this.informListener();`;
    if (mGeo) {
      const [, , fnK, , , , , fnIu, fnN8, fnLI] = mGeo;
      panBody =
        `if(!Number.isFinite(dx)||!Number.isFinite(dy))return;` +
        `if(this.getGeometry()&&this.config.spherical.enabled&&Number.isFinite(px)){` +
        `let k=${fnK}(this.getGeometry()),fr=this.modelFrame(this.getGeometry()),u=p=>fr?${fnIu}(fr,p):p;` +
        `let st=${fnN8}(u(this.planePnt([px,py])),u(this.planePnt([cx,cy])),k);` +
        `if(st)this.appendFramed(fr,${fnLI}(st.X,st.V,st.d,k));` +
        `}else{this.canvasTransform.appendPan(dx,dy);this.updateCanvasParams();}` +
        `this.informListener();`;
    }
    out = out.replace(
      pinchZoomRe,
      `onPinchZoom($1,$2,$3){$4}onPinchPan(dx,dy,px,py,cx,cy){${panBody}}`,
    );
    changed = true;
  }

  // 4. Wire 2-finger midpoint pan + pinch-zoom in SymRenderer's Uf() touch handler
  const ufRe = /function Uf\(\)\{let ([A-Za-z0-9_$]+)=null,([A-Za-z0-9_$]+)=new Map,([A-Za-z0-9_$]+)=!1,([A-Za-z0-9_$]+)=0,([A-Za-z0-9_$]+)=null,([A-Za-z0-9_$]+)=0;/;
  const pinchStartRe = /let ([A-Za-z0-9_$]+)=gn\(\);ut=\1\?Math\.hypot\(\1\[1\]\[0\]-\1\[0\]\[0\],\1\[1\]\[1\]-\1\[0\]\[1\]\):0,Ct\.preventDefault\(\);return/;
  const pinchMoveRe = /([,(])Qe\)\{let P=gn\(\);if\(P\)\{let G=Math\.hypot\(P\[1\]\[0\]-P\[0\]\[0\],P\[1\]\[1\]-P\[0\]\[1\]\),J=\.5\*\(P\[0\]\[0\]\+P\[1\]\[0\]\),ee=\.5\*\(P\[0\]\[1\]\+P\[1\]\[1\]\);if\(ut>4&&G>4&&ie\.onPinchZoom\)\{let oe=Math\.max\(\.5,Math\.min\(2,G\/ut\)\);ie\.onPinchZoom\(oe,J,ee\)\}ut=G\}Ct\.preventDefault\(\);return\}/;
  const pinchEndRe = /if\(Qe\)\{let G=gn\(\);ut=G\?Math\.hypot\(G\[1\]\[0\]-G\[0\]\[0\],G\[1\]\[1\]-G\[0\]\[1\]\):0,ze\.size===0&&\(Qe=!1,ut=0,Gt=null,pn=performance\.now\(\),ie\.onPinchEnd&&ie\.onPinchEnd\(\),ql\(\)\),Ct\.preventDefault\(\);return\}/;

  if (ufRe.test(out) && pinchStartRe.test(out) && pinchMoveRe.test(out) && pinchEndRe.test(out)) {
    out = out.replace(ufRe, (m) => m + 'let __pm=null;');
    out = out.replace(
      pinchStartRe,
      `let $1=gn();ut=$1?Math.hypot($1[1][0]-$1[0][0],$1[1][1]-$1[0][1]):0;__pm=$1?[.5*($1[0][0]+$1[1][0]),.5*($1[0][1]+$1[1][1])]:null;Ct.preventDefault();return`,
    );
    out = out.replace(
      pinchMoveRe,
      `$1Qe){let P=gn();if(P){let G=Math.hypot(P[1][0]-P[0][0],P[1][1]-P[0][1]),J=.5*(P[0][0]+P[1][0]),ee=.5*(P[0][1]+P[1][1]);if(__pm&&ie.onPinchPan){ie.onPinchPan(J-__pm[0],ee-__pm[1],__pm[0],__pm[1],J,ee)}if(ut>4&&G>4&&ie.onPinchZoom){let oe=Math.max(.5,Math.min(2,G/ut));ie.onPinchZoom(oe,J,ee)}ut=G;__pm=[J,ee];globalThis.__symMarkInteractive&&globalThis.__symMarkInteractive()}Ct.preventDefault();return}`,
    );
    out = out.replace(
      pinchEndRe,
      `if(Qe){let G=gn();ut=G?Math.hypot(G[1][0]-G[0][0],G[1][1]-G[0][1]):0;__pm=G?[.5*(G[0][0]+G[1][0]),.5*(G[0][1]+G[1][1])]:null;ze.size===0&&(Qe=!1,ut=0,__pm=null,Gt=null,pn=performance.now(),ie.onPinchEnd&&ie.onPinchEnd(),ql()),Ct.preventDefault();return}`,
    );
    changed = true;
  }

  return { src: out, changed };
}

/**
 * Add 0.75x interactive offscreen FBO rendering + 140 ms crisp 1.0x settle for
 * high-pixel-count colorImageSprites passes (without resizing the canvas or shifting coordinates).
 */
export function patchInteractiveFBO(src) {
  let out = src;
  let changed = false;

  // 1. Mark interactive gesture state in SymRenderer on wheel / active drag and settle 140 ms later
  const markHelperHost = /function fx\(\)\{/;
  if (markHelperHost.test(out) && !out.includes('__symSettleTimer')) {
    out = out.replace(
      markHelperHost,
      `let __symSettleTimer=0;globalThis.__symMarkInteractive=function(){if(globalThis.__symPerfConfig&&globalThis.__symPerfConfig.interactiveScale===!1){globalThis.__symInteractive=!1;return;}globalThis.__symInteractive=!0;clearTimeout(__symSettleTimer);__symSettleTimer=setTimeout(()=>{globalThis.__symInteractive=!1;_n()},140)};function fx(){`,
    );
    // Hook wheel and active pointermove in SymRenderer's Uf()
    const afterPanHook = /Ct\.type==="wheel"\)\&\&\([A-Za-z0-9_$]+=\[Ct\.canvasX,Ct\.canvasY\]\);/;
    if (afterPanHook.test(out)) {
      out = out.replace(
        afterPanHook,
        (m) => m + `if(Ct.type==="wheel"||(Ct.type==="pointermove"&&(ec||ze.size>0)))globalThis.__symMarkInteractive();`,
      );
    }
    changed = true;
  }

  // 2. Render colorImageSprites through a 0.75x (max 1.25M px) RGBA8 offscreen FBO when __symInteractive is active
  const blitRe = /return ne\?\(ne\.bind\(\),ne\.setUniforms\(V\.navigatorUni\),ne\.setUniforms\(V\.renderUni\),ne\.setUniforms\(De\),ne\.setUniforms\(\{uOpacity:se\.opacity\}\),Lo\(de,V\.canvas\),ne\.blit\(null\),!0\):/;
  if (blitRe.test(out) && !out.includes('__symFastFbo')) {
    const fboBlit =
      `if(!ne)return console.warn(Cf+".renderSprites(): program unavailable, falling back to colorImageArray"),!1;` +
      `let __cw=V.canvas.width,__ch=V.canvas.height,__px=__cw*__ch;` +
      `let __useFbo=!!(globalThis.__symInteractive&&!(globalThis.__symPerfConfig&&globalThis.__symPerfConfig.interactiveScale===!1)&&__px>1100000);` +
      `if(!__useFbo){` +
      `ne.bind(),ne.setUniforms(V.navigatorUni),ne.setUniforms(V.renderUni),ne.setUniforms(De),ne.setUniforms({uOpacity:se.opacity}),Lo(de,V.canvas),ne.blit(null);return !0;` +
      `}` +
      `let __sc=Math.max(0.55,Math.min(0.75,Math.sqrt(1250000/__px)));` +
      `let __fw=Math.max(1,Math.round(__cw*__sc)),__fh=Math.max(1,Math.round(__ch*__sc));` +
      `let __fb=de.__symFastFbo||(de.__symFastFbo={fbo:null,tex:null,w:0,h:0});` +
      `if(__fb.w!==__fw||__fb.h!==__fh){` +
      `if(!__fb.fbo){__fb.fbo=de.createFramebuffer();__fb.tex=de.createTexture();}` +
      `de.bindTexture(de.TEXTURE_2D,__fb.tex);` +
      `de.texParameteri(de.TEXTURE_2D,de.TEXTURE_MIN_FILTER,de.LINEAR);` +
      `de.texParameteri(de.TEXTURE_2D,de.TEXTURE_MAG_FILTER,de.LINEAR);` +
      `de.texParameteri(de.TEXTURE_2D,de.TEXTURE_WRAP_S,de.CLAMP_TO_EDGE);` +
      `de.texParameteri(de.TEXTURE_2D,de.TEXTURE_WRAP_T,de.CLAMP_TO_EDGE);` +
      `de.texImage2D(de.TEXTURE_2D,0,de.RGBA8,__fw,__fh,0,de.RGBA,de.UNSIGNED_BYTE,null);` +
      `de.bindFramebuffer(de.FRAMEBUFFER,__fb.fbo);` +
      `de.framebufferTexture2D(de.FRAMEBUFFER,de.COLOR_ATTACHMENT0,de.TEXTURE_2D,__fb.tex,0);` +
      `de.bindFramebuffer(de.FRAMEBUFFER,null);de.bindTexture(de.TEXTURE_2D,null);` +
      `__fb.w=__fw;__fb.h=__fh;` +
      `}` +
      `let __navUni={...V.navigatorUni,u_pixelSize:V.navigatorUni.u_pixelSize/__sc};` +
      `de.bindFramebuffer(de.READ_FRAMEBUFFER,null);de.bindFramebuffer(de.DRAW_FRAMEBUFFER,__fb.fbo);` +
      `de.blitFramebuffer(0,0,__cw,__ch,0,0,__fw,__fh,de.COLOR_BUFFER_BIT,de.NEAREST);` +
      `de.bindFramebuffer(de.FRAMEBUFFER,__fb.fbo);de.viewport(0,0,__fw,__fh);` +
      `ne.bind(),ne.setUniforms(__navUni),ne.setUniforms(V.renderUni),ne.setUniforms(De),ne.setUniforms({uOpacity:se.opacity}),ne.blit(null);` +
      `de.bindFramebuffer(de.READ_FRAMEBUFFER,__fb.fbo);de.bindFramebuffer(de.DRAW_FRAMEBUFFER,null);` +
      `de.disable(de.BLEND);de.blitFramebuffer(0,0,__fw,__fh,0,0,__cw,__ch,de.COLOR_BUFFER_BIT,de.LINEAR);de.enable(de.BLEND);` +
      `de.bindFramebuffer(de.FRAMEBUFFER,null);Lo(de,V.canvas);return !0;` +
      `let __unused_`;

    // Replace the full `return ne?(...):(...);` expression cleanly
    const fullRetRe = /return ne\?\(ne\.bind\(\),ne\.setUniforms\(V\.navigatorUni\),ne\.setUniforms\(V\.renderUni\),ne\.setUniforms\(De\),ne\.setUniforms\(\{uOpacity:se\.opacity\}\),Lo\(de,V\.canvas\),ne\.blit\(null\),!0\):\(console\.warn\(Cf\+"\.renderSprites\(\): program unavailable, falling back to colorImageArray"\),!1\)/;
    if (fullRetRe.test(out)) {
      out = out.replace(
        fullRetRe,
        fboBlit.replace('let __unused_', '/* end FBO blit */'),
      );
      changed = true;
    }
  }

  return { src: out, changed };
}

/**
 * Apply all applicable performance & rigid-drag patches to a SymmHub source file
 * (during bundle_symmhub.mjs) or a bundled SymDraw JS file (for testing).
 */
export function applyAllPerfPatches(src, relPath = '') {
  let cur = src;
  const applied = [];
  const steps = [
    ['permShader', patchPermutationsShader],
    ['spriteShader', patchColorSymSpritesShader],
    ['spriteUploadCache', patchSpriteUploadCache],
    ['rigidNav', patchRigidNavigation],
    ['interactiveFBO', patchInteractiveFBO],
  ];
  for (const [name, fn] of steps) {
    const res = fn(cur, relPath);
    if (res.changed) {
      cur = res.src;
      applied.push(name);
    }
  }
  return { src: cur, changed: applied.length > 0, applied };
}
