/**
 * openinference → Laminar bridge (`Laminar.initialize({ bridges:
 * ["openinference"] })`): Arize Phoenix (`@arizeai/phoenix-otel`'s
 * `register()`), Arize AX (a `NodeTracerProvider` exporting to Arize, as its
 * docs set up) and any other app whose `@arizeai/openinference-*`
 * instrumentations write to the global OpenTelemetry tracer provider.
 *
 * The bridge adds a span processor to that provider. It hands Laminar's
 * processor a copy of every span the provider ends, translated to Laminar's
 * attributes (`translate.ts`); the provider's own exporters see the spans
 * exactly as before. Port of lmnr-python's `bridges/openinference/`, which
 * finds the provider through `OITracer` instead (details in `AGENTS.md`).
 */
import { errorMessage } from "@lmnr-ai/types";
import {
  type AttributeValue,
  type Context,
  ProxyTracerProvider,
  trace,
} from "@opentelemetry/api";

import { initializeLogger } from "../../../utils";
import {
  SPAN_BRIDGE_NAME,
  SPAN_BRIDGE_VERSION,
} from "../../tracing/attributes";
import { LaminarSpanProcessor } from "../../tracing/processor";
import { endCopy, type SdkSpan, startShadow } from "../shared/mirror";
import {
  type Bridge,
  type BridgeContext,
  LLM_INSTRUMENTATIONS,
} from "../types";
import { translateOpenInferenceAttributes } from "./translate";

const logger = initializeLogger();

const STATUS_CODE_ERROR = 2;

/**
 * The span processor the bridge adds to the source provider. One instance per
 * install, shared by every provider it is attached to.
 */
class OpenInferenceBridgeProcessor {
  // Laminar's `onStart` stamps per live span; a span that never ends is
  // collected with its entry.
  private readonly started = new WeakMap<
    object,
    Record<string, AttributeValue>
  >();

  constructor(readonly laminar: LaminarSpanProcessor) {}

  onStart(span: SdkSpan, parentContext: Context): void {
    try {
      this.started.set(span, startShadow(span, parentContext, this.laminar));
    } catch (e) {
      logger.debug(
        `Laminar openinference bridge onStart failed: ${errorMessage(e)}`,
      );
    }
  }

  onEnd(span: SdkSpan): void {
    try {
      const laminarAttributes = this.started.get(span);
      // Started before the bridge was attached: Laminar has no path for it.
      if (!laminarAttributes) return;
      this.started.delete(span);
      const translated = translateOpenInferenceAttributes(
        span.attributes ?? {},
      );
      translated[SPAN_BRIDGE_NAME] = "openinference";
      const scope = span.instrumentationScope ?? span.instrumentationLibrary;
      if (scope?.version && scope.name?.includes("openinference")) {
        translated[SPAN_BRIDGE_VERSION] = scope.version;
      }
      const failed = span.status?.code === STATUS_CODE_ERROR;
      this.laminar.onEnd(
        endCopy(
          span,
          laminarAttributes,
          translated,
          failed ? (span.status?.message ?? "") : undefined,
        ),
      );
    } catch (e) {
      logger.debug(
        `Laminar openinference bridge onEnd failed: ${errorMessage(e)}`,
      );
    }
  }

  // The copies wait in Laminar's batch: `provider.forceFlush()` (what Arize's
  // and Phoenix's docs tell apps to call) flushes them too.
  forceFlush(): Promise<void> {
    return this.laminar.forceFlush().catch((e: unknown) => {
      logger.debug(
        `Laminar openinference bridge flush failed: ${errorMessage(e)}`,
      );
    });
  }

  // `provider.shutdown()` calls `shutdown` on every processor without a
  // `forceFlush` first, so flush the copies here, or an app that only shuts
  // its provider down before exiting loses them. Laminar's processor itself
  // is Laminar's to shut down (`Laminar.shutdown()`).
  shutdown(): Promise<void> {
    return this.forceFlush();
  }
}

type MultiSpanProcessor = { _spanProcessors?: unknown };

/**
 * The SDK provider's multi span processor: `_activeSpanProcessor` in OTel JS
 * v2 / v3 (`BasicTracerProvider`, `NodeTracerProvider`, `sdk-trace`'s
 * `TracerProvider`), `activeSpanProcessor` in v1. Every tracer of the
 * provider holds this one object, so a processor added to its list sees the
 * spans of tracers created before too.
 */
const multiSpanProcessor = (
  provider: unknown,
): MultiSpanProcessor | undefined => {
  if (!provider || typeof provider !== "object") return undefined;
  const p = provider as Record<string, unknown>;
  const active = p._activeSpanProcessor ?? p.activeSpanProcessor;
  return active &&
    typeof active === "object" &&
    Array.isArray((active as MultiSpanProcessor)._spanProcessors)
    ? (active as MultiSpanProcessor)
    : undefined;
};

