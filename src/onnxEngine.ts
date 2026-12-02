/**
 * onnxEngine.ts  —  Local (no-Python) ink extraction using onnxruntime-web + the v4 int8 QDQ model.
 *
 * Ported exactly from:
 *   training/v4/preprocess_v4.py   – build_input(), darkness_map(), prepare_image_v4()
 *   training/v4/model_v4.py        – predict_tiled() feathered sliding-window
 *   engine/inkporter_server.py     – v4 postprocessing (threshold 0.5 + remove_specks)
 *   engine/ink_cleanup.py          – remove_specks() (compact tiny-blob removal)
 *
 * Runtime requirements (desktop only — Node fs is needed for the wasmBinary trick):
 *   - node_modules/onnxruntime-web  (ort.wasm.min.js + ort-wasm-simd-threaded.wasm)
 *   - The model file must be present at MODEL_FILENAME inside the plugin's own dir.
 *     For dev/testing: copy engine/inkporter_model_v4_int8_static_qdq.onnx into the
 *     vault plugin folder manually (or via the build script).
 *     TODO: add a first-run download step analogous to the Python engine's
 *           "Install Python Engine" button, so the .onnx file is fetched from GitHub
 *           Releases on demand rather than shipped inside the plugin bundle.
 *
 * Mobile: NOT supported by this path. Obsidian on iOS/Android does not expose Node's
 *   `fs` or `path` modules, which are needed to read the .wasm binary with the
 *   wasmBinary trick (Chromium in Electron blocks file:// fetch(), so the standard
 *   wasmPaths approach also fails on desktop). The UI gating in main.ts reflects this.
 */

// ─── OffscreenCanvas shim for TypeScript < 4.9 ──────────────────────────────
// OffscreenCanvas is available in Electron's renderer (Chromium 100+) but TS 4.7's
// DOM lib predates it. We declare just enough to satisfy the type checker.
declare class OffscreenCanvas {
    constructor(width: number, height: number);
    width: number; height: number;
    getContext(type: '2d'): CanvasRenderingContext2D | null;
    convertToBlob(opts?: { type?: string; quality?: number }): Promise<Blob>;
}
declare function createImageBitmap(blob: Blob): Promise<ImageBitmap>;
const MEAN = [0.485, 0.456, 0.406];
const STD  = [0.229, 0.224, 0.225];
const D_CENTER       = 0.5;
const D_SCALE        = 0.5;
const TARGET_STROKE  = 3.5;   // px, median pen-stroke width the network sees
const TILE           = 512;
const DARK_K         = 25;    // fixed background window for the network input channel

// scale bounds matching prepare_image_v4() defaults
const MIN_SCALE      = 0.25;
const MAX_SCALE      = 4.0;
const MIN_LONG_SIDE  = 512;
const MAX_LONG_SIDE  = 3072;

// Sensitivity → threshold mapping.
// The Python server uses a fixed 0.5 threshold and doesn't expose per-call sensitivity
// for v4. We map the [0,100] slider to a [0.35, 0.65] threshold window so the control
// is at least directionally correct: low sensitivity = high threshold (keep only bold ink),
// high sensitivity = low threshold (keep faint strokes too).
// At the default of 50 this equals the Python server's 0.5 threshold exactly.
function sensitivityToThreshold(sensitivity: number): number {
    const s = Math.max(0, Math.min(100, sensitivity)) / 100;
    return 0.65 - s * 0.30;   // 0→0.65, 50→0.50, 100→0.35
}

// ─── Model / WASM file names ─────────────────────────────────────────────────
const MODEL_FILENAME = "inkporter_model_v4_int8_static_qdq.onnx";
const ORT_JS         = "ort.wasm.min.js";
const ORT_WASM       = "ort-wasm-simd-threaded.wasm";

// ─── Module-level singletons (lazy-initialised once per Obsidian session) ────
let _session: any = null;          // ort.InferenceSession
let _ort: any     = null;          // the loaded ort module
let _initError: string | null = null;

/**
 * Lazy-initialise the onnxruntime-web WASM backend and load the inference session.
 * Safe to call multiple times — returns the cached session after first success.
 * Throws on first failure and caches the error message so callers get a clear
 * message rather than a confusing "already initialising" state.
 */
