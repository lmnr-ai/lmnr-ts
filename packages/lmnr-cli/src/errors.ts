import { emitError } from "./utils/output";

/**
 * A CLI error carrying its own machine-readable `code` and process `exitCode`.
 * Pairing them here keeps a catch site from drifting them apart.
 *
 * Two entry styles: wrapped commands `throw` it (the envelope's `ExitCodeMapper`
 * reads `.exitCode`); bare-action commands pass it to {@link failWith}.
 */
export class CliError extends Error {
  constructor(
    readonly code: string,
    readonly exitCode: number,
    message: string,
  ) {
    super(message);
    this.name = "CliError";
  }
}

/**
 * Factories — the single source of truth pairing each wire `code` with its exit
 * code. The `code` strings are a wire contract (agents parse `{error: <code>}`),
 * so several distinct codes intentionally share an exit number (e.g. the exit-7
 * group below).
 */
export const loginFailed = (m: string) => new CliError("login_failed", 6, m);
export const noAccess = (m: string) => new CliError("no_access", 4, m);
export const noProject = (m: string) => new CliError("no_project", 7, m);
export const noProjects = (m: string) => new CliError("no_projects", 7, m);
export const projectAmbiguous = (m: string) =>
  new CliError("project_ambiguous", 7, m);
export const setupInvariant = (m: string) =>
  new CliError("setup_invariant", 7, m);
export const listProjectsFailed = (m: string) =>
  new CliError("list_projects_failed", 10, m);
export const keyProbeFailed = (m: string) =>
  new CliError("key_probe_failed", 11, m);
export const keyMismatch = (m: string) => new CliError("key_mismatch", 12, m);
export const setupKeyFailed = (m: string) =>
  new CliError("setup_key_failed", 9, m);
export const mintFailed = (m: string) => new CliError("mint_failed", 9, m);
export const configWriteFailed = (m: string) =>
  new CliError("config_write_failed", 8, m);
export const unsupportedAgent = (m: string) =>
  new CliError("unsupported_agent", 13, m);
export const schemaFetchFailed = (m: string) =>
  new CliError("schema_fetch_failed", 15, m);
export const invalidEvalsDir = (m: string) =>
  new CliError("invalid_evals_dir", 16, m);
export const archiveTooLarge = (m: string) =>
  new CliError("archive_too_large", 16, m);
export const missingTool = (m: string) => new CliError("missing_tool", 17, m);
export const harborFailed = (m: string) => new CliError("harbor_failed", 18, m);
export const missingEnv = (m: string) => new CliError("missing_env", 19, m);
export const dockerFailed = (m: string) => new CliError("docker_failed", 20, m);
export const remoteRunFailed = (m: string) =>
  new CliError("remote_run_failed", 21, m);
export const localEdits = (m: string) => new CliError("local_edits", 22, m);
export const trialsErrored = (m: string) =>
  new CliError("trials_errored", 23, m);
// A local eval run's check of its project key: rejected, or no answer.
export const laminarKeyRejected = (m: string) =>
  new CliError("laminar_key_rejected", 24, m);
export const laminarUnreachable = (m: string) =>
  new CliError("laminar_unreachable", 24, m);
// `signal run`: a bad input or signals file, or runs that ended with an error.
export const invalidSignalRunInput = (m: string) =>
  new CliError("invalid_signal_run_input", 25, m);
export const signalRunsFailed = (m: string) =>
  new CliError("signal_runs_failed", 26, m);
// Ctrl-C: 130 is the shell's exit code for SIGINT.
export const signalRunInterrupted = (m: string) =>
  new CliError("signal_run_interrupted", 130, m);
// Eval dataset API failures without an exit code of their own.
export const storageNotConfigured = (m: string) =>
  new CliError("storage_not_configured", 1, m);
export const versionNotFound = (m: string) =>
  new CliError("version_not_found", 1, m);

/**
 * Bare exit codes for the two sites that DON'T go through `failWith`: each emits
 * a bespoke `--json` payload the generic `{error, detail}` envelope can't carry,
 * so it `process.exit`s directly. The numbers live here so the whole exit-code
 * contract stays in one place (8 is the same code as `config_write_failed`).
 */
export const EXIT_ENV_WRITE_FAILED = 8;
export const EXIT_INSTALL_FAILED = 14;

/**
 * Render a {@link CliError} through the shared `emitError` envelope and exit.
 * For the bare-action onboarding commands that own their --json contract.
 *
 * A `function` declaration (not an arrow) on purpose: TS only applies
 * `never`-return narrowing to a call when the callee is a function declaration,
 * so `if (!creds) failWith(...)` narrows `creds` afterward.
 */
export function failWith(isJson: boolean, err: CliError): never {
  emitError(isJson, err.code, err.message);
  process.exit(err.exitCode);
}