/** The provider a `ProxyTracerProvider` (the global slot) delegates to. */
const delegateOf = (provider: unknown): unknown => {
  const getDelegate = (provider as ProxyTracerProvider | undefined)
    ?.getDelegate;
  return typeof getDelegate === "function"
    ? getDelegate.call(provider)
    : provider;
};

const BRIDGE_WRAPPER = Symbol.for("lmnr.bridges.openinference.setDelegate");

type SetDelegate = ProxyTracerProvider["setDelegate"];

export class OpenInferenceBridge implements Bridge {
  readonly name = "openinference" as const;
  readonly conflictingInstrumentations = LLM_INSTRUMENTATIONS;
  readonly inheritsGlobalContext = true;

  private processor: OpenInferenceBridgeProcessor | undefined;
  private readonly attached = new Set<MultiSpanProcessor>();
  /** `ProxyTracerProvider.prototype`s whose `setDelegate` we wrapped. */
  private readonly patched = new Map<object, SetDelegate>();

  /**
   * Nothing to detect: the bridge needs only `@opentelemetry/api`, which
   * Laminar shares with the app, and attaches to whatever SDK provider is (or
   * becomes) global.
   */
  isAvailable(): boolean {
    return true;
  }

  install({ spanProcessor }: BridgeContext): void {
    this.uninstall();
    this.processor = new OpenInferenceBridgeProcessor(spanProcessor);
    const global = trace.getTracerProvider();
    // A provider registered later (`provider.register()`, Phoenix's
    // `register()`, which first resets the global slot with `trace.disable()`
    // and so a new `ProxyTracerProvider`) goes through `setDelegate`.
    this.patchSetDelegate(ProxyTracerProvider.prototype);
    if (global && typeof global === "object") {
      this.patchSetDelegate(Object.getPrototypeOf(global));
    }
    this.attach(delegateOf(global));
    logger.debug("Laminar openinference bridge installed");
  }

  uninstall(): void {
    for (const [proto, original] of this.patched) {
      const current = (proto as Record<string, unknown>).setDelegate as
        | (SetDelegate & { [BRIDGE_WRAPPER]?: boolean })
        | undefined;
      // Only undo our own wrapper; someone may have wrapped it since.
      if (current?.[BRIDGE_WRAPPER]) {
        (proto as Record<string, unknown>).setDelegate = original;
      }
    }
    this.patched.clear();
    const processor = this.processor;
    for (const multi of this.attached) {
      if (Array.isArray(multi._spanProcessors)) {
        multi._spanProcessors = multi._spanProcessors.filter(
          (p) => p !== processor,
        );
      }
    }
    this.attached.clear();
    this.processor = undefined;
  }

  /** @internal Put the bridge processor on `provider`, if it is an SDK one. */
  attach(provider: unknown): void {
    const processor = this.processor;
    if (!processor) return;
    try {
      const multi = multiSpanProcessor(provider);
      if (!multi) {
        logger.debug(
          "Laminar openinference bridge: the global tracer provider has no " +
            "span processors to join (none registered yet, or not an " +
            "OpenTelemetry SDK provider).",
        );
        return;
      }
      const processors = multi._spanProcessors as unknown[];
      if (processors.includes(processor)) return;
      if (processors.some((p) => p instanceof LaminarSpanProcessor)) {
        // The app exports this provider to Laminar already.
        logger.debug(
          "Laminar openinference bridge: the global provider already has a " +
            "LaminarSpanProcessor; not attaching.",
        );
        return;
      }
      // A new array: the provider may share the one the app passed as
      // `spanProcessors`.
      multi._spanProcessors = [...processors, processor];
      this.attached.add(multi);
      logger.debug("Laminar openinference bridge attached to a provider");
    } catch (e) {
      logger.debug(
        `Laminar openinference bridge failed to attach: ${errorMessage(e)}`,
      );
    }
  }

  private patchSetDelegate(proto: object | null): void {
    if (!proto || this.patched.has(proto)) return;
    const original = (proto as Record<string, unknown>).setDelegate as
      | (SetDelegate & { [BRIDGE_WRAPPER]?: boolean })
      | undefined;
    if (typeof original !== "function" || original[BRIDGE_WRAPPER]) return;
    const bridge = this;
    const wrapper = function (
      this: ProxyTracerProvider,
      ...args: Parameters<SetDelegate>
    ) {
      const result = original.apply(this, args);
      bridge.attach(args[0]);
      return result;
    };
    Object.defineProperty(wrapper, BRIDGE_WRAPPER, { value: true });
    (proto as Record<string, unknown>).setDelegate = wrapper;
    this.patched.set(proto, original);
  }
}