async function getSession(pluginDir: string): Promise<{ session: any; ort: any }> {
    if (_session) return { session: _session, ort: _ort };
    if (_initError) throw new Error(_initError);

    const path = require('path') as typeof import('path');
    const fs   = require('fs')   as typeof import('fs');

    // Locate ort-web files. ort.wasm.min.js lives in node_modules inside the plugin's
    // parent repo during dev, or inside the plugin dir for packaged deployments.
    // For this dev setup: node_modules is at the repo root, two dirs above pluginDir
    // (.obsidian/plugins/inkporter → repo root is ../../../../).
    // We try several candidate locations so the code works both in dev and when
    // the files are eventually co-located with the plugin.
    const candidateOrtDirs = [
        // co-located at plugin root (downloader places files here, production deployment):
        pluginDir,
        // co-located in onnxruntime-web/dist subdirectory (dev setup, manual copy):
        path.join(pluginDir, 'onnxruntime-web', 'dist'),
        // repo-root node_modules (current dev setup, two dirs above vault plugin dir):
        path.join(pluginDir, '..', '..', '..', '..', 'node_modules', 'onnxruntime-web', 'dist'),
    ];

    const ortDistDir = candidateOrtDirs.find(d =>
        fs.existsSync(path.join(d, ORT_JS)) && fs.existsSync(path.join(d, ORT_WASM))
    );
    if (!ortDistDir) {
        _initError = `onnxruntime-web dist not found. Looked in:\n${candidateOrtDirs.join('\n')}`;
        throw new Error(_initError);
    }

    const modelPath = path.join(pluginDir, MODEL_FILENAME);
    if (!fs.existsSync(modelPath)) {
        _initError = `Model file not found: ${modelPath}\n` +
            `Copy engine/inkporter_model_v4_int8_static_qdq.onnx into the plugin folder, ` +
            `or wait for the first-run downloader (TODO).`;
        throw new Error(_initError);
    }

    // Clear require cache so wasmBinary / wasmPaths take effect on a fresh module.
    // Guard: Obsidian's patched renderer `require` does not expose `.cache`,
    // so this is best-effort (cache clearing is only needed for re-init after
    // a settings change in the same session; first init never needs it).
    const reqCache = (require as any).cache;
    if (reqCache) {
        Object.keys(reqCache as Record<string, unknown>)
            .filter(k => k.includes('onnxruntime') || k.includes('ort.wasm') || k.includes('ort-wasm'))
            .forEach(k => { delete (reqCache as Record<string, unknown>)[k]; });
    }

    const ort = require(path.join(ortDistDir, ORT_JS));

    // Read .wasm binary via Node fs → bypasses Chromium's fetch() block for file:// URLs.
    const wasmBuf = fs.readFileSync(path.join(ortDistDir, ORT_WASM));
    const wasmAB  = wasmBuf.buffer.slice(wasmBuf.byteOffset, wasmBuf.byteOffset + wasmBuf.byteLength) as ArrayBuffer;

    const distUrl = 'file:///' + ortDistDir.replace(/\\/g, '/') + '/';
    ort.env.wasm.wasmPaths  = distUrl;   // lets the .mjs glue resolve via dynamic import()
    ort.env.wasm.wasmBinary = wasmAB;    // skips fetch() for the .wasm binary itself
    ort.env.wasm.numThreads = 1;         // single-threaded — avoids SharedArrayBuffer/COOP requirement

    // Load model bytes
    const modelBuf = fs.readFileSync(modelPath);
    const modelAB  = modelBuf.buffer.slice(modelBuf.byteOffset, modelBuf.byteOffset + modelBuf.byteLength) as ArrayBuffer;

    const session = await ort.InferenceSession.create(modelAB, {
        executionProviders: ['wasm'],
        graphOptimizationLevel: 'all',
    });

    _session  = session;
    _ort      = ort;
    return { session, ort };
}

// ─── Image decoding via OffscreenCanvas ─────────────────────────────────────

interface RgbImage { data: Uint8ClampedArray; width: number; height: number; }

/**
 * Decode an ArrayBuffer (any browser-supported image format) to raw uint8 RGB pixels
 * using an OffscreenCanvas — the same technique main.ts already uses for the HTTP path.
 */
async function decodeToRgb(buffer: ArrayBuffer): Promise<RgbImage> {
    const blob = new Blob([buffer]);
    const bmp  = await createImageBitmap(blob);
    // Capture dimensions BEFORE close(): bmp.close() detaches the bitmap and
    // resets width/height to 0 (verified in Chromium/Electron) — reading them
    // after close returns 0 and every downstream stage degenerates.
    const W = bmp.width, H = bmp.height;
    const canvas = new OffscreenCanvas(W, H);
    const ctx    = canvas.getContext('2d');
    if (!ctx) { bmp.close(); throw new Error('OffscreenCanvas 2d context unavailable'); }
    ctx.drawImage(bmp, 0, 0);
    const imgData = ctx.getImageData(0, 0, W, H);
    bmp.close();
    const rgba = imgData.data;                // Uint8ClampedArray, RGBA interleaved
    const npx  = W * H;
    const rgb  = new Uint8ClampedArray(npx * 3);
    for (let i = 0; i < npx; i++) {
        rgb[i * 3]     = rgba[i * 4];
        rgb[i * 3 + 1] = rgba[i * 4 + 1];
        rgb[i * 3 + 2] = rgba[i * 4 + 2];
    }
    return { data: rgb, width: W, height: H };
}

// ─── Preprocessing math ──────────────────────────────────────────────────────

