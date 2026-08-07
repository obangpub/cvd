/**
 * Dual-figure plate orchestration.
 *
 * Two-tier accept/reject:
 *
 *   - Layout tier: regenerate dot packing until each mask has enough
 *     dots AND those dots form a coherent connected shape (not
 *     scattered fragments). Color-rolling can't fix bad layout —
 *     a thin stroke that landed in a sparse cell will read as
 *     disconnected pieces no matter what color the dots take.
 *
 *   - Color tier: with a good layout in hand, build the spatial
 *     neighbor index once, then re-roll color assignment up to N
 *     times trying to satisfy the per-view visibility bounds. If no
 *     color roll passes, retry the layout — sometimes the dot
 *     distribution interacts poorly with the color signal even when
 *     the layout looks fine on its own.
 *
 * Total work budget is bounded: maxLayoutAttempts × maxColorAttempts.
 * The neighbor index amortizes color rolls to O(n·K) each, so the
 * combined loop stays fast even at large budgets.
 */

import type { RGB, DeficiencyType } from "./cvd";
import { simulateCVD } from "./cvd";
import { packDots } from "./dots";
import type { Dot } from "./dots";
import { createDualFigureMask } from "./dual-mask";
import type { DualFigureMask } from "./dual-mask";
import { colorDualDots } from "./dual-color";
import type { DualColoredDot, DualPlateColorOptions } from "./dual-color";
import { scoreDualPlate, buildDualNeighborIndex } from "./dual-score";
import type { DualVisibilityScore } from "./dual-score";

export interface LayoutQuality {
  /** Count of dots whose centers fall inside mask A. */
  aDotCount: number;
  /** Count of dots whose centers fall inside mask B. */
  bDotCount: number;
  /** Fraction of in-A dots that belong to the single largest connected
   *  component (edges defined by spatial proximity). 1.0 = one
   *  contiguous shape; lower values indicate the mask region was
   *  broken up across sparse dot cells. */
  aLargestComponentFraction: number;
  /** Same for mask B. */
  bLargestComponentFraction: number;
}

export interface DualPlateResult {
  characterA: string;
  characterB: string;
  deficiency: DeficiencyType;
  dots: DualColoredDot[];
  mask: DualFigureMask;
  size: number;
  /** Number of color rolls on the accepted layout. */
  attempts: number;
  /** Number of layout regenerations needed before accepting one. */
  layoutAttempts: number;
  score: DualVisibilityScore;
  layoutQuality: LayoutQuality;
}

export interface DualAcceptCriteria {
  /** Minimum signal ΔE for figure A in trichromat view. Default 8.0. */
  aSigTriMin?: number;
  /** Maximum signal ΔE for figure A in dichromat view. Default 4.0. */
  aSigDiMax?: number;
  /** Minimum signal ΔE for figure B in dichromat view. Default 8.0. */
  bSigDiMin?: number;
  /** Maximum SNR for figure B in trichromat view. Default 1.6. */
  bSnrTriMax?: number;
  /** Minimum dot count per mask before a layout is considered usable. */
  minDotCount?: number;
  /** Minimum fraction of in-mask dots in the largest connected
   *  component. Below this, the mask shape is fragmented and the
   *  layout is rejected. Default 0.85. */
  minComponentFraction?: number;
}

export interface DualPlateOptions extends DualAcceptCriteria {
  size?: number;
  deficiency: DeficiencyType;
  characterA: string;
  characterB: string;
  /** Maximum color-roll attempts per layout. Default 40. */
  maxAttempts?: number;
  /** Maximum layout regenerations. Default 5. */
  maxLayoutAttempts?: number;
  /** Override default color parameters. */
  colorOptions?: Partial<Omit<DualPlateColorOptions, "deficiency">>;
}

/**
 * Largest connected component fraction for a subset of dots, with
 * spatial proximity as the edge relation. Two dots are considered
 * adjacent when their center-to-center distance is within
 * (r_i + r_j) * proximityFactor — close enough to be in the same
 * packed run, loose enough to bridge the packing's natural gaps.
 *
 * Uses union-find. O(n²) in the subset size, but the subset is just
 * the in-mask dots (typically a few hundred even on dense plates).
 */
