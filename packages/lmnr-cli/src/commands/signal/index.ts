import type {
  CreateSignalOptions,
  LaminarClient,
  UpdateSignalOptions,
} from "@lmnr-ai/client";
import type {
  Signal,
  SignalFields,
  SignalFilter,
  SignalRunMode,
  SignalTrigger,
  SignalVersion,
} from "@lmnr-ai/types";

import type { GlobalOpts } from "../../auth/with-client";
import { initializeLogger } from "../../utils/logger";
import { outputJson } from "../../utils/output";
import { renderTable } from "../../utils/table";
import { loadSignals, pickSignal } from "./signals-file";
import {
  parseFilter,
  parseRunMode,
  parseSampleRate,
  parseSchema,
  parseTrigger,
  validateName,
  validatePrompt,
} from "./validate";

const logger = initializeLogger();

type SignalCreateOpts = GlobalOpts & {
  schema?: string;
  prompt?: string;
  /** A signals file, in place of --prompt, --schema and --run-mode. */
  from?: string;
  trigger?: string;
  spanName?: string[];
  filter?: string[];
  runMode?: string;
  sampleRate?: string;
  disabled?: boolean;
  /** Workspace LLM profile id; self-hosted only, pass with --model. */
  llmProfileId?: string;
  /** Model from the profile; self-hosted only, pass with --llm-profile-id. */
  model?: string;
};

type SignalUpdateOpts = GlobalOpts & {
  name?: string;
  schema?: string;
  prompt?: string;
  trigger?: string;
  spanName?: string[];
  filter?: string[];
  /** commander's `--no-filters` sets this false; clears all filters. */
  filters?: boolean;
  runMode?: string;
  sampleRate?: string;
  /** `--no-sampling` clears the stored rate. */
  sampling?: boolean;
  disabled?: boolean;
  /** commander's `--no-disabled` → `disabled: false`, i.e. re-enable. */
  llmProfileId?: string;
  model?: string;
};

/** In the same words `--trigger` accepts, so output can be fed back in. */
export const describeTrigger = (trigger: SignalTrigger): string => {
  if (trigger.type === "rootSpanFinished") return "root-span-finished";
  return `span-name: ${trigger.spanNames.join(", ")}`;
};

/** JSON, matching what `--filter` takes. */
export const describeFilters = (filters: SignalFilter[]): string =>
  filters.length === 0
    ? "none"
    : filters.map((f) => JSON.stringify(f)).join(" AND ");

/**
 * Field names, each with the answers it explains: `frustrated (explains true), sev`.
 * Servers older than `fields` return only `legacySchema`, a JSON Schema.
 */
export const describeFields = (
  fields: SignalFields | undefined,
  legacySchema?: Record<string, unknown>,
): string =>
  Object.entries(
    fields ?? (legacySchema?.properties as SignalFields | undefined) ?? {},
  )
    .map(([name, field]) => {
      const options: Array<{ value?: unknown; explain?: boolean }> =
        "options" in field && field.options ? field.options : [];
      const explained = options
        .map((o, i) => ({ ...o, label: o.value ?? i }))
        .filter((o) => o.explain)
        .map((o) => String(o.label));
      return explained.length
        ? `${name} (explains ${explained.join(", ")})`
        : name;
    })
    .join(", ");

/** Older servers return no run mode: there the LLM answers every trace. */
const describeRunMode = (of: { runMode?: SignalRunMode } | undefined): string =>
  of?.runMode ?? "llm";