/** Bilinear resize of a uint8 RGB image. Canvas does this natively. */
function resizeRgb(src: RgbImage, dw: number, dh: number): RgbImage {
    if (dw === src.width && dh === src.height) return src;
    const canvas = new OffscreenCanvas(dw, dh);
    const ctx    = canvas.getContext('2d')!;
    // Reconstruct ImageData for the source
    const rgba = new Uint8ClampedArray(src.width * src.height * 4);
    for (let i = 0; i < src.width * src.height; i++) {
        rgba[i * 4]     = src.data[i * 3];
        rgba[i * 4 + 1] = src.data[i * 3 + 1];
        rgba[i * 4 + 2] = src.data[i * 3 + 2];
        rgba[i * 4 + 3] = 255;
    }
    const srcCanvas = new OffscreenCanvas(src.width, src.height);
    const srcCtx    = srcCanvas.getContext('2d')!;
    srcCtx.putImageData(new ImageData(rgba, src.width, src.height), 0, 0);
    ctx.drawImage(srcCanvas as any, 0, 0, dw, dh);
    const out  = ctx.getImageData(0, 0, dw, dh);
    const data = out.data;
    const npx  = dw * dh;
    const rgb  = new Uint8ClampedArray(npx * 3);
    for (let i = 0; i < npx; i++) {
        rgb[i * 3]     = data[i * 4];
        rgb[i * 3 + 1] = data[i * 4 + 1];
        rgb[i * 3 + 2] = data[i * 4 + 2];
    }
    return { data: rgb, width: dw, height: dh };
}

/**
 * k×k rectangular max filter (dilate), separable 1-D passes.
 * Port of preprocess_v4.py max_filter() — the pure-numpy path (no cv2).
 * Operates on a Float32Array of shape [H, W].
 */
function maxFilter2D(src: Float32Array, W: number, H: number, k: number): Float32Array {
    if (k <= 1) return src.slice();
    const r   = Math.floor(k / 2);
    const tmp = new Float32Array(W * H);
    // Horizontal pass
    for (let y = 0; y < H; y++) {
        const row = src.subarray(y * W, y * W + W);
        for (let x = 0; x < W; x++) {
            let m = -Infinity;
            const x0 = Math.max(0, x - r);
            const x1 = Math.min(W - 1, x + (k - 1 - r));
            for (let xx = x0; xx <= x1; xx++) m = m < row[xx] ? row[xx] : m;
            tmp[y * W + x] = m;
        }
    }
    // Vertical pass
    const out = new Float32Array(W * H);
    for (let x = 0; x < W; x++) {
        for (let y = 0; y < H; y++) {
            let m = -Infinity;
            const y0 = Math.max(0, y - r);
            const y1 = Math.min(H - 1, y + (k - 1 - r));
            for (let yy = y0; yy <= y1; yy++) m = m < tmp[yy * W + x] ? tmp[yy * W + x] : m;
            out[y * W + x] = m;
        }
    }
    return out;
}

/**
 * Gaussian blur approximated by 3 passes of a separable box filter
 * (the standard "boxes for Gauss" approximation, as used by Pillow's GaussianBlur).
 * Correct sliding-window implementation: window [x-r, x+r] clamped at the edges,
 * count maintained incrementally so the average is always over the exact window.
 */
function gaussianBlurFloat(src: Float32Array, W: number, H: number, sigma: number): Float32Array {
    // box radius for one pass of a 3-pass box approximation of a Gaussian(sigma)
    const r = Math.max(1, Math.round(sigma * 0.8660));
    let cur = src.slice();
    for (let pass = 0; pass < 3; pass++) {
        // Horizontal pass: window [x-r, x+r] clamped to [0, W-1]
        const hOut = new Float32Array(W * H);
        for (let y = 0; y < H; y++) {
            const rowOff = y * W;
            let sum = 0, cnt = 0;
            for (let i = 0; i <= Math.min(r, W - 1); i++) { sum += cur[rowOff + i]; cnt++; }
            hOut[rowOff] = sum / cnt;
            for (let x = 1; x < W; x++) {
                const add = x + r, rem = x - r - 1;
                if (add < W) { sum += cur[rowOff + add]; cnt++; }
                if (rem >= 0) { sum -= cur[rowOff + rem]; cnt--; }
                hOut[rowOff + x] = sum / cnt;
            }
        }
        // Vertical pass: window [y-r, y+r] clamped to [0, H-1]
        const vOut = new Float32Array(W * H);
        for (let x = 0; x < W; x++) {
            let sum = 0, cnt = 0;
            for (let i = 0; i <= Math.min(r, H - 1); i++) { sum += hOut[i * W + x]; cnt++; }
            vOut[x] = sum / cnt;
            for (let y = 1; y < H; y++) {
                const add = y + r, rem = y - r - 1;
                if (add < H) { sum += hOut[add * W + x]; cnt++; }
                if (rem >= 0) { sum -= hOut[rem * W + x]; cnt--; }
                vOut[y * W + x] = sum / cnt;
            }
        }
        cur = vOut;
    }
    return cur;
}

/**
 * darkness_map() ported from preprocess_v4.py with DARK_K=25.
 *
 * gray = per-pixel min of R, G, B channels (uint8 [0,255])
 * bg   = dilate(gray, 25×25) then GaussianBlur(sigma=25)
 * dark = 1 - clip(gray / max(bg, 1))
 * returns dark / max(percentile99.5(dark), 0.25), clipped to [0,1]
 */
