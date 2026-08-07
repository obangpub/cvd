/**
 * Standalone exploration page for dual-figure plates: one image visible
 * to trichromats, another visible to a target dichromat, rendered into
 * the same concentric dot field.
 *
 * Kept separate from the main test app — this is a sandbox, not yet a
 * feature of the test flow.
 */

import "./style.css";
import type { DeficiencyType } from "./cvd";
import { generateAcceptedDualPlate, drawDualPlate } from "./dual-plate";
import type { DualPlateResult } from "./dual-plate";
import { DEFAULTS_BY_DEFICIENCY } from "./dual-color";

interface Controls {
  charA: HTMLInputElement;
  charB: HTMLInputElement;
  deficiency: HTMLSelectElement;
  confAmp: HTMLInputElement;
  alongOff: HTMLInputElement;
  orthoOff: HTMLInputElement;
  regenerate: HTMLButtonElement;
  revealA: HTMLButtonElement;
  revealB: HTMLButtonElement;
}

interface Canvases {
  tri: HTMLCanvasElement;
  sim: HTMLCanvasElement;
}

interface Readouts {
  attempts: HTMLElement;
  layoutAttempts: HTMLElement;
  aDots: HTMLElement;
  bDots: HTMLElement;
  aComp: HTMLElement;
  bComp: HTMLElement;
  aSigTri: HTMLElement;
  aSigDi: HTMLElement;
  bSigDi: HTMLElement;
  bSnrTri: HTMLElement;
}

let currentPlate: DualPlateResult | null = null;
let revealA = false;
let revealB = false;

function mount(): {
  controls: Controls;
  canvases: Canvases;
  readouts: Readouts;
} {
  const app = document.getElementById("app")!;
  app.innerHTML = `
    <div class="dual-page">
      <header class="dual-header">
        <h1>Dual-figure plate (exploration)</h1>
        <p class="dual-sub">
          One plate. Trichromats read character A; the target dichromat reads
          character B. The two encodings live on orthogonal axes of color
          space, so a single dot can carry both signals at once.
        </p>
      </header>

      <section class="dual-controls">
        <label>
          A (trichromat)
          <input id="char-a" type="text" maxlength="1" value="3" />
        </label>
        <label>
          B (dichromat)
          <input id="char-b" type="text" maxlength="1" value="5" />
        </label>
        <label>
          Deficiency
          <select id="deficiency">
            <option value="protanopia">protanopia</option>
            <option value="deuteranopia" selected>deuteranopia</option>
            <option value="tritanopia">tritanopia</option>
          </select>
        </label>
        <label>
          Confusion noise
          <input id="conf-amp" type="number" step="0.01" min="0" max="0.5" value="0.18" />
        </label>
        <label>
          Along-d offset (A)
          <input id="along-off" type="number" step="0.01" min="0" max="0.6" value="0.45" />
        </label>
        <label>
          Orthogonal offset (B)
          <input id="ortho-off" type="number" step="0.01" min="0" max="0.3" value="0.14" />
        </label>
        <button id="regenerate" type="button">Regenerate</button>
      </section>

      <section class="dual-canvases">
        <figure>
          <figcaption>Trichromat view (should read A)</figcaption>
          <canvas id="canvas-tri" width="500" height="500"></canvas>
        </figure>
        <figure>
          <figcaption>Simulated dichromat view (should read B)</figcaption>
          <canvas id="canvas-sim" width="500" height="500"></canvas>
        </figure>
      </section>

      <section class="dual-readouts">
        <span>Layouts: <strong id="readout-layouts">-</strong></span>
        <span>Colors: <strong id="readout-attempts">-</strong></span>
        <span>A dots: <strong id="readout-a-dots">-</strong></span>
        <span>B dots: <strong id="readout-b-dots">-</strong></span>
        <span>A comp: <strong id="readout-a-comp">-</strong></span>
        <span>B comp: <strong id="readout-b-comp">-</strong></span>
        <span>aSigTri (ΔE): <strong id="readout-a-tri">-</strong></span>
        <span>aSigDi (ΔE): <strong id="readout-a-di">-</strong></span>
        <span>bSigDi (ΔE): <strong id="readout-b-di">-</strong></span>
        <span>bSnrTri: <strong id="readout-b-tri">-</strong></span>
        <button id="reveal-a" type="button">Reveal A</button>
        <button id="reveal-b" type="button">Reveal B</button>
      </section>

      <section class="dual-notes">
        <h2>How to read the numbers</h2>
        <p>
          Signals are mean CIE Lab ΔE between in-mask dots and their
          K nearest out-of-mask spatial neighbors. ΔE ≈ 2 is at the
          just-noticeable-difference threshold; ΔE ≈ 5+ is clearly
          perceptible.
        </p>
        <p>
          <strong>aSigTri</strong> — figure A's contrast for trichromats.
          Want ≥ 8. <strong>aSigDi</strong> — figure A for dichromats.
          Want ≤ 4 (small enough not to compete with B).
        </p>
        <p>
          <strong>bSigDi</strong> — figure B's contrast for dichromats.
          Want ≥ 8 (clearly readable). <strong>bSnrTri</strong> —
          signal/noise for figure B in trichromat view; want ≤ 1.6
          (some leakage acceptable — viewers still read A as the
          dominant image).
        </p>
        <p>
          The generator first checks <strong>layout quality</strong>
          (per-mask dot count and largest-connected-component fraction
          — does the digit's strokes form a coherent shape or scatter
          into fragments?). On a bad layout it regenerates the
          packing; on a good layout it re-rolls colors up to 40
          times. Up to 5 layout regenerations per plate. If nothing
          passes, you'll see the best attempt by margin.
        </p>
      </section>
    </div>
  `;

  return {
    controls: {
      charA: document.getElementById("char-a") as HTMLInputElement,
      charB: document.getElementById("char-b") as HTMLInputElement,
      deficiency: document.getElementById("deficiency") as HTMLSelectElement,
      confAmp: document.getElementById("conf-amp") as HTMLInputElement,
      alongOff: document.getElementById("along-off") as HTMLInputElement,
      orthoOff: document.getElementById("ortho-off") as HTMLInputElement,
      regenerate: document.getElementById("regenerate") as HTMLButtonElement,
      revealA: document.getElementById("reveal-a") as HTMLButtonElement,
      revealB: document.getElementById("reveal-b") as HTMLButtonElement,
    },
    canvases: {
      tri: document.getElementById("canvas-tri") as HTMLCanvasElement,
      sim: document.getElementById("canvas-sim") as HTMLCanvasElement,
    },
    readouts: {
      attempts: document.getElementById("readout-attempts")!,
      layoutAttempts: document.getElementById("readout-layouts")!,
      aDots: document.getElementById("readout-a-dots")!,
      bDots: document.getElementById("readout-b-dots")!,
      aComp: document.getElementById("readout-a-comp")!,
      bComp: document.getElementById("readout-b-comp")!,
      aSigTri: document.getElementById("readout-a-tri")!,
      aSigDi: document.getElementById("readout-a-di")!,
      bSigDi: document.getElementById("readout-b-di")!,
      bSnrTri: document.getElementById("readout-b-tri")!,
    },
  };
}

