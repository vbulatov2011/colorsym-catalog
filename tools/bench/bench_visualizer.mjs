#!/usr/bin/env node
/**
 * Reproducible Chromium + WebGL2 GPU/FPS/rigid-drag/pixel-parity benchmark
 * for the Color Groups Catalog SymDraw visualizer.
 *
 * Compares the live unpatched deployment against local optimizations from
 * tools/bundler/perf_patches.mjs, js/theme.js, and js/entry.js via Playwright
 * route interception.
 *
 * Usage:
 *   node tools/bench/bench_visualizer.mjs [--out path/to/results.json]
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  patchPermutationsShader,
  patchColorSymSpritesShader,
  patchSpriteUploadCache,
  patchRigidNavigation,
  patchInteractiveFBO,
  applyAllPerfPatches,
} from '../bundler/perf_patches.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../..');

const args = process.argv.slice(2);
let outJson = '/Users/solid/.gemini/antigravity/brain/3b506629-852f-4aba-8f76-c9503b926e0f/scratch/bench_results.json';
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--out' && args[i + 1]) outJson = path.resolve(args[++i]);
}
fs.mkdirSync(path.dirname(outJson), { recursive: true });

const PLAYWRIGHT = process.env.PLAYWRIGHT_MJS ||
  '/Users/yaroslavvb/.cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules/playwright/index.mjs';
const CHROME = process.env.CHROME_BIN || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const { chromium } = await import(PLAYWRIGHT);

const TARGET_URL = 'https://bulatov.org/symmetry/wp/632/4/632-632-4/index.html';
const HYPERBOLIC_URL = 'https://bulatov.org/symmetry/hyperbolic/s237/2/s237-237-2/index.html';
const OTHER_WP_URL = 'https://bulatov.org/symmetry/wp/442/4/442-442-4-1/index.html';

const localThemeJs = fs.readFileSync(path.join(ROOT, 'js/theme.js'), 'utf8');
const localEntryJs = fs.readFileSync(path.join(ROOT, 'js/entry.js'), 'utf8');
let cachedOrigCore = fs.existsSync('/tmp/symdraw-core.js')
  ? fs.readFileSync('/tmp/symdraw-core.js', 'utf8')
  : null;

const pct = (arr, p) => {
  if (!arr.length) return null;
  const s = [...arr].sort((a, b) => a - b);
  return +s[Math.min(s.length - 1, Math.floor((s.length - 1) * p))].toFixed(2);
};

async function ensureOrigCore() {
  if (cachedOrigCore) return cachedOrigCore;
  const r = await fetch('https://bulatov.org/symmetry/symmhub/apps/symdraw/js/symdraw_wp.js');
  const wpJs = await r.text();
  const m = wpJs.match(/symdraw-core-[A-Za-z0-9]+\.js/);
  if (!m) throw new Error('Could not find symdraw-core chunk in symdraw_wp.js');
  const cr = await fetch(`https://bulatov.org/symmetry/symmhub/apps/symdraw/js/${m[0]}`);
  cachedOrigCore = await cr.text();
  fs.writeFileSync('/tmp/symdraw-core.js', cachedOrigCore);
  return cachedOrigCore;
}

const origCore = await ensureOrigCore();

function buildCoreVariant(stage) {
  if (stage === 'baseline') return null;
  let s = origCore;
  if (stage === '1_no_array_spill' || stage === '2_perm_fast' || stage === '3_upload_cache' || stage === '4_rigid_1x' || stage === '5_full_fbo') {
    s = patchColorSymSpritesShader(s).src;
  }
  if (stage === '2_perm_fast' || stage === '3_upload_cache' || stage === '4_rigid_1x' || stage === '5_full_fbo') {
    s = patchPermutationsShader(s).src;
  }
  if (stage === '3_upload_cache' || stage === '4_rigid_1x' || stage === '5_full_fbo') {
    s = patchSpriteUploadCache(s).src;
  }
  if (stage === '4_rigid_1x' || stage === '5_full_fbo') {
    s = patchRigidNavigation(s).src;
  }
  if (stage === '5_full_fbo') {
    s = patchInteractiveFBO(s).src;
  }
  return s;
}

async function openEntry(browser, { url, viewport, stage, isTouch = false, perfConfig = null }) {
  const ctx = await browser.newContext({
    viewport,
    deviceScaleFactor: 2,
    hasTouch: isTouch,
    isMobile: isTouch,
  });
  await ctx.addInitScript((cfg) => {
    if (cfg) window.__symPerfConfig = cfg;
    window.__perf = {
      drawCalls: 0,
      texImage2D: 0,
      gpuTimes: [],
      jsRenderTimes: [],
      rafTimes: [],
      frameDrawTimestamps: [],
    };
    const origRAF = window.requestAnimationFrame.bind(window);
    window.requestAnimationFrame = (cb) => origRAF((t) => {
      const t0 = performance.now();
      cb(t);
      const elapsed = performance.now() - t0;
      window.__perf.rafTimes.push(elapsed);
    });
    const origGetCtx = HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.getContext = function (type, opts) {
      const gl = origGetCtx.call(this, type, opts);
      if (type === 'webgl2' && gl && !gl.__w) {
        gl.__w = true;
        window.__gl = gl;
        window.__glCanvas = this;
        const ext = gl.getExtension('EXT_disjoint_timer_query_webgl2');
        const origTex = gl.texImage2D.bind(gl);
        gl.texImage2D = (...a) => { window.__perf.texImage2D++; return origTex(...a); };
        const qs = [];
        const wrap = (fn) => (...a) => {
          window.__perf.drawCalls++;
          window.__perf.frameDrawTimestamps.push(performance.now());
          const t0 = performance.now();
          if (ext) {
            const q = gl.createQuery();
            gl.beginQuery(ext.TIME_ELAPSED_EXT, q);
            fn(...a);
            gl.endQuery(ext.TIME_ELAPSED_EXT);
            qs.push(q);
            while (qs.length > 4 && gl.getQueryParameter(qs[0], gl.QUERY_RESULT_AVAILABLE)) {
              const q0 = qs.shift();
              if (!gl.getParameter(ext.GPU_DISJOINT_EXT)) {
                window.__perf.gpuTimes.push(gl.getQueryParameter(q0, gl.QUERY_RESULT) / 1e6);
              }
              gl.deleteQuery(q0);
            }
          } else {
            fn(...a);
          }
          window.__perf.jsRenderTimes.push(performance.now() - t0);
        };
        gl.drawArrays = wrap(gl.drawArrays.bind(gl));
        gl.drawElements = wrap(gl.drawElements.bind(gl));
      }
      return gl;
    };
  }, perfConfig);

  const page = await ctx.newPage();
  const consoleErrors = [];
  page.on('console', (m) => { if (m.type() === 'error') consoleErrors.push(m.text()); });
  page.on('pageerror', (e) => consoleErrors.push(e.message));

  const coreBody = buildCoreVariant(stage);
  if (coreBody) {
    await page.route('**/symdraw-core-*.js*', (route) => route.fulfill({
      status: 200,
      contentType: 'application/javascript; charset=utf-8',
      body: coreBody,
    }));
    await page.route('**/js/theme.js*', (route) => route.fulfill({
      status: 200,
      contentType: 'text/javascript; charset=utf-8',
      body: localThemeJs,
    }));
    await page.route('**/js/entry.js*', (route) => route.fulfill({
      status: 200,
      contentType: 'text/javascript; charset=utf-8',
      body: localEntryJs,
    }));
  }

  await page.goto(url, { waitUntil: 'networkidle' });
  await page.click('#hdr-live-btn');
  await page.waitForTimeout(1200);
  const iframeEl = await page.$('#live-iframe');
  const frame = await iframeEl.contentFrame();
  await frame.waitForFunction(() => !!window.__gl && window.__perf.drawCalls > 0, null, { timeout: 20000 });
  await page.waitForTimeout(500);
  return { ctx, page, iframeEl, frame, consoleErrors };
}

