/**
 * Where the bridge listens to the Braintrust SDK.
 *
 * Braintrust isn't OpenTelemetry-based: every span (`traced`, `startSpan`,
 * `wrapOpenAI` / `wrapAnthropic` / `wrapAISDK`, `logger.log`) is written as
 * rows that the process-wide `HTTPBackgroundLogger` queues and uploads to
 * Braintrust's `/logs3` endpoint. The bridge hooks two of its methods and
 * nothing else:
 *
 * - `log(items)`, called in the caller's async context as a span writes a
 *   row. The rows are lazy (computed at flush), so the tap only remembers
 *   the Laminar context each item was logged in, keyed by the item object.
 * - `unwrapLazyValues(items)`, called once per flush. It resolves to the
 *   rows as Braintrust is about to serialize them: merged per span, after
 *   the masking function, in order. The tap reads them once the promise
 *   resolves, links each span to the context of its first item, and hands a
 *   JSON copy of the rows to the recorder.
 *
 * Braintrust's rows are never changed, and the upload (direct, batched in
 * parallel, or through the overflow path for large payloads) happens after,
 * untouched.
 *
 * The logger class isn't exported, so the tap reaches it through
 * Braintrust's global state, which every copy of the SDK (CJS, ESM, bundled)
 * shares: `globalThis[Symbol.for("braintrust-state-v4")]` (4.x, created on
 * first use) or `Symbol.for("braintrust-state")` (3.x, created at import).
 * An empty slot gets an accessor that attaches the state when Braintrust
 * stores it, so `Laminar.initialize()` may run first. `state.httpLogger()`
 * is the background logger; its prototype is patched (once per copy).
 */
import { errorMessage } from "@lmnr-ai/types";
import { type Context } from "@opentelemetry/api";

import { initializeLogger, toJson } from "../../../utils";
import { LaminarContextManager } from "../../tracing/context";
import { type BraintrustSpanRecorder } from "./spans";

const logger = initializeLogger();

type Json = Record<string, any>;
type AnyFunction = (...args: any[]) => any;

const STATE_KEYS = [
  Symbol.for("braintrust-state-v4"),
  Symbol.for("braintrust-state"),
];

interface Patch {
  target: Json;
  name: string;
  wrapper: AnyFunction;
  original: AnyFunction;
}

interface Slot {
  key: symbol;
  /** The state Braintrust stored since the accessor was installed. */
  value: unknown;
}

const isObject = (value: unknown): value is Json =>
  typeof value === "object" && value !== null;

/**
 * The rows in `unwrapLazyValues`'s result, `[rows, attachments]`, where
 * rows are grouped into waves (current versions) or flat.
 */
const rowsOf = (unwrapped: unknown): unknown[] => {
  if (!Array.isArray(unwrapped) || !Array.isArray(unwrapped[0])) return [];
  return (unwrapped[0] as unknown[]).flatMap((item) =>
    Array.isArray(item) ? item : [item],
  );
};

/** A lazy item's value if it was computed, without computing it. */
const resolvedValue = (item: unknown): Json | undefined => {
  if (!isObject(item)) return undefined;
  if (typeof item.getSync === "function") {
    const result: unknown = item.getSync();
    if (isObject(result) && result.resolved === true) {
      return isObject(result.value) ? result.value : undefined;
    }
    return undefined;
  }
  // A plain record (dataset rows), not a lazy value.
  return item;
};

export class BraintrustTap {
  active = false;
  private readonly patches: Patch[] = [];
  private readonly slots: Slot[] = [];
  private readonly prototypes = new WeakSet<object>();
  // Lazy item → Laminar context it was logged in. Weak, so an item
  // Braintrust dropped (full queue) doesn't stay.
  private recordContexts = new WeakMap<object, Context>();
  // Background loggers that logged an item, to flush at process exit.
  private readonly loggers = new Set<Json>();

  constructor(private readonly recorder: BraintrustSpanRecorder) {}

  // --- capture ----------------------------------------------------------------

  private onLog(backgroundLogger: Json, items: unknown): void {
    if (!Array.isArray(items)) return;
    this.loggers.add(backgroundLogger);
    const context = LaminarContextManager.getContext();
    for (const item of items) {
      if (isObject(item)) this.recordContexts.set(item, context);
    }
  }

  private onUnwrapped(items: unknown, unwrapped: unknown): void {
    if (Array.isArray(items)) {
      for (const item of items) {
        if (!isObject(item)) continue;
        const context = this.recordContexts.get(item);
        if (context === undefined) continue;
        const spanId = resolvedValue(item)?.span_id;
        if (typeof spanId === "string") {
          this.recorder.linkContext(spanId, context);
        }
      }
    }
    const rows = rowsOf(unwrapped);
    if (rows.length === 0) return;
    const serialized = toJson(rows);
    if (serialized === undefined) return;
    const snapshot: unknown = JSON.parse(serialized);
    if (!Array.isArray(snapshot)) return;
    this.recorder.onRows(snapshot.filter((row): row is Json => isObject(row)));
  }

  /**
   * Flush Braintrust's background loggers, so their queued rows reach the
   * recorder. At exit (`atExit`), only as Braintrust's own `beforeExit`
   * handler would: those that registered it, i.e. not created with
   * `noExitFlush`. An explicit `Laminar.flush()` / `shutdown()` isn't an
   * exit, so it flushes them all, as their own timer eventually would.
   */
  async flushLoggers({ atExit }: { atExit: boolean }): Promise<void> {
    await Promise.all(
      [...this.loggers]
        .filter((bg) => !atExit || bg.exitFlushRegistered !== false)
        .map(async (bg) => {
          try {
            await bg.flush();
          } catch (e) {
            logger.debug(
              `Braintrust bridge could not flush Braintrust: ${errorMessage(e)}`,
            );
          }
        }),
    );
  }