function largestComponentFraction(
  subset: DualColoredDot[],
  proximityFactor: number = 1.5,
): number {
  const n = subset.length;
  if (n === 0) return 0;
  if (n === 1) return 1;

  const parent = new Array(n);
  for (let i = 0; i < n; i++) parent[i] = i;
  function find(i: number): number {
    while (parent[i] !== i) {
      parent[i] = parent[parent[i]];
      i = parent[i];
    }
    return i;
  }
  function union(i: number, j: number): void {
    const ri = find(i);
    const rj = find(j);
    if (ri !== rj) parent[ri] = rj;
  }

  for (let i = 0; i < n; i++) {
    const di = subset[i]!;
    for (let j = i + 1; j < n; j++) {
      const dj = subset[j]!;
      const reach = (di.radius + dj.radius) * proximityFactor;
      const dx = di.x - dj.x;
      const dy = di.y - dj.y;
      if (dx * dx + dy * dy <= reach * reach) union(i, j);
    }
  }

  const counts = new Map<number, number>();
  for (let i = 0; i < n; i++) {
    const r = find(i);
    counts.set(r, (counts.get(r) ?? 0) + 1);
  }
  let max = 0;
  for (const c of counts.values()) if (c > max) max = c;
  return max / n;
}

export function evaluateLayoutQuality(
  dots: DualColoredDot[],
): LayoutQuality {
  const inA = dots.filter((d) => d.inA);
  const inB = dots.filter((d) => d.inB);
  return {
    aDotCount: inA.length,
    bDotCount: inB.length,
    aLargestComponentFraction: largestComponentFraction(inA),
    bLargestComponentFraction: largestComponentFraction(inB),
  };
}

export function generateAcceptedDualPlate(
  opts: DualPlateOptions,
): DualPlateResult {
  const size = opts.size ?? 500;
  const aSigTriMin = opts.aSigTriMin ?? 8.0;
  const aSigDiMax = opts.aSigDiMax ?? 4.0;
  const bSigDiMin = opts.bSigDiMin ?? 8.0;
  const bSnrTriMax = opts.bSnrTriMax ?? 1.6;
  const minDotCount = opts.minDotCount ?? 80;
  const minComponentFraction = opts.minComponentFraction ?? 0.85;
  const maxAttempts = opts.maxAttempts ?? 40;
  const maxLayoutAttempts = opts.maxLayoutAttempts ?? 5;

  const radius = size / 2;
  const cx = radius;
  const cy = radius;

  const mask = createDualFigureMask(opts.characterA, opts.characterB, {
    width: size,
    height: size,
  });

  function colorScore(dots: Dot[]): {
    colored: DualColoredDot[];
    score: DualVisibilityScore;
    neighborIndex: ReturnType<typeof buildDualNeighborIndex>;
  } {
    const colored = colorDualDots(dots, mask, {
      deficiency: opts.deficiency,
      ...opts.colorOptions,
    });
    const neighborIndex = buildDualNeighborIndex(colored);
    const score = scoreDualPlate(colored, opts.deficiency, neighborIndex);
    return { colored, score, neighborIndex };
  }

  function combinedMargin(s: DualVisibilityScore): number {
    return Math.min(
      (s.aSigTri - aSigTriMin) / aSigTriMin,
      (aSigDiMax - s.aSigDi) / aSigDiMax,
      (s.bSigDi - bSigDiMin) / bSigDiMin,
      (bSnrTriMax - s.bSnrTri) / bSnrTriMax,
    );
  }

  function colorPassed(s: DualVisibilityScore): boolean {
    return (
      s.aSigTri >= aSigTriMin &&
      s.aSigDi <= aSigDiMax &&
      s.bSigDi >= bSigDiMin &&
      s.bSnrTri <= bSnrTriMax
    );
  }

  function layoutPassed(q: LayoutQuality): boolean {
    return (
      q.aDotCount >= minDotCount &&
      q.bDotCount >= minDotCount &&
      q.aLargestComponentFraction >= minComponentFraction &&
      q.bLargestComponentFraction >= minComponentFraction
    );
  }

  let bestColored: DualColoredDot[] | null = null;
  let bestScore: DualVisibilityScore | null = null;
  let bestLayoutQuality: LayoutQuality | null = null;
  let bestCombined = -Infinity;
  let bestColorAttempts = 0;
  let totalLayoutAttempts = 0;

  for (
    let layoutAttempt = 1;
    layoutAttempt <= maxLayoutAttempts;
    layoutAttempt++
  ) {
    totalLayoutAttempts = layoutAttempt;

    const dots = packDots({
      cx,
      cy,
      plateRadius: radius * 0.92,
      minRadius: size * 0.008,
      maxRadius: size * 0.024,
      padding: size * 0.001,
      maxAttempts: 60_000,
    });

    // First color roll doubles as the layout-quality probe — we need
    // a colored dot set to know mask membership.
    const first = colorScore(dots);
    const layoutQuality = evaluateLayoutQuality(first.colored);

    if (!layoutPassed(layoutQuality)) {
      // Layout itself is bad. Don't waste color rolls — track the
      // best layout-and-color combination we've seen so we can return
      // something if no layout ever passes, then move on.
      const margin = combinedMargin(first.score);
      if (margin > bestCombined) {
        bestCombined = margin;
        bestColored = first.colored;
        bestScore = first.score;
        bestLayoutQuality = layoutQuality;
        bestColorAttempts = 1;
      }
      continue;
    }

    // Layout is acceptable. Run the color accept/reject inner loop.
    let layoutBestColored = first.colored;
    let layoutBestScore = first.score;
    let layoutBestCombined = combinedMargin(first.score);

    if (colorPassed(first.score)) {
      return {
        characterA: opts.characterA,
        characterB: opts.characterB,
        deficiency: opts.deficiency,
        dots: first.colored,
        mask,
        size,
        attempts: 1,
        layoutAttempts: layoutAttempt,
        score: first.score,
        layoutQuality,
      };
    }

    for (let attempt = 2; attempt <= maxAttempts; attempt++) {
      const colored = colorDualDots(dots, mask, {
        deficiency: opts.deficiency,
        ...opts.colorOptions,
      });
      const score = scoreDualPlate(
        colored,
        opts.deficiency,
        first.neighborIndex,
      );

      if (colorPassed(score)) {
        return {
          characterA: opts.characterA,
          characterB: opts.characterB,
          deficiency: opts.deficiency,
          dots: colored,
          mask,
          size,
          attempts: attempt,
          layoutAttempts: layoutAttempt,
          score,
          layoutQuality,
        };
      }

      const margin = combinedMargin(score);
      if (margin > layoutBestCombined) {
        layoutBestCombined = margin;
        layoutBestColored = colored;
        layoutBestScore = score;
      }
    }

    // Inner color loop exhausted on this layout. Compare its best to
    // the running overall best across all layouts so far.
    if (layoutBestCombined > bestCombined) {
      bestCombined = layoutBestCombined;
      bestColored = layoutBestColored;
      bestScore = layoutBestScore;
      bestLayoutQuality = layoutQuality;
      bestColorAttempts = maxAttempts;
    }
    // Try another layout.
  }

  // Exhausted all layout attempts without a clean pass. Return the
  // best plate we found across all layouts.
  return {
    characterA: opts.characterA,
    characterB: opts.characterB,
    deficiency: opts.deficiency,
    dots: bestColored!,
    mask,
    size,
    attempts: bestColorAttempts,
    layoutAttempts: totalLayoutAttempts,
    score: bestScore!,
    layoutQuality: bestLayoutQuality!,
  };
}

