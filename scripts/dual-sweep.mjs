#!/usr/bin/env node
/**
 * Headless parameter sweep for dual-figure plates. Inlines the math
 * from dual-color.ts so it runs in Node without canvas.
 *
 * Scoring uses signal-to-noise ratio per (partition × view), mirroring
 * the readabilityScore approach in score.ts. The cross-view ΔE ratio
 * is misleading here: trichromats always see at least the same
 * orthogonal contrast a dichromat sees PLUS additional chromatic noise,
 * so the raw ratio is bounded by 1. What we actually care about is
 * whether each figure pops out of its viewer's background variance.
 *
 * Pass criteria per plate:
 *   - aSNR_tri >= 2.0   (figure A visible to trichromat)
 *   - aSNR_di  <= 1.3   (figure A hidden from dichromat — should be ≈ 1)
 *   - bSNR_di  >= 2.0   (figure B visible to dichromat)
 *   - bSNR_tri <= 1.3   (figure B hidden from trichromat)
 *
 * Run: node scripts/dual-sweep.mjs
 */

// ============================================================
// sRGB ↔ linear
// ============================================================

function srgbToLinear(c) {
  if (c <= 0) return 0;
  if (c >= 1) return 1;
  return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}

function linearToSrgb(c) {
  if (c <= 0) return 0;
  if (c >= 1) return 1;
  return c <= 0.0031308 ? c * 12.92 : 1.055 * Math.pow(c, 1 / 2.4) - 0.055;
}

// ============================================================
// CVD matrices and simulation
// ============================================================

const DEFICIENCY_MATRICES = {
  protanopia: [
    0.152286, 1.052583, -0.204868,
    0.114503, 0.786281, 0.099216,
    -0.003882, -0.048116, 1.051998,
  ],
  deuteranopia: [
    0.367322, 0.860646, -0.227968,
    0.280085, 0.672501, 0.047413,
    -0.01182, 0.04294, 0.968881,
  ],
  tritanopia: [
    1.0, 0.0, 0.0,
    0.0, 0.7438, 0.2562,
    0.0, 0.7438, 0.2562,
  ],
};

function simulateCVD(rgb, deficiency) {
  const m = DEFICIENCY_MATRICES[deficiency];
  const r = srgbToLinear(rgb.r);
  const g = srgbToLinear(rgb.g);
  const b = srgbToLinear(rgb.b);
  return {
    r: linearToSrgb(m[0] * r + m[1] * g + m[2] * b),
    g: linearToSrgb(m[3] * r + m[4] * g + m[5] * b),
    b: linearToSrgb(m[6] * r + m[7] * g + m[8] * b),
  };
}

// ============================================================
// Confusion + signal directions
// ============================================================

function cross(a, b) {
  return [
    a[1] * b[2] - a[2] * b[1],
    a[2] * b[0] - a[0] * b[2],
    a[0] * b[1] - a[1] * b[0],
  ];
}

function vlen(v) {
  return Math.sqrt(v[0] ** 2 + v[1] ** 2 + v[2] ** 2);
}

function normalize(v) {
  const l = vlen(v);
  if (l === 0) return [0, 0, 0];
  return [v[0] / l, v[1] / l, v[2] / l];
}