async function measureWheelPan(browser, stage, opts = {}) {
  const { ctx, page, iframeEl, frame, consoleErrors } = await openEntry(browser, {
    url: opts.url || TARGET_URL,
    viewport: opts.viewport || { width: 1280, height: 800 },
    stage,
    perfConfig: opts.perfConfig || null,
  });

  const box = await iframeEl.boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);

  await frame.evaluate(() => {
    window.__perf.drawCalls = 0;
    window.__perf.texImage2D = 0;
    window.__perf.gpuTimes = [];
    window.__perf.rafTimes = [];
    window.__rafDts = [];
    let prev = performance.now();
    window.__stop = false;
    function tick(now) {
      window.__rafDts.push(now - prev);
      prev = now;
      if (!window.__stop) requestAnimationFrame(tick);
    }
    requestAnimationFrame(tick);
  });

  // 60 frames of sustained two-finger wheel panning (~1 s)
  for (let i = 0; i < 60; i++) {
    await page.mouse.wheel(9, 6);
    await page.waitForTimeout(16);
  }
  await page.waitForTimeout(300);

  const panStats = await frame.evaluate(() => {
    window.__stop = true;
    const pct = (arr, p) => {
      if (!arr.length) return null;
      const s = [...arr].sort((a, b) => a - b);
      return +s[Math.min(s.length - 1, Math.floor((s.length - 1) * p))].toFixed(2);
    };
    const dts = window.__rafDts.slice(2);
    const gpus = window.__perf.gpuTimes;
    const rafs = window.__perf.rafTimes;
    const avgDt = dts.reduce((a, b) => a + b, 0) / Math.max(1, dts.length);
    return {
      canvas: [window.__glCanvas.width, window.__glCanvas.height],
      frames: dts.length,
      fps: +(1000 / avgDt).toFixed(1),
      dtP50: pct(dts, 0.5),
      dtP95: pct(dts, 0.95),
      dtMax: pct(dts, 1.0),
      stutters: dts.filter((d) => d > 25).length,
      draws: window.__perf.drawCalls,
      tex2d: window.__perf.texImage2D,
      texUploadsPerDraw: +(window.__perf.texImage2D / Math.max(1, window.__perf.drawCalls)).toFixed(2),
      jsP50: pct(rafs, 0.5),
      jsP95: pct(rafs, 0.95),
      gpuP50: pct(gpus, 0.5),
      gpuP95: pct(gpus, 0.95),
      gpuMax: pct(gpus, 1.0),
    };
  });

  // Single impulse elastic tail test
  await page.waitForTimeout(300);
  await frame.evaluate(() => {
    window.__perf.drawCalls = 0;
    window.__perf.frameDrawTimestamps = [];
    window.__impulseT0 = performance.now();
  });
  await page.mouse.wheel(45, 0);
  const tailDraws = [];
  for (let i = 0; i < 14; i++) {
    await page.waitForTimeout(100);
    const dc = await frame.evaluate(() => window.__perf.drawCalls);
    tailDraws.push({ ms: (i + 1) * 100, draws: dc });
  }
  const impulseStats = await frame.evaluate(() => {
    const ts = window.__perf.frameDrawTimestamps.map((t) => +(t - window.__impulseT0).toFixed(1));
    return {
      totalDrawsAfterImpulse: window.__perf.drawCalls,
      lastDrawMs: ts.length ? ts[ts.length - 1] : 0,
      drawOffsetsMs: ts,
    };
  });

  // Check overflow & errors
  const layout = await page.evaluate(() => ({
    scrollW: document.documentElement.scrollWidth,
    innerW: window.innerWidth,
  }));

  await ctx.close();
  return { stage, panStats, impulseStats, tailDraws, consoleErrors, overflowPx: layout.scrollW - layout.innerW };
}