function darknessMap(rgb: RgbImage): Float32Array {
    const { data, width: W, height: H } = rgb;
    const npx  = W * H;

    // Min-channel gray
    const gray = new Float32Array(npx);
    for (let i = 0; i < npx; i++) {
        const r = data[i * 3], g = data[i * 3 + 1], b = data[i * 3 + 2];
        gray[i] = r < g ? (r < b ? r : b) : (g < b ? g : b);
    }

    // Max-filter (dilate) with k=DARK_K
    const dilated = maxFilter2D(gray, W, H, DARK_K);

    // Gaussian blur with sigma=DARK_K
    const bg = gaussianBlurFloat(dilated, W, H, DARK_K);

    // dark = 1 - clip(gray / max(bg, 1))
    const dark = new Float32Array(npx);
    for (let i = 0; i < npx; i++) {
        const bgv = bg[i] < 1 ? 1 : bg[i];
        dark[i] = 1.0 - Math.min(1.0, Math.max(0.0, gray[i] / bgv));
    }

    // Normalise by robust 99.5th percentile (≥ 0.25)
    const sorted = dark.slice().sort();
    const p995idx = Math.min(npx - 1, Math.floor(npx * 0.995));
    const inkRef  = Math.max(sorted[p995idx], 0.25);
    for (let i = 0; i < npx; i++) {
        dark[i] = Math.min(1.0, dark[i] / inkRef);
    }
    return dark;
}

/**
 * estimate_stroke_width_from_image() — image-space stroke width estimate, ported from
 * preprocess_v4.py. Used by prepare_image_v4() to decide the rescale factor.
 *
 * Returns the median stroke width in pixels, or null if no ink was found.
 *
 * Port notes:
 *  - The Python path uses a max_filter + gaussian_blur with k = odd(max(9, long/80))
 *    for this darkness estimate (not the fixed DARK_K=25 used for the network input).
 *  - The blob-removal step (remove_blobs) uses min_filter + max_filter, which needs
 *    an erode. We implement erosion as max_filter on the negated image.
 *  - estimate_stroke_width() uses boundary edge counting (Cauchy-Crofton formula).
 */
function estimateStrokeWidthFromImage(rgb: RgbImage): number | null {
    const { data, width: W, height: H } = rgb;
    const npx = W * H;

    // darkness_map with k = odd(max(9, long/80))
    function odd(n: number): number { const v = Math.round(n); return v % 2 === 1 ? v : v + 1; }
    const k = odd(Math.max(9, Math.max(W, H) / 80));

    const gray = new Float32Array(npx);
    for (let i = 0; i < npx; i++) {
        const r = data[i * 3], g = data[i * 3 + 1], b = data[i * 3 + 2];
        gray[i] = r < g ? (r < b ? r : b) : (g < b ? g : b);
    }
    const dilated = maxFilter2D(gray, W, H, k);
    const bg      = gaussianBlurFloat(dilated, W, H, k);
    const dark    = new Float32Array(npx);
    for (let i = 0; i < npx; i++) {
        const bgv = bg[i] < 1 ? 1 : bg[i];
        dark[i] = 1.0 - Math.min(1.0, Math.max(0.0, gray[i] / bgv));
    }
    const sorted2 = dark.slice().sort();
    const p995i   = Math.min(npx - 1, Math.floor(npx * 0.995));
    const ref     = Math.max(sorted2[p995i], 0.25);
    for (let i = 0; i < npx; i++) dark[i] = Math.min(1.0, dark[i] / ref);

    // threshold at 0.35 to get a rough ink mask
    const thr = 0.35;
    const m   = new Uint8Array(npx);
    for (let i = 0; i < npx; i++) m[i] = dark[i] > thr ? 1 : 0;

    // remove_blobs: mask & ~opening(mask, bk), bk = odd(max(7, long/60))
    const bk = odd(Math.max(7, Math.max(W, H) / 60));
    // erode = max_filter on inverted image (1-m), then invert back
    const mf = new Float32Array(npx);
    for (let i = 0; i < npx; i++) mf[i] = 1 - m[i];
    const eroded = maxFilter2D(mf, W, H, bk);
    // back to 0/1 (erode of m)
    const erF = new Float32Array(npx);
    for (let i = 0; i < npx; i++) erF[i] = eroded[i] > 0.5 ? 0 : 1;
    // dilate the eroded mask
    const opened = maxFilter2D(erF, W, H, bk);
    // small additional dilation for the border
    const border = maxFilter2D(opened, W, H, 3);
    // remove_blobs = mask & ~(dilate(opened, 3) > 0)
    const cleaned = new Uint8Array(npx);
    for (let i = 0; i < npx; i++) cleaned[i] = m[i] & (border[i] > 0.5 ? 0 : 1);

    // estimate_stroke_width on the cleaned mask (Cauchy-Crofton boundary edge counting)
    const kPI = Math.PI / 8;
    let totalArea = 0, totalEdges = 0;
    for (let y = 0; y < H; y++) {
        for (let x = 0; x < W; x++) {
            const idx = y * W + x;
            if (!cleaned[idx]) continue;
            const area = dark[idx] > 0.5 ? 1 : (dark[idx] > 0.05 ? dark[idx] : 0);
            totalArea += area;
            // Count non-ink 4-neighbours
            if (y === 0     || !cleaned[(y - 1) * W + x]) totalEdges++;
            if (y === H - 1 || !cleaned[(y + 1) * W + x]) totalEdges++;
            if (x === 0     || !cleaned[y * W + x - 1])   totalEdges++;
            if (x === W - 1 || !cleaned[y * W + x + 1])   totalEdges++;
        }
    }
    if (!Number.isFinite(totalArea) || totalArea < 12 || totalEdges <= 0) return null;
    const sw = totalArea / (totalEdges * kPI);
    return Number.isFinite(sw) ? sw : null;
}

