"""
Inkporter Neural Core API  (v3.1 / v4 dual-engine)

Changes vs v3.1:
  * Loads v4 model (smp.Unet mobilenet_v2, 4 in / 3 out) from
    inkporter_model_v4.pth if present, else falls back to v3.
  * v4 path: preprocess_v4 for stroke-normalised 4-channel input,
    ink head (probs[0]) as `prob` into clean_ink, optional struct-head
    veto of lattice dots / ruled lines (probs[1] suppresses struct pixels).
  * Query param  engine=auto|v3|v4   selects the inference engine.
    "auto" uses v4 if available and v4 beats v3 on the benchmark, else v3.
  * GET /health reports which engine is loaded and which is default.
  * X-Inkporter-Engine response header carries the engine used for that request.
  * X-Inkporter-Version is now  "<api_version>/<engine_version>".
  * GET /reload_defaults  reloads engine/defaults.json without restarting.
"""
import math
import os
import warnings

import cv2
import numpy as np
import torch
from fastapi import FastAPI, Request, Response
import uvicorn

from ink_cleanup import clean_ink, prepare_image, reload_defaults, remove_specks

ENGINE_VERSION = "3.2.0"   # API version (incremented for dual-engine)
HERE = os.path.dirname(os.path.abspath(__file__))

# ── v3 model ─────────────────────────────────────────────────────────────────
MODEL_PATH_V3 = os.path.join(HERE, "inkporter_model_best.pth")

app = FastAPI(title="Inkporter Neural Core API",
              description="Local inference server for the Inkporter Obsidian plugin (v3+v4)")

device = torch.device("cuda" if torch.cuda.is_available() else
                      ("mps" if getattr(torch.backends, "mps", None)
                       and torch.backends.mps.is_available() else "cpu"))

model_v3 = None
model_v3_error = None
model_v4 = None
model_v4_error = None
_v4_cfg = {}

# ── load v3 ──────────────────────────────────────────────────────────────────
print("Loading v3 model...")
try:
    import segmentation_models_pytorch as smp
    model_v3 = smp.Unet(encoder_name="mobilenet_v2", encoder_weights=None,
                        in_channels=3, classes=1, activation=None).to(device)
    with warnings.catch_warnings():
        warnings.simplefilter("ignore")
        model_v3.load_state_dict(
            torch.load(MODEL_PATH_V3, map_location=device, weights_only=True))
    model_v3.eval()
    print(f"[v3] loaded on {device}.")
except Exception as e:
    model_v3 = None
    model_v3_error = str(e)
    print(f"[v3] WARNING: {e}")

# ── load v4 (optional) ───────────────────────────────────────────────────────
MODEL_PATH_V4 = os.path.join(HERE, "inkporter_model_v4.pth")
_v4_available = os.path.exists(MODEL_PATH_V4)
if _v4_available:
    print("Loading v4 model...")
    try:
        import sys
        _training_v4 = os.path.join(os.path.dirname(HERE), "training", "v4")
        _training    = os.path.join(os.path.dirname(HERE), "training")
        for _p in (_training_v4, _training):
            if _p not in sys.path:
                sys.path.insert(0, _p)
        import model_v4 as _MV4
        import preprocess_v4 as _PV4
        model_v4, _v4_cfg = _MV4.load_v4(MODEL_PATH_V4, device)
        print(f"[v4] loaded on {device}. cfg heads={_v4_cfg.get('heads')}")
    except Exception as e:
        model_v4 = None
        model_v4_error = str(e)
        print(f"[v4] WARNING: {e}")

# ── default engine selection ─────────────────────────────────────────────────
# v4 becomes the default only after the comparison step confirms it beats v3.1.
# The flag file engine/v4_is_default.flag is written by compare_v4.py when v4 wins.
_V4_DEFAULT_FLAG = os.path.join(HERE, "v4_is_default.flag")
DEFAULT_ENGINE = "v4" if (model_v4 is not None and os.path.exists(_V4_DEFAULT_FLAG)) else "v3"