async function measurePixelParity(browser) {
  const captureStatic = async (stage) => {
    const { ctx, frame, consoleErrors } = await openEntry(browser, {
      url: TARGET_URL,
      viewport: { width: 1280, height: 800 },
      stage,
    });
    await frame.evaluate(() => {
      // Force one synchronous clean render into preserved canvas or read after rAF
      return new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    });
    const shot = await frame.locator('canvas').first().screenshot({ type: 'png' });
    // Read RGBA directly from WebGL canvas using readPixels via re-render hook
    const sampleData = await frame.evaluate(() => {
      const gl = window.__gl;
      const w = gl.drawingBufferWidth, h = gl.drawingBufferHeight;
      const step = 16;
      const buf = new Uint8Array(w * h * 4);
      gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, buf);
      // Note: preserveDrawingBuffer may be false; screenshot PNG is guaranteed populated!
      let nonZero = 0;
      for (let i = 0; i < buf.length; i += 4 * step) {
        if (buf[i + 3] > 0) nonZero++;
      }
      return { w, h, nonZero };
    });
    await ctx.close();
    return { shot, sampleData, consoleErrors };
  };

  const base = await captureStatic('baseline');
  const opt = await captureStatic('5_full_fbo');

  // Compare PNG pixel buffers in an offscreen browser canvas
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  const diff = await page.evaluate(async ([b64A, b64B]) => {
    const load = (b64) => new Promise((res) => {
      const img = new Image();
      img.onload = () => {
        const c = document.createElement('canvas');
        c.width = img.width; c.height = img.height;
        const x = c.getContext('2d');
        x.drawImage(img, 0, 0);
        res(x.getImageData(0, 0, c.width, c.height));
      };
      img.src = 'data:image/png;base64,' + b64;
    });
    const A = await load(b64A);
    const B = await load(b64B);
    const n = Math.min(A.data.length, B.data.length);
    let sumAbs = 0, maxDiff = 0, diffOver4 = 0, pxCount = n / 4;
    for (let i = 0; i < n; i += 4) {
      for (let c = 0; c < 3; c++) {
        const d = Math.abs(A.data[i + c] - B.data[i + c]);
        sumAbs += d;
        if (d > maxDiff) maxDiff = d;
      }
      const pxMax = Math.max(
        Math.abs(A.data[i] - B.data[i]),
        Math.abs(A.data[i + 1] - B.data[i + 1]),
        Math.abs(A.data[i + 2] - B.data[i + 2]),
      );
      if (pxMax > 4) diffOver4++;
    }
    return {
      width: A.width,
      height: A.height,
      meanAbsChannelDiff: +(sumAbs / (pxCount * 3)).toFixed(4),
      maxChannelDiff: maxDiff,
      pctPixelsOver4: +((diffOver4 / pxCount) * 100).toFixed(4),
    };
  }, [base.shot.toString('base64'), opt.shot.toString('base64')]);
  await ctx.close();
  return { diff, baseErrors: base.consoleErrors, optErrors: opt.consoleErrors };
}

