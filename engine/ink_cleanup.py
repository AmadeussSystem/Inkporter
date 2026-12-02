"""
Inkporter ink cleanup (v3.1)
============================

Pixel-level post-processing that sits between the U-Net and the PNG encoder.

Why this exists (GitHub issue #6):
  v3.0 binarised the network output at a fixed 0.40 and then kept/dropped whole
  connected components by their *average* confidence and luma. That couples two
  unrelated failure modes to one slider:
    * a faint word whose average confidence is low is dropped wholesale  -> ink lost
    * a blotch/dot touching a real stroke inherits the stroke's high average -> noise kept
  It also rendered alpha = network probability, so low-confidence ink came out
  semi-transparent, and it stretched images < 512 px non-uniformly.

This module instead:
  1. Builds a photometric "darkness" map: ink relative to the *local* paper colour
     (background estimated by a max-filter + blur, so tint, vignetting and lighting
     gradients cancel out).
  2. Fuses it with the network probability (if available) and applies hysteresis:
     strong seeds grow into connected weak pixels. Faint parts of a letter survive
     because they touch dark parts of the same letter; isolated grey specks don't.
  3. Removes dot-grid dots: small, compact, isolated blobs that sit on a regular
     lattice (so periods / i-dots that are not on the lattice survive).
  4. Removes page-edge shadows touching the border.
  5. Renders alpha from the darkness map, so strokes are solid, not probability-faded.

Only numpy + a handful of OpenCV calls are used.
"""
from __future__ import annotations

import json
import os

import numpy as np
import cv2

PAPER_MODES = ("auto", "plain", "lined", "dotgrid", "grid")

# --------------------------------------------------------------------------- #
# defaults.json loader (step 9)
# --------------------------------------------------------------------------- #
_DEFAULTS_PATH = os.path.join(os.path.dirname(os.path.abspath(__file__)), "defaults.json")
_DEFAULTS_CACHE: dict | None = None


def _load_defaults() -> dict:
    """Load engine/defaults.json once per process, return the parsed dict.
    Returns {} if the file is missing or malformed (hard-coded values used)."""
    global _DEFAULTS_CACHE
    if _DEFAULTS_CACHE is not None:
        return _DEFAULTS_CACHE
    try:
        with open(_DEFAULTS_PATH, encoding="utf-8") as f:
            _DEFAULTS_CACHE = json.load(f)
    except Exception:
        _DEFAULTS_CACHE = {}
    return _DEFAULTS_CACHE


def get_default(key: str, paper: str = "global", fallback=None):
    """Return defaults[paper][key] if present, else defaults["global"][key],
    else fallback. Paper-level keys override global ones."""
    d = _load_defaults()
    for section in (paper, "global"):
        v = d.get(section, {}).get(key)
        if v is not None:
            return v
    return fallback


def reload_defaults():
    """Force re-read of defaults.json (call after editing the file at runtime)."""
    global _DEFAULTS_CACHE
    _DEFAULTS_CACHE = None


# --------------------------------------------------------------------------- #
# Geometry helpers
# --------------------------------------------------------------------------- #
def _odd(n: float) -> int:
    n = int(round(n))
    return n if n % 2 == 1 else n + 1


def prepare_image(img_bgr: np.ndarray, min_long_side: int = 1024, max_long_side: int = 2048):
    """Uniformly rescale (never stretch). Small phone photos are upscaled so thin
    fineliner strokes are a few px wide, which both the model and the filters need."""
    h, w = img_bgr.shape[:2]
    long_side = max(h, w)
    scale = 1.0
    if long_side > max_long_side:
        scale = max_long_side / long_side
    elif long_side < min_long_side:
        scale = min(min_long_side / long_side, 3.0)
    if scale != 1.0:
        interp = cv2.INTER_CUBIC if scale > 1 else cv2.INTER_AREA
        img_bgr = cv2.resize(img_bgr, (int(round(w * scale)), int(round(h * scale))), interpolation=interp)
    return img_bgr, scale


