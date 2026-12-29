/**
 * One field of a signal's answer, keyed by its name in `fields`. An option with
 * `explain: true` asks for an explanation whenever the answer is that option.
 */
export type SignalField = {
  description?: string;
} & (
  | { type: "string" | "number" }
  /** Options say what `true` or `false` means, or mark one to explain. */
  | {
      type: "boolean";
      options?: Array<{
        value: boolean;
        description?: string;
        explain?: boolean;
      }>;
    }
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
 * A signal's payload: the fields the judge fills for each event, keyed by name,
 * in order. Every field is required.
 */
export type SignalFields = Record<string, SignalField>;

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

/**
 * Which model answers a stored signal. `llm`: the LLM, on every trace.
 * `optimized`: the Decision model, on every trace, and then the LLM only when
 * an answer is an option marked `explain`.
 */
export type SignalRunMode = "llm" | "optimized";

/** Deprecated: servers no longer have this setting, and ignore it on writes. */
export type SignalMode = "batch" | "realtime";

export interface Signal {
  id: string;
  projectId: string;
  name: string;
  prompt: string;
  fields: SignalFields;
  /** Deprecated: `fields` compiled to a JSON Schema, for older readers. */
  structuredOutput?: Record<string, unknown>;
  sampleRate: number | null;
  disabled: boolean;
  createdAt: string;
  trigger: SignalTrigger;
  filters: SignalFilter[];
  /** Absent on older servers, where the LLM answers every trace. */
  runMode?: SignalRunMode;
  /** Deprecated: only older servers return it. */
  mode?: SignalMode;
  /** Workspace LLM profile id; `null` = runs on the server's env LLM. */
  llmProfileId: string | null;
  /** Display name of `llmProfileId`; `null` alongside it. */
  llmProfileName: string | null;
  /** Model pinned within the profile; `null` alongside `llmProfileId`. */
  model: string | null;
}

/**
 * Stored version blob on `GET /signals/{id}/versions`, with `fields` keyed by
 * name as on `GET /signals/{id}`. `trigger`/`filters` are stored Filter[] JSON
 * (`signal_triggers.value` / `filters`), not the CLI tagged {@link SignalTrigger}.
 */
export interface SignalDefinition {
  name: string;
  prompt: string;
  fields: SignalFields;
  /** Deprecated: returned in place of `fields` by older servers. */
  structuredOutputSchema?: Record<string, unknown>;
  trigger: SignalFilter[];
  filters: SignalFilter[];
  /** Absent on older servers, where the LLM answers every trace. */
  runMode?: SignalRunMode;
  /** Deprecated: only older servers return it. */
  mode?: SignalMode;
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
