/**
 * Dual-figure visibility scoring.
 *
 * For each figure (A and B) and each view (trichromat / simulated
 * dichromat) we compute two numbers in CIE Lab units:
 *
 *   signal = mean ΔE between in-mask dots and their K nearest
 *            out-of-mask spatial neighbors.
 *   noise  = mean ΔE between out-of-mask dots and their K nearest
 *            other-out-of-mask spatial neighbors.
 *
 * From those, per-partition SNR = signal / max(noise, 0.1).
 *
 * Pass criteria mix absolute signal magnitudes (ΔE perceptibility)
 * with masking SNR:
 *
 *   aSigTri >= ~6   (A clearly visible to trichromat — well above JND)
 *   aSigDi  <= ~3   (A perceptually hidden from dichromat — near JND)
 *   bSigDi  >= ~4.5 (B perceptible to dichromat — above JND)
 *   bSnrTri <= ~1.3 (B's signal sits inside the chromatic noise)
 *
 * SNR alone is not enough on its own: when the off-target view has
 * almost no chromatic variance (B's noise in the dichromat view
 * collapses to ≈ 0), SNR explodes even when the signal magnitude is
 * sub-just-noticeable. We need both a minimum signal magnitude AND
 * masking SNR.
 *
 * Spatial-neighbor precomputation
 * -------------------------------
 * The K-nearest lookups are O(n²) in the dot count and dominate the
 * scoring cost. The mask and dot layout are fixed across an accept /
 * reject session, so we precompute neighbor index lists once (via
 * buildDualNeighborIndex) and reuse them on every color reroll.
 */

import type { DeficiencyType } from "./cvd";
import { simulateCVD } from "./cvd";
import { rgbToLab } from "./score";
import type { Lab } from "./score";
import type { DualColoredDot } from "./dual-color";

export interface DualVisibilityScore {
  /** Signal ΔE for figure A in trichromat view — want high (clearly visible). */
  aSigTri: number;
  /** Signal ΔE for figure A in dichromat view — want low (hidden). */
  aSigDi: number;
  /** Signal ΔE for figure B in dichromat view — want high (visible). */
  bSigDi: number;
  /** Signal ΔE for figure B in trichromat view — want around noise level (hidden). */
  bSigTri: number;
  /** SNR for figure A in trichromat view. */
  aSnrTri: number;
  /** SNR for figure A in dichromat view. */
  aSnrDi: number;
  /** SNR for figure B in dichromat view. */
  bSnrDi: number;
  /** SNR for figure B in trichromat view — the masking criterion. */
  bSnrTri: number;
}

/**
 * Precomputed K-nearest spatial neighbor indices keyed by partition.
 *
 *   outsideOfA[i] = indices of dot i's K nearest neighbors that are !inA
 *   outsideOfB[i] = indices of dot i's K nearest neighbors that are !inB
 *
 * Each list is reused for both the signal pass (inA dots vs nearest
 * !inA neighbors) and the noise pass (!inA dots vs nearest other-!inA
 * neighbors), since the neighbor set is the same in both cases.
 */
export interface DualNeighborIndex {
  outsideOfA: number[][];
  outsideOfB: number[][];
}

function deltaE(a: Lab, b: Lab): number {
  return Math.sqrt(
    (a.L - b.L) ** 2 + (a.a - b.a) ** 2 + (a.b - b.b) ** 2,
  );
}

/**
 * For each dot, find the K nearest dots that fail the membership
 * predicate (i.e., are "outside" the partition). When the dot itself
 * is also outside, the list serves the noise computation; when inside,
 * it serves the signal computation.
 */