/**
 * prepare_image_v4() ported from preprocess_v4.py.
 * Uniformly rescales the image so the median stroke is ~TARGET_STROKE px.
 * Returns { resized, scale }.
 */
function prepareImageV4(rgb: RgbImage): { resized: RgbImage; scale: number } {
    const { width: W, height: H } = rgb;
    const sw = estimateStrokeWidthFromImage(rgb);
    let s = sw === null ? 1.0 : Math.min(MAX_SCALE, Math.max(MIN_SCALE, TARGET_STROKE / Math.max(sw, 0.5)));

    const longSide = Math.max(H, W) * s;
    if (longSide > MAX_LONG_SIDE)      s *= MAX_LONG_SIDE / longSide;
    else if (longSide < MIN_LONG_SIDE) s *= MIN_LONG_SIDE / longSide;

    if (Math.abs(s - 1.0) <= 0.02) return { resized: rgb, scale: 1.0 };
    const nw = Math.max(1, Math.round(W * s));
    const nh = Math.max(1, Math.round(H * s));
    return { resized: resizeRgb(rgb, nw, nh), scale: s };
}

/**
 * build_input() ported from preprocess_v4.py.
 * Returns a Float32Array of shape [4, H, W] in channel-first (CHW) order:
 *   ch0 = (R/255 - 0.485) / 0.229
 *   ch1 = (G/255 - 0.456) / 0.224
 *   ch2 = (B/255 - 0.406) / 0.225
 *   ch3 = (darkness - 0.5) / 0.5    (paper→-1, ink→+1)
 */
function buildInput(rgb: RgbImage): Float32Array {
    const { data, width: W, height: H } = rgb;
    const npx  = W * H;
    const dark = darknessMap(rgb);
    const x    = new Float32Array(4 * npx);

    for (let i = 0; i < npx; i++) {
        x[0 * npx + i] = (data[i * 3]     / 255.0 - MEAN[0]) / STD[0];
        x[1 * npx + i] = (data[i * 3 + 1] / 255.0 - MEAN[1]) / STD[1];
        x[2 * npx + i] = (data[i * 3 + 2] / 255.0 - MEAN[2]) / STD[2];
        x[3 * npx + i] = (dark[i] - D_CENTER) / D_SCALE;
    }
    return x;
}

// ─── Tiled inference ──────────────────────────────────────────────────────────

/**
 * Extract a [4, tileH, tileW] tile from a [4, H, W] Float32Array.
 * Uses edge-clamped padding if the tile extends beyond the image — same as
 * model_v4.py's np.pad(..., mode="edge").
 */
function extractTile(x: Float32Array, W: number, H: number, y0: number, x0: number): Float32Array {
    const tile = new Float32Array(4 * TILE * TILE);
    const npx  = W * H;
    for (let c = 0; c < 4; c++) {
        const srcOff = c * npx;
        const dstOff = c * TILE * TILE;
        for (let ty = 0; ty < TILE; ty++) {
            const sy = Math.min(H - 1, Math.max(0, y0 + ty));
            for (let tx = 0; tx < TILE; tx++) {
                const sx = Math.min(W - 1, Math.max(0, x0 + tx));
                tile[dstOff + ty * TILE + tx] = x[srcOff + sy * W + sx];
            }
        }
    }
    return tile;
}

/**
 * predict_tiled() ported from model_v4.py.
 *
 * Feathered (Hann-ramp) sliding-window over x [4, H, W].
 * Returns probs [3, H, W] Float32Array — probabilities after sigmoid (the ONNX model
 * already applies sigmoid internally, see export_onnx.py ExportWrapper).
 *
 * Tile coordinates follow the same formula as the Python version:
 *   ys = { min(i*stride, H-TILE) for i in range(ceil((H-TILE)/stride)+1) }
 * which always includes exactly one tile for images ≤ TILE px.
 */