async function measureFingerTracking(browser, stage) {
  const { ctx, page, iframeEl, frame } = await openEntry(browser, {
    url: TARGET_URL,
    viewport: { width: 1280, height: 800 },
    stage,
  });

  // Read live canvas size and pixel shift by tracking a visual feature via canvas screenshots
  // OR even more exact: hook uniform2fv("u_center") / uniform1f("u_pixelSize") inside frame?
  // Wait: we can read u_center / u_scale / u_pixelSize directly by wrapping uniform calls on frame.__gl!
  await frame.evaluate(() => {
    const gl = window.__gl;
    if (gl.__uTrack) return;
    gl.__uTrack = true;
    const origGet = gl.getUniformLocation.bind(gl);
    window.__liveU = {};
    const snap = () => {
      const prog = gl.getParameter(gl.CURRENT_PROGRAM);
      if (!prog) return;
      const lc = origGet(prog, 'u_center');
      const ls = origGet(prog, 'u_scale');
      const lp = origGet(prog, 'u_pixelSize');
      if (lc && ls) {
        window.__liveU = {
          center: Array.from(gl.getUniform(prog, lc)),
          scale: gl.getUniform(prog, ls),
          pixelSize: lp ? gl.getUniform(prog, lp) : null,
          t: performance.now(),
        };
      }
    };
    const origDrawA = gl.drawArrays.bind(gl);
    const origDrawE = gl.drawElements.bind(gl);
    gl.drawArrays = (...a) => { snap(); return origDrawA(...a); };
    gl.drawElements = (...a) => { snap(); return origDrawE(...a); };
  });

  const box = await iframeEl.boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  // Trigger one tiny wheel then wait to prime __liveU
  await page.mouse.wheel(1, 0);
  await frame.waitForFunction(() => !!(window.__liveU && window.__liveU.center), null, { timeout: 5000 });
  await page.waitForTimeout(stage === 'baseline' ? 1400 : 220);

  const before = await frame.evaluate(() => ({
    u: window.__liveU,
    cw: window.__glCanvas.clientWidth,
    w: window.__glCanvas.width,
  }));

  // Now send a single 100 CSS px horizontal wheel swipe and measure IMMEDIATELY after 1 frame (35 ms) vs after 1200 ms!
  await page.mouse.wheel(-100, 0);
  await page.waitForTimeout(35);
  const immediate = await frame.evaluate(() => window.__liveU);
  await page.waitForTimeout(1200);
  const settled = await frame.evaluate(() => window.__liveU);

  const dpr = before.w / before.cw;
  const expectedCssDx = 100; // -(-100) * dpr -> +100 CSS px pattern shift (center decreases by +100 CSS px)
  const immediateCssDx = +(-(immediate.center[0] - before.u.center[0]) / (before.u.pixelSize * dpr)).toFixed(2);
  const settledCssDx = +(-(settled.center[0] - before.u.center[0]) / (before.u.pixelSize * dpr)).toFixed(2);

  await ctx.close();
  return {
    stage,
    expectedCssDx,
    immediateCssDx_at_35ms: immediateCssDx,
    settledCssDx_at_1235ms: settledCssDx,
    immediateRatio: +(immediateCssDx / expectedCssDx).toFixed(3),
    postImpulseDriftCssPx: +(settledCssDx - immediateCssDx).toFixed(2),
  };
}

