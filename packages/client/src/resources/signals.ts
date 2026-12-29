import {
  type Signal,
  type SignalBackfillResult,
  type SignalField,
  type SignalFields,
  type SignalFilter,
  type SignalMode,
  type SignalRunMode,
  type SignalTrigger,
  type SignalVersion,
} from "@lmnr-ai/types";

import { BaseResource, type LaminarAuth } from ".";

export interface CreateSignalOptions {
  name: string;
  prompt: string;
  /** The payload fields, keyed by name. Send this or `structuredOutput`. */
  fields?: SignalFields;
  /**
   * Deprecated: a JSON Schema (`{"properties": …}`) the server converts to
   * fields. Only for schemas written before `fields`.
   */
  structuredOutput?: Record<string, unknown>;
  /** Omit for no sampling. */
  sampleRate?: number;
  disabled?: boolean;
  /** Omit for the default (root span finished). */
  trigger?: SignalTrigger;
  /** Omit for the default (>1000 tokens); `[]` runs on every firing trace. */
  filters?: SignalFilter[];
  /** Omit for `llm`. Older servers ignore it. */
  runMode?: SignalRunMode;
  /** Deprecated: servers ignore it. */
  mode?: SignalMode;
  /**
   * Workspace LLM profile id (discover via `llmProfiles.list()`). Required
   * together with `model` on self-hosted deployments; rejected on Laminar
   * Cloud (the server has env-configured LLMs).
   */
  llmProfileId?: string;
  /** One of the profile's models. Required together with `llmProfileId`. */
  model?: string;
}

/** Which model answers a signal in a `run` request. */
export type InlineSignalMode = "decision" | "llm" | "optimized";

/** One field of an inline signal's answer: the same shape as a stored signal's. */
export type InlineSignalField = SignalField;

/**
 * A signal defined inline, as in a signals file. `llm` and `optimized` are a
 * stored signal's run modes. `decision` is the Decision model alone: boolean,
 * enum and score fields, and no explanations.
 */
export interface InlineSignal {
  name: string;
  prompt: string;
  mode: InlineSignalMode;
  /** Field name → field, like a stored signal's `fields`. */
  fields: Record<string, InlineSignalField>;
  /** Reviewers' feedback on earlier results, oldest first. */
  notes?: Array<{
    content: string;
    source_event?: {
      summaries?: string[];
      severity?: "info" | "warning" | "critical";
      payload?: unknown;
    };
  }>;
}

export interface SignalRunTrajectory {
  /** Unique in the request, at most 128 characters. */
  id: string;
  /** An ATIF v1 document, the records of an ATIF v2 file, or either file's text. */
  trajectory: unknown;
}

export interface RunSignalsOptions {
  signals: InlineSignal[];
  trajectories: SignalRunTrajectory[];
  signal?: AbortSignal;
}

/** A trajectory step that bears on an answer, from the Decision model. */
export interface SignalRunEvidence {
  step_id: number;
  confidence: number;
}

/** The tokens a run's model calls took. `input_tokens` includes the cached ones. */
export interface SignalRunUsage {
  input_tokens: number;
  cache_read_tokens: number;
  output_tokens: number;
}

/** One response line: the answer of one signal on one trajectory, or why there is none. */
export type SignalRunLine = {
  id: string;
  signal: string;
  run_id: string;
  usage?: SignalRunUsage;
} & (
  | {
      /** Who answered: the Decision model, the LLM, or the LLM after a decision. */
      route: "decision" | "llm" | "hybrid";
      /** `null` when the LLM found nothing. */
      result: Record<string, unknown> | null;
      /** What the LLM found, one per distinct issue. */
      summaries?: string[];
      severity?: "info" | "warning" | "critical";
      explanations?: Record<string, string>;
      evidence?: Record<string, SignalRunEvidence[]>;
    }
  | { error: { code: string; message: string } }
);

/**
 * A partial patch. Every field is optional and an ABSENT field leaves the stored
 * value alone. `sampleRate: null` clears sampling, `filters: []` clears filters.
 * `llmProfileId` + `model` must be sent together to re-route; the wire has no
 * shape for clearing the route back to the server's env LLM.
 */
export interface UpdateSignalOptions {
  /** Must stay unique within the project; the id, events, and alerts are kept. */
  name?: string;
  prompt?: string;
  /** Replaces every field. Send this or `structuredOutput`. */
  fields?: SignalFields;
  /** Deprecated: a JSON Schema the server converts to fields. */
  structuredOutput?: Record<string, unknown>;
  sampleRate?: number | null;
  disabled?: boolean;
  trigger?: SignalTrigger;
  filters?: SignalFilter[];
  /** Older servers ignore it. */
  runMode?: SignalRunMode;
  /** Deprecated: servers ignore it. */
  mode?: SignalMode;
  llmProfileId?: string;
  model?: string;
}

/**
 * Signals CRUD over the CLI user-token surface (`/v1/cli/signals`). Errors come
 * back as `{error}` with user-facing text (e.g. "A signal named X already
 * exists in this project"), raised verbatim by `handleErrorMessage`.
 */
export class SignalsResource extends BaseResource {
  constructor(baseHttpUrl: string, auth: LaminarAuth) {
    super(baseHttpUrl, auth);
  }

  public async list(name?: string): Promise<Signal[]> {
    const query = name ? `?${new URLSearchParams({ name }).toString()}` : "";
    const response = await fetch(
      `${this.baseHttpUrl}${this.apiPrefix}/signals${query}`,
      {
        method: "GET",
        headers: this.headers(),
      },
    );
    if (!response.ok) {
      await this.handleErrorMessage(response);
    }
    // Coerce a missing/non-array `signals` to [] so callers can .map/.length it;
    // a malformed body on a 2xx is exceptional, not the normal empty case.
    const body = (await response.json()) as { signals?: Signal[] };
    return Array.isArray(body?.signals) ? body.signals : [];
  }