async function predictTiled(
    x: Float32Array, W: number, H: number,
    session: any, ort: any,
    onProgress?: (done: number, total: number) => void
): Promise<Float32Array> {
    const OVERLAP = 128;
    const stride  = TILE - OVERLAP;

    // Build the feathering ramp: each half of the tile ramps from 0→1, peak at centre.
    // ramp[i] = min(i+1, TILE-i) / OVERLAP  clipped to 1.0
    // window = outer product ramp ⊗ ramp  (shape [TILE, TILE])
    const ramp1d = new Float32Array(TILE);
    for (let i = 0; i < TILE; i++) {
        ramp1d[i] = Math.min((i + 1), (TILE - i)) / OVERLAP;
        if (ramp1d[i] > 1) ramp1d[i] = 1;
    }
    const win = new Float32Array(TILE * TILE);
    for (let ty = 0; ty < TILE; ty++)
        for (let tx = 0; tx < TILE; tx++)
            win[ty * TILE + tx] = ramp1d[ty] * ramp1d[tx];

    // Accumulation buffers
    const nHeads = 3;
    const acc    = new Float32Array(nHeads * H * W);
    const wsum   = new Float32Array(H * W);

    // Tile coordinates (deduplicated, clamped to image bounds, same as Python)
    function tileCoords(size: number, dim: number): number[] {
        if (dim <= TILE) return [0];
        const coords = new Set<number>();
        for (let i = 0; ; i++) {
            const c = Math.min(i * stride, dim - TILE);
            coords.add(c);
            if (c === dim - TILE) break;
        }
        return Array.from(coords).sort((a, b) => a - b);
    }
    const ys = tileCoords(TILE, H);
    const xs = tileCoords(TILE, W);
    const coords: [number, number][] = [];
    for (const y of ys) for (const xx of xs) coords.push([y, xx]);

    let done = 0;
    for (const [ty, tx] of coords) {
        const tileInput = extractTile(x, W, H, ty, tx);
        const tensor    = new ort.Tensor('float32', tileInput, [1, 4, TILE, TILE]);
        const result    = await session.run({ input: tensor });
        const outData   = result['probs'].data as Float32Array;    // [1, 3, TILE, TILE]

        // Accumulate with feathering window
        for (let head = 0; head < nHeads; head++) {
            const srcOff = head * TILE * TILE;
            const dstOff = head * H * W;
            for (let iy = 0; iy < TILE; iy++) {
                const sy = ty + iy;
                if (sy >= H) break;
                for (let ix = 0; ix < TILE; ix++) {
                    const sx = tx + ix;
                    if (sx >= W) break;
                    const w = win[iy * TILE + ix];
                    acc[dstOff + sy * W + sx]  += outData[srcOff + iy * TILE + ix] * w;
                    if (head === 0) wsum[sy * W + sx] += w;
                }
            }
        }
        done++;
        onProgress?.(done, coords.length);
    }

    // Normalise by accumulated window weights
    const probs = new Float32Array(nHeads * H * W);
    for (let head = 0; head < nHeads; head++) {
        const srcOff = head * H * W;
        for (let i = 0; i < H * W; i++) {
            probs[srcOff + i] = acc[srcOff + i] / Math.max(wsum[i], 1e-6);
        }
    }
    return probs;
}

// ─── Postprocessing ───────────────────────────────────────────────────────────

/**
 * remove_specks() ported from engine/ink_cleanup.py.
 *
 * Drops small, compact, isolated blobs (sensor noise, paper fibres) from a binary
 * mask. A blob is killed if:
 *   area < speckArea  AND  max(w, h) ≤ 1.8 × max(min(w, h), 1)
 * The second condition preserves thin/elongated strokes (like the stem of an 'I').
 *
 * This is a pure JS connected-components implementation (union-find) since we don't
 * have cv2 here. It handles the common case of small isolated dots efficiently.
 */
function removeSpecks(mask: Uint8Array, W: number, H: number, speckArea: number): Uint8Array {
    // --- union-find ---
    const label   = new Int32Array(W * H).fill(-1);
    const parent  = new Int32Array(W * H);
    const rank    = new Int32Array(W * H);
    let   nextLabel = 0;
    for (let i = 0; i < W * H; i++) parent[i] = i;

    function find(a: number): number {
        while (parent[a] !== a) { parent[a] = parent[parent[a]]; a = parent[a]; }
        return a;
    }
    function union(a: number, b: number): void {
        a = find(a); b = find(b);
        if (a === b) return;
        if (rank[a] < rank[b]) { const t = a; a = b; b = t; }
        parent[b] = a;
        if (rank[a] === rank[b]) rank[a]++;
    }

    // Label mask pixels with connected components (4-connectivity)
    const labelId = new Int32Array(W * H).fill(-1);
    for (let y = 0; y < H; y++) {
        for (let x = 0; x < W; x++) {
            const i = y * W + x;
            if (!mask[i]) continue;
            const up   = y > 0     ? labelId[(y - 1) * W + x] : -1;
            const left = x > 0     ? labelId[y * W + x - 1]   : -1;
            if (up === -1 && left === -1) {
                labelId[i] = nextLabel++;
                // parent already initialised to i, but we use labelId directly
            } else if (up !== -1 && left === -1) {
                labelId[i] = up;
            } else if (up === -1 && left !== -1) {
                labelId[i] = left;
            } else {
                union(up, left);
                labelId[i] = find(up);
            }
        }
    }

    // Remap labelIds through union-find and collect stats
    // We need per-component: area, minX, maxX, minY, maxY
    const area = new Int32Array(nextLabel);
    const minX = new Int32Array(nextLabel).fill(W);
    const maxX = new Int32Array(nextLabel).fill(0);
    const minY = new Int32Array(nextLabel).fill(H);
    const maxY = new Int32Array(nextLabel).fill(0);

    for (let y = 0; y < H; y++) {
        for (let x = 0; x < W; x++) {
            const i = y * W + x;
            if (!mask[i]) continue;
            const lraw = labelId[i];
            const l    = find(lraw);
            labelId[i] = l;
            area[l]++;
            if (x < minX[l]) minX[l] = x;
            if (x > maxX[l]) maxX[l] = x;
            if (y < minY[l]) minY[l] = y;
            if (y > maxY[l]) maxY[l] = y;
        }
    }

    // Build kill set
    const kill = new Uint8Array(nextLabel);
    for (let l = 0; l < nextLabel; l++) {
        if (area[l] === 0) continue;
        const a  = area[l];
        const bw = maxX[l] - minX[l] + 1;   // bounding-box width
        const bh = maxY[l] - minY[l] + 1;   // bounding-box height
        const maxDim = bw > bh ? bw : bh;
        const minDim = Math.max(bw < bh ? bw : bh, 1);
        // Kill if small AND compact (not elongated)
        if (a < speckArea && maxDim <= 1.8 * minDim) kill[l] = 1;
    }

    // Apply
    const out = new Uint8Array(W * H);
    for (let i = 0; i < W * H; i++) {
        if (mask[i] && !kill[labelId[i]]) out[i] = 1;
    }
    return out;
}