function rgbToCSS(c: RGB): string {
  return `rgb(${Math.round(c.r * 255)},${Math.round(c.g * 255)},${Math.round(c.b * 255)})`;
}

/**
 * Draw a dual plate onto a canvas. Optionally simulate the target
 * deficiency. Optionally overlay one or both mask outlines for the
 * reveal interaction.
 */
export interface DrawDualPlateOptions {
  simulate?: boolean;
  /** Tint dots in mask A with a translucent outline color (reveal). */
  revealA?: boolean;
  /** Tint dots in mask B with a translucent outline color (reveal). */
  revealB?: boolean;
}

export function drawDualPlate(
  ctx: CanvasRenderingContext2D,
  plate: DualPlateResult,
  opts: DrawDualPlateOptions = {},
): void {
  const { size, dots, deficiency } = plate;
  const { simulate = false, revealA = false, revealB = false } = opts;

  ctx.clearRect(0, 0, size, size);
  ctx.fillStyle = "#222";
  ctx.fillRect(0, 0, size, size);

  const cx = size / 2;
  const cy = size / 2;
  const plateRadius = size / 2;

  ctx.save();
  ctx.beginPath();
  ctx.arc(cx, cy, plateRadius, 0, Math.PI * 2);
  ctx.clip();

  ctx.fillStyle = "#333";
  ctx.fillRect(0, 0, size, size);

  for (const dot of dots) {
    const color = simulate ? simulateCVD(dot.color, deficiency) : dot.color;
    ctx.beginPath();
    ctx.arc(dot.x, dot.y, dot.radius, 0, Math.PI * 2);
    ctx.fillStyle = rgbToCSS(color);
    ctx.fill();

    if ((revealA && dot.inA) || (revealB && dot.inB)) {
      ctx.beginPath();
      ctx.arc(dot.x, dot.y, dot.radius + 0.5, 0, Math.PI * 2);
      ctx.lineWidth = 1;
      ctx.strokeStyle =
        revealA && dot.inA
          ? "rgba(255, 255, 255, 0.55)"
          : "rgba(0, 0, 0, 0.55)";
      ctx.stroke();
    }
  }

  ctx.restore();
}