async function measureTouchTwoFinger(browser) {
  const { ctx, page, iframeEl, frame, consoleErrors } = await openEntry(browser, {
    url: TARGET_URL,
    viewport: { width: 390, height: 844 },
    stage: '5_full_fbo',
    isTouch: true,
  });

  await frame.evaluate(() => {
    const gl = window.__gl;
    const origGet = gl.getUniformLocation.bind(gl);
    const snap = () => {
      const prog = gl.getParameter(gl.CURRENT_PROGRAM);
      if (!prog) return;
      const lc = origGet(prog, 'u_center');
      const ls = origGet(prog, 'u_scale');
      if (lc && ls) {
        window.__liveU = {
          center: Array.from(gl.getUniform(prog, lc)),
          scale: gl.getUniform(prog, ls),
          w: window.__glCanvas.width,
          h: window.__glCanvas.height,
          cw: window.__glCanvas.clientWidth,
          ch: window.__glCanvas.clientHeight,
        };
      }
    };
    const origDrawA = gl.drawArrays.bind(gl);
    const origDrawE = gl.drawElements.bind(gl);
    gl.drawArrays = (...a) => { snap(); return origDrawA(...a); };
    gl.drawElements = (...a) => { snap(); return origDrawE(...a); };
  });

  // Trigger initial read via 1-px touch or wait
  const box = await iframeEl.boundingBox();
  const c = await frame.locator('canvas').last();
  const cbox = await c.boundingBox();
  const x0 = cbox.x + cbox.width * 0.35, y0 = cbox.y + cbox.height * 0.5;
  const x1 = cbox.x + cbox.width * 0.65, y1 = cbox.y + cbox.height * 0.5;

  // Dispatch synthetic 2-finger pointer events directly on the overlay canvas inside the iframe
  const touchRes = await frame.evaluate(async () => {
    const ov = Array.from(document.querySelectorAll('canvas')).pop();
    const r = ov.getBoundingClientRect();
    const A0 = [r.left + r.width * 0.35, r.top + r.height * 0.5];
    const A1 = [r.left + r.width * 0.65, r.top + r.height * 0.5];
    const B0 = [A0[0] + 40, A0[1] - 30];
    const B1 = [A1[0] + 40 + (A1[0] - A0[0]) * 0.5, A1[1] - 30]; // +40 pan, -30 pan, 1.5x zoom

    const fire = (type, id, pt) => {
      ov.dispatchEvent(new PointerEvent(type, {
        bubbles: true, cancelable: true, pointerId: id, pointerType: 'touch',
        clientX: pt[0], clientY: pt[1], isPrimary: id === 1, button: 0, buttons: type === 'pointerup' ? 0 : 1,
      }));
    };
    const waitFrame = () => new Promise((res) => requestAnimationFrame(() => requestAnimationFrame(res)));

    // Prime u_center / u_scale via a tiny wheel event (since pointerdown alone doesn't repaint)
    ov.dispatchEvent(new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaX: 1, deltaY: 0 }));
    await waitFrame();
    fire('pointerdown', 1, A0);
    fire('pointerdown', 2, A1);
    await waitFrame();
    const before = { ...window.__liveU };

    // Move both fingers rigidly in 10 steps
    const steps = 10;
    for (let s = 1; s <= steps; s++) {
      const t = s / steps;
      fire('pointermove', 1, [A0[0] + (B0[0] - A0[0]) * t, A0[1] + (B0[1] - A0[1]) * t]);
      fire('pointermove', 2, [A1[0] + (B1[0] - A1[0]) * t, A1[1] + (B1[1] - A1[1]) * t]);
      await new Promise((res) => requestAnimationFrame(res));
    }
    await waitFrame();
    const after = { ...window.__liveU };
    fire('pointerup', 1, B0);
    fire('pointerup', 2, B1);
    await waitFrame();

    // Verify world coordinates of A0 and A1 BEFORE map to B0 and B1 AFTER!
    const toWorld = (u, [cx, cy]) => {
      const rx = (cx - r.left) * (u.w / r.width);
      const ry = (cy - r.top) * (u.h / r.height);
      const aspect = u.h / u.w;
      const zoom = 1 / u.scale;
      return [
        u.center[0] + (2 * rx / u.w - 1) / zoom,
        u.center[1] - (2 * ry / u.h - 1) * aspect / zoom,
      ];
    };
    const toScreenCss = (u, [wx, wy]) => {
      const aspect = u.h / u.w;
      const zoom = 1 / u.scale;
      const sx = ((wx - u.center[0]) * zoom + 1) * u.w / 2;
      const sy = (1 - (wy - u.center[1]) * zoom / aspect) * u.h / 2;
      return [r.left + sx * (r.width / u.w), r.top + sy * (r.height / u.h)];
    };

    const wA0 = toWorld(before, A0);
    const wA1 = toWorld(before, A1);
    const outB0 = toScreenCss(after, wA0);
    const outB1 = toScreenCss(after, wA1);
    return {
      beforeScale: +before.scale.toFixed(4),
      afterScale: +after.scale.toFixed(4),
      scaleRatio: +(before.scale / after.scale).toFixed(3),
      errFinger1CssPx: +Math.hypot(outB0[0] - B0[0], outB0[1] - B0[1]).toFixed(2),
      errFinger2CssPx: +Math.hypot(outB1[0] - B1[0], outB1[1] - B1[1]).toFixed(2),
    };
  });

  // Also test mobile wheel pan FPS
  const mobileWheel = await measureWheelPan(browser, '5_full_fbo', { viewport: { width: 390, height: 844 } });
  await ctx.close();
  return { touchRes, mobileWheel, consoleErrors };
}