// ─── Alpha-channel Gaussian blur ─────────────────────────────────────────────

/**
 * Small separable Gaussian blur applied to a Float32Array alpha channel [H*W].
 * sigma=0.75px: softens binary-mask staircase edges without blurring stroke content.
 * Uses a 3-pixel kernel [-1,0,1] with weights computed from the Gaussian.
 */
function gaussianBlurAlpha1px(src: Float32Array, W: number, H: number): Float32Array {
    // sigma=0.75 -> 3-tap kernel [w0, w1, w0] where w1=center, w0=side
    const sigma = 0.75;
    const w1 = Math.exp(0);                      // = 1
    const w0 = Math.exp(-1 / (2 * sigma * sigma)); // ≈ 0.411
    const wSum = w1 + 2 * w0;
    const c1 = w1 / wSum, c0 = w0 / wSum;

    const tmp = new Float32Array(W * H);
    // Horizontal
    for (let y = 0; y < H; y++) {
        const row = y * W;
        tmp[row] = c1 * src[row] + c0 * (src[row] + src[row + 1]);
        for (let x = 1; x < W - 1; x++) {
            tmp[row + x] = c0 * src[row + x - 1] + c1 * src[row + x] + c0 * src[row + x + 1];
        }
        const last = row + W - 1;
        tmp[last] = c0 * src[last - 1] + (c1 + c0) * src[last];
    }
    const out = new Float32Array(W * H);
    // Vertical
    for (let x = 0; x < W; x++) {
        out[x] = c1 * tmp[x] + c0 * (tmp[x] + tmp[W + x]);
        for (let y = 1; y < H - 1; y++) {
            out[y * W + x] = c0 * tmp[(y - 1) * W + x] + c1 * tmp[y * W + x] + c0 * tmp[(y + 1) * W + x];
        }
        const ly = H - 1;
        out[ly * W + x] = c0 * tmp[(ly - 1) * W + x] + (c1 + c0) * tmp[ly * W + x];
    }
    return out;
}

// ─── PNG encoding via OffscreenCanvas ────────────────────────────────────────

/**
 * Encode a soft-alpha ink mask as a PNG.
 * - alpha: Uint8Array of per-pixel alpha values [0,255], shape [H*W]
 * - RGB is 0 (black) for all ink pixels
 * - Fully transparent (alpha=0) pixels have RGB=0 too (premultiplied-safe)
 *
 * Changed from binary mask: now accepts a continuous [0,255] alpha so the
 * edge-smoothing soft alpha values are preserved exactly in the output PNG.
 */
async function encodeMaskAsPng(alpha: Uint8Array, W: number, H: number): Promise<ArrayBuffer> {
    const rgba = new Uint8ClampedArray(W * H * 4);
    for (let i = 0; i < W * H; i++) {
        // R=G=B=0 (black ink), A=alpha value
        rgba[i * 4 + 3] = alpha[i];
    }
    const canvas = new OffscreenCanvas(W, H);
    const ctx    = canvas.getContext('2d')!;
    ctx.putImageData(new ImageData(rgba, W, H), 0, 0);
    const blob = await canvas.convertToBlob({ type: 'image/png' });
    return blob.arrayBuffer();
}

// ─── Public API ──────────────────────────────────────────────────────────────

/**
 * Run the full v4 extraction pipeline locally (no Python server).
 *
 * @param imageBuffer   Raw image bytes (any format OffscreenCanvas can decode).
 * @param pluginDir     Absolute path to the plugin's own directory, obtained via
 *                      path.join(vault.adapter.getBasePath(), manifest.dir).
 * @param sensitivity   0–100 slider value from InkporterSettings.
 * @param onProgress    Optional callback for progress updates (tile count).
 * @returns             PNG ArrayBuffer matching the Python server's output convention.
 */