const printSignal = (signal: Signal): void => {
  logger.info(`${signal.name} (${signal.id})`);
  logger.info(`  prompt:       ${signal.prompt}`);
  const fields = describeFields(signal.fields, signal.structuredOutput);
  logger.info(`  fields:       ${fields}`);
  logger.info(`  run mode:     ${describeRunMode(signal)}`);
  logger.info(`  trigger:      ${describeTrigger(signal.trigger)}`);
  logger.info(`  filters:      ${describeFilters(signal.filters)}`);
  logger.info(`  sample rate:  ${signal.sampleRate ?? "none"}`);
  logger.info(`  status:       ${signal.disabled ? "disabled" : "active"}`);
  // `env` = the server routes the signal through its process-level LLM_PROVIDER
  // (legacy signals, or every signal on Laminar Cloud).
  const profile =
    signal.llmProfileId === null
      ? "env"
      : `${signal.llmProfileName ?? "?"} (${signal.llmProfileId})`;
  logger.info(`  llm profile:  ${profile}`);
  logger.info(`  model:        ${signal.model ?? "env default"}`);
};

/**
 * Resolve a signal reference (id or name) to its id. Accepts a name so an agent
 * doesn't have to list first; an ambiguous substring is an error rather than a
 * silent pick, since update/delete are destructive.
 */
const resolveSignalId = async (
  client: LaminarClient,
  ref: string,
): Promise<string> => {
  // A uuid is unambiguous — use it directly and let the server 404.
  if (
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(ref)
  ) {
    return ref;
  }
  const matches = await client.signals.list(ref);
  const exact = matches.filter((s) => s.name === ref);
  const candidates = exact.length > 0 ? exact : matches;

  if (candidates.length === 0) {
    throw new Error(`No signal matching "${ref}" in this project.`);
  }
  if (candidates.length > 1) {
    throw new Error(
      `"${ref}" matches ${candidates.length} signals: ` +
        `${candidates.map((s) => `${s.name} (${s.id})`).join(", ")}. ` +
        "Pass the id instead.",
    );
  }
  return candidates[0].id;
};

/** `lmnr-cli signal list [name]` */
export const handleSignalList = async (
  client: LaminarClient,
  name: string | undefined,
  opts: GlobalOpts,
): Promise<void> => {
  const signals = await client.signals.list(name);

  if (opts.json) {
    outputJson(signals);
    return;
  }
  if (signals.length === 0) {
    logger.info("No signals found.");
    return;
  }

  const rows = signals.map((s) => [
    s.id,
    s.name,
    s.disabled ? "disabled" : "active",
    describeRunMode(s),
    s.sampleRate === null ? "-" : `${s.sampleRate}%`,
    describeTrigger(s.trigger),
    String(s.filters.length),
  ]);
  logger.info(
    renderTable(
      ["ID", "Name", "Status", "Run mode", "Sample", "Trigger", "Filters"],
      rows,
    ),
  );
};

/** `lmnr-cli signal get <signal>` */
export const handleSignalGet = async (
  client: LaminarClient,
  ref: string,
  opts: GlobalOpts,
): Promise<void> => {
  const signal = await client.signals.get(await resolveSignalId(client, ref));
  if (opts.json) {
    outputJson(signal);
    return;
  }
  printSignal(signal);
};

const printVersion = (entry: SignalVersion): void => {
  logger.info(`v${entry.version}  ${entry.createdAt}`);
  logger.info(`  prompt:   ${entry.definition?.prompt ?? ""}`);
  const fields = describeFields(
    entry.definition?.fields,
    entry.definition?.structuredOutputSchema,
  );
  logger.info(`  fields:   ${fields}`);
  logger.info(`  run mode: ${describeRunMode(entry.definition)}`);
};

/**
 * The definition a `create` sends: from the flags, or from one signal of a
 * `--from` file, whose `mode` is a stored signal's `runMode`.
 */
const readDefinition = async (
  name: string | undefined,
  opts: SignalCreateOpts,
): Promise<
  Pick<
    CreateSignalOptions,
    "name" | "prompt" | "fields" | "structuredOutput" | "runMode"
  >
