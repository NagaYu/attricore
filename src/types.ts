/**
 * AttriCore — core domain type definitions.
 *
 * Everything that flows through the engine — the raw CSV log rows, the
 * per-user conversion paths, the attribution model identifiers and the final
 * channel-level report — is described here with strict, narrow types so the
 * rest of the codebase can rely on the compiler instead of runtime guesswork.
 */

/**
 * The five attribution models AttriCore implements.
 *
 * The string values double as the literal accepted on the command line
 * (`--model linear`, `--model time-decay`, ...), so they intentionally use
 * kebab-case.
 */
export enum AttributionModel {
  /** 100% of the credit is assigned to the very first touch in the path. */
  FirstClick = 'first-click',
  /** 100% of the credit is assigned to the very last touch before the conversion. */
  LastClick = 'last-click',
  /** Credit is split evenly across every touch in the path. */
  Linear = 'linear',
  /** Touches closer (in time) to the conversion receive exponentially more credit. */
  TimeDecay = 'time-decay',
  /** First and last touch get 40% each; the remaining 20% is split evenly across the middle. */
  PositionBased = 'position-based',
}

/**
 * Human-readable aliases the CLI tolerates in addition to the canonical
 * {@link AttributionModel} values. Keeps the tool forgiving of the many ways
 * people spell these model names.
 */
export const MODEL_ALIASES: Readonly<Record<string, AttributionModel>> = Object.freeze({
  'first-click': AttributionModel.FirstClick,
  first: AttributionModel.FirstClick,
  'first-touch': AttributionModel.FirstClick,
  ftc: AttributionModel.FirstClick,

  'last-click': AttributionModel.LastClick,
  last: AttributionModel.LastClick,
  'last-touch': AttributionModel.LastClick,
  ltc: AttributionModel.LastClick,

  linear: AttributionModel.Linear,
  even: AttributionModel.Linear,
  uniform: AttributionModel.Linear,

  'time-decay': AttributionModel.TimeDecay,
  timedecay: AttributionModel.TimeDecay,
  decay: AttributionModel.TimeDecay,

  'position-based': AttributionModel.PositionBased,
  position: AttributionModel.PositionBased,
  'u-shaped': AttributionModel.PositionBased,
  ushaped: AttributionModel.PositionBased,
});

/** All model values, in canonical display order. */
export const ALL_MODELS: readonly AttributionModel[] = Object.freeze([
  AttributionModel.FirstClick,
  AttributionModel.LastClick,
  AttributionModel.Linear,
  AttributionModel.TimeDecay,
  AttributionModel.PositionBased,
]);

/**
 * A single raw touch-point as read from the input CSV.
 *
 * One row of the log = one interaction. A row is either an ordinary touch
 * (`isConversion === false`) or a conversion event (`isConversion === true`),
 * the latter optionally carrying `revenue`.
 */
export interface RawTouch {
  /** Stable identifier that ties touches to the same person/device/path. */
  readonly userId: string;
  /** Event time as epoch milliseconds (already parsed from the CSV value). */
  readonly timestamp: number;
  /** Marketing channel of the touch, e.g. `google`, `facebook`, `newsletter`. */
  readonly source: string;
  /** Whether this row represents the conversion event itself. */
  readonly isConversion: boolean;
  /** Monetary value of the conversion (0 for non-conversion rows). */
  readonly revenue: number;
  /** 1-based line number in the source file — used for diagnostics. */
  readonly line: number;
}

/**
 * A fully-formed conversion path for a single user: the ordered list of
 * touches that preceded (and includes the timing of) one conversion, plus the
 * conversion's revenue and timestamp.
 */
export interface ConversionPath {
  /** Owning user. */
  readonly userId: string;
  /** Touches in chronological order that contributed to this conversion. */
  readonly touches: readonly RawTouch[];
  /** Epoch milliseconds at which the conversion fired. */
  readonly conversionTime: number;
  /** Revenue attached to the conversion. */
  readonly revenue: number;
}