export async function runLocalExtraction(
    imageBuffer: ArrayBuffer,
    pluginDir:   string,
    sensitivity: number,
    onProgress?: (msg: string) => void
): Promise<ArrayBuffer> {

    // 1. Init WASM + session (cached after first call)
    onProgress?.('Loading ONNX engine…');
    const { session, ort } = await getSession(pluginDir);

    // 2. Decode image to uint8 RGB
    onProgress?.('Decoding image…');
    const rawRgb = await decodeToRgb(imageBuffer);

    // 3. Scale-normalise (prepare_image_v4)
    onProgress?.('Normalising scale…');
    const { resized, scale } = prepareImageV4(rawRgb);
    const { width: W, height: H } = resized;

    // 4. Build 4-channel float32 input
    onProgress?.('Building model input…');
    const x = buildInput(resized);

    // 5. Tiled inference
    onProgress?.('Running inference (tile 0/?)…');
    let totalTiles = 0;
    const probs = await predictTiled(x, W, H, session, ort, (done, total) => {
        totalTiles = total;
        onProgress?.(`Running inference (tile ${done}/${total})…`);
    });

    // 6. Postprocessing — mirrors inkporter_server.py v4 path exactly
    onProgress?.('Postprocessing…');
    const threshold = sensitivityToThreshold(sensitivity);

    // ink head is channel 0 of probs [3, H, W]
    const inkProbs = probs.subarray(0, H * W);

    // --- Soft-alpha edge smoothing ---
    // The binary mask (prob > threshold) produces jagged staircase edges on
    // diagonal/curved strokes because camera ink has naturally smooth, anti-aliased
    // edges that a hard cutoff destroys.
    //
    // Fix: smoothstep ramp in a ±BAND window around the threshold, then a small
    // Gaussian blur on the alpha channel to soften any remaining staircase.
    // The ink/no-ink DECISION still uses the binary mask + speck removal.
    const BAND = 0.15;
    const lo   = threshold - BAND;
    const hi   = threshold + BAND;

    // Build soft alpha float [0,1] via smoothstep
    const softAlphaF = new Float32Array(H * W);
    for (let i = 0; i < H * W; i++) {
        const p = inkProbs[i];
        const t = Math.max(0, Math.min(1, (p - lo) / (hi - lo)));
        softAlphaF[i] = t * t * (3 - 2 * t);  // smoothstep
    }

    // Binary mask for speck removal (unchanged ink/no-ink decision)
    const binary = new Uint8Array(H * W);
    for (let i = 0; i < H * W; i++) binary[i] = inkProbs[i] > threshold ? 1 : 0;

    // remove_specks: drop isolated blobs smaller than ~4-px radius
    const longSide  = Math.max(H, W);
    const speckArea = Math.max(3, Math.round((longSide / 400) ** 2 * 4.0));
    const inkMask   = removeSpecks(binary, W, H, speckArea);

    // Apply soft alpha only where ink mask says "ink"; zero elsewhere
    for (let i = 0; i < H * W; i++) {
        if (!inkMask[i]) softAlphaF[i] = 0;
    }

    // Gaussian blur on alpha channel only (sigma=0.75px): softens binary staircase
    const blurredAlpha = gaussianBlurAlpha1px(softAlphaF, W, H);

    // Convert to uint8 [0,255]
    const alphaU8 = new Uint8Array(H * W);
    for (let i = 0; i < H * W; i++) {
        alphaU8[i] = Math.min(255, Math.round(blurredAlpha[i] * 255));
    }

    // 7. Resize alpha back to original resolution (before scale-normalisation)
    let finalAlpha = alphaU8;
    let outW = W, outH = H;

    if (scale !== 1.0) {
        outW = rawRgb.width;
        outH = rawRgb.height;
        // Resize soft-alpha via bilinear canvas (preserves smooth gradients better
        // than nearest-neighbour used for the old binary mask)
        const alphaCanvas = new OffscreenCanvas(W, H);
        const alphaCtx    = alphaCanvas.getContext('2d')!;
        // Encode alpha as grayscale in the R channel (canvas will bilinearly resize it)
        const alphaRgba = new Uint8ClampedArray(W * H * 4);
        for (let i = 0; i < W * H; i++) {
            alphaRgba[i * 4]     = alphaU8[i];   // R = alpha value
            alphaRgba[i * 4 + 1] = alphaU8[i];
            alphaRgba[i * 4 + 2] = alphaU8[i];
            alphaRgba[i * 4 + 3] = 255;
        }
        alphaCtx.putImageData(new ImageData(alphaRgba, W, H), 0, 0);

        const outCanvas = new OffscreenCanvas(outW, outH);
        const outCtx    = outCanvas.getContext('2d')!;
        outCtx.drawImage(alphaCanvas as any, 0, 0, outW, outH);
        const outData = outCtx.getImageData(0, 0, outW, outH).data;
        finalAlpha = new Uint8Array(outW * outH);
        for (let i = 0; i < outW * outH; i++) finalAlpha[i] = outData[i * 4];
    }

    // 8. Encode output as PNG with soft-alpha edges
    onProgress?.('Encoding PNG…');
    const pngBuffer = await encodeMaskAsPng(finalAlpha, outW, outH);
    onProgress?.(`Done (${totalTiles} tiles, scale=${scale.toFixed(2)})`);
    return pngBuffer;
}

/** Reset cached session (call if the model file changes or for testing). */
export function resetLocalEngine(): void {
    _session    = null;
    _ort        = null;
    _initError  = null;
}
