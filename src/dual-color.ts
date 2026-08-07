/**
 * Dual-figure color assignment.
 *
 * Two figures share one dot grid. Encoding lives on two orthogonal axes
 * of linear sRGB:
 *
 *   - along the confusion direction d: visible to trichromats,
 *     algebraically invisible to the target dichromat.
 *   - orthogonal to d (in the dichromat-perceivable plane): visible to
 *     dichromats, perceptually masked for trichromats by the along-d
 *     chromatic noise on background dots.
 *
 * A dot's centroid in linear sRGB is:
 *
 *   P + α·d·𝟙[inA] + β·d⊥·𝟙[inB] + jitter·d
 *
 * Trichromats decode A by reading the along-d shift; dichromats decode B
 * by reading the orthogonal shift. The axes don't interfere — that's why
 * concentric overlay works.
 */

import type { RGB, DeficiencyType } from "./cvd";
import { DEFICIENCY_MATRICES, srgbToLinear, linearToSrgb } from "./cvd";
import type { Dot } from "./dots";
import type { DualFigureMask, DualMaskClass } from "./dual-mask";

type Vec3 = [number, number, number];

function cross(a: Vec3, b: Vec3): Vec3 {
  return [
    a[1] * b[2] - a[2] * b[1],
    a[2] * b[0] - a[0] * b[2],
    a[0] * b[1] - a[1] * b[0],
  ];
}

function vecLength(v: Vec3): number {
  return Math.sqrt(v[0] ** 2 + v[1] ** 2 + v[2] ** 2);
}

function normalize(v: Vec3): Vec3 {
  const len = vecLength(v);
  if (len === 0) return [0, 0, 0];
  return [v[0] / len, v[1] / len, v[2] / len];
}