  // --- wrappers ---------------------------------------------------------------

  private wrapLog(original: AnyFunction): AnyFunction {
    const tap = this;
    return function (this: Json, ...args: any[]) {
      if (tap.active) {
        try {
          tap.onLog(this, args[0]);
        } catch (e) {
          logger.debug(
            `Braintrust bridge failed to read a record: ${errorMessage(e)}`,
          );
        }
      }
      return original.apply(this, args);
    };
  }

  private wrapUnwrap(original: AnyFunction): AnyFunction {
    const tap = this;
    return function (this: Json, ...args: any[]) {
      const result = original.apply(this, args);
      if (!tap.active || !result || typeof result.then !== "function") {
        return result;
      }
      // Read in a branch of its own: what Braintrust awaits is `result`
      // itself, so its rows, timing and errors are untouched.
      (result as Promise<unknown>).then(
        (unwrapped) => {
          if (!tap.active) return;
          try {
            tap.onUnwrapped(args[0], unwrapped);
          } catch (e) {
            logger.debug(
              `Braintrust bridge failed to read rows: ${errorMessage(e)}`,
            );
          }
        },
        () => {
          // Braintrust handles its own failure.
        },
      );
      return result;
    };
  }

  // --- install ----------------------------------------------------------------

  private patch(
    target: Json,
    name: string,
    wrap: (original: AnyFunction) => AnyFunction,
  ): boolean {
    // Not `Object.hasOwn`: the repo's `lib` target predates ES2022.
    const original = Object.getOwnPropertyDescriptor(target, name)?.value;
    if (typeof original !== "function") return false;
    const wrapper = wrap(original as AnyFunction);
    target[name] = wrapper;
    this.patches.push({ target, name, wrapper, original });
    return true;
  }

  /** Patch the background logger class of a Braintrust state, once. */
  private attachState(state: unknown): void {
    if (!isObject(state) || typeof state.httpLogger !== "function") {
      logger.debug("Braintrust bridge: unexpected Braintrust state, skipped");
      return;
    }
    const backgroundLogger: unknown = state.httpLogger();
    const proto: unknown = isObject(backgroundLogger)
      ? Object.getPrototypeOf(backgroundLogger)
      : undefined;
    if (!isObject(proto) || this.prototypes.has(proto)) return;
    this.prototypes.add(proto);
    if (!this.patch(proto, "unwrapLazyValues", (o) => this.wrapUnwrap(o))) {
      logger.warn(
        "The Laminar braintrust bridge could not find braintrust's " +
          "HTTPBackgroundLogger.unwrapLazyValues; Braintrust spans will not " +
          "be sent to Laminar.",
      );
      return;
    }
    if (!this.patch(proto, "log", (o) => this.wrapLog(o))) {
      logger.warn(
        "The Laminar braintrust bridge could not find braintrust's " +
          "HTTPBackgroundLogger.log; Braintrust spans will be sent to " +
          "Laminar but not nested under Laminar spans.",
      );
    }
  }

  /** Attach Braintrust's state now, or when Braintrust stores it. */
  private watchSlot(key: symbol): boolean {
    const global = globalThis as unknown as Record<symbol, unknown>;
    const descriptor = Object.getOwnPropertyDescriptor(global, key);
    if (descriptor && "value" in descriptor && descriptor.value) {
      this.attachState(descriptor.value);
      return true;
    }
    if (descriptor && !("value" in descriptor)) {
      // Someone else's accessor: leave it.
      return false;
    }
    if (descriptor && !descriptor.configurable) return false;
    const slot: Slot = { key, value: descriptor?.value };
    const tap = this;
    Object.defineProperty(global, key, {
      configurable: true,
      enumerable: descriptor?.enumerable ?? true,
      get: () => slot.value,
      set(value: unknown) {
        slot.value = value;
        try {
          if (value) tap.attachState(value);
        } catch (e) {
          logger.debug(
            `Braintrust bridge failed to attach: ${errorMessage(e)}`,
          );
        }
      },
    });
    this.slots.push(slot);
    return true;
  }

  install(): boolean {
    let watched = false;
    for (const key of STATE_KEYS) {
      watched = this.watchSlot(key) || watched;
    }
    if (!watched) {
      logger.warn(
        "The Laminar braintrust bridge could not reach Braintrust's global " +
          "state; Braintrust spans will not be sent to Laminar.",
      );
      return false;
    }
    this.active = true;
    return true;
  }

  uninstall(): void {
    // A wrapper someone else put on top of ours stays, and ours inside it
    // just calls through.
    this.active = false;
    for (const { target, name, wrapper, original } of this.patches) {
      if (Object.getOwnPropertyDescriptor(target, name)?.value === wrapper) {
        target[name] = original;
      } else {
        logger.debug(`Braintrust bridge: ${name} was re-wrapped`);
      }
    }
    this.patches.length = 0;
    const global = globalThis as unknown as Record<symbol, unknown>;
    for (const slot of this.slots) {
      // A plain data property again, as Braintrust's assignment makes it.
      if (slot.value === undefined) {
        delete global[slot.key];
      } else {
        Object.defineProperty(global, slot.key, {
          configurable: true,
          enumerable: true,
          writable: true,
          value: slot.value,
        });
      }
    }
    this.slots.length = 0;
    this.recordContexts = new WeakMap();
    this.loggers.clear();
    this.recorder.clear();
  }
}