# --------------------------------------------------------------------------- #
# Photometric darkness map
# --------------------------------------------------------------------------- #
def darkness_map(img_bgr: np.ndarray) -> np.ndarray:
    """0 = paper, 1 = darkest ink, relative to the local paper colour."""
    h, w = img_bgr.shape[:2]
    # Ink (black/blue fineliner, pencil) is dark in every channel; tinted paper is
    # bright in at least one, so min-channel separates them better than luma.
    gray = img_bgr.min(axis=2).astype(np.uint8)
    k = _odd(max(9, max(h, w) / 80))                     # wider than any stroke
    bg = cv2.dilate(gray, cv2.getStructuringElement(cv2.MORPH_RECT, (k, k)))
    bg = cv2.GaussianBlur(bg, (0, 0), k)
    bg = np.maximum(bg.astype(np.float32), 1.0)
    dark = 1.0 - np.clip(gray.astype(np.float32) / bg, 0.0, 1.0)
    ink_ref = max(float(np.percentile(dark, 99.5)), 0.25)  # robust "full ink" level
    return np.clip(dark / ink_ref, 0.0, 1.0)


# --------------------------------------------------------------------------- #
# Hysteresis
# --------------------------------------------------------------------------- #
def _hysteresis(weak: np.ndarray, strong: np.ndarray) -> np.ndarray:
    n, labels, _, _ = cv2.connectedComponentsWithStats(weak.astype(np.uint8), connectivity=8)
    keep = np.zeros(n, dtype=bool)
    keep[np.unique(labels[strong & weak])] = True
    keep[0] = False
    return keep[labels]


# --------------------------------------------------------------------------- #
# Dot-grid detection / removal
# --------------------------------------------------------------------------- #
def _components(mask: np.ndarray):
    n, labels, stats, cents = cv2.connectedComponentsWithStats(mask.astype(np.uint8), connectivity=8)
    return n, labels, stats, cents


def _compact_small(stats: np.ndarray, max_dim: int, max_area: float) -> np.ndarray:
    w = stats[:, cv2.CC_STAT_WIDTH]
    h = stats[:, cv2.CC_STAT_HEIGHT]
    a = stats[:, cv2.CC_STAT_AREA]
    ok = (np.maximum(w, h) <= max_dim) & (a <= max_area) \
        & (np.maximum(w, h) <= 2.0 * np.maximum(np.minimum(w, h), 1))
    ok[0] = False
    return ok


def _lattice_at(d: np.ndarray, thr: float, dot_max: int, min_area: int):
    n, labels, stats, cents = _components(d > thr)
    ok = _compact_small(stats, dot_max, 0.8 * dot_max * dot_max) & (stats[:, cv2.CC_STAT_AREA] >= min_area)
    idx = np.nonzero(ok)[0]
    if len(idx) < 25:
        return None
    if len(idx) > 3000:                                 # bound the O(m^2) step
        idx = np.random.default_rng(0).choice(idx, 3000, replace=False)
    c = cents[idx]
    diff = c[None, :, :] - c[:, None, :]
    dist = np.sqrt((diff ** 2).sum(-1))
    np.fill_diagonal(dist, np.inf)
    s = float(np.median(dist.min(1)))
    if not np.isfinite(s) or s < 3 * dot_max / 4:
        return None
    band = (dist > 0.85 * s) & (dist < 1.15 * s)
    is_lat = np.zeros(len(c), dtype=bool)
    for i in np.nonzero(band.sum(1) >= 2)[0]:
        v = diff[i, band[i]]
        norms = np.linalg.norm(v, axis=1, keepdims=True)
        norms = np.where(norms < 1e-6, 1.0, norms)   # guard: skip zero-distance pairs
        v = v / norms
        cos = v @ v.T
        np.fill_diagonal(cos, 1.0)
        # perpendicular (~75-105 deg) or opposite neighbours -> sits on a grid
        if np.any((np.abs(cos) < 0.26) | (cos < -0.96)):
            is_lat[i] = True
    if is_lat.sum() < 20 or is_lat.mean() < 0.4:
        return None
    sel = idx[is_lat]
    areas = stats[sel, cv2.CC_STAT_AREA]
    dims = np.maximum(stats[sel, cv2.CC_STAT_WIDTH], stats[sel, cv2.CC_STAT_HEIGHT])
    return c[is_lat], s, float(np.median(areas)), float(np.median(dims))