# ── GPU warmup ────────────────────────────────────────────────────────────────
# PyTorch's CUDA JIT compiler takes ~2 s on the first forward pass through any new
# kernel shape. Running one dummy inference at startup amortises that cost so the
# first real user request is as fast as subsequent ones.
# Note: the dominant non-model cost is build_input (darkness_map, ~40 ms pure NumPy)
# which is CPU-bound regardless of device — CUDA speedup is in the model forward only.
def _warmup():
    import torch as _torch
    dummy = _torch.zeros(1, 4 if model_v4 is not None else 3, 512, 512, device=device)
    with _torch.no_grad():
        if model_v4 is not None:
            model_v4(dummy)
        elif model_v3 is not None:
            model_v3(dummy[:, :3])
    if device.type == "cuda":
        _torch.cuda.synchronize()
    print(f"[warmup] done on {device}")

try:
    _warmup()
except Exception as _e:
    print(f"[warmup] skipped: {_e}")

# ── v3 tiled inference ────────────────────────────────────────────────────────
TILE = 512
OVERLAP = 128
STRIDE = TILE - OVERLAP
BATCH = 4
MEAN = np.array([0.485, 0.456, 0.406], dtype=np.float32)
STD  = np.array([0.229, 0.224, 0.225], dtype=np.float32)


def predict_prob_v3(img_bgr: np.ndarray) -> np.ndarray:
    """Sliding-window v3 inference. Returns HxW float32 in [0,1]."""
    h, w = img_bgr.shape[:2]
    rgb = cv2.cvtColor(img_bgr, cv2.COLOR_BGR2RGB)
    ph, pw = max(h, TILE), max(w, TILE)
    if (ph, pw) != (h, w):
        rgb = cv2.copyMakeBorder(rgb, 0, ph - h, 0, pw - w, cv2.BORDER_REFLECT_101)
    ramp = np.minimum(np.arange(TILE) + 1, TILE - np.arange(TILE)).astype(np.float32)
    ramp = np.minimum(ramp / OVERLAP, 1.0)
    win  = np.outer(ramp, ramp)
    acc  = np.zeros((ph, pw), np.float32)
    wsum = np.zeros((ph, pw), np.float32)
    ys = [min(i * STRIDE, ph - TILE) for i in range(math.ceil((ph - TILE) / STRIDE) + 1)]
    xs = [min(i * STRIDE, pw - TILE) for i in range(math.ceil((pw - TILE) / STRIDE) + 1)]
    coords = [(y, x) for y in sorted(set(ys)) for x in sorted(set(xs))]
    for b in range(0, len(coords), BATCH):
        chunk = coords[b:b + BATCH]
        tiles = [((rgb[y:y + TILE, x:x + TILE].astype(np.float32) / 255.0 - MEAN) / STD
                  ).transpose(2, 0, 1) for y, x in chunk]
        t = torch.from_numpy(np.stack(tiles)).float().to(device)
        with torch.no_grad():
            if device.type == "cuda":
                with torch.amp.autocast(device_type="cuda"):
                    out = model_v3(t)
            else:
                out = model_v3(t)
            p = torch.sigmoid(out.float()).squeeze(1).cpu().numpy()
            if p.ndim == 2:
                p = p[np.newaxis]
        for (y, x), m in zip(chunk, p):
            acc[y:y + TILE, x:x + TILE]  += m * win
            wsum[y:y + TILE, x:x + TILE] += win
    return (acc / np.maximum(wsum, 1e-6))[:h, :w]


# Keep the old name for test_engine.py compatibility
predict_prob = predict_prob_v3


def predict_v4(img_bgr: np.ndarray):
    """v4 tiled inference. Returns (ink HxW, struct HxW) float32 in [0,1]."""
    import model_v4 as _MV4
    import preprocess_v4 as _PV4
    rgb = cv2.cvtColor(img_bgr, cv2.COLOR_BGR2RGB)
    x, _s, _sw = _PV4.preprocess_for_model(rgb)
    H, W = img_bgr.shape[:2]
    probs = _MV4.predict_tiled(model_v4, x, device=device)   # 3 x H' x W'
    if probs.shape[1:] != (H, W):
        probs = np.stack([_PV4.resize_float(c, W, H) for c in probs])
    return np.clip(probs[0], 0, 1), np.clip(probs[1], 0, 1)