function regenerate(controls: Controls): DualPlateResult {
  const deficiency = controls.deficiency.value as DeficiencyType;
  const characterA = (controls.charA.value || "3").slice(0, 1);
  const characterB = (controls.charB.value || "5").slice(0, 1);
  const defaults = DEFAULTS_BY_DEFICIENCY[deficiency];

  const plate = generateAcceptedDualPlate({
    characterA,
    characterB,
    deficiency,
    size: 500,
    colorOptions: {
      confusionAmplitude:
        parseFloat(controls.confAmp.value) || defaults.confusionAmplitude,
      alongOffset:
        parseFloat(controls.alongOff.value) || defaults.alongOffset,
      orthoOffset:
        parseFloat(controls.orthoOff.value) || defaults.orthoOffset,
    },
  });

  return plate;
}

/**
 * Snap the parameter sliders to the per-deficiency defaults. Called
 * when the user changes the deficiency dropdown — each axis has its
 * own gamut headroom and perceptual sensitivity, so a single set of
 * numbers doesn't fit all three. The user can still override by
 * editing the slider values directly.
 */
function applyDeficiencyDefaults(controls: Controls): void {
  const deficiency = controls.deficiency.value as DeficiencyType;
  const d = DEFAULTS_BY_DEFICIENCY[deficiency];
  controls.confAmp.value = d.confusionAmplitude.toFixed(2);
  controls.alongOff.value = d.alongOffset.toFixed(2);
  controls.orthoOff.value = d.orthoOffset.toFixed(2);
}

const ALPHANUMERIC = "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";

/**
 * Characters that look alike when rendered as a sparse dot field, so
 * pairing them across the two figures would defeat the "different
 * image per viewer" goal — the viewer can't tell whether they're
 * reading A or B. Each row is a group of mutually-confusable
 * characters; a randomly-chosen pair (a, b) is rejected if both
 * belong to the same row.
 */
