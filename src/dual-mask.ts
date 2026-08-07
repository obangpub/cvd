/**
 * Dual figure mask: two characters rendered concentrically into a single
 * coordinate space, classified independently. A dot may lie in mask A,
 * mask B, both, or neither.
 *
 * Concentric overlay is the natural fit for the dual-encoding scheme in
 * dual-color.ts: the two encodings live on orthogonal axes of color
 * space, so a single dot can carry both signals at the same screen
 * position.
 */

import { createFigureMask } from "./mask";
import type { FigureMask, MaskOptions } from "./mask";

export interface DualMaskClass {
  inA: boolean;
  inB: boolean;
}

export interface DualFigureMask {
  /** The character rendered into mask A. */
  characterA: string;
  /** The character rendered into mask B. */
  characterB: string;
  /** Mask bitmap width. */
  width: number;
  /** Mask bitmap height. */
  height: number;
  /** Underlying single-character mask for A (exposed so callers can render reveal overlays). */
  maskA: FigureMask;
  /** Underlying single-character mask for B. */
  maskB: FigureMask;
  /** Classify a pixel coordinate by mask membership. */
  classify(x: number, y: number): DualMaskClass;
}

/**
 * Build a dual mask from two characters. Both characters are rendered at
 * the same center, in the same coordinate space. Callers control whether
 * the two glyphs are distinguishable (e.g., choose contrasting digits or
 * a digit + a letter, avoid pairs whose ink overlaps almost entirely).
 */
export function createDualFigureMask(
  characterA: string,
  characterB: string,
  opts: Partial<MaskOptions> = {},
): DualFigureMask {
  const maskA = createFigureMask(characterA, opts);
  const maskB = createFigureMask(characterB, opts);

  return {
    characterA,
    characterB,
    width: maskA.width,
    height: maskA.height,
    maskA,
    maskB,
    classify(x: number, y: number): DualMaskClass {
      return {
        inA: maskA.contains(x, y),
        inB: maskB.contains(x, y),
      };
    },
  };
}
