/**
 * One field of a signal's answer, keyed by its name in `fields`. The same shape
 * serves `signal create` and `signal run`. An option with `explain: true` asks
 * for an explanation whenever the answer is that option.
 */
export type SignalField = {
  description?: string;
} & (
  | { type: "string" | "number" }
  /** Options only mark `true` or `false` to explain. */
  | { type: "boolean"; options?: Array<{ value: boolean; explain?: boolean }> }
  | {
      type: "enum";
      options: Array<{
        value: string;
        description?: string;
        explain?: boolean;
      }>;
    }
  /** Options are worth 0, 1, … in order; 2 to 6 of them. */
  | {
      type: "score";
      options: Array<{ description: string; explain?: boolean }>;
    }
);

/**
 * A signal's payload schema: the fields the judge fills for each event, keyed
 * by name. Every field is required.
 */
export interface SignalStructuredOutput {
  fields: Record<string, SignalField>;
}

/**
 * WHEN a signal is evaluated, decided from a single span batch. A closed set,
 * not a column list: these are the only two shapes the backend evaluates, so
 * anything else would be stored and then silently never fire.
 */
export type SignalTrigger =
  | { type: "rootSpanFinished" }
  | { type: "spanName"; spanNames: string[] };

/**
 * WHETHER a fired signal runs — a property of the whole trace. Columns:
 * `total_token_count`, `status`, `span_names`. An empty list runs on every
 * firing trace. Extra keys are preserved so the shape can grow server-side
 * without an SDK release.
 */
export interface SignalFilter {
  column: string;
  operator: string;
  value: unknown;
  [key: string]: unknown;
}

export type SignalMode = "batch" | "realtime";

export interface Signal {
  id: string;
  projectId: string;
  name: string;
  prompt: string;
  structuredOutput: SignalStructuredOutput;
  sampleRate: number | null;
  disabled: boolean;
  createdAt: string;
  trigger: SignalTrigger;
  filters: SignalFilter[];
  mode: SignalMode;
  /** Workspace LLM profile id; `null` = runs on the server's env LLM. */
  llmProfileId: string | null;
  /** Display name of `llmProfileId`; `null` alongside it. */
  llmProfileName: string | null;
  /** Model pinned within the profile; `null` alongside `llmProfileId`. */
  model: string | null;
}

/**
 * Stored version blob on `GET /signals/{id}/versions`. Schema key is
 * `structuredOutputSchema`, not `structuredOutput` (that name is only on
 * `GET /signals/{id}`). `trigger`/`filters` are stored Filter[] JSON
 * (`signal_triggers.value` / `filters`), not the CLI tagged {@link SignalTrigger}.
 */
export interface SignalDefinition {
  name: string;
  prompt: string;
  structuredOutputSchema: SignalStructuredOutput;
  trigger: SignalFilter[];
  filters: SignalFilter[];
  mode: SignalMode;
  sampleRate: number | null;
  disabled: boolean;
  /** Both `null` = env-var routing. Cloud signals stay `null`. */
  llmProfileId: string | null;
  llmModel: string | null;
}

/**
 * One historical judge definition. `GET /signals/{id}`'s `version` field is
 * only the current pointer; this is the version log.
 */
export interface SignalVersion {
  version: number;
  definition: SignalDefinition;
  createdAt: string;
}

/**
 * `POST /signals/{id}/backfill` response: one signal job over the requested
 * traces. `totalTraces` counts the unique ids that were enqueued.
 */
export interface SignalBackfillResult {
  jobId: string;
  signalId: string;
  totalTraces: number;
}
