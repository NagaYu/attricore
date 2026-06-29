/**
 * AttriCore — attribution model algorithms.
 *
 * This module is the mathematical heart of the engine. It is responsible for
 * two distinct, carefully separated jobs:
 *
 *   1. WEIGHTING — turning a conversion path into a vector of non-negative
 *      weights (one per touch) that always sums to exactly 1. This is where the
 *      five attribution models differ.
 *
 *   2. ALLOCATION — splitting an indivisible whole (one conversion, or a sum of
 *      revenue cents) across those weights *without losing or inventing a
 *      single unit*. This is done in integer space with the largest-remainder
 *      method so floating-point drift can never accumulate.
 *
 * Keeping these two concerns apart is what lets AttriCore promise that the
 * per-channel credit always re-sums to the grand total, byte for byte.
 */

import {
  AttributionModel,
  CV_SCALE,
  MS_PER_DAY,
  type ConversionPath,
  type RawTouch,
  type TouchCredit,
} from './types.js';

/* -------------------------------------------------------------------------- */
/* Weighting                                                                  */
/* -------------------------------------------------------------------------- */

/**
 * Compute the per-touch weight vector for a path under a given model.
 *
 * The returned array has exactly `path.touches.length` entries, every entry is
 * `>= 0`, and the entries sum to exactly `1` (subject only to IEEE-754
 * representation — see {@link normalize}).
 *
 * @param model         which attribution model to apply.
 * @param path          the conversion path being credited.
 * @param halfLifeDays  half-life, in days, used only by Time Decay.
 */
export function computeWeights(
  model: AttributionModel,
  path: ConversionPath,
  halfLifeDays: number,
): number[] {
  const touches: readonly RawTouch[] = path.touches;
  const n = touches.length;

  if (n === 0) {
    // Defensive: callers must never hand us an empty path, but if they do we
    // return an empty vector rather than dividing by zero.
    return [];
  }
  if (n === 1) {
    // Every model collapses to "all credit to the single touch".
    return [1];
  }

  switch (model) {
    case AttributionModel.FirstClick:
      return firstClickWeights(n);
    case AttributionModel.LastClick:
      return lastClickWeights(n);
    case AttributionModel.Linear:
      return linearWeights(n);
    case AttributionModel.TimeDecay:
      return timeDecayWeights(touches, path.conversionTime, halfLifeDays);
    case AttributionModel.PositionBased:
      return positionBasedWeights(n);
    default: {
      // Exhaustiveness guard — if a new model is added to the enum and not
      // handled above, TypeScript will flag `_exhaustive` as an error.
      const _exhaustive: never = model;
      throw new Error(`Unsupported attribution model: ${String(_exhaustive)}`);
    }
  }
}

/** First Click: 100% to index 0. */
function firstClickWeights(n: number): number[] {
  const w = new Array<number>(n).fill(0);
  w[0] = 1;
  return w;
}

/** Last Click: 100% to the final index. */
function lastClickWeights(n: number): number[] {
  const w = new Array<number>(n).fill(0);
  w[n - 1] = 1;
  return w;
}

/** Linear: 1/n to every touch. */
function linearWeights(n: number): number[] {
  const share = 1 / n;
  return new Array<number>(n).fill(share);
}

/**
 * Time Decay: each touch is weighted by an exponential of its temporal
 * distance from the conversion, then the vector is normalized to sum to 1.
 *
 * weight_i ∝ 2 ^ ( -Δdays_i / halfLifeDays )
 *
 * where Δdays_i is the number of days between touch i and the conversion. A
 * touch exactly at conversion time has Δ = 0 and raw weight 1; a touch one
 * half-life earlier has raw weight 0.5; two half-lives earlier, 0.25; and so
 * on. The half-life is clamped to a small positive number so we never divide
 * by zero or take 2^-∞.
 */
function timeDecayWeights(
  touches: readonly RawTouch[],
  conversionTime: number,
  halfLifeDays: number,
): number[] {
  const safeHalfLife = halfLifeDays > 0 ? halfLifeDays : Number.EPSILON;
  const raw = touches.map((t) => {
    // Distance is never negative: a touch cannot occur after its conversion in
    // a well-formed path, but we guard with Math.max to be safe.
    const deltaMs = Math.max(0, conversionTime - t.timestamp);
    const deltaDays = deltaMs / MS_PER_DAY;
    const exponent = -deltaDays / safeHalfLife;
    return Math.pow(2, exponent);
  });
  return normalize(raw);
}

/**
 * Position Based (a.k.a. U-shaped): the first and last touch each receive 40%
 * and the remaining 20% is spread evenly across the middle touches.
 *
 * Special cases (n === 1 and n === 2) are handled in {@link computeWeights}
 * before we ever get here, so by construction `n >= 3` in this function.
 */
function positionBasedWeights(n: number): number[] {
  const FIRST = 0.4;
  const LAST = 0.4;
  const MIDDLE_TOTAL = 0.2;

  const w = new Array<number>(n).fill(0);
  w[0] = FIRST;
  w[n - 1] = LAST;

  const middleCount = n - 2;
  const middleShare = MIDDLE_TOTAL / middleCount;
  for (let i = 1; i < n - 1; i += 1) {
    w[i] = middleShare;
  }
  return w;
}

/**
 * Scale a vector of non-negative raw weights so it sums to exactly 1.
 *
 * If the input sums to zero (e.g. every raw weight underflowed to 0), we fall
 * back to a uniform distribution so credit is still conserved rather than lost.
 */
function normalize(raw: readonly number[]): number[] {
  let total = 0;
  for (const value of raw) {
    total += value;
  }
  if (total <= 0 || !Number.isFinite(total)) {
    const share = raw.length > 0 ? 1 / raw.length : 0;
    return new Array<number>(raw.length).fill(share);
  }
  return raw.map((value) => value / total);
}

