import { BrowserEventsResource } from "./resources/browser-events";
import { CliResource } from "./resources/cli";
import { DatasetsResource } from "./resources/datasets";
import { EvalDatasetsResource } from "./resources/eval-datasets";
import { EvalsResource } from "./resources/evals";
import { EvaluatorsResource } from "./resources/evaluators";
import { HostedEvalsResource } from "./resources/hosted-evals";
import { type LaminarAuth } from "./resources/index";
import { LlmProfilesResource } from "./resources/llm-profiles";
import { RolloutSessionsResource } from "./resources/rollout-sessions";
import { SignalsResource } from "./resources/signals";
import { SqlResource } from "./resources/sql";
import { TagsResource } from "./resources/tags";
import { TracesResource } from "./resources/traces";
import { TrajectoriesResource } from "./resources/trajectories";
import { loadEnv } from "./utils";

export class LaminarClient {
  private baseUrl: string;
  private auth: LaminarAuth;
  private configuredUrl?: string;
  private _browserEvents: BrowserEventsResource;
  private _cli: CliResource;
  private _datasets: DatasetsResource;
  private _evalDatasets: EvalDatasetsResource;
  private _evals: EvalsResource;
  private _evaluators: EvaluatorsResource;
  private _hostedEvals: HostedEvalsResource;
  private _llmProfiles: LlmProfilesResource;
  private _rolloutSessions: RolloutSessionsResource;
  private _signals: SignalsResource;
  private _sql: SqlResource;
  private _tags: TagsResource;
  private _traces: TracesResource;
  private _trajectories: TrajectoriesResource;

  constructor({
    baseUrl,
    port,
    auth,
    projectApiKey,
    cliUserProjectId,
  }: {
    baseUrl?: string;
    port?: number;
    /**
     * Unified auth. A discriminated union that drives both the URL prefix and
     * the request headers:
     *  - `{ type: "apiKey", key }`               → project key, `/v1/*`.
     *  - `{ type: "userToken", token, projectId }` → user JWT, `/v1/cli/*` with
     *    `x-lmnr-project-id`.
     * When omitted, the legacy `projectApiKey` / `cliUserProjectId` fields (or
     * `LMNR_PROJECT_API_KEY`) are normalized into this union.
     */
    auth?: LaminarAuth;
    /**
     * @deprecated Pass `auth: { type: "apiKey", key }` instead. Kept for
     * backward compatibility — normalized into the unified `auth` union.
     */
    projectApiKey?: string;
    /**
     * @deprecated Pass `auth: { type: "userToken", token, projectId }` instead.
     * Kept for backward compatibility: when set, the legacy `projectApiKey` is
     * treated as a user JWT and routes to `/v1/cli/*` with this project id.
     */
    cliUserProjectId?: string;
  } = {}) {
    loadEnv();
    this.auth = LaminarClient.normalizeAuth(
      auth,
      projectApiKey,
      cliUserProjectId,
    );
    const resolvedBaseUrl = baseUrl ?? process.env.LMNR_BASE_URL;
    this.configuredUrl = resolvedBaseUrl;
    const httpPort =
      port ??
      (resolvedBaseUrl?.match(/:\d{1,5}$/g)
        ? parseInt(resolvedBaseUrl.match(/:\d{1,5}$/g)![0].slice(1))
        : 443);
    const baseUrlNoPort = resolvedBaseUrl
      ?.replace(/\/$/, "")
      .replace(/:\d{1,5}$/g, "");
    this.baseUrl = `${baseUrlNoPort ?? "https://api.lmnr.ai"}:${httpPort}`;
    this._browserEvents = new BrowserEventsResource(this.baseUrl, this.auth);
    this._cli = new CliResource(this.baseUrl, this.auth);
    this._datasets = new DatasetsResource(this.baseUrl, this.auth);
    this._evalDatasets = new EvalDatasetsResource(this.baseUrl, this.auth);
    this._evals = new EvalsResource(this.baseUrl, this.auth);
    this._evaluators = new EvaluatorsResource(this.baseUrl, this.auth);
    this._hostedEvals = new HostedEvalsResource(this.baseUrl, this.auth);
    this._llmProfiles = new LlmProfilesResource(this.baseUrl, this.auth);
    this._rolloutSessions = new RolloutSessionsResource(
      this.baseUrl,
      this.auth,
    );
    this._signals = new SignalsResource(this.baseUrl, this.auth);
    this._sql = new SqlResource(this.baseUrl, this.auth);
    this._tags = new TagsResource(this.baseUrl, this.auth);
    this._traces = new TracesResource(this.baseUrl, this.auth);
    this._trajectories = new TrajectoriesResource(this.baseUrl, this.auth);
  }

