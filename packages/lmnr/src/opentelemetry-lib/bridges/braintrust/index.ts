/**
 * Braintrust → Laminar bridge (`Laminar.initialize({ bridges: ["braintrust"] })`).
 *
 * Braintrust's SDK isn't built on OpenTelemetry: it uploads span rows to
 * Braintrust's `/logs3` endpoint from a background logger. The bridge reads
 * those rows in process, where the background logger has merged and masked
 * them and is about to serialize them, and records each span as a Laminar
 * span. What Braintrust uploads is unchanged.
 *
 * - `tap.ts`: where and how the Braintrust SDK is hooked.
 * - `spans.ts`: merging a span's rows into one Laminar span, ids and nesting.
 * - `translate.ts`: pure row → Laminar attribute conversions.
 */
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";

import { errorMessage } from "@lmnr-ai/types";

import { initializeLogger } from "../../../utils";
import { getSpanProcessor } from "../../tracing/index";
import { ExitHooks } from "../shared/exit";
import {
  type Bridge,
  type BridgeContext,
  type InstrumentationKey,
} from "../types";
import { BraintrustSpanRecorder } from "./spans";
import { BraintrustTap } from "./tap";

const logger = initializeLogger();

// The oldest major the tap works with: 3.x keeps its state in
// `Symbol.for("braintrust-state")`, 4.x in `"braintrust-state-v4"`; 2.x and
// older in `__inherited_braintrust_state`, which isn't read.
const MIN_BRAINTRUST_MAJOR = 3;

/**
 * The installed `braintrust` version, from this SDK's location or the app's
 * working directory; undefined when it can't be resolved (bundled apps).
 */
const braintrustVersion = (): string | undefined => {
  const resolvers: NodeJS.Require[] = [require];
  try {
    resolvers.push(createRequire(join(process.cwd(), "package.json")));
  } catch {
    // No usable working directory, e.g. in a bundled or sandboxed runtime.
  }
  for (const resolver of resolvers) {
    try {
      const path = resolver.resolve("braintrust/package.json");
      const version: unknown = JSON.parse(readFileSync(path, "utf8")).version;
      if (typeof version === "string") return version;
    } catch {
      // Not resolvable from here.
    }
  }
  return undefined;
};

export class BraintrustBridge implements Bridge {
  readonly name = "braintrust" as const;
  /**
   * What Braintrust's wrappers and integrations record: provider SDK calls
   * (`wrapOpenAI`, `wrapAnthropic`, `wrapGoogleGenAI`, OpenRouter), LangChain
   * runs (its callback handler) and the agent SDKs it integrates with
   * (`wrapClaudeAgentSDK`, the OpenAI Agents trace processor). Same set as
   * lmnr-python's `BraintrustBridge.conflicting_instruments`, less the
   * instruments TS doesn't have. The AI SDK has no Laminar
   * auto-instrumentation to disable (`wrapAISDK` and Laminar's
   * `getTracer()` telemetry are both opt-in per call).
   */
  readonly conflictingInstrumentations: readonly InstrumentationKey[] = [
    "OpenAI",
    "anthropic",
    "cohere",
    "google_genai",
    "openrouter",
    "langchain",
    "openAIAgents",
    "claudeAgentSDK",
  ];
  readonly inheritsGlobalContext = false;

  private tap: BraintrustTap | undefined;
  private recorder: BraintrustSpanRecorder | undefined;
  private exitHooks: ExitHooks | undefined;

  /**
   * False only for a `braintrust` too old for the tap. A copy that can't be
   * resolved (bundled apps) is assumed to be a supported one, as the state
   * slot is what the tap reads.
   */
  isAvailable(): boolean {
    const version = braintrustVersion();
    const major = version ? Number.parseInt(version, 10) : undefined;
    if (major !== undefined && major < MIN_BRAINTRUST_MAJOR) {
      logger.warn(
        `The Laminar braintrust bridge needs braintrust >= ` +
          `${MIN_BRAINTRUST_MAJOR}.0.0 (found ${version}); Braintrust spans ` +
          "will not be sent to Laminar.",
      );
      return false;
    }
    return true;
  }

  install(_ctx: BridgeContext): void {
    this.uninstall();
    const recorder = new BraintrustSpanRecorder(braintrustVersion());
    const tap = new BraintrustTap(recorder);
    try {
      if (!tap.install()) {
        tap.uninstall();
        return;
      }
    } catch (e) {
      logger.warn(
        `Failed to install the Laminar braintrust bridge: ${errorMessage(e)}`,
      );
      tap.uninstall();
      return;
    }
    this.tap = tap;
    this.recorder = recorder;
    // Braintrust flushes its queue from its own `beforeExit` listener, which
    // may run after this one. Flush it first, so its last rows are
    // converted before Laminar's exit flush, then record the spans that
    // never ended. The processor is flushed directly, as in the LangSmith
    // bridge: `forceFlush()` first waits for pending streams.
    this.exitHooks = new ExitHooks(
      "Braintrust bridge",
      async () => {
        await tap.flushLoggers({ atExit: true });
        recorder.endOpenSpans();
        // Everything emitted, including the spans Braintrust's flush just
        // finished, so the processor is flushed whenever there is any.
        return recorder.takeEmitted();
      },
      async () => {
        await getSpanProcessor()?.forceFlush();
      },
    );
    this.exitHooks.install();
    logger.debug("Laminar braintrust bridge installed");
  }

  /**
   * Flush Braintrust's background loggers, so the rows still queued become
   * spans before `Laminar.flush()` exports: a serverless function that
   * flushes Laminar and freezes would lose them otherwise. Open spans stay
   * open; their end can still arrive.
   */
  async onFlush(): Promise<void> {
    try {
      await this.tap?.flushLoggers({ atExit: false });
    } catch (e) {
      logger.debug(
        `Laminar braintrust bridge: flushing Braintrust failed: ${errorMessage(e)}`,
      );
    }
  }

  /**
   * Flush Braintrust's background loggers, so the rows still queued reach
   * the recorder while the tap is installed, then record the spans that
   * haven't ended as incomplete. Runs before Laminar's final flush: once the
   * bridge is uninstalled, neither can arrive.
   */
  async onShutdown(): Promise<void> {
    try {
      await this.tap?.flushLoggers({ atExit: false });
      const ended = this.recorder?.endOpenSpans() ?? 0;
      if (ended > 0) {
        logger.debug(`Laminar braintrust bridge: ${ended} spans had not ended`);
      }
    } catch (e) {
      logger.debug(
        `Laminar braintrust bridge: ending open spans failed: ${errorMessage(e)}`,
      );
    }
  }

  uninstall(): void {
    try {
      this.exitHooks?.uninstall();
      this.tap?.uninstall();
    } catch (e) {
      logger.debug(
        `Failed to uninstall the Laminar braintrust bridge: ${errorMessage(e)}`,
      );
    } finally {
      this.tap = undefined;
      this.recorder = undefined;
      this.exitHooks = undefined;
    }
  }
}
