"""
Smoke test for the Inkporter engine (v3 and v4 if available).

Runs every image in test_images/ through the same code paths as /extract,
writes test_output/<name>_<tag>.png (inverted: ink=dark, paper=white) and
prints timings.

    cd engine
    .venv\\Scripts\\python test_engine.py          (Windows)
    .venv/bin/python test_engine.py               (Linux)
"""
import glob
import os
import sys
import time

import cv2
import numpy as np

import inkporter_server as srv
from ink_cleanup import clean_ink, prepare_image

HERE = os.path.dirname(os.path.abspath(__file__))
os.makedirs(os.path.join(HERE, "test_output"), exist_ok=True)

print(f"device={srv.device}  default_engine={srv.DEFAULT_ENGINE}")
print(f"  v3: loaded={srv.model_v3 is not None}  error={srv.model_v3_error or 'none'}")
print(f"  v4: loaded={srv.model_v4 is not None}  error={srv.model_v4_error or 'none'}")

imgs = sorted(glob.glob(os.path.join(HERE, "test_images", "*.*")))
if not imgs:
    print("No images in engine/test_images/ - add a few photos and re-run.")
    sys.exit(0)

for path in imgs:
    img = cv2.imread(path, cv2.IMREAD_COLOR)
    if img is None:
        continue
    name = os.path.splitext(os.path.basename(path))[0]

    # ── v3 path ──────────────────────────────────────────────────────────────
    if srv.model_v3 is not None:
        work, _ = prepare_image(img)
        t0 = time.time()
        prob_v3 = srv.predict_prob_v3(work)
        t1 = time.time()
        cv2.imwrite(os.path.join(HERE, "test_output", f"{name}_v3_prob.png"),
                    (255 - prob_v3 * 255).astype(np.uint8))
        for sens, clean in ((50, 50), (100, 50), (50, 100)):
            for use_model in (True, False):
                t2 = time.time()
                alpha, info = clean_ink(work, prob_v3 if use_model else None, sens, clean, "auto")
                tag = f"v3_s{sens}_c{clean}_{'model' if use_model else 'classic'}"
                cv2.imwrite(os.path.join(HERE, "test_output", f"{name}_{tag}.png"), 255 - alpha)
                print(f"{name:20s} {tag:28s} paper={info['paper']:8s} "
                      f"model {t1-t0:5.2f}s  cleanup {time.time()-t2:5.2f}s")

    # ── v4 path (only if checkpoint exists) ───────────────────────────────────
    if srv.model_v4 is not None:
        # add v4 to path for preprocess_v4
        _v4_dir = os.path.join(os.path.dirname(HERE), "training", "v4")
        _tr_dir = os.path.join(os.path.dirname(HERE), "training")
        for _p in (_v4_dir, _tr_dir):
            if _p not in sys.path:
                sys.path.insert(0, _p)
        import preprocess_v4 as PV4
        import model_v4 as MV4

        t0 = time.time()
        rgb = cv2.cvtColor(img, cv2.COLOR_BGR2RGB)
        rgb_v4, _scale, _sw = PV4.prepare_image_v4(rgb)
        x = PV4.build_input(rgb_v4)
        probs = MV4.predict_tiled(srv.model_v4, x, device=srv.device)
        t1 = time.time()

        H, W = img.shape[:2]
        ink_prob    = PV4.resize_float(np.clip(probs[0], 0, 1), W, H)
        struct_prob = PV4.resize_float(np.clip(probs[1], 0, 1), W, H)

        # Save raw heads
        cv2.imwrite(os.path.join(HERE, "test_output", f"{name}_v4_ink_prob.png"),
                    (255 - ink_prob * 255).astype(np.uint8))
        cv2.imwrite(os.path.join(HERE, "test_output", f"{name}_v4_struct_prob.png"),
                    (struct_prob * 255).astype(np.uint8))

        # Rebuild work image at v4 stroke-normalised size for clean_ink
        work_bgr_v4 = cv2.cvtColor(rgb_v4, cv2.COLOR_RGB2BGR)
        H_w, W_w = work_bgr_v4.shape[:2]
        ink_w    = PV4.resize_float(np.clip(probs[0], 0, 1), W_w, H_w)
        struct_w = PV4.resize_float(np.clip(probs[1], 0, 1), W_w, H_w)

        for use_struct_veto in (False, True):
            prob_for_cleanup = ink_w.copy()
            if use_struct_veto:
                veto = (struct_w > 0.6) & (ink_w < 0.4)
                prob_for_cleanup = np.where(veto, 0.0, ink_w).astype(np.float32)
            t2 = time.time()
            alpha, info = clean_ink(work_bgr_v4, prob_for_cleanup, 50, 50, "auto")
            # resize alpha back to original
            if alpha.shape != (H, W):
                alpha = cv2.resize(alpha, (W, H), interpolation=cv2.INTER_AREA)
            veto_tag = "_sveto" if use_struct_veto else ""
            tag = f"v4_s50_c50_clean{veto_tag}"
            cv2.imwrite(os.path.join(HERE, "test_output", f"{name}_{tag}.png"), 255 - alpha)
            print(f"{name:20s} {tag:28s} paper={info['paper']:8s} "
                  f"model {t1-t0:5.2f}s  cleanup {time.time()-t2:5.2f}s")

        # v4 raw (ink > 0.5, no clean_ink)
        raw_bin = (ink_prob > 0.5).astype(np.uint8) * 255
        cv2.imwrite(os.path.join(HERE, "test_output", f"{name}_v4_raw.png"), 255 - raw_bin)
        print(f"{name:20s} {'v4_raw':28s} model {t1-t0:5.2f}s")

print("Outputs in", os.path.join(HERE, "test_output"))
