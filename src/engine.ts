/**
 * AttriCore — the core processor.
 *
 * The engine streams a raw touch-log CSV, reconstructs each user's chronological
 * journey, slices every journey into discrete conversion paths, applies the
 * chosen attribution model to each path, and folds all the resulting per-touch
 * credit into a single channel-level report.
 *
 * Reading is done as a stream (csv-parse) so multi-gigabyte logs never have to
 * sit in memory all at once — only the per-user touch buffers and the final
 * aggregate map are retained.
 */

import { createReadStream } from 'node:fs';
import { parse } from 'csv-parse';

import { creditPath } from './models.js';
import {
  AttributionModel,
  CV_SCALE,
  DEFAULT_HALF_LIFE_DAYS,
  MODEL_ALIASES,
  type AttributionReport,
  type ChannelTotals,
  type ConversionPath,
  type EngineOptions,
  type RawTouch,
  type ReportRow,
} from './types.js';

/* -------------------------------------------------------------------------- */
/* Header / column resolution                                                 */
/* -------------------------------------------------------------------------- */

/**
 * Accepted column-name aliases for each logical field. Matching is
 * case-insensitive and ignores surrounding whitespace, so a wide variety of
 * real-world CSV exports parse without manual remapping.
 */
const COLUMN_ALIASES: Readonly<Record<keyof ResolvedColumns, readonly string[]>> = {
  userId: ['user_id', 'userid', 'user', 'uid', 'client_id', 'visitor_id', 'cookie_id'],
  timestamp: ['timestamp', 'time', 'ts', 'datetime', 'date', 'event_time', 'occurred_at'],
  source: ['utm_source', 'source', 'channel', 'medium', 'utm_medium', 'referrer'],
  event: ['event', 'event_type', 'type', 'action', 'is_conversion', 'converted'],
  revenue: ['revenue', 'value', 'amount', 'conversion_value', 'order_value', 'sales'],
};

interface ResolvedColumns {
  userId: number;
  timestamp: number;
  source: number;
  event: number;
  revenue: number;
}

/**
 * Map the parsed header row to physical column indices. `userId`, `timestamp`
 * and `source` are mandatory; `event` and `revenue` are optional (absence of an
 * event column means every row is treated as a touch, and the engine then
 * relies on revenue presence to detect conversions).
 */
function resolveColumns(header: readonly string[]): ResolvedColumns {
  const normalized = header.map((h) => h.trim().toLowerCase());

  const find = (aliases: readonly string[]): number => {
    for (const alias of aliases) {
      const idx = normalized.indexOf(alias);
      if (idx !== -1) {
        return idx;
      }
    }
    return -1;
  };

  const columns: ResolvedColumns = {
    userId: find(COLUMN_ALIASES.userId),
    timestamp: find(COLUMN_ALIASES.timestamp),
    source: find(COLUMN_ALIASES.source),
    event: find(COLUMN_ALIASES.event),
    revenue: find(COLUMN_ALIASES.revenue),
  };

  const missing: string[] = [];
  if (columns.userId === -1) missing.push('user_id');
  if (columns.timestamp === -1) missing.push('timestamp');
  if (columns.source === -1) missing.push('utm_source');

  if (missing.length > 0) {
    throw new EngineError(
      `Input CSV is missing required column(s): ${missing.join(', ')}. ` +
        `Detected header: [${header.join(', ')}].`,
    );
  }

  return columns;
}

/* -------------------------------------------------------------------------- */
/* Value parsing helpers                                                      */
/* -------------------------------------------------------------------------- */

/** Custom error type so the CLI can present engine failures cleanly. */
export class EngineError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'EngineError';
  }
}

/**
 * Parse a timestamp cell into epoch milliseconds. Accepts:
 *   - epoch seconds  (10-digit integers),
 *   - epoch millis   (13-digit integers),
 *   - anything `Date` can parse (ISO-8601, RFC-2822, etc.).
 *
 * Returns `null` when the value is unintelligible so the caller can skip the
 * row with a precise diagnostic.
 */
