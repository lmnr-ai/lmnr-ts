import {
  type Signal,
  type SignalBackfillResult,
  type SignalFilter,
  type SignalMode,
  type SignalStructuredOutput,
  type SignalTrigger,
  type SignalVersion,
} from "@lmnr-ai/types";

import { BaseResource, type LaminarAuth } from ".";

export interface CreateSignalOptions {
  name: string;
  prompt: string;
  structuredOutput: SignalStructuredOutput;
  /** Omit for no sampling. */
  sampleRate?: number;
  disabled?: boolean;
  /** Omit for the default (root span finished). */
  trigger?: SignalTrigger;
  /** Omit for the default (>1000 tokens); `[]` runs on every firing trace. */
  filters?: SignalFilter[];
  /** Defaults to `"realtime"`. */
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

/**
 * One field of an inline signal's answer, keyed by its name in `properties`. An
 * option with `explain: true` asks for an explanation whenever the field's
 * answer is that option.
 */
export type InlineSignalProperty = {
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
 * A signal defined inline in a `run` request. `decision` answers boolean, enum
 * and score fields with one Decision model request; `llm` runs the LLM agent;
 * `optimized` decides, then reruns on the LLM when an answer is one to explain.
 */
export interface InlineSignal {
  name: string;
  prompt: string;
  mode: InlineSignalMode;
  /** Field name → field, like a stored signal's `structuredOutput.properties`. */
  properties: Record<string, InlineSignalProperty>;
}

export interface SignalRunTrajectory {
  id: string;
  /** An ATIF trajectory. */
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

/**
 * One response line: the answer of one signal on one trajectory. `result` is
 * null when an `llm` run found nothing.
 */
export type SignalRunLine =
  | {
      id: string;
      signal: string;
      route: "decision" | "llm" | "hybrid";
      result: Record<string, unknown> | null;
      explanations?: Record<string, string>;
      evidence?: Record<string, SignalRunEvidence[]>;
    }
  | { id: string; signal: string; error: { code: string; message: string } };

/** A 400 from `run`: the server checks the whole request before it runs anything. */
export class InvalidSignalRunError extends Error {
  constructor(
    message: string,
    public readonly details: string[],
  ) {
    super(message);
  }
}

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
  structuredOutput?: SignalStructuredOutput;
  sampleRate?: number | null;
  disabled?: boolean;
  trigger?: SignalTrigger;
  filters?: SignalFilter[];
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
   * Runs every signal on every trajectory (`POST /signals/run`) and yields one line
   * per trajectory × signal as each run finishes. The request stays open until the
   * last line; aborting it stops the runs that have not finished.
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
    if (response.status === 400) {
      const text = await response.text();
      let body: { error?: unknown; details?: unknown } = {};
      try {
        body = JSON.parse(text) as typeof body;
      } catch {
        // Not JSON: actix rejected the body before the handler ran.
      }
      const details = Array.isArray(body.details)
        ? body.details.map(String)
        : [];
      throw new InvalidSignalRunError(
        typeof body.error === "string" ? body.error : text,
        details,
      );
    }
    if (!response.ok || !response.body) {
      await this.handleErrorMessage(response);
    }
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