> => {
  if (opts.from === undefined) {
    if (name === undefined) throw new Error("Signal name is required");
    if (opts.prompt === undefined) throw new Error("--prompt is required");
    if (opts.schema === undefined) throw new Error("--schema is required");
    return {
      name: validateName(name),
      prompt: validatePrompt(opts.prompt),
      ...parseSchema(opts.schema),
      runMode: parseRunMode(opts.runMode, "--run-mode"),
    };
  }
  for (const [flag, value] of [
    ["--prompt", opts.prompt],
    ["--schema", opts.schema],
    ["--run-mode", opts.runMode],
  ]) {
    if (value !== undefined) {
      throw new Error(`${flag} cannot be combined with --from`);
    }
  }
  const signal = pickSignal(await loadSignals(opts.from), name, opts.from);
  const where = `${opts.from}: signal "${signal.name}"`;
  const runMode = parseRunMode(signal.mode, `${where}: mode`);
  if (signal.notes?.length) {
    logger.warn(`${where}: notes are not saved with the signal`);
  }
  return {
    name: signal.name,
    prompt: signal.prompt,
    fields: signal.fields,
    runMode,
  };
};

/**
 * Fails when the server saved the signal without the run mode asked for: one
 * from before run modes ignores the key and answers every trace with the LLM.
 */
const checkRunModeSaved = (
  signal: Signal,
  requested: SignalRunMode | undefined,
): void => {
  if (requested === undefined || describeRunMode(signal) === requested) return;
  throw new Error(
    `Signal "${signal.name}" (${signal.id}) was saved, but this Laminar ` +
      `server doesn't support the "${requested}" run mode, so the signal runs ` +
      'in "llm". Update the server, or delete the signal',
  );
};

/** An `optimized` signal with nothing to explain is allowed, but rarely meant. */
const warnNothingToExplain = (signal: Signal): void => {
  if (describeRunMode(signal) !== "optimized") return;
  const explains = Object.values(signal.fields ?? {}).some(
    (field) =>
      "options" in field && field.options?.some((option) => option.explain),
  );
  if (explains) return;
  logger.warn(
    'No answer is marked "explain", so the LLM never runs: this signal only ' +
      "labels traces, and never alerts or forms clusters.",
  );
};

/**
 * `lmnr-cli signal versions <signal>` — historical judge definitions, oldest
 * first. The server path is a UUID; a name is resolved the same way as get.
 */
export const handleSignalVersions = async (
  client: LaminarClient,
  ref: string,
  opts: GlobalOpts,
): Promise<void> => {
  const versions = await client.signals.listVersions(
    await resolveSignalId(client, ref),
  );

  if (opts.json) {
    outputJson(versions);
    return;
  }
  if (versions.length === 0) {
    logger.info("No versions found.");
    return;
  }
  for (const [i, entry] of versions.entries()) {
    if (i > 0) logger.info("");
    printVersion(entry);
  }
};

/** `lmnr-cli signal create <name>`, or `create [name] --from <file>` */
export const handleSignalCreate = async (
  client: LaminarClient,
  name: string | undefined,
  opts: SignalCreateOpts,
): Promise<void> => {
  const definition = await readDefinition(name, opts);
  // undefined → the server applies its default (root span finished / >1000 tokens).
  const trigger = parseTrigger(opts.trigger, opts.spanName ?? []);

  const signal = await client.signals.create({
    ...definition,
    ...(trigger !== undefined ? { trigger } : {}),
    ...(opts.filter !== undefined
      ? { filters: opts.filter.map(parseFilter) }
      : {}),
    ...(opts.sampleRate !== undefined
      ? { sampleRate: parseSampleRate(opts.sampleRate) }
      : {}),
    ...(opts.disabled ? { disabled: true } : {}),
    // Pair-completeness / feature-gating / workspace membership are all
    // enforced server-side; `handleErrorMessage` surfaces the verbatim message.
    ...(opts.llmProfileId !== undefined
      ? { llmProfileId: opts.llmProfileId }
      : {}),
    ...(opts.model !== undefined ? { model: opts.model } : {}),
  });
  checkRunModeSaved(signal, definition.runMode);
  warnNothingToExplain(signal);

  if (opts.json) {
    outputJson(signal);
    return;
  }
  logger.info(`Created signal "${signal.name}".`);
  printSignal(signal);
};