function parseTimestamp(value: string): number | null {
  const trimmed = value.trim();
  if (trimmed === '') {
    return null;
  }

  // Pure integer → epoch seconds or millis depending on magnitude.
  if (/^-?\d+$/.test(trimmed)) {
    const asNumber = Number(trimmed);
    if (!Number.isFinite(asNumber)) {
      return null;
    }
    // Heuristic: <= 11 digits is almost certainly seconds; otherwise millis.
    return trimmed.replace('-', '').length <= 11 ? asNumber * 1000 : asNumber;
  }

  const parsed = Date.parse(trimmed);
  return Number.isNaN(parsed) ? null : parsed;
}

/** Parse a revenue cell into a finite number, tolerating currency symbols and thousands separators. */
function parseRevenue(value: string | undefined): number {
  if (value === undefined) {
    return 0;
  }
  const cleaned = value.replace(/[^0-9.\-]/g, '');
  if (cleaned === '' || cleaned === '-' || cleaned === '.') {
    return 0;
  }
  const parsed = Number(cleaned);
  return Number.isFinite(parsed) ? parsed : 0;
}

/**
 * Decide whether a row is a conversion.
 *
 * If an explicit event column exists, a conversion is any of the well-known
 * conversion keywords or a truthy boolean. If there is no event column, a row
 * counts as a conversion when it carries positive revenue.
 */
function isConversionRow(
  eventValue: string | undefined,
  revenue: number,
  hasEventColumn: boolean,
): boolean {
  if (hasEventColumn && eventValue !== undefined) {
    const normalized = eventValue.trim().toLowerCase();
    switch (normalized) {
      case 'conversion':
      case 'convert':
      case 'converted':
      case 'purchase':
      case 'order':
      case 'sale':
      case 'cv':
      case 'true':
      case '1':
      case 'yes':
        return true;
      default:
        return false;
    }
  }
  return revenue > 0;
}

/* -------------------------------------------------------------------------- */
/* Path construction                                                          */
/* -------------------------------------------------------------------------- */

/**
 * Turn one user's chronologically-sorted touches into zero or more conversion
 * paths.
 *
 * A path is the run of touches from just after the previous conversion up to
 * and including the touches that precede the next conversion. The conversion
 * row's own source is *also* included as the final touch of its path, because
 * the channel that drove the conversion event deserves to be eligible for
 * credit (this is what makes Last Click attribute to the converting channel).
 *
 * Touches that occur after the final conversion (a dangling, non-converting
 * tail) are simply discarded — they earned no conversion to be credited for.
 */
function buildPaths(userId: string, touches: RawTouch[]): {
  paths: ConversionPath[];
  emptyPaths: number;
} {
  // Stable chronological sort. When two touches share a timestamp we keep the
  // original file order via the line number so behaviour is deterministic.
  const ordered = [...touches].sort((a, b) => {
    if (a.timestamp !== b.timestamp) {
      return a.timestamp - b.timestamp;
    }
    return a.line - b.line;
  });

  const paths: ConversionPath[] = [];
  let emptyPaths = 0;
  let bucket: RawTouch[] = [];

  for (const touch of ordered) {
    bucket.push(touch);

    if (touch.isConversion) {
      if (bucket.length === 0) {
        // Should be unreachable (we just pushed), but guards the invariant.
        emptyPaths += 1;
      } else {
        paths.push({
          userId,
          touches: bucket,
          conversionTime: touch.timestamp,
          revenue: touch.revenue,
        });
      }
      bucket = [];
    }
  }

  return { paths, emptyPaths };
}

/* -------------------------------------------------------------------------- */
/* Aggregation                                                                */
/* -------------------------------------------------------------------------- */

interface Accumulator {
  readonly channels: Map<string, ChannelTotals>;
  totalUsers: number;
  convertingUsers: number;
  totalConversions: number;
  totalRevenueCents: number;
  totalTouches: number;
  creditedTouches: number;
  emptyPaths: number;
}

function createAccumulator(): Accumulator {
  return {
    channels: new Map<string, ChannelTotals>(),
    totalUsers: 0,
    convertingUsers: 0,
    totalConversions: 0,
    totalRevenueCents: 0,
    totalTouches: 0,
    creditedTouches: 0,
    emptyPaths: 0,
  };
}