  public async get(signalId: string): Promise<Signal> {
    const response = await fetch(
      `${this.baseHttpUrl}${this.apiPrefix}/signals/${signalId}`,
      { method: "GET", headers: this.headers() },
    );
    if (!response.ok) {
      await this.handleErrorMessage(response);
    }
    return response.json() as Promise<Signal>;
  }

  /**
   * Historical judge definitions for `signalId`, oldest first. Distinct from
   * `GET /signals/{id}`'s `version` field, which is only the current pointer.
   * 404 if that id isn't in this project; an empty list only if the signal
   * exists with no version rows.
   */
  public async listVersions(signalId: string): Promise<SignalVersion[]> {
    const response = await fetch(
      `${this.baseHttpUrl}${this.apiPrefix}/signals/${signalId}/versions`,
      { method: "GET", headers: this.headers() },
    );
    if (!response.ok) {
      await this.handleErrorMessage(response);
    }
    // Coerce a missing/non-array `versions` to [] so callers can .map/.length it;
    // a malformed body on a 2xx is exceptional, not the normal empty case.
    const body = (await response.json()) as { versions?: SignalVersion[] };
    return Array.isArray(body?.versions) ? body.versions : [];
  }

  public async create(options: CreateSignalOptions): Promise<Signal> {
    const response = await fetch(
      `${this.baseHttpUrl}${this.apiPrefix}/signals`,
      {
        method: "POST",
        headers: this.headers(),
        body: JSON.stringify(options),
      },
    );
    if (!response.ok) {
      await this.handleErrorMessage(response);
    }
    return response.json() as Promise<Signal>;
  }

  /**
   * PATCH, not PUT: only the keys present in `options` are sent, so the server
   * leaves everything else as stored. An explicit `null` on `sampleRate` must
   * survive serialization (it means "clear"), so nulls are NOT stripped here.
   */
  public async update(
    signalId: string,
    options: UpdateSignalOptions,
  ): Promise<Signal> {
    const response = await fetch(
      `${this.baseHttpUrl}${this.apiPrefix}/signals/${signalId}`,
      {
        method: "PATCH",
        headers: this.headers(),
        body: JSON.stringify(options),
      },
    );
    if (!response.ok) {
      await this.handleErrorMessage(response);
    }
    return response.json() as Promise<Signal>;
  }

  /** Deletes the signal, its triggers, its alerts, and its ClickHouse events. */
  public async delete(signalId: string): Promise<Signal> {
    const response = await fetch(
      `${this.baseHttpUrl}${this.apiPrefix}/signals/${signalId}`,
      { method: "DELETE", headers: this.headers() },
    );
    if (!response.ok) {
      await this.handleErrorMessage(response);
    }
    return response.json() as Promise<Signal>;
  }

  /**
   * Runs the signal over existing traces as one job. The server dedupes ids,
   * rejects the request if any id is not a UUID, and caps it at 10,000 unique
   * ids.
   */
  public async backfill(
    signalId: string,
    traceIds: string[],
  ): Promise<SignalBackfillResult> {
    const response = await fetch(
      `${this.baseHttpUrl}${this.apiPrefix}/signals/${signalId}/backfill`,
      {
        method: "POST",
        headers: this.headers(),
        body: JSON.stringify({ traceIds }),
      },
    );
    if (!response.ok) {
      await this.handleErrorMessage(response);
    }
    return response.json() as Promise<SignalBackfillResult>;
  }

  /**
   * Whether the project could run signals now (`GET /signals/run/check`), at no
   * cost. Throws the `LaminarApiError` that `run` would, such as a plan without
   * the Signals API or a reached usage limit.
   */
  public async checkRun(): Promise<void> {
    const response = await fetch(
      `${this.baseHttpUrl}${this.apiPrefix}/signals/run/check`,
      { headers: this.headers() },
    );
    if (!response.ok) throw await this.apiError(response);
  }

  /**
   * Runs every signal on every trajectory (`POST /signals/run`) and yields one line
   * per trajectory × signal as each run finishes. The request stays open until the
   * last line; aborting it stops the runs that have not finished.
   *
   * A refused request is a `LaminarApiError`. The server checks the whole request
   * before it runs anything: a 400's `body.details` lists what is wrong.
   */
  public async *run(options: RunSignalsOptions): AsyncGenerator<SignalRunLine> {
    const response = await fetch(
      `${this.baseHttpUrl}${this.apiPrefix}/signals/run`,
      {
        method: "POST",
        headers: { ...this.headers(), Accept: "application/x-ndjson" },
        body: JSON.stringify({
          signals: options.signals,
          trajectories: options.trajectories,
        }),
        signal: options.signal,
      },
    );
    if (!response.ok || !response.body) throw await this.apiError(response);
    const decoder = new TextDecoder();
    let buffered = "";
    for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
      buffered += decoder.decode(chunk, { stream: true });
      let newline = buffered.indexOf("\n");
      while (newline >= 0) {
        const line = buffered.slice(0, newline).trim();
        buffered = buffered.slice(newline + 1);
        if (line) yield JSON.parse(line) as SignalRunLine;
        newline = buffered.indexOf("\n");
      }
    }
    if (buffered.trim()) yield JSON.parse(buffered) as SignalRunLine;
  }
}