def find_lattice(d: np.ndarray, dot_max: int):
    """Find a printed dot grid. Tries a few darkness thresholds because grid dots
    range from barely-visible grey to nearly ink-dark depending on paper/lighting.
    A candidate counts as a lattice dot when other candidates sit at the grid
    spacing in perpendicular or opposite directions, which is robust to rotation
    and mild perspective, while periods / i-dots between grid points fail it.
    Returns (lattice_centroids Nx2, spacing, median_dot_area, median_dot_dim) or None."""
    min_area = max(3, int(round((max(d.shape) / 600.0) ** 2 * 2)))
    best = None
    for thr in (0.10, 0.14, 0.18, 0.24, 0.32):
        lat = _lattice_at(d, thr, dot_max, min_area)
        if lat is not None and (best is None or len(lat[0]) > len(best[0])):
            best = lat
    return best


def remove_lattice_dots(mask: np.ndarray, lattice, cleanup: int,
                        tol_base: float = 0.12, tol_gain: float = 0.10,
                        size_mult_base: float = 2.0, size_mult_gain: float = 2.0) -> np.ndarray:
    pts, s, dot_area, dot_dim = lattice
    n, labels, stats, cents = _components(mask)
    if n <= 1:
        return mask
    size_mult = size_mult_base + size_mult_gain * cleanup / 100.0
    ok = _compact_small(stats, int(np.ceil(dot_dim * (1.3 + 0.5 * cleanup / 100.0))), dot_area * size_mult)
    kill = np.zeros(n, dtype=bool)
    tol = (tol_base + tol_gain * cleanup / 100.0) * s
    for i in np.nonzero(ok)[0]:
        dd = np.sqrt(((pts - cents[i]) ** 2).sum(1)).min()
        if dd <= tol:
            kill[i] = True
    return mask & ~kill[labels]


def remove_specks(mask: np.ndarray, speck_area: int) -> np.ndarray:
    """Tiny compact specks (sensor noise, paper fibres). Thin short strokes
    such as the stem of an 'I' are elongated and therefore kept."""
    n, labels, stats, _ = _components(mask)
    if n <= 1:
        return mask
    w = stats[:, cv2.CC_STAT_WIDTH]; h = stats[:, cv2.CC_STAT_HEIGHT]; a = stats[:, cv2.CC_STAT_AREA]
    kill = (a < speck_area) & (np.maximum(w, h) <= 1.8 * np.maximum(np.minimum(w, h), 1))
    kill[0] = False
    return mask & ~kill[labels]


def remove_border_shadows(mask: np.ndarray, d: np.ndarray) -> np.ndarray:
    H, W = mask.shape
    n, labels, stats, _ = cv2.connectedComponentsWithStats(mask.astype(np.uint8), connectivity=8)
    kill = np.zeros(n, dtype=bool)
    for i in range(1, n):
        x, y, w, h, a = stats[i, :5]
        touches = x <= 1 or y <= 1 or x + w >= W - 1 or y + h >= H - 1
        if not touches:
            continue
        thin_band = (w <= 0.04 * W and h >= 0.15 * H) or (h <= 0.04 * H and w >= 0.15 * W)
        density = a / float(w * h)
        if thin_band and density > 0.35:
            kill[i] = True
    return mask & ~kill[labels]