function ensureChannel(acc: Accumulator, source: string): ChannelTotals {
  let entry = acc.channels.get(source);
  if (entry === undefined) {
    entry = { source, cvUnits: 0, revenueCents: 0, touchCount: 0 };
    acc.channels.set(source, entry);
  }
  return entry;
}

/**
 * Credit every path of a single user into the shared accumulator.
 */
function accumulateUser(
  acc: Accumulator,
  userId: string,
  touches: RawTouch[],
  model: AttributionModel,
  halfLifeDays: number,
): void {
  acc.totalUsers += 1;
  acc.totalTouches += touches.length;

  const { paths, emptyPaths } = buildPaths(userId, touches);
  acc.emptyPaths += emptyPaths;

  if (paths.length === 0) {
    return;
  }
  acc.convertingUsers += 1;

  for (const path of paths) {
    acc.totalConversions += 1;
    acc.creditedTouches += path.touches.length;

    const credits = creditPath(model, path, halfLifeDays);
    let pathRevenueCents = 0;

    for (const credit of credits) {
      const channel = ensureChannel(acc, credit.source);
      channel.cvUnits += credit.cvUnits;
      channel.revenueCents += credit.revenueCents;
      channel.touchCount += 1;
      pathRevenueCents += credit.revenueCents;
    }

    acc.totalRevenueCents += pathRevenueCents;
  }
}

/* -------------------------------------------------------------------------- */
/* Report assembly                                                            */
/* -------------------------------------------------------------------------- */

function buildReport(
  acc: Accumulator,
  model: AttributionModel,
  halfLifeDays: number,
): AttributionReport {
  // Grand totals computed from the per-channel integers so shares are exact.
  let grandCvUnits = 0;
  let grandRevenueCents = 0;
  for (const channel of acc.channels.values()) {
    grandCvUnits += channel.cvUnits;
    grandRevenueCents += channel.revenueCents;
  }

  const rows: ReportRow[] = [];
  for (const channel of acc.channels.values()) {
    rows.push({
      source: channel.source,
      conversions: channel.cvUnits / CV_SCALE,
      conversionShare: grandCvUnits > 0 ? channel.cvUnits / grandCvUnits : 0,
      revenue: channel.revenueCents / 100,
      revenueShare: grandRevenueCents > 0 ? channel.revenueCents / grandRevenueCents : 0,
      touchCount: channel.touchCount,
    });
  }

  // Sort by attributed conversions descending, breaking ties by revenue then
  // alphabetically so output ordering is stable across runs.
  rows.sort((a, b) => {
    if (b.conversions !== a.conversions) {
      return b.conversions - a.conversions;
    }
    if (b.revenue !== a.revenue) {
      return b.revenue - a.revenue;
    }
    return a.source.localeCompare(b.source);
  });

  return {
    summary: {
      model,
      totalUsers: acc.totalUsers,
      convertingUsers: acc.convertingUsers,
      totalConversions: acc.totalConversions,
      totalRevenue: grandRevenueCents / 100,
      totalTouches: acc.totalTouches,
      creditedTouches: acc.creditedTouches,
      emptyPaths: acc.emptyPaths,
      halfLifeDays,
    },
    rows,
  };
}

/* -------------------------------------------------------------------------- */
/* Public API                                                                 */
/* -------------------------------------------------------------------------- */

/** Resolve a user-supplied model string (or alias) to a canonical model. */
export function resolveModel(raw: string): AttributionModel {
  const key = raw.trim().toLowerCase();
  const model = MODEL_ALIASES[key];
  if (model === undefined) {
    const valid = Object.values(AttributionModel).join(', ');
    throw new EngineError(`Unknown attribution model "${raw}". Valid models: ${valid}.`);
  }
  return model;
}

/**
 * Run the full attribution pipeline over a CSV file and return the report.
 *
 * The function streams the file row by row, buffering touches per user. Because
 * a user's touches can be interleaved with other users throughout the file, all
 * touches are grouped in a Map keyed by user id and only collapsed into paths
 * once the stream ends — at which point per-user buffers are released as they
 * are processed.
 */