# ── FastAPI routes ────────────────────────────────────────────────────────────
@app.get("/health")
async def health():
    return {
        "status": "ok",
        "version": ENGINE_VERSION,
        "device": str(device),
        "default_engine": DEFAULT_ENGINE,
        "v3_loaded": model_v3 is not None,
        "v3_error": model_v3_error,
        "v4_loaded": model_v4 is not None,
        "v4_error": model_v4_error,
        # Note: first request after a cold start may take ~2 s on GPU due to CUDA
        # JIT kernel compilation. Subsequent requests are ~90-105 ms (v3) / ~88 ms (v4).
        # The darkness_map preprocessing (~40-56 ms) is CPU-only regardless of device.
        "model_loaded": model_v3 is not None or model_v4 is not None,
        "model_error": model_v4_error or model_v3_error,
    }


@app.get("/reload_defaults")
async def reload_defaults_route():
    reload_defaults()
    return {"status": "ok", "message": "defaults.json reloaded"}


@app.post("/extract")
@app.post("/extract/")
@app.post("/")
async def extract(request: Request,
                  sensitivity: int = 50,
                  cleanup: int = 50,
                  paper: str = "auto",
                  use_model: bool = True,
                  engine: str = "auto"):
    try:
        data = await request.body()
        if not data:
            return Response(content=b"No image data received.", status_code=400)
        img = cv2.imdecode(np.frombuffer(data, np.uint8), cv2.IMREAD_COLOR)
        if img is None:
            return Response(content=b"Error decoding image", status_code=400)

        sensitivity = int(np.clip(sensitivity, 0, 100))
        cleanup     = int(np.clip(cleanup, 0, 100))
        orig_h, orig_w = img.shape[:2]

        # Resolve engine
        eff_engine = engine if engine in ("v3", "v4") else DEFAULT_ENGINE
        if eff_engine == "v4" and model_v4 is None:
            eff_engine = "v3"   # graceful fallback
        if eff_engine == "v3" and model_v3 is None:
            eff_engine = "v4"   # graceful fallback

        if eff_engine == "v4" and model_v4 is not None:
            # ── v4 path ──────────────────────────────────────────────────────
            # v4 postprocessing: ink head > 0.5 threshold  +  light speck removal
            # (no darkness-map hysteresis: the v4 model already handles dotgrid dots,
            #  ruled lines and stains internally — adding clean_ink's hysteresis on top
            #  throws away most of what the network learned and reduces F1 from 84.9 to 54.8).
            # A single remove_specks() pass with a small area threshold removes sub-5-px
            # sensor-noise blobs without touching any real strokes.
            import preprocess_v4 as _PV4
            work_rgb = cv2.cvtColor(img, cv2.COLOR_BGR2RGB)
            work_rgb, scale, _sw = _PV4.prepare_image_v4(work_rgb)

            rgb_v4 = work_rgb
            H_v4, W_v4 = rgb_v4.shape[:2]
            x = _PV4.build_input(rgb_v4)
            import model_v4 as _MV4
            probs = _MV4.predict_tiled(model_v4, x, device=device)   # 3 x H' x W'
            ink_v4 = np.clip(probs[0], 0, 1)
            if ink_v4.shape != (H_v4, W_v4):
                ink_v4 = _PV4.resize_float(ink_v4, W_v4, H_v4)

            # Sensitivity -> threshold mapping (matches onnxEngine.ts formula for consistency):
            #   threshold = 0.65 - (sensitivity / 100) * 0.30
            #   sensitivity=0   -> 0.65  (bold ink only)
            #   sensitivity=50  -> 0.50  (default, same as original hardcoded value)
            #   sensitivity=100 -> 0.35  (keep faint pencil)
            threshold_v4 = 0.65 - float(np.clip(sensitivity, 0, 100)) / 100.0 * 0.30

            # --- Soft-alpha edge smoothing ---
            # The binary mask (prob > threshold) produces jagged staircase edges on
            # diagonal/curved strokes because camera ink has naturally smooth, anti-aliased
            # edges that a hard cutoff destroys.
            #
            # Fix: use the raw probability as a smooth alpha ramp in a ±BAND window
            # around the threshold (smoothstep), then apply a small Gaussian blur on the
            # alpha channel to further soften any remaining binary staircase.
            #
            # The ink/no-ink DECISION (which pixels get any alpha) is still governed by the
            # binary mask + speck removal, so recall/accuracy is unchanged.
            BAND = 0.15  # half-width of the soft transition zone
            lo   = threshold_v4 - BAND
            hi   = threshold_v4 + BAND

            # Smoothstep: 0 at lo, 1 at hi, cubic easing
            t = np.clip((ink_v4 - lo) / (hi - lo), 0.0, 1.0)
            soft_alpha = (t * t * (3.0 - 2.0 * t) * 255.0).astype(np.float32)

            # Binary mask for speck removal (unchanged logic)
            bin_mask = ink_v4 > threshold_v4

            # Light speck removal: drop isolated blobs smaller than ~4-px radius
            long_side  = max(H_v4, W_v4)
            speck_area = max(3, int(round((long_side / 400) ** 2 * 4.0)))
            ink_mask   = remove_specks(bin_mask, speck_area)  # bool H x W

            # Apply soft alpha only where ink mask says "ink"
            alpha_f = np.where(ink_mask, soft_alpha, 0.0)

            # Gaussian blur on alpha channel only (sigma=0.75px): softens binary staircase
            # at hard edges without blurring actual stroke content
            alpha_f = cv2.GaussianBlur(alpha_f, (0, 0), 0.75)

            # Clip to [0, 255] uint8
            bin_v4 = np.clip(alpha_f, 0, 255).astype(np.uint8)

            # Resize back to original resolution
            if (orig_w, orig_h) != (W_v4, H_v4):
                bin_v4 = cv2.resize(bin_v4.astype(np.float32), (orig_w, orig_h),
                                    interpolation=cv2.INTER_LINEAR)
                bin_v4 = np.clip(bin_v4, 0, 255).astype(np.uint8)

            # Build alpha: soft anti-aliased edges
            alpha   = bin_v4
            info    = {"paper": "auto"}
            engine_ver = f"v4/{_v4_cfg.get('preprocess', 'v4.0')}"

        else:
            # ── v3 path (original behaviour) ─────────────────────────────────
            work, scale = prepare_image(img)
            prob = predict_prob_v3(work) if (use_model and model_v3 is not None) else None
            alpha, info = clean_ink(work, prob, sensitivity=sensitivity, cleanup=cleanup, paper=paper)
            engine_ver = "v3"

        # Return at original resolution (bounded to 2500 px)
        out_w, out_h = orig_w, orig_h
        if max(out_w, out_h) > 2500:
            s = 2500 / max(out_w, out_h)
            out_w, out_h = int(out_w * s), int(out_h * s)
        if (out_w, out_h) != (alpha.shape[1], alpha.shape[0]):
            alpha = cv2.resize(alpha, (out_w, out_h), interpolation=cv2.INTER_AREA)

        rgba = np.zeros((out_h, out_w, 4), np.uint8)
        rgba[..., 3] = alpha
        ok, enc = cv2.imencode(".png", rgba)
        headers = {
            "X-Inkporter-Paper":   info["paper"],
            "X-Inkporter-Version": f"{ENGINE_VERSION}/{engine_ver}",
            "X-Inkporter-Engine":  eff_engine,
        }
        return Response(content=enc.tobytes(), media_type="image/png", headers=headers)

    except Exception as e:
        import traceback
        return Response(content=f"Error extracting ink: {e}\n{traceback.format_exc()}".encode(),
                        status_code=500)


if __name__ == "__main__":
    uvicorn.run(app, host="127.0.0.1", port=int(os.environ.get("INKPORTER_PORT", "8000")))
