#!/usr/bin/env node
/**
 * AttriCore — command-line entry point.
 *
 * Parses arguments with commander, runs the engine, and renders the resulting
 * channel-level report as a coloured, perfectly-aligned table using colorette.
 * All human-facing output goes to stdout; diagnostics go to stderr so the table
 * can be piped or captured cleanly.
 */

import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Command, Option } from 'commander';
import {
  bold,
  cyan,
  dim,
  gray,
  green,
  magenta,
  red,
  white,
  yellow,
  isColorSupported,
} from 'colorette';

import { runAttribution, resolveModel, EngineError } from './engine.js';
import { modelLabel } from './models.js';
import {
  ALL_MODELS,
  AttributionModel,
  DEFAULT_HALF_LIFE_DAYS,
  type AttributionReport,
  type ReportRow,
} from './types.js';

const VERSION = '1.0.0';

interface CliOptions {
  input: string;
  model: string;
  halfLife: string;
  delimiter: string;
  currency: string;
  top?: string;
  noColor?: boolean;
}

/* -------------------------------------------------------------------------- */
/* Argument parsing                                                           */
/* -------------------------------------------------------------------------- */

function buildProgram(): Command {
  const program = new Command();

  program
    .name('attricore')
    .description(
      'AttriCore — deduplicated, multi-touch attribution for cookieless conversion-path logs.\n' +
        'Reads a CSV of user touches & conversions and reports the true credit (conversions & revenue) per channel.',
    )
    .version(VERSION, '-v, --version', 'print the AttriCore version and exit')
    .helpOption('-h, --help', 'show this help and exit')
    .requiredOption('-i, --input <file>', 'path to the input touch-log CSV')
    .addOption(
      new Option('-m, --model <model>', 'attribution model to apply')
        .choices(ALL_MODELS as unknown as string[])
        .default(AttributionModel.Linear),
    )
    .option(
      '-H, --half-life <days>',
      'Time Decay half-life in days (only affects the time-decay model)',
      String(DEFAULT_HALF_LIFE_DAYS),
    )
    .option('-d, --delimiter <char>', 'CSV field delimiter', ',')
    .option('-c, --currency <symbol>', 'currency symbol used when printing revenue', '$')
    .option('-t, --top <n>', 'show only the top N channels by attributed conversions')
    .option('--no-color', 'disable ANSI colours in the output')
    .addHelpText(
      'after',
      '\nModels:\n' +
        ALL_MODELS.map((m) => `  ${m.padEnd(16)} ${modelLabel(m)}`).join('\n') +
        '\n\nExamples:\n' +
        '  attricore --input touches.csv --model linear\n' +
        '  attricore -i touches.csv -m time-decay --half-life 14\n' +
        '  attricore -i touches.csv -m position-based --top 5\n',
    );

  return program;
}

/* -------------------------------------------------------------------------- */
/* Number & string formatting                                                 */
/* -------------------------------------------------------------------------- */

/** Format an integer count with thousands separators. */
function formatInt(value: number): string {
  return Math.round(value).toLocaleString('en-US');
}