  /**
   * The fully-resolved API origin every resource fetches from, e.g.
   * `http://localhost:8000`. Already normalized: trailing slash removed, any
   * port embedded in `baseUrl` stripped, and the effective port appended.
   *
   * Exposed so callers can name the real address in diagnostics instead of
   * rebuilding it from `baseUrl` + `port` — that reconstruction drifts from
   * this normalization and prints things like `http://host:8000:9000`.
   */
  public get apiBaseUrl(): string {
    return this.baseUrl;
  }

  /**
   * Normalize the constructor's auth inputs into a {@link LaminarAuth} union.
   * Precedence: an explicit `auth` wins; otherwise the legacy
   * `projectApiKey` (+ optional `cliUserProjectId`) is mapped — a present
   * `cliUserProjectId` selects the user-token surface, otherwise the project
   * key surface. Falls back to `LMNR_PROJECT_API_KEY` as a project key.
   */
  private static normalizeAuth(
    auth: LaminarAuth | undefined,
    projectApiKey: string | undefined,
    cliUserProjectId: string | undefined,
  ): LaminarAuth {
    if (auth) {
      return auth;
    }
    const key = projectApiKey ?? process.env.LMNR_PROJECT_API_KEY!;
    if (cliUserProjectId) {
      return { type: "userToken", token: key, projectId: cliUserProjectId };
    }
    return { type: "apiKey", key };
  }

  /**
   * The base URL this client was configured with (constructor arg or
   * `LMNR_BASE_URL`), before port normalization; `undefined` when the client
   * fell back to the default Laminar Cloud URL. Lets integrations that accept
   * a pre-constructed client derive companion transports (e.g. a span
   * exporter) from the same connection settings.
   */
  public get configuredBaseUrl(): string | undefined {
    return this.configuredUrl;
  }

  /**
   * The project API key this client authenticates with, or `undefined` when
   * it uses user-token auth.
   */
  public get apiKey(): string | undefined {
    return this.auth.type === "apiKey" ? this.auth.key : undefined;
  }

  public get browserEvents() {
    return this._browserEvents;
  }

  public get cli() {
    return this._cli;
  }

  public get datasets() {
    return this._datasets;
  }

  /** Eval datasets: Harbor tasks as content-addressed versions. */
  public get evalDatasets() {
    return this._evalDatasets;
  }

  public get evals() {
    return this._evals;
  }

  public get evaluators() {
    return this._evaluators;
  }

  public get hostedEvals() {
    return this._hostedEvals;
  }

  public get llmProfiles() {
    return this._llmProfiles;
  }

  public get signals() {
    return this._signals;
  }

  public get rolloutSessions() {
    return this._rolloutSessions;
  }

  public get sql() {
    return this._sql;
  }

  public get tags() {
    return this._tags;
  }

  public get traces() {
    return this._traces;
  }

  /** ATIF trajectories, stored as traces. */
  public get trajectories() {
    return this._trajectories;
  }
}

export type { CliProject, ProjectKeyProbe } from "./resources/cli";
export type { EvalTaskVersionRef } from "./resources/eval-datasets";
export type {
  HostedEvalRunLogLine,
  HostedEvalRunLogPage,
  HostedEvalSandboxStatus,
  StartHostedEvalRunOptions,
} from "./resources/hosted-evals";
export { LaminarApiError, type LaminarAuth } from "./resources/index";
export type {
  CreateLlmProfileOptions,
  LlmProfileSecretsInput,
  UpdateLlmProfileOptions,
} from "./resources/llm-profiles";
export {
  type CacheOutcome,
  RolloutSessionsResource,
} from "./resources/rollout-sessions";
export type {
  CreateSignalOptions,
  UpdateSignalOptions,
} from "./resources/signals";
export type { TrajectoryUploadResult } from "./resources/trajectories";