/**
 * The credit a single touch receives once a model has been applied to a path.
 *
 * Credit is held in *exact integer units* to keep summation lossless:
 *  - `cvUnits`     — conversion credit, scaled by {@link CV_SCALE}.
 *  - `revenueCents`— revenue credit, in integer cents.
 *
 * Float-facing values (`cv`, `revenue`) are derived only at the boundary.
 */
export interface TouchCredit {
  /** The channel that received the credit. */
  readonly source: string;
  /** Conversion credit in scaled integer units (divide by {@link CV_SCALE}). */
  readonly cvUnits: number;
  /** Revenue credit in integer cents (divide by 100). */
  readonly revenueCents: number;
}

/** Per-channel aggregate accumulated across every conversion path. */
export interface ChannelTotals {
  /** Channel name. */
  readonly source: string;
  /** Total conversion credit in scaled integer units. */
  cvUnits: number;
  /** Total revenue credit in integer cents. */
  revenueCents: number;
  /** How many raw touches of this channel appeared inside converting paths. */
  touchCount: number;
}

/** A single, presentation-ready row of the final report. */
export interface ReportRow {
  /** Channel name. */
  readonly source: string;
  /** Attributed conversions as a real number (e.g. 3.3333). */
  readonly conversions: number;
  /** Attributed conversions as a share of the grand total, in [0, 1]. */
  readonly conversionShare: number;
  /** Attributed revenue as a real number (currency units, not cents). */
  readonly revenue: number;
  /** Attributed revenue as a share of the grand total, in [0, 1]. */
  readonly revenueShare: number;
  /** Number of raw touches of this channel inside converting paths. */
  readonly touchCount: number;
}

/** Headline numbers describing the whole run. */
export interface ReportSummary {
  /** Which model produced this report. */
  readonly model: AttributionModel;
  /** Distinct users seen in the input. */
  readonly totalUsers: number;
  /** Users that had at least one conversion. */
  readonly convertingUsers: number;
  /** Total conversion events processed. */
  readonly totalConversions: number;
  /** Total revenue across all conversions (currency units). */
  readonly totalRevenue: number;
  /** Total touch rows read from the input. */
  readonly totalTouches: number;
  /** Touch rows that fell inside a converting path (i.e. actually credited). */
  readonly creditedTouches: number;
  /** Conversion events that had zero preceding touches and were skipped. */
  readonly emptyPaths: number;
  /** Half-life in days used by the Time Decay model for this run. */
  readonly halfLifeDays: number;
}

/** The complete output of an attribution run. */
export interface AttributionReport {
  /** Headline run statistics. */
  readonly summary: ReportSummary;
  /** One row per channel, sorted by attributed conversions descending. */
  readonly rows: readonly ReportRow[];
}

/** Options accepted by the engine when it processes a file. */
export interface EngineOptions {
  /** Absolute or relative path to the input CSV. */
  readonly inputPath: string;
  /** Attribution model to apply. */
  readonly model: AttributionModel;
  /**
   * Half-life (in days) for the Time Decay model. A touch this many days
   * before the conversion receives half the weight of a touch at conversion
   * time. Ignored by the other models. Defaults to {@link DEFAULT_HALF_LIFE_DAYS}.
   */
  readonly halfLifeDays?: number;
  /** CSV delimiter; defaults to ",". */
  readonly delimiter?: string;
}

/**
 * Fixed-point scale for conversion credit. We hold fractional conversions as
 * integers multiplied by this factor so that the largest-remainder allocator
 * can guarantee the per-channel parts sum *exactly* back to the whole.
 *
 * 1_000_000 gives six decimal places of conversion precision — far finer than
 * anything ever displayed — while staying well inside Number.MAX_SAFE_INTEGER
 * for any realistic dataset.
 */
export const CV_SCALE = 1_000_000 as const;

/** Default Time Decay half-life, in days. */
export const DEFAULT_HALF_LIFE_DAYS = 7 as const;

/** Milliseconds in one day, used for time-based weighting. */
export const MS_PER_DAY = 86_400_000 as const;