/** Format a (possibly fractional) conversion figure to two decimals. */
function formatConversions(value: number): string {
  return value.toLocaleString('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
}

/** Format a monetary amount with a thousands separator and two decimals. */
function formatMoney(value: number, currency: string): string {
  const body = value.toLocaleString('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
  return `${currency}${body}`;
}

/** Format a [0, 1] share as a percentage string with one decimal. */
function formatPercent(share: number): string {
  return `${(share * 100).toFixed(1)}%`;
}

/**
 * The "visible" length of a string once ANSI colour escape codes are stripped.
 * Needed so coloured cells still align — `.length` would count the invisible
 * escape bytes and throw the columns off.
 */
function visibleLength(text: string): number {
  // eslint-disable-next-line no-control-regex
  return text.replace(/\[[0-9;]*m/g, '').length;
}

/** Pad a (possibly coloured) string on the left to a target visible width. */
function padStart(text: string, width: number): string {
  const pad = width - visibleLength(text);
  return pad > 0 ? ' '.repeat(pad) + text : text;
}

/** Pad a (possibly coloured) string on the right to a target visible width. */
function padEnd(text: string, width: number): string {
  const pad = width - visibleLength(text);
  return pad > 0 ? text + ' '.repeat(pad) : text;
}

/* -------------------------------------------------------------------------- */
/* Table rendering                                                            */
/* -------------------------------------------------------------------------- */

interface Column {
  readonly header: string;
  readonly align: 'left' | 'right';
  /** Raw (uncoloured) cell text, used only for width measurement. */
  readonly raw: string[];
  /** Coloured cell text actually printed. */
  readonly cells: string[];
}

/**
 * A simple bar made of block characters, scaled to `share` of `width`.
 * Used to give the conversion column an at-a-glance visual weight.
 */
function shareBar(share: number, width: number): string {
  const filledCount = Math.max(0, Math.min(width, Math.round(share * width)));
  const filled = '█'.repeat(filledCount);
  const empty = '░'.repeat(width - filledCount);
  return green(filled) + gray(empty);
}

/**
 * Render the full report to a string: a header block, the channel grid, and a
 * totals footer. Colour is applied per cell; alignment is computed from the
 * uncoloured text so escape codes never disturb the grid.
 */
function renderReport(
  report: AttributionReport,
  currency: string,
  topN: number | null,
): string {
  const { summary } = report;
  const lines: string[] = [];

  const visibleRows: ReportRow[] =
    topN !== null && topN > 0 ? report.rows.slice(0, topN) : [...report.rows];

  /* ---- Header block ---------------------------------------------------- */
  lines.push('');
  lines.push(bold(cyan('  AttriCore')) + dim(`  ·  multi-touch attribution report`));
  lines.push(
    gray('  model: ') +
      bold(white(modelLabel(summary.model))) +
      (summary.model === AttributionModel.TimeDecay
        ? gray(`   half-life: `) + white(`${summary.halfLifeDays}d`)
        : ''),
  );
  lines.push(
    gray('  users: ') +
      white(formatInt(summary.totalUsers)) +
      gray('   converting: ') +
      white(formatInt(summary.convertingUsers)) +
      gray('   conversions: ') +
      white(formatInt(summary.totalConversions)) +
      gray('   revenue: ') +
      white(formatMoney(summary.totalRevenue, currency)),
  );
  lines.push(
    gray('  touches: ') +
      white(formatInt(summary.totalTouches)) +
      gray('   credited: ') +
      white(formatInt(summary.creditedTouches)) +
      (summary.emptyPaths > 0
        ? gray('   empty paths: ') + yellow(formatInt(summary.emptyPaths))
        : ''),
  );
  lines.push('');

  /* ---- Empty-report guard --------------------------------------------- */
  if (visibleRows.length === 0) {
    lines.push(yellow('  No conversions were attributed. '));
    lines.push(
      dim(
        '  Check that your CSV contains conversion rows (an event column or positive revenue).',
      ),
    );
    lines.push('');
    return lines.join('\n');
  }

  /* ---- Build columns --------------------------------------------------- */
  const rankRaw: string[] = [];
  const rankCells: string[] = [];
  const channelRaw: string[] = [];
  const channelCells: string[] = [];
  const cvRaw: string[] = [];
  const cvCells: string[] = [];
  const cvShareRaw: string[] = [];
  const cvShareCells: string[] = [];
  const revRaw: string[] = [];
  const revCells: string[] = [];
  const revShareRaw: string[] = [];
  const revShareCells: string[] = [];
  const touchRaw: string[] = [];
  const touchCells: string[] = [];
  const barCells: string[] = [];
  const barRaw: string[] = [];
  const BAR_WIDTH = 12;

  visibleRows.forEach((row, idx) => {
    const rank = String(idx + 1);
    rankRaw.push(rank);
    rankCells.push(dim(rank));

    channelRaw.push(row.source);
    channelCells.push(bold(white(row.source)));

    const cv = formatConversions(row.conversions);
    cvRaw.push(cv);
    cvCells.push(green(cv));

    const cvShare = formatPercent(row.conversionShare);
    cvShareRaw.push(cvShare);
    cvShareCells.push(cyan(cvShare));

    const rev = formatMoney(row.revenue, currency);
    revRaw.push(rev);
    revCells.push(yellow(rev));

    const revShare = formatPercent(row.revenueShare);
    revShareRaw.push(revShare);
    revShareCells.push(magenta(revShare));

    const touches = formatInt(row.touchCount);
    touchRaw.push(touches);
    touchCells.push(dim(touches));

    const bar = shareBar(row.conversionShare, BAR_WIDTH);
    barCells.push(bar);
    barRaw.push('█'.repeat(BAR_WIDTH));
  });

  const columns: Column[] = [
    { header: '#', align: 'right', raw: rankRaw, cells: rankCells },
    { header: 'Channel', align: 'left', raw: channelRaw, cells: channelCells },
    { header: 'Conversions', align: 'right', raw: cvRaw, cells: cvCells },
    { header: 'CV %', align: 'right', raw: cvShareRaw, cells: cvShareCells },
    { header: 'Share', align: 'left', raw: barRaw, cells: barCells },
    { header: 'Revenue', align: 'right', raw: revRaw, cells: revCells },
    { header: 'Rev %', align: 'right', raw: revShareRaw, cells: revShareCells },
    { header: 'Touches', align: 'right', raw: touchRaw, cells: touchCells },
  ];

  // Compute each column's width from its header and its widest raw cell.
  const widths = columns.map((col) => {
    let max = col.header.length;
    for (const cell of col.raw) {
      if (cell.length > max) {
        max = cell.length;
      }
    }
    return max;
  });

  const GAP = '  ';

  const renderCell = (text: string, width: number, align: 'left' | 'right'): string =>
    align === 'right' ? padStart(text, width) : padEnd(text, width);

  /* ---- Header row & rule ---------------------------------------------- */
  const headerCells = columns.map((col, i) =>
    bold(gray(renderCell(col.header, widths[i]!, col.align))),
  );
  lines.push('  ' + headerCells.join(GAP));

  const ruleWidth =
    widths.reduce((sum, w) => sum + w, 0) + GAP.length * (columns.length - 1);
  lines.push('  ' + gray('─'.repeat(ruleWidth)));

  /* ---- Body rows ------------------------------------------------------- */
  for (let r = 0; r < visibleRows.length; r += 1) {
    const cells = columns.map((col, c) => renderCell(col.cells[r]!, widths[c]!, col.align));
    lines.push('  ' + cells.join(GAP));
  }

  /* ---- Totals footer --------------------------------------------------- */
  lines.push('  ' + gray('─'.repeat(ruleWidth)));

  const shownConversions = visibleRows.reduce((s, row) => s + row.conversions, 0);
  const shownRevenue = visibleRows.reduce((s, row) => s + row.revenue, 0);
  const shownTouches = visibleRows.reduce((s, row) => s + row.touchCount, 0);
  const shownCvShare = visibleRows.reduce((s, row) => s + row.conversionShare, 0);
  const shownRevShare = visibleRows.reduce((s, row) => s + row.revenueShare, 0);

  const totalCells = [
    renderCell('', widths[0]!, columns[0]!.align),
    renderCell(bold(white(topN !== null ? `Top ${visibleRows.length}` : 'Total')), widths[1]!, 'left'),
    renderCell(bold(green(formatConversions(shownConversions))), widths[2]!, 'right'),
    renderCell(bold(cyan(formatPercent(shownCvShare))), widths[3]!, 'right'),
    renderCell('', widths[4]!, 'left'),
    renderCell(bold(yellow(formatMoney(shownRevenue, currency))), widths[5]!, 'right'),
    renderCell(bold(magenta(formatPercent(shownRevShare))), widths[6]!, 'right'),
    renderCell(bold(white(formatInt(shownTouches))), widths[7]!, 'right'),
  ];
  lines.push('  ' + totalCells.join(GAP));

  if (topN !== null && visibleRows.length < report.rows.length) {
    const hidden = report.rows.length - visibleRows.length;
    lines.push('');
    lines.push(dim(`  … ${hidden} more channel(s) not shown (use a larger --top or omit it).`));
  }

  lines.push('');
  return lines.join('\n');
}

/* -------------------------------------------------------------------------- */
/* Main                                                                       */
/* -------------------------------------------------------------------------- */

function parsePositiveInt(raw: string, flag: string): number {
  const value = Number(raw);
  if (!Number.isInteger(value) || value <= 0) {
    throw new EngineError(`${flag} must be a positive integer (got "${raw}").`);
  }
  return value;
}

function parsePositiveNumber(raw: string, flag: string): number {
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) {
    throw new EngineError(`${flag} must be a positive number (got "${raw}").`);
  }
  return value;
}

export async function main(argv: readonly string[]): Promise<number> {
  const program = buildProgram();

  // commander throws on parse errors / handles --help & --version by exiting;
  // we configure it to throw instead so we control the process exit code.
  program.exitOverride();
  program.configureOutput({
    writeOut: (str) => process.stdout.write(str),
    writeErr: (str) => process.stderr.write(str),
  });

  let opts: CliOptions;
  try {
    program.parse(argv as string[], { from: 'user' });
    opts = program.opts<CliOptions>();
  } catch (err: unknown) {
    // commander's CommanderError carries an exitCode; --help / --version use 0.
    const maybe = err as { exitCode?: number };
    return typeof maybe.exitCode === 'number' ? maybe.exitCode : 1;
  }

  try {
    const model = resolveModel(opts.model);
    const halfLifeDays = parsePositiveNumber(opts.halfLife, '--half-life');
    const topN = opts.top !== undefined ? parsePositiveInt(opts.top, '--top') : null;
    const delimiter = opts.delimiter.length > 0 ? opts.delimiter : ',';
    const currency = opts.currency;

    const report = await runAttribution({
      inputPath: opts.input,
      model,
      halfLifeDays,
      delimiter,
    });

    const output = renderReport(report, currency, topN);
    process.stdout.write(output + '\n');
    return 0;
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    const label = isColorSupported ? red(bold('error')) : 'error';
    process.stderr.write(`attricore ${label}: ${message}\n`);
    return 1;
  }
}

/* -------------------------------------------------------------------------- */
/* Bootstrap                                                                  */
/* -------------------------------------------------------------------------- */

/**
 * Only run when invoked as a script (not when imported as a library). We
 * resolve symlinks on both sides so the `attricore` bin shim still matches.
 */
function isMainModule(): boolean {
  const entry = process.argv[1];
  if (entry === undefined) {
    return false;
  }
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMainModule()) {
  main(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code;
    })
    .catch((err: unknown) => {
      const message = err instanceof Error ? err.stack ?? err.message : String(err);
      process.stderr.write(`attricore fatal: ${message}\n`);
      process.exitCode = 1;
    });
}