const browser = await chromium.launch({
  executablePath: CHROME,
  headless: true,
  args: ['--enable-webgl', '--ignore-gpu-blocklist', '--force-device-scale-factor=2', '--use-angle=metal'],
});

const results = {
  measuredAt: new Date().toISOString(),
  targetUrl: TARGET_URL,
  waterfall: [],
  fingerTracking: {},
  touchTwoFinger: null,
  pixelParity: null,
  crossFamily: [],
};

for (const stage of ['baseline', '1_no_array_spill', '2_perm_fast', '3_upload_cache', '4_rigid_1x', '5_full_fbo']) {
  const r = await measureWheelPan(browser, stage);
  results.waterfall.push(r);
  console.log(`WATERFALL ${stage}:`, JSON.stringify({ ...r.panStats, lastDrawMs: r.impulseStats.lastDrawMs, errs: r.consoleErrors.length }));
}

results.fingerTracking.baseline = await measureFingerTracking(browser, 'baseline');
results.fingerTracking.optimized = await measureFingerTracking(browser, '5_full_fbo');
console.log('FINGER TRACKING:', JSON.stringify(results.fingerTracking));

results.touchTwoFinger = await measureTouchTwoFinger(browser);
console.log('TOUCH 2-FINGER (390x844):', JSON.stringify(results.touchTwoFinger));

results.pixelParity = await measurePixelParity(browser);
console.log('PIXEL PARITY:', JSON.stringify(results.pixelParity));

// Cross-family regression: another wallpaper (442/442[4]) + hyperbolic (237/237[2])
for (const url of [OTHER_WP_URL, HYPERBOLIC_URL]) {
  try {
    const r = await measureWheelPan(browser, '5_full_fbo', { url });
    results.crossFamily.push({ url, ok: r.consoleErrors.length === 0, ...r.panStats, errs: r.consoleErrors });
    console.log('CROSS FAMILY:', url, JSON.stringify({ ...r.panStats, errs: r.consoleErrors.length }));
  } catch (e) {
    results.crossFamily.push({ url, error: String(e) });
    console.log('CROSS FAMILY ERR:', url, e.message);
  }
}

await browser.close();
fs.writeFileSync(outJson, JSON.stringify(results, null, 2));
console.log('Saved results to', outJson);