# --------------------------------------------------------------------------- #
# Main entry point
# --------------------------------------------------------------------------- #
def clean_ink(img_bgr: np.ndarray,
              prob: np.ndarray | None = None,
              sensitivity: int | None = None,
              cleanup: int | None = None,
              paper: str = "auto"):
    """
    img_bgr      : uint8 BGR image (already passed through prepare_image)
    prob         : float32 HxW network ink probability, or None for classical-only
    sensitivity  : 0..100  how faint a stroke may be and still be kept (ink retention)
                   None = read from defaults.json (paper-type-aware)
    cleanup      : 0..100  how aggressively dots/specks/shadows are removed (noise rejection)
                   None = read from defaults.json (paper-type-aware)
    paper        : auto | plain | lined | dotgrid | grid
    Returns (alpha uint8 HxW, info dict)
    """
    paper = paper if paper in PAPER_MODES else "auto"
    H, W = img_bgr.shape[:2]
    long_side = max(H, W)
    d = darkness_map(img_bgr)

    # Resolve sensitivity/cleanup from defaults.json if not explicitly passed
    # (we don't know the paper type yet when paper="auto", so we use global defaults
    #  for now; after lattice detection we could re-read per-paper, but that would
    #  change the threshold mid-function — keep it simple: global default on "auto")
    resolved_paper = paper if paper != "auto" else "global"
    if sensitivity is None:
        sensitivity = int(get_default("sensitivity", resolved_paper, 50))
    if cleanup is None:
        cleanup = int(get_default("cleanup", resolved_paper, 50))

    # Read internal thresholds from defaults.json (global section), falling back to coded values
    t_lo_base  = float(get_default("t_lo_base",  "global", 0.34))
    t_lo_range = float(get_default("t_lo_range", "global", 0.24))
    t_hi_min   = float(get_default("t_hi_min",   "global", 0.45))
    t_hi_above = float(get_default("t_hi_above_t_lo", "global", 0.12))
    prob_rescue_thr = float(get_default("prob_rescue_threshold", "global", 0.70))
    dot_max_base    = float(get_default("dot_max_base",         "global", 0.6))
    dot_max_gain    = float(get_default("dot_max_cleanup_gain", "global", 0.8))
    dot_max_div     = float(get_default("dot_max_divisor",      "global", 125.0))
    speck_base      = float(get_default("speck_area_base",        "global", 1.5))
    speck_gain      = float(get_default("speck_area_cleanup_gain","global", 2.5))
    speck_scale     = float(get_default("speck_area_scale",       "global", 400.0))

    # Two independent knobs (v3.0 had one knob moving both in lockstep).
    t_lo = t_lo_base - t_lo_range * (sensitivity / 100.0)   # e.g. 0.34..0.10 weak threshold
    t_hi = max(t_hi_min, t_lo + t_hi_above)                  # strong seed threshold
    dot_max   = max(4, int(round(long_side / dot_max_div * (dot_max_base + dot_max_gain * cleanup / 100.0))))
    speck_area = max(3, int(round((long_side / speck_scale) ** 2 * (speck_base + speck_gain * cleanup / 100.0))))

    weak = d > t_lo
    strong = d > t_hi
    if prob is not None:
        prob = prob.astype(np.float32)
        # The network may rescue faint pencil (high prob, low contrast) ...
        rescue = (prob > prob_rescue_thr) & (d > t_lo * 0.8)
        strong |= rescue
        weak |= rescue

    lattice = None
    if paper in ("auto", "dotgrid"):
        lattice = find_lattice(d, dot_max)
        paper = "dotgrid" if lattice is not None else ("plain" if paper == "auto" else paper)

    if prob is not None and paper in ("lined", "grid"):
        # ... and may veto ruled / squared lines, which are photometrically ink-like
        # and would otherwise be connected to letters by the hysteresis.
        weak &= prob > 0.30
        strong &= prob > 0.50
    # plain / dot-grid: the network may NOT invent ink on bright paper
    # (that is where the blotches in issue #6 came from).
    mask = _hysteresis(weak, strong)

    if lattice is not None:
        lat_tol_base = float(get_default("lattice_tol_base",           "global", 0.12))
        lat_tol_gain = float(get_default("lattice_tol_cleanup_gain",   "global", 0.10))
        lat_size_base= float(get_default("lattice_size_mult_base",     "global", 2.0))
        lat_size_gain= float(get_default("lattice_size_mult_cleanup_gain","global", 2.0))
        mask = remove_lattice_dots(mask, lattice, cleanup,
                                   tol_base=lat_tol_base, tol_gain=lat_tol_gain,
                                   size_mult_base=lat_size_base, size_mult_gain=lat_size_gain)
    mask = remove_specks(mask, speck_area)
    mask = remove_border_shadows(mask, d)

    a = np.clip((d - t_lo) / max(t_hi - t_lo, 1e-3), 0.0, 1.0)
    a = a * a * (3 - 2 * a)                         # smoothstep: solid cores, soft edges
    alpha = (a * mask * 255).astype(np.uint8)
    return alpha, {"paper": paper, "grid_spacing_px": None if lattice is None else round(lattice[1], 1),
                   "t_lo": round(t_lo, 3), "t_hi": round(t_hi, 3),
                   "dot_max": dot_max, "speck_area": speck_area,
                   "sensitivity": sensitivity, "cleanup": cleanup}
