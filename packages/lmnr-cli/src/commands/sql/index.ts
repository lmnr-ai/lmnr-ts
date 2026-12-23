import { LaminarClient, SqlAnalysisRequiredError } from "@lmnr-ai/client";
import type { SqlSignalAnalysisMode } from "@lmnr-ai/types";

import type { GlobalOpts } from "../../auth/with-client";
import { analysisRequired } from "../../errors";
import { toCsv } from "../../utils/csv";
import { initializeLogger } from "../../utils/logger";
import { emitErr, outputJson, printData } from "../../utils/output";
import { renderTable } from "../../utils/table";

const logger = initializeLogger();

type SqlQueryOpts = GlobalOpts & {
  signalAnalysis?: SqlSignalAnalysisMode;
};

const plural = (n: number, word: string): string =>
  `${n} ${word}${n === 1 ? "" : "s"}`;

/** The plan-mode 409 as an actionable message. */
const analysisRequiredMessage = (err: SqlAnalysisRequiredError): string =>
  `This query asks ${plural(err.questions, "signal() question")} about ` +
  `${plural(err.traces, "trace")}, and ` +
  `${plural(err.tracesToAnalyze, "trace")} still need analysis. ` +
  "Rerun with --signal-analysis run to analyze them with an LLM, or with " +
  "--signal-analysis skip to return saved answers only (unanswered " +
  "questions read null).";

/**
 * Renders `run`-mode progress on stderr: one line redrawn in place on a TTY,
 * one plain log line per change otherwise (keep-alives repeat the counts, so
 * unchanged counts print nothing).
 *
 * On a TTY every line is a direct, synchronous stderr write. The logger's
 * pretty stream writes asynchronously, so a logger line could land after a
 * later redraw and split the progress line. Full lines go through `emitErr` so
 * a debug session still records them; redraws are not recorded.
 */
const createProgressReporter = () => {
  const tty = Boolean(process.stderr.isTTY) && logger.isLevelEnabled("info");
  let drawn = false;
  let last = "";

  const endLine = (): void => {
    if (drawn) {
      process.stderr.write("\n");
      drawn = false;
    }
  };

  return {
    progress: (p: {
      doneRuns: number;
      failedRuns: number;
      totalRuns: number;
    }): void => {
      const failed = p.failedRuns > 0 ? ` (${p.failedRuns} failed)` : "";
      const text = `Analyzing: ${p.doneRuns}/${p.totalRuns} runs done${failed}`;
      if (text === last) return;
      last = text;
      if (tty) {
        process.stderr.write(`\r\x1b[2K${text}`);
        drawn = true;
      } else {
        logger.info(text);
      }
    },
    /** Log a full line, first ending a redrawn progress line. */
    info: (text: string): void => {
      endLine();
      if (tty) {
        emitErr(`${text}\n`);
      } else {
        logger.info(text);
      }
    },
    endLine,
  };
};

/**
 * Run a SQL query and print the rows. Pure handler — `withProjectClient` owns
 * the client and error envelope.
 *
 * Output: `--json` → JSON array, `--pretty` → human table, default → CSV to
 * stdout with the row-count on stderr (keeps stdout pure CSV for piping).
 *
 * `--signal-analysis` is sent only when passed, so the API's default (`plan`)
 * applies otherwise. Analysis progress and status always go to stderr.
 */
export const handleSqlQuery = async (
  client: LaminarClient,
  query: string,
  opts: SqlQueryOpts,
): Promise<void> => {
  const reporter = createProgressReporter();
  let rows: Array<Record<string, any>>;
  try {
    rows = await client.sql.query(
      query,
      {},
      {
        ...(opts.signalAnalysis ? { signalAnalysis: opts.signalAnalysis } : {}),
        onAnalysis: ({ id, totalRuns }) =>
          reporter.info(
            `Signal analysis ${id}: ${plural(totalRuns, "run")} to do`,
          ),
        onProgress: reporter.progress,
        onDone: ({ id, status, unanswerableRuns }) =>
          reporter.info(
            `Signal analysis ${id}: ${status}, ` +
              `${unanswerableRuns} unanswerable`,
          ),
      },
    );
  } catch (err) {
    if (err instanceof SqlAnalysisRequiredError) {
      throw analysisRequired(analysisRequiredMessage(err));
    }
    throw err;
  } finally {
    reporter.endLine();
  }

  if (opts.json) {
    outputJson(rows);
    return;
  }

  if (rows.length === 0) {
    // Keep stdout empty in the CSV path so a piped consumer doesn't read the
    // note as a data row; --pretty still puts it on stdout.
    if (opts.pretty) {
      printData("No rows returned.");
    } else {
      logger.info("No rows returned.");
    }
    return;
  }

  const columns = Object.keys(rows[0]);

  if (opts.pretty) {
    const tableRows = rows.map((row) =>
      columns.map((col) => String(row[col] ?? "")),
    );
    printData(renderTable(columns, tableRows));
    printData(`\n${rows.length} row(s)\n`);
    return;
  }

  // Default: CSV to stdout, row-count summary to stderr (keeps stdout pure CSV).
  printData(toCsv(columns, rows));
  logger.info(`${rows.length} row(s)`);
};