function vecDot(a: Vec3, b: Vec3): number {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

function confusionDirection(matrix: readonly number[]): Vec3 {
  const row0: Vec3 = [matrix[0]!, matrix[1]!, matrix[2]!];
  const row1: Vec3 = [matrix[3]!, matrix[4]!, matrix[5]!];
  return normalize(cross(row0, row1));
}

/**
 * The signal direction is the projection of the luminance vector onto the
 * plane orthogonal to the confusion direction. This is the most
 * luminance-rich axis the dichromat can still perceive. Matches the
 * single-figure path in color.ts (with SIGNAL_LUMINANCE_BLEND = 0).
 */
function signalDirection(confDir: Vec3): Vec3 {
  const lum: Vec3 = [0.2126, 0.7152, 0.0722];
  const proj = vecDot(lum, confDir);
  return normalize([
    lum[0] - proj * confDir[0],
    lum[1] - proj * confDir[1],
    lum[2] - proj * confDir[2],
  ]);
}

const CONFUSION_DIRS: Record<DeficiencyType, Vec3> = {
  protanopia: confusionDirection(DEFICIENCY_MATRICES.protanopia),
  deuteranopia: confusionDirection(DEFICIENCY_MATRICES.deuteranopia),
  tritanopia: confusionDirection(DEFICIENCY_MATRICES.tritanopia),
};

const SIGNAL_DIRS: Record<DeficiencyType, Vec3> = {
  protanopia: signalDirection(CONFUSION_DIRS.protanopia),
  deuteranopia: signalDirection(CONFUSION_DIRS.deuteranopia),
  tritanopia: signalDirection(CONFUSION_DIRS.tritanopia),
};

export interface DualColoredDot extends Dot {
  color: RGB;
  inA: boolean;
  inB: boolean;
}

export interface DualPlateColorOptions {
  /** Target color vision deficiency. */
  deficiency: DeficiencyType;
  /** Base color in sRGB (0-1). Defaults to a warm mid-tone. */
  baseColor?: RGB;
  /**
   * Amplitude of background jitter along the confusion direction. This
   * provides the chromatic noise that perceptually masks the orthogonal
   * (B-figure) offset for trichromats.
   */
  confusionAmplitude?: number;
  /**
   * Offset α along the confusion direction applied to dots in mask A.
   * Trichromats see this as a hue shift; dichromats see no change.
   * Should sit outside the background jitter range to create a
   * distinguishable hue group for trichromats.
   */
  alongOffset?: number;
  /**
   * Offset β along the orthogonal (dichromat-perceivable) direction
   * applied to dots in mask B. Drives the figure B signal for
   * dichromats; the magnitude must stay small enough to be
   * perceptually masked for trichromats.
   */
  orthoOffset?: number;
}

const BASE_COLOR: RGB = { r: 0.50, g: 0.50, b: 0.50 };

/**
 * Per-deficiency defaults. The three axes differ in two ways that
 * matter for the dual encoding:
 *
 *   1. Perceptual sensitivity of the confusion direction d. Human
 *      vision discriminates red-green (deutan/protan d direction)
 *      better than blue-yellow (tritan d direction). The same Lab
 *      shift along d feels stronger on red-green than on blue-yellow,
 *      so tritan needs a larger α to match the trichromat-visible
 *      pop of the other axes.
 *
 *   2. Gamut headroom along d. The deutan d direction includes a big
 *      negative-G component, so α is bounded by the green channel
 *      hitting zero. Tritan and protan have substantially more
 *      headroom.
 *
 * β scales similarly: tritan's d⊥ direction produces a smaller
 * luminance shift per unit β (since d itself sits closer to the
 * luminance vector), so tritan benefits from a larger β too.
 */
export interface DeficiencyDefaults {
  confusionAmplitude: number;
  alongOffset: number;
  orthoOffset: number;
}

export const DEFAULTS_BY_DEFICIENCY: Record<DeficiencyType, DeficiencyDefaults> = {
  protanopia: {
    confusionAmplitude: 0.18,
    alongOffset: 0.45,
    orthoOffset: 0.12,
  },
  deuteranopia: {
    confusionAmplitude: 0.18,
    alongOffset: 0.45,
    orthoOffset: 0.14,
  },
  tritanopia: {
    confusionAmplitude: 0.25,
    alongOffset: 0.55,
    orthoOffset: 0.25,
  },
};

function clamp01(x: number): number {
  return x < 0 ? 0 : x > 1 ? 1 : x;
}

/**
 * Assign dual-encoded colors to a dot field based on dual-mask membership.
 *
 * A dot's color = P + α·d·𝟙[inA] + β·d⊥·𝟙[inB] + jitter·d.
 *
 * Background jitter along d intentionally also applies to in-mask dots,
 * so figure-A and figure-B regions carry the same chromatic noise as
 * background and don't read as a sharp edge for either viewer.
 */
export function colorDualDots(
  dots: Dot[],
  mask: DualFigureMask,
  opts: DualPlateColorOptions,
): DualColoredDot[] {
  const confDir = CONFUSION_DIRS[opts.deficiency];
  const sigDir = SIGNAL_DIRS[opts.deficiency];
  const defaults = DEFAULTS_BY_DEFICIENCY[opts.deficiency];
  const confAmp = opts.confusionAmplitude ?? defaults.confusionAmplitude;
  const alongAmp = opts.alongOffset ?? defaults.alongOffset;
  const orthoAmp = opts.orthoOffset ?? defaults.orthoOffset;

  const base = opts.baseColor ?? BASE_COLOR;
  const baseLinear: Vec3 = [
    srgbToLinear(base.r),
    srgbToLinear(base.g),
    srgbToLinear(base.b),
  ];

  return dots.map((d) => {
    const cls: DualMaskClass = mask.classify(d.x, d.y);

    // Confusion-line jitter, applied to every dot (background and figure
    // alike). This is the noise that perceptually masks β·d⊥ for
    // trichromats.
    const confNoise = (Math.random() * 2 - 1) * confAmp;

    // Along-confusion offset for figure A. Per-dot variation (70-130% of
    // nominal) prevents a perfectly uniform shift that trichromats might
    // detect as a too-clean boundary.
    const along = cls.inA ? alongAmp * (0.7 + Math.random() * 0.6) : 0;

    // Orthogonal offset for figure B, same per-dot variation.
    const ortho = cls.inB ? orthoAmp * (0.7 + Math.random() * 0.6) : 0;

    const lr = baseLinear[0] + confNoise * confDir[0] + along * confDir[0] + ortho * sigDir[0];
    const lg = baseLinear[1] + confNoise * confDir[1] + along * confDir[1] + ortho * sigDir[1];
    const lb = baseLinear[2] + confNoise * confDir[2] + along * confDir[2] + ortho * sigDir[2];

    const color: RGB = {
      r: linearToSrgb(clamp01(lr)),
      g: linearToSrgb(clamp01(lg)),
      b: linearToSrgb(clamp01(lb)),
    };

    return { ...d, color, inA: cls.inA, inB: cls.inB };
  });
}