/* -------------------------------------------------------------------------- */
/* Allocation                                                                 */
/* -------------------------------------------------------------------------- */

/**
 * Distribute an integer `total` across the given `weights` such that:
 *
 *   - every returned part is a non-negative integer,
 *   - the parts sum to *exactly* `total`, and
 *   - the parts are as close as possible to `total * weight_i`.
 *
 * This is the classic largest-remainder (Hamilton) apportionment method. We
 * first hand out the floor of each ideal share, then distribute the leftover
 * units one at a time to the entries with the biggest fractional remainder.
 * Ties are broken by index so the result is fully deterministic.
 *
 * Because both conversion credit (scaled by {@link CV_SCALE}) and revenue
 * (in cents) are funneled through this single function, AttriCore can
 * guarantee that summing every channel's credit reproduces the original whole
 * with zero drift — no matter how many paths, channels, or models are mixed.
 */
export function allocateExact(total: number, weights: readonly number[]): number[] {
  const n = weights.length;
  const parts = new Array<number>(n).fill(0);

  if (n === 0) {
    return parts;
  }

  // Normalize defensively in case a caller passes un-normalized weights.
  let weightSum = 0;
  for (const w of weights) {
    weightSum += w > 0 ? w : 0;
  }

  const rounded = Math.round(total);
  if (rounded === 0) {
    return parts;
  }

  if (weightSum <= 0 || !Number.isFinite(weightSum)) {
    // No usable weights: assign everything to the first slot to conserve units.
    parts[0] = rounded;
    return parts;
  }

  // Sign handling: largest-remainder is defined for non-negative totals, so we
  // work with the magnitude and reapply the sign at the end. Revenue and CV
  // credit are always non-negative in practice, but this keeps the helper
  // mathematically total.
  const sign = rounded < 0 ? -1 : 1;
  const magnitude = Math.abs(rounded);

  const remainders: Array<{ index: number; remainder: number }> = [];
  let assigned = 0;

  for (let i = 0; i < n; i += 1) {
    const safeWeight = weights[i]! > 0 ? weights[i]! : 0;
    const ideal = (magnitude * safeWeight) / weightSum;
    const floor = Math.floor(ideal);
    parts[i] = floor;
    assigned += floor;
    remainders.push({ index: i, remainder: ideal - floor });
  }

  let leftover = magnitude - assigned;

  // Distribute the remaining whole units to the largest fractional remainders.
  remainders.sort((a, b) => {
    if (b.remainder !== a.remainder) {
      return b.remainder - a.remainder;
    }
    return a.index - b.index; // deterministic tie-break
  });

  for (let k = 0; k < remainders.length && leftover > 0; k += 1) {
    const target = remainders[k]!.index;
    parts[target] = parts[target]! + 1;
    leftover -= 1;
  }

  // Any residual (only possible from pathological rounding) lands on the entry
  // with the greatest weight so we never lose a unit.
  if (leftover > 0) {
    let maxIndex = 0;
    for (let i = 1; i < n; i += 1) {
      if (weights[i]! > weights[maxIndex]!) {
        maxIndex = i;
      }
    }
    parts[maxIndex] = parts[maxIndex]! + leftover;
  }

  if (sign < 0) {
    for (let i = 0; i < n; i += 1) {
      parts[i] = -parts[i]!;
    }
  }

  return parts;
}

/* -------------------------------------------------------------------------- */
/* Crediting                                                                  */
/* -------------------------------------------------------------------------- */

/**
 * Apply a model to a single conversion path and return the exact integer credit
 * each touch earns.
 *
 * One whole conversion (`CV_SCALE` scaled units) and the conversion's revenue
 * (in cents) are each apportioned across the path's touches via
 * {@link allocateExact}, so the credits returned here sum back to exactly one
 * conversion and exactly the path's revenue.
 *
 * @returns one {@link TouchCredit} per touch, aligned with `path.touches`.
 */
export function creditPath(
  model: AttributionModel,
  path: ConversionPath,
  halfLifeDays: number,
): TouchCredit[] {
  const touches = path.touches;
  const n = touches.length;
  if (n === 0) {
    return [];
  }

  const weights = computeWeights(model, path, halfLifeDays);

  const cvUnits = allocateExact(CV_SCALE, weights);
  const revenueCents = allocateExact(toCents(path.revenue), weights);

  const credits: TouchCredit[] = new Array<TouchCredit>(n);
  for (let i = 0; i < n; i += 1) {
    credits[i] = {
      source: touches[i]!.source,
      cvUnits: cvUnits[i]!,
      revenueCents: revenueCents[i]!,
    };
  }
  return credits;
}

/**
 * Convert a (possibly fractional) currency amount into integer cents, rounding
 * half-away-from-zero so monetary rounding is symmetric and predictable.
 */
export function toCents(amount: number): number {
  if (!Number.isFinite(amount) || amount === 0) {
    return 0;
  }
  const sign = amount < 0 ? -1 : 1;
  return sign * Math.round(Math.abs(amount) * 100);
}

/** A small, human-friendly label for each model, used in help text and headers. */
export function modelLabel(model: AttributionModel): string {
  switch (model) {
    case AttributionModel.FirstClick:
      return 'First Click';
    case AttributionModel.LastClick:
      return 'Last Click';
    case AttributionModel.Linear:
      return 'Linear';
    case AttributionModel.TimeDecay:
      return 'Time Decay';
    case AttributionModel.PositionBased:
      return 'Position Based';
    default: {
      const _exhaustive: never = model;
      return String(_exhaustive);
    }
  }
}