function buildOutsideNeighbors(
  dots: DualColoredDot[],
  insidePred: (d: DualColoredDot) => boolean,
  k: number,
): number[][] {
  const outsideIdx: number[] = [];
  for (let i = 0; i < dots.length; i++) {
    if (!insidePred(dots[i]!)) outsideIdx.push(i);
  }

  const result: number[][] = new Array(dots.length);
  for (let i = 0; i < dots.length; i++) {
    const fd = dots[i]!;
    const dists: { idx: number; dist2: number }[] = [];
    for (const j of outsideIdx) {
      if (j === i) continue;
      const od = dots[j]!;
      dists.push({
        idx: j,
        dist2: (fd.x - od.x) ** 2 + (fd.y - od.y) ** 2,
      });
    }
    dists.sort((a, b) => a.dist2 - b.dist2);
    result[i] = dists.slice(0, Math.min(k, dists.length)).map((n) => n.idx);
  }
  return result;
}

export function buildDualNeighborIndex(
  dots: DualColoredDot[],
  k: number = 6,
): DualNeighborIndex {
  return {
    outsideOfA: buildOutsideNeighbors(dots, (d) => d.inA, k),
    outsideOfB: buildOutsideNeighbors(dots, (d) => d.inB, k),
  };
}

/**
 * Given precomputed neighbor lists, compute mean ΔE between each
 * "inside" dot (predicate true) and its precomputed nearest "outside"
 * neighbors — the signal contribution.
 */
function meanSignal(
  dots: DualColoredDot[],
  insidePred: (d: DualColoredDot) => boolean,
  neighbors: number[][],
  labs: Lab[],
): number {
  let sum = 0;
  let count = 0;
  for (let i = 0; i < dots.length; i++) {
    if (!insidePred(dots[i]!)) continue;
    const ns = neighbors[i]!;
    if (ns.length === 0) continue;
    let s = 0;
    for (const j of ns) s += deltaE(labs[i]!, labs[j]!);
    sum += s / ns.length;
    count++;
  }
  return count > 0 ? sum / count : 0;
}

/**
 * Mean ΔE between each "outside" dot and its precomputed nearest
 * other-"outside" neighbors — the noise contribution.
 */
function meanNoise(
  dots: DualColoredDot[],
  insidePred: (d: DualColoredDot) => boolean,
  neighbors: number[][],
  labs: Lab[],
): number {
  let sum = 0;
  let count = 0;
  for (let i = 0; i < dots.length; i++) {
    if (insidePred(dots[i]!)) continue;
    const ns = neighbors[i]!;
    if (ns.length === 0) continue;
    let s = 0;
    for (const j of ns) s += deltaE(labs[i]!, labs[j]!);
    sum += s / ns.length;
    count++;
  }
  return count > 0 ? sum / count : 0;
}

function snr(signal: number, noise: number): number {
  return signal / Math.max(noise, 0.1);
}

export function scoreDualPlate(
  dots: DualColoredDot[],
  deficiency: DeficiencyType,
  neighborIndex: DualNeighborIndex,
): DualVisibilityScore {
  const triLabs = dots.map((d) => rgbToLab(d.color));
  const diLabs = dots.map((d) => rgbToLab(simulateCVD(d.color, deficiency)));

  const inA = (d: DualColoredDot): boolean => d.inA;
  const inB = (d: DualColoredDot): boolean => d.inB;
  const nA = neighborIndex.outsideOfA;
  const nB = neighborIndex.outsideOfB;

  const aSigTri = meanSignal(dots, inA, nA, triLabs);
  const aNoiTri = meanNoise(dots, inA, nA, triLabs);
  const aSigDi = meanSignal(dots, inA, nA, diLabs);
  const aNoiDi = meanNoise(dots, inA, nA, diLabs);
  const bSigTri = meanSignal(dots, inB, nB, triLabs);
  const bNoiTri = meanNoise(dots, inB, nB, triLabs);
  const bSigDi = meanSignal(dots, inB, nB, diLabs);
  const bNoiDi = meanNoise(dots, inB, nB, diLabs);

  return {
    aSigTri,
    aSigDi,
    bSigDi,
    bSigTri,
    aSnrTri: snr(aSigTri, aNoiTri),
    aSnrDi: snr(aSigDi, aNoiDi),
    bSnrDi: snr(bSigDi, bNoiDi),
    bSnrTri: snr(bSigTri, bNoiTri),
  };
}