const LOOKALIKE_GROUPS: string[][] = [
  ["B", "8"],
  ["O", "0", "D", "Q"],
  ["I", "1", "L", "T", "J"],
  ["S", "5"],
  ["G", "6", "C"],
  ["Z", "2"],
  ["M", "N", "H"],
  ["U", "V", "Y"],
  ["E", "F"],
  ["P", "R"],
  ["K", "X"],
];

const GROUP_OF = new Map<string, number>();
LOOKALIKE_GROUPS.forEach((group, idx) => {
  for (const c of group) GROUP_OF.set(c, idx);
});

function areConfusable(a: string, b: string): boolean {
  if (a === b) return true;
  const ga = GROUP_OF.get(a);
  const gb = GROUP_OF.get(b);
  return ga !== undefined && ga === gb;
}

function randomAlphanumeric(): string {
  return ALPHANUMERIC[Math.floor(Math.random() * ALPHANUMERIC.length)]!;
}

function randomizeCharacters(controls: Controls): void {
  const a = randomAlphanumeric();
  let b = randomAlphanumeric();
  // Reject pairs that share a lookalike group. The pool is large
  // enough that this nearly always succeeds on the first retry.
  let safety = 50;
  while (areConfusable(a, b) && safety-- > 0) {
    b = randomAlphanumeric();
  }
  controls.charA.value = a;
  controls.charB.value = b;
}

function redraw(canvases: Canvases): void {
  if (!currentPlate) return;
  const ctxTri = canvases.tri.getContext("2d")!;
  const ctxSim = canvases.sim.getContext("2d")!;
  drawDualPlate(ctxTri, currentPlate, {
    simulate: false,
    revealA,
    revealB,
  });
  drawDualPlate(ctxSim, currentPlate, {
    simulate: true,
    revealA,
    revealB,
  });
}

function updateReadouts(readouts: Readouts, plate: DualPlateResult): void {
  readouts.attempts.textContent = String(plate.attempts);
  readouts.layoutAttempts.textContent = String(plate.layoutAttempts);
  readouts.aDots.textContent = String(plate.layoutQuality.aDotCount);
  readouts.bDots.textContent = String(plate.layoutQuality.bDotCount);
  readouts.aComp.textContent =
    plate.layoutQuality.aLargestComponentFraction.toFixed(2);
  readouts.bComp.textContent =
    plate.layoutQuality.bLargestComponentFraction.toFixed(2);
  readouts.aSigTri.textContent = plate.score.aSigTri.toFixed(1);
  readouts.aSigDi.textContent = plate.score.aSigDi.toFixed(1);
  readouts.bSigDi.textContent = plate.score.bSigDi.toFixed(1);
  readouts.bSnrTri.textContent = plate.score.bSnrTri.toFixed(2);

  const tintAbove = (el: HTMLElement, v: number, threshold: number): void => {
    el.style.color = v >= threshold ? "#7dd87d" : "#e08c8c";
  };
  const tintBelow = (el: HTMLElement, v: number, threshold: number): void => {
    el.style.color = v <= threshold ? "#7dd87d" : "#e08c8c";
  };
  tintAbove(readouts.aDots, plate.layoutQuality.aDotCount, 80);
  tintAbove(readouts.bDots, plate.layoutQuality.bDotCount, 80);
  tintAbove(readouts.aComp, plate.layoutQuality.aLargestComponentFraction, 0.85);
  tintAbove(readouts.bComp, plate.layoutQuality.bLargestComponentFraction, 0.85);
  tintAbove(readouts.aSigTri, plate.score.aSigTri, 8.0);
  tintBelow(readouts.aSigDi, plate.score.aSigDi, 4.0);
  tintAbove(readouts.bSigDi, plate.score.bSigDi, 8.0);
  tintBelow(readouts.bSnrTri, plate.score.bSnrTri, 1.6);
}

const { controls, canvases, readouts } = mount();

function runRegenerate(): void {
  currentPlate = regenerate(controls);
  updateReadouts(readouts, currentPlate);
  redraw(canvases);
}

controls.regenerate.addEventListener("click", () => {
  randomizeCharacters(controls);
  runRegenerate();
});

controls.deficiency.addEventListener("change", () => {
  applyDeficiencyDefaults(controls);
  runRegenerate();
});

controls.revealA.addEventListener("click", () => {
  revealA = !revealA;
  controls.revealA.textContent = revealA ? "Hide A" : "Reveal A";
  redraw(canvases);
});

controls.revealB.addEventListener("click", () => {
  revealB = !revealB;
  controls.revealB.textContent = revealB ? "Hide B" : "Reveal B";
  redraw(canvases);
});

runRegenerate();