export async function runAttribution(options: EngineOptions): Promise<AttributionReport> {
  const {
    inputPath,
    model,
    halfLifeDays = DEFAULT_HALF_LIFE_DAYS,
    delimiter = ',',
  } = options;

  if (halfLifeDays <= 0) {
    throw new EngineError(`--half-life must be a positive number of days (got ${halfLifeDays}).`);
  }

  const byUser = new Map<string, RawTouch[]>();

  let columns: ResolvedColumns | null = null;
  let hasEventColumn = false;
  let lineNumber = 0;
  let skipped = 0;

  const parser = parse({
    delimiter,
    columns: false,
    relaxColumnCount: true,
    skipEmptyLines: true,
    trim: true,
    bom: true,
  });

  const stream = createReadStream(inputPath).on('error', (err: NodeJS.ErrnoException) => {
    // Re-emit as a parser error so the single try/catch below handles it.
    parser.destroy(translateFsError(err, inputPath));
  });

  stream.pipe(parser);

  try {
    for await (const record of parser as AsyncIterable<string[]>) {
      lineNumber += 1;

      // The first non-empty record is the header.
      if (columns === null) {
        columns = resolveColumns(record);
        hasEventColumn = columns.event !== -1;
        continue;
      }

      const userId = (record[columns.userId] ?? '').trim();
      const sourceRaw = (record[columns.source] ?? '').trim();
      const timestampRaw = record[columns.timestamp] ?? '';

      const timestamp = parseTimestamp(timestampRaw);
      if (userId === '' || sourceRaw === '' || timestamp === null) {
        // A row missing any of the three essentials cannot be placed in a path.
        skipped += 1;
        continue;
      }

      const source = sourceRaw.toLowerCase();
      const revenue =
        columns.revenue !== -1 ? parseRevenue(record[columns.revenue]) : 0;
      const eventValue = columns.event !== -1 ? record[columns.event] : undefined;
      const isConversion = isConversionRow(eventValue, revenue, hasEventColumn);

      const touch: RawTouch = {
        userId,
        timestamp,
        source,
        isConversion,
        revenue: isConversion ? revenue : 0,
        line: lineNumber,
      };

      let bucket = byUser.get(userId);
      if (bucket === undefined) {
        bucket = [];
        byUser.set(userId, bucket);
      }
      bucket.push(touch);
    }
  } catch (err: unknown) {
    if (err instanceof EngineError) {
      throw err;
    }
    const message = err instanceof Error ? err.message : String(err);
    throw new EngineError(`Failed to parse "${inputPath}": ${message}`);
  }

  if (columns === null) {
    throw new EngineError(`Input file "${inputPath}" is empty — no header row found.`);
  }

  const acc = createAccumulator();
  for (const [userId, touches] of byUser) {
    accumulateUser(acc, userId, touches, model, halfLifeDays);
    // Release the per-user buffer eagerly to keep peak memory low.
    byUser.delete(userId);
  }

  if (skipped > 0) {
    // Surface the count without aborting — partial data is still useful, and
    // the CLI prints this onto stderr so it never corrupts the report on stdout.
    process.stderr.write(
      `attricore: skipped ${skipped} malformed row(s) missing user_id, utm_source or a valid timestamp.\n`,
    );
  }

  return buildReport(acc, model, halfLifeDays);
}

/** Translate low-level filesystem errors into friendly engine errors. */
function translateFsError(err: NodeJS.ErrnoException, inputPath: string): EngineError {
  if (err.code === 'ENOENT') {
    return new EngineError(`Input file not found: "${inputPath}".`);
  }
  if (err.code === 'EACCES') {
    return new EngineError(`Permission denied reading "${inputPath}".`);
  }
  if (err.code === 'EISDIR') {
    return new EngineError(`"${inputPath}" is a directory, not a CSV file.`);
  }
  return new EngineError(`Could not read "${inputPath}": ${err.message}`);
}