function vdot(a, b) {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

function confusionDirection(matrix) {
  const row0 = [matrix[0], matrix[1], matrix[2]];
  const row1 = [matrix[3], matrix[4], matrix[5]];
  return normalize(cross(row0, row1));
}

function signalDirection(confDir) {
  const lum = [0.2126, 0.7152, 0.0722];
  const proj = vdot(lum, confDir);
  return normalize([
    lum[0] - proj * confDir[0],
    lum[1] - proj * confDir[1],
    lum[2] - proj * confDir[2],
  ]);
}

const CONFUSION_DIRS = {
  protanopia: confusionDirection(DEFICIENCY_MATRICES.protanopia),
  deuteranopia: confusionDirection(DEFICIENCY_MATRICES.deuteranopia),
  tritanopia: confusionDirection(DEFICIENCY_MATRICES.tritanopia),
};

const SIGNAL_DIRS = {
  protanopia: signalDirection(CONFUSION_DIRS.protanopia),
  deuteranopia: signalDirection(CONFUSION_DIRS.deuteranopia),
  tritanopia: signalDirection(CONFUSION_DIRS.tritanopia),
};

// ============================================================
// Dot packing
// ============================================================

function packDots(opts) {
  const o = {
    cx: 100, cy: 100, plateRadius: 92,
    minRadius: 3, maxRadius: 8, padding: 1,
    maxAttempts: 15000,
    ...opts,
  };
  const dots = [];
  const cellSize = o.maxRadius + o.maxRadius + o.padding || 1;
  const grid = new Map();
  const cellKey = (x, y) =>
    `${Math.floor(x / cellSize)},${Math.floor(y / cellSize)}`;
  const addToGrid = (dot) => {
    const key = cellKey(dot.x, dot.y);
    const cell = grid.get(key);
    if (cell) cell.push(dot);
    else grid.set(key, [dot]);
  };
  const overlaps = (x, y, r) => {
    const gx = Math.floor(x / cellSize);
    const gy = Math.floor(y / cellSize);
    for (let dx = -1; dx <= 1; dx++) {
      for (let dy = -1; dy <= 1; dy++) {
        const cell = grid.get(`${gx + dx},${gy + dy}`);
        if (!cell) continue;
        for (const d of cell) {
          const distSq = (d.x - x) ** 2 + (d.y - y) ** 2;
          const minDist = d.radius + r + o.padding;
          if (distSq < minDist * minDist) return true;
        }
      }
    }
    return false;
  };

  let consecutiveFails = 0;
  const maxConsecutiveFails = 500;
  for (let attempt = 0; attempt < o.maxAttempts; attempt++) {
    const angle = Math.random() * Math.PI * 2;
    const dist = Math.sqrt(Math.random()) * o.plateRadius;
    const x = o.cx + dist * Math.cos(angle);
    const y = o.cy + dist * Math.sin(angle);
    const r = o.minRadius + Math.random() * (o.maxRadius - o.minRadius);
    if (dist + r + o.padding > o.plateRadius) continue;
    if (overlaps(x, y, r)) {
      consecutiveFails++;
      if (consecutiveFails >= maxConsecutiveFails) break;
      continue;
    }
    const dot = { x, y, radius: r };
    dots.push(dot);
    addToGrid(dot);
    consecutiveFails = 0;
  }
  return dots;
}

// ============================================================
// Synthetic dual mask: vertical + horizontal bands
// ============================================================

function dualBandMask(size) {
  // Vertical band (A) crossed with horizontal band (B). Each band is
  // 36% of the plate width/height, centered. Membership symmetry:
  // P(inA|inB) = P(inA|!inB) ≈ 0.36, so cross-axis means cancel cleanly
  // and the partitions test the encodings in isolation.
  const w = size * 0.18;
  const cx = size / 2;
  const cy = size / 2;
  return {
    classify(x, y) {
      return {
        inA: Math.abs(x - cx) < w,
        inB: Math.abs(y - cy) < w,
      };
    },
  };
}

// ============================================================
// Color dots (dual encoding)
// ============================================================

function clamp01(x) {
  return x < 0 ? 0 : x > 1 ? 1 : x;
}

function colorDualDots(dots, mask, opts) {
  const confDir = CONFUSION_DIRS[opts.deficiency];
  const sigDir = SIGNAL_DIRS[opts.deficiency];
  const confAmp = opts.confusionAmplitude;
  const alongAmp = opts.alongOffset;
  const orthoAmp = opts.orthoOffset;

  const base = opts.baseColor;
  const baseLin = [
    srgbToLinear(base.r),
    srgbToLinear(base.g),
    srgbToLinear(base.b),
  ];

  return dots.map((d) => {
    const cls = mask.classify(d.x, d.y);
    const confNoise = (Math.random() * 2 - 1) * confAmp;
    const along = cls.inA ? alongAmp * (0.7 + Math.random() * 0.6) : 0;
    const ortho = cls.inB ? orthoAmp * (0.7 + Math.random() * 0.6) : 0;

    const lr = baseLin[0] + confNoise * confDir[0] + along * confDir[0] + ortho * sigDir[0];
    const lg = baseLin[1] + confNoise * confDir[1] + along * confDir[1] + ortho * sigDir[1];
    const lb = baseLin[2] + confNoise * confDir[2] + along * confDir[2] + ortho * sigDir[2];

    return {
      ...d,
      color: {
        r: linearToSrgb(clamp01(lr)),
        g: linearToSrgb(clamp01(lg)),
        b: linearToSrgb(clamp01(lb)),
      },
      inA: cls.inA,
      inB: cls.inB,
    };
  });
}

// ============================================================
// Lab + deltaE
// ============================================================

const D65 = { X: 0.95047, Y: 1.0, Z: 1.08883 };

function rgbToXYZ(rgb) {
  const r = srgbToLinear(rgb.r);
  const g = srgbToLinear(rgb.g);
  const b = srgbToLinear(rgb.b);
  return {
    X: 0.4124564 * r + 0.3575761 * g + 0.1804375 * b,
    Y: 0.2126729 * r + 0.7151522 * g + 0.0721750 * b,
    Z: 0.0193339 * r + 0.1191920 * g + 0.9503041 * b,
  };
}

function labF(t) {
  const delta = 6 / 29;
  return t > delta ** 3 ? Math.cbrt(t) : t / (3 * delta * delta) + 4 / 29;
}

function rgbToLab(rgb) {
  const { X, Y, Z } = rgbToXYZ(rgb);
  const fx = labF(X / D65.X);
  const fy = labF(Y / D65.Y);
  const fz = labF(Z / D65.Z);
  return {
    L: 116 * fy - 16,
    a: 500 * (fx - fy),
    b: 200 * (fy - fz),
  };
}

function deltaE(a, b) {
  return Math.sqrt((a.L - b.L) ** 2 + (a.a - b.a) ** 2 + (a.b - b.b) ** 2);
}

// ============================================================
// SNR-style scoring per (partition × view)
// ============================================================

/**
 * Mean ΔE between each "inside" dot and its K nearest "outside" dots
 * (signal: cross-partition contrast).
 */
function meanCrossDeltaE(dots, insidePred, labs, k) {
  const insideIdx = [];
  const outsideIdx = [];
  for (let i = 0; i < dots.length; i++) {
    if (insidePred(dots[i])) insideIdx.push(i);
    else outsideIdx.push(i);
  }
  if (insideIdx.length === 0 || outsideIdx.length === 0) return 0;

  let sum = 0;
  for (const i of insideIdx) {
    const fd = dots[i];
    const fdLab = labs[i];
    const dists = outsideIdx.map((j) => ({
      idx: j,
      d2: (fd.x - dots[j].x) ** 2 + (fd.y - dots[j].y) ** 2,
    }));
    dists.sort((a, b) => a.d2 - b.d2);
    const neighbors = dists.slice(0, Math.min(k, dists.length));
    let s = 0;
    for (const n of neighbors) s += deltaE(fdLab, labs[n.idx]);
    sum += s / neighbors.length;
  }
  return sum / insideIdx.length;
}

/**
 * Mean ΔE between each "outside" dot and its K nearest other-"outside"
 * dots (noise: intra-partition variance among non-figure dots).
 */
function meanIntraDeltaE(dots, insidePred, labs, k) {
  const outsideIdx = [];
  for (let i = 0; i < dots.length; i++) {
    if (!insidePred(dots[i])) outsideIdx.push(i);
  }
  if (outsideIdx.length < 2) return 0;

  let sum = 0;
  for (const i of outsideIdx) {
    const fd = dots[i];
    const fdLab = labs[i];
    const dists = [];
    for (const j of outsideIdx) {
      if (j === i) continue;
      const od = dots[j];
      dists.push({ idx: j, d2: (fd.x - od.x) ** 2 + (fd.y - od.y) ** 2 });
    }
    dists.sort((a, b) => a.d2 - b.d2);
    const neighbors = dists.slice(0, Math.min(k, dists.length));
    let s = 0;
    for (const n of neighbors) s += deltaE(fdLab, labs[n.idx]);
    sum += s / neighbors.length;
  }
  return sum / outsideIdx.length;
}

function snr(signal, noise) {
  return signal / Math.max(noise, 0.1);
}

function scoreDualPlate(dots, deficiency, k = 6) {
  const triLabs = dots.map((d) => rgbToLab(d.color));
  const diLabs = dots.map((d) => rgbToLab(simulateCVD(d.color, deficiency)));

  const aSig_tri = meanCrossDeltaE(dots, (d) => d.inA, triLabs, k);
  const aNoi_tri = meanIntraDeltaE(dots, (d) => d.inA, triLabs, k);
  const aSig_di = meanCrossDeltaE(dots, (d) => d.inA, diLabs, k);
  const aNoi_di = meanIntraDeltaE(dots, (d) => d.inA, diLabs, k);
  const bSig_tri = meanCrossDeltaE(dots, (d) => d.inB, triLabs, k);
  const bNoi_tri = meanIntraDeltaE(dots, (d) => d.inB, triLabs, k);
  const bSig_di = meanCrossDeltaE(dots, (d) => d.inB, diLabs, k);
  const bNoi_di = meanIntraDeltaE(dots, (d) => d.inB, diLabs, k);

  return {
    // Signal magnitudes in Lab ΔE units — the actual perceptible contrast.
    aSigTri: aSig_tri,
    aSigDi: aSig_di,
    bSigDi: bSig_di,
    bSigTri: bSig_tri,
    // SNR is signal / max(noise, 0.1) — useful for trichromat-masking
    // checks where noise is genuinely large.
    aSnrTri: snr(aSig_tri, aNoi_tri),
    aSnrDi: snr(aSig_di, aNoi_di),
    bSnrTri: snr(bSig_tri, bNoi_tri),
    bSnrDi: snr(bSig_di, bNoi_di),
  };
}

// ============================================================
// Sweep
// ============================================================

const AXES = ["protanopia", "deuteranopia", "tritanopia"];
const PLATE_SIZE = 200;
const BASE_COLOR = { r: 0.55, g: 0.45, b: 0.55 };
const TRIALS = parseInt(process.env.TRIALS ?? "6", 10);
const TOP_K = 12;
const MODE = process.env.MODE ?? "wide"; // "wide" or "fine"

// Pass thresholds. SNR alone isn't enough: when noise collapses (di view
// of !inB has near-zero variation), SNR can be huge while the actual
// signal magnitude is below the just-noticeable-difference (ΔE ≈ 2-3).
// So we require BOTH a minimum signal magnitude in Lab ΔE units AND
// the masking SNR for the off-target view.
const ASIG_TRI_MIN = 6.0;  // A clearly visible to trichromat
const ASIG_DI_MAX = 3.0;   // A perceptually hidden from dichromat
const BSIG_DI_MIN = 4.5;   // B perceptible to dichromat (above JND)
const BSNR_TRI_MAX = 1.3;  // B masked by trichromat chromatic noise

const ALPHAS =
  MODE === "fine"
    ? [0.25, 0.28, 0.30, 0.32, 0.35, 0.38]
    : [0.15, 0.20, 0.25, 0.30, 0.35, 0.40, 0.45];
const BETAS =
  MODE === "fine"
    ? [0.030, 0.040, 0.050, 0.060, 0.070]
    : [0.04, 0.06, 0.08, 0.10, 0.12, 0.14, 0.16];
const CONFS =
  MODE === "fine"
    ? [0.13, 0.15, 0.17, 0.20]
    : [0.15, 0.20, 0.25, 0.30];

function makePlate(deficiency, alpha, beta, conf) {
  const r = PLATE_SIZE / 2;
  const dots = packDots({
    cx: r, cy: r,
    plateRadius: r * 0.92,
    minRadius: PLATE_SIZE * 0.015,
    maxRadius: PLATE_SIZE * 0.040,
    padding: PLATE_SIZE * 0.005,
    maxAttempts: 15000,
  });
  const mask = dualBandMask(PLATE_SIZE);
  return colorDualDots(dots, mask, {
    deficiency,
    baseColor: BASE_COLOR,
    confusionAmplitude: conf,
    alongOffset: alpha,
    orthoOffset: beta,
  });
}

function evalCombo(deficiency, alpha, beta, conf) {
  let aSigTri = 0, aSigDi = 0, bSigDi = 0, bSigTri = 0;
  let bSnrTri = 0;
  let pass = 0;
  let worstMargin = 0;
  for (let t = 0; t < TRIALS; t++) {
    const colored = makePlate(deficiency, alpha, beta, conf);
    const s = scoreDualPlate(colored, deficiency);
    aSigTri += s.aSigTri;
    aSigDi += s.aSigDi;
    bSigDi += s.bSigDi;
    bSigTri += s.bSigTri;
    bSnrTri += s.bSnrTri;
    const passed =
      s.aSigTri >= ASIG_TRI_MIN &&
      s.aSigDi <= ASIG_DI_MAX &&
      s.bSigDi >= BSIG_DI_MIN &&
      s.bSnrTri <= BSNR_TRI_MAX;
    if (passed) pass++;
    // Per-constraint margin normalized so they're comparable.
    const m = Math.min(
      (s.aSigTri - ASIG_TRI_MIN) / ASIG_TRI_MIN,
      (ASIG_DI_MAX - s.aSigDi) / ASIG_DI_MAX,
      (s.bSigDi - BSIG_DI_MIN) / BSIG_DI_MIN,
      (BSNR_TRI_MAX - s.bSnrTri) / BSNR_TRI_MAX,
    );
    worstMargin += m;
  }
  return {
    alpha, beta, conf,
    aSigTri: aSigTri / TRIALS,
    aSigDi: aSigDi / TRIALS,
    bSigDi: bSigDi / TRIALS,
    bSigTri: bSigTri / TRIALS,
    bSnrTri: bSnrTri / TRIALS,
    passRate: pass / TRIALS,
    margin: worstMargin / TRIALS,
  };
}

const t0 = performance.now();
const totalCombos = AXES.length * ALPHAS.length * BETAS.length * CONFS.length;
let done = 0;

console.error(
  `Sweeping ${totalCombos} combos × ${TRIALS} trials = ${totalCombos * TRIALS} plates...`,
);

const results = {};
for (const axis of AXES) {
  results[axis] = [];
  for (const alpha of ALPHAS) {
    for (const beta of BETAS) {
      for (const conf of CONFS) {
        results[axis].push(evalCombo(axis, alpha, beta, conf));
        done++;
        if (done % 30 === 0) {
          const pct = ((done / totalCombos) * 100).toFixed(0);
          const elapsed = ((performance.now() - t0) / 1000).toFixed(0);
          console.error(`  ${pct}% (${elapsed}s)`);
        }
      }
    }
  }
}

// ============================================================
// Report
// ============================================================

function rank(rows) {
  return [...rows].sort(
    (a, b) => b.passRate - a.passRate || b.margin - a.margin,
  );
}

function fmt(x, w = 6, d = 2) {
  return x.toFixed(d).padStart(w, " ");
}

console.log(
  `\nDual-figure parameter sweep — signal-magnitude + SNR scoring`,
);
console.log(
  `Plate size ${PLATE_SIZE}, ${TRIALS} trials/combo, K=6 nearest neighbors`,
);
console.log(
  `Pass: aSigTri>=${ASIG_TRI_MIN}, aSigDi<=${ASIG_DI_MAX}, bSigDi>=${BSIG_DI_MIN}, bSnrTri<=${BSNR_TRI_MAX}`,
);
console.log(
  `Base color = (${BASE_COLOR.r}, ${BASE_COLOR.g}, ${BASE_COLOR.b}) in sRGB`,
);
console.log(`Synthetic mask: vertical + horizontal bands\n`);

for (const axis of AXES) {
  const ranked = rank(results[axis]);
  console.log(`=== ${axis} — top ${TOP_K} combos by (pass-rate, worst-constraint margin) ===`);
  console.log(
    "    α       β     conf    pass   marg    aSigTri  aSigDi  bSigDi  bSigTri  bSnrTri",
  );
  for (const row of ranked.slice(0, TOP_K)) {
    console.log(
      `  ${fmt(row.alpha)}  ${fmt(row.beta)}  ${fmt(row.conf)}  ${fmt(row.passRate)}  ${fmt(row.margin)}   ${fmt(row.aSigTri)}  ${fmt(row.aSigDi)}  ${fmt(row.bSigDi)}  ${fmt(row.bSigTri)}  ${fmt(row.bSnrTri)}`,
    );
  }
  console.log();
}

function marginalSummary(rows, key) {
  const groups = new Map();
  for (const r of rows) {
    const k = r[key];
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(r);
  }
  return [...groups.entries()]
    .map(([k, rs]) => {
      const passRate = rs.reduce((a, b) => a + b.passRate, 0) / rs.length;
      const aSigTri = rs.reduce((a, b) => a + b.aSigTri, 0) / rs.length;
      const bSigDi = rs.reduce((a, b) => a + b.bSigDi, 0) / rs.length;
      const bSnrTri = rs.reduce((a, b) => a + b.bSnrTri, 0) / rs.length;
      return { value: k, passRate, aSigTri, bSigDi, bSnrTri };
    })
    .sort((a, b) => a.value - b.value);
}

for (const axis of AXES) {
  console.log(`=== ${axis} — marginal summaries (avg over other parameters) ===`);
  for (const key of ["alpha", "beta", "conf"]) {
    console.log(`  by ${key}:`);
    for (const m of marginalSummary(results[axis], key)) {
      console.log(
        `    ${key}=${fmt(m.value)}   pass=${fmt(m.passRate)}   aSigTri=${fmt(m.aSigTri)}   bSigDi=${fmt(m.bSigDi)}   bSnrTri=${fmt(m.bSnrTri)}`,
      );
    }
  }
  console.log();
}

const elapsed = ((performance.now() - t0) / 1000).toFixed(1);
console.error(`Done in ${elapsed}s`);
