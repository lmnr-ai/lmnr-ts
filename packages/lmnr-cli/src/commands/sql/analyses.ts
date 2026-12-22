import type { LaminarClient } from "@lmnr-ai/client";
import type { SqlAnalysis } from "@lmnr-ai/types";

import type { GlobalOpts } from "../../auth/with-client";
import { initializeLogger } from "../../utils/logger";
import { outputJson } from "../../utils/output";
import { renderTable } from "../../utils/table";

const logger = initializeLogger();

const progress = (a: SqlAnalysis): string => `${a.doneRuns}/${a.totalRuns}`;

const printAnalysis = (a: SqlAnalysis): void => {
  logger.info(`Signal analysis ${a.id}`);
  logger.info(`  status:        ${a.status}`);
  logger.info(`  runs done:     ${progress(a)}`);
  logger.info(`  failed:        ${a.failedRuns}`);
  logger.info(`  unanswerable:  ${a.unanswerableRuns}`);
  logger.info(`  created:       ${a.createdAt}`);
  logger.info(`  deadline:      ${a.deadline}`);
  logger.info(`  finished:      ${a.finishedAt ?? "-"}`);
  logger.info(`  query:         ${a.query}`);
};

/** `lmnr-cli sql analyses list` — the project's recent signal analyses. */
export const handleSqlAnalysesList = async (
  client: LaminarClient,
  opts: GlobalOpts,
): Promise<void> => {
  const analyses = await client.sql.analyses.list();

  if (opts.json) {
    outputJson(analyses);
    return;
  }
  if (analyses.length === 0) {
    logger.info(
      "No signal analyses yet. They start when a query using signal() runs " +
        "with --signal-analysis run.",
    );
    return;
  }

  const rows = analyses.map((a) => [
    a.id,
    a.status,
    progress(a),
    String(a.failedRuns),
    String(a.unanswerableRuns),
    a.createdAt,
  ]);
  // No query column: it would squeeze the ids. `get` shows it.
  logger.info(
    renderTable(
      ["ID", "Status", "Done", "Failed", "Unanswerable", "Created"],
      rows,
    ),
  );
};

/** `lmnr-cli sql analyses get <id>` */
export const handleSqlAnalysesGet = async (
  client: LaminarClient,
  id: string,
  opts: GlobalOpts,
): Promise<void> => {
  const analysis = await client.sql.analyses.get(id);
  if (opts.json) {
    outputJson(analysis);
    return;
  }
  printAnalysis(analysis);
};

/**
 * `lmnr-cli sql analyses cancel <id>` — stops the analysis. Answers saved so
 * far are kept and read back by later queries.
 */
export const handleSqlAnalysesCancel = async (
  client: LaminarClient,
  id: string,
  opts: GlobalOpts,
): Promise<void> => {
  const analysis = await client.sql.analyses.cancel(id);
  if (opts.json) {
    outputJson(analysis);
    return;
  }
  printAnalysis(analysis);
};