/**
 * `lmnr-cli signal update <signal>` — partial patch: flags you don't pass leave
 * the stored value alone, so changing the prompt can't clear sampling or
 * re-enable a deactivated signal.
 */
export const handleSignalUpdate = async (
  client: LaminarClient,
  ref: string,
  opts: SignalUpdateOpts,
): Promise<void> => {
  if (opts.sampleRate !== undefined && opts.sampling === false) {
    throw new Error("--sample-rate cannot be combined with --no-sampling");
  }
  if (opts.filter !== undefined && opts.filters === false) {
    throw new Error("--filter cannot be combined with --no-filters");
  }

  const trigger = parseTrigger(opts.trigger, opts.spanName ?? []);

  const patch: UpdateSignalOptions = {
    ...(opts.name !== undefined ? { name: validateName(opts.name) } : {}),
    ...(opts.prompt !== undefined
      ? { prompt: validatePrompt(opts.prompt) }
      : {}),
    ...(opts.schema !== undefined ? parseSchema(opts.schema) : {}),
    ...(opts.runMode !== undefined
      ? { runMode: parseRunMode(opts.runMode, "--run-mode") }
      : {}),
    ...(opts.sampleRate !== undefined
      ? { sampleRate: parseSampleRate(opts.sampleRate) }
      : {}),
    // Explicit null is what clears the stored rate server-side.
    ...(opts.sampling === false ? { sampleRate: null } : {}),
    ...(opts.disabled !== undefined ? { disabled: opts.disabled } : {}),
    ...(trigger !== undefined ? { trigger } : {}),
    ...(opts.filter !== undefined
      ? { filters: opts.filter.map(parseFilter) }
      : {}),
    ...(opts.filters === false ? { filters: [] } : {}),
    // Absent = leave stored route; a half pair is rejected server-side. There
    // is no wire shape for clearing the route back to env.
    ...(opts.llmProfileId !== undefined
      ? { llmProfileId: opts.llmProfileId }
      : {}),
    ...(opts.model !== undefined ? { model: opts.model } : {}),
  };

  if (Object.keys(patch).length === 0) {
    throw new Error(
      "Nothing to update. Pass at least one of --name, --prompt, --schema, --run-mode, " +
        "--trigger, --filter, --no-filters, --sample-rate, --no-sampling, " +
        "--disabled, --no-disabled, --llm-profile-id, --model.",
    );
  }

  const signal = await client.signals.update(
    await resolveSignalId(client, ref),
    patch,
  );
  checkRunModeSaved(signal, patch.runMode);
  if (opts.schema !== undefined || opts.runMode !== undefined) {
    warnNothingToExplain(signal);
  }

  if (opts.json) {
    outputJson(signal);
    return;
  }
  logger.info(`Updated signal "${signal.name}".`);
  printSignal(signal);
};

/** `lmnr-cli signal delete <signal>` */
export const handleSignalDelete = async (
  client: LaminarClient,
  ref: string,
  opts: GlobalOpts,
): Promise<void> => {
  const signal = await client.signals.delete(
    await resolveSignalId(client, ref),
  );

  if (opts.json) {
    outputJson(signal);
    return;
  }
  logger.info(
    `Deleted signal "${signal.name}" (${signal.id}), its triggers, alerts, and events.`,
  );
};

/** `lmnr-cli signal backfill <signal> <trace-ids...>` */
export const handleSignalBackfill = async (
  client: LaminarClient,
  ref: string,
  traceIds: string[],
  opts: GlobalOpts,
): Promise<void> => {
  const signalId = await resolveSignalId(client, ref);
  const result = await client.signals.backfill(signalId, traceIds);

  if (opts.json) {
    outputJson(result);
    return;
  }
  logger.info(
    `Backfill job ${result.jobId} started: ${result.totalTraces} trace(s) ` +
      `queued for signal ${result.signalId}. Events show up as runs finish.`,
  );
};
