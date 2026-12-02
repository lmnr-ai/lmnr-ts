/**
 * Turns the rows Braintrust's background logger uploads into Laminar spans.
 *
 * Braintrust writes a span as a series of partial rows (its start, each
 * `span.log(...)`, its end), merges the ones queued together and uploads
 * them to `/logs3` in batches. A long span can reach several flushes. The
 * recorder merges every row of a span by `span_id` and emits one finished
 * Laminar span when the merged row has `metrics.end`; later rows for it
 * (scores, feedback) are ignored.
 *
 * Ids: a span's Laminar span id is its Braintrust `span_id` when that is 16
 * hex digits (the default), its trace id the `root_span_id` (32 hex digits).
 * UUID ids (`BRAINTRUST_LEGACY_IDS`, older versions) go through the same
 * FNV-1a / UUID mapping as Python. A Braintrust root started under a Laminar
 * span joins that span's trace and nests under it.
 * Port of lmnr-python's `bridges/braintrust/spans.py`; keep the two in step.
 */
import { errorMessage } from "@lmnr-ai/types";
import {
  type AttributeValue,
  type Context,
  context as contextApi,
  ROOT_CONTEXT,
  SpanKind,
  SpanStatusCode,
  TraceFlags,
  trace,
} from "@opentelemetry/api";

import { initializeLogger, otelSpanIdToUUID, toJson } from "../../../utils";
import {
  PARENT_SPAN_IDS_PATH,
  PARENT_SPAN_PATH,
  SPAN_BRIDGE_NAME,
  SPAN_BRIDGE_VERSION,
  SPAN_IDS_PATH,
  SPAN_PATH,
  SPAN_TYPE,
} from "../../tracing/attributes";
import { getSpanProcessor, getTracerProvider } from "../../tracing/index";
import { fnv1a64 } from "../shared/ids";
import {
  associationAttributes,
  BRAINTRUST_METADATA,
  BRAINTRUST_SCORES,
  errorStatusMessage,
  exceptionAttributes,
  inputAttributes,
  isLlm,
  llmAttributes,
  metricsAttributes,
  outputAttributes,
  spanType,
  toolAttributes,
} from "./translate";

const logger = initializeLogger();

// Where a span came from, to find it in Braintrust.
const BRAINTRUST_ROW_ID = "braintrust.row.id";
const BRAINTRUST_SPAN_ID = "braintrust.span.id";
const BRAINTRUST_SPAN_TYPE = "braintrust.span.type";
// Set on a span that had not ended when Laminar shut down or the process
// exited; it ends then (`endOpenSpans`).
const BRAINTRUST_SPAN_INCOMPLETE = "braintrust.span.incomplete";

// Project logs (what `initLogger` writes) have `log_id == "g"`; experiments
// (`init`, `Eval`) and datasets write other objects, which aren't bridged.
const PROJECT_LOGS_ID = "g";

// Open spans, and recently finished ones (for children that start after
// their parent ended, and late rows for an emitted span). Both bounded: a
// span whose end never comes is dropped when evicted. At shutdown and
// process exit, the spans still open are emitted as incomplete.
const MAX_OPEN_SPANS = 10_000;
const MAX_FINISHED_SPANS = 10_000;
// Laminar contexts captured where a span was logged, waiting for its rows.
const MAX_PENDING_CONTEXTS = 10_000;

const HEX_16 = /^[0-9a-f]{16}$/i;
const HEX_32 = /^[0-9a-f]{32}$/i;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ZEROS = /^0+$/;

type Json = Record<string, any>;
type Attrs = Record<string, AttributeValue>;

/**
 * A Braintrust `span_id` as a 64-bit OTel span id (16 hex chars): itself
 * when it is 16 hex digits, else its FNV-1a hash (UUID ids). Same as
 * lmnr-python's `span_id_of`.
 */
export const spanIdOf = (braintrustSpanId: string): string => {
  if (!HEX_16.test(braintrustSpanId)) return fnv1a64(braintrustSpanId);
  return ZEROS.test(braintrustSpanId)
    ? "1".padStart(16, "0")
    : braintrustSpanId.toLowerCase();
};

/**
 * A Braintrust `root_span_id` as a 128-bit OTel trace id (32 hex chars):
 * itself when it is 32 hex digits, a UUID as its 128 bits, else its FNV-1a
 * hash. Same as lmnr-python's `trace_id_of`.
 */
export const traceIdOf = (rootSpanId: string): string => {
  const hex = UUID.test(rootSpanId) ? rootSpanId.replace(/-/g, "") : rootSpanId;
  if (!HEX_32.test(hex)) return fnv1a64(rootSpanId).padStart(32, "0");
  return ZEROS.test(hex) ? "1".padStart(32, "0") : hex.toLowerCase();
};

const isProjectLog = (row: Json): boolean =>
  row.log_id === PROJECT_LOGS_ID && !!row.project_id;

/**
 * A tool span Braintrust's OpenAI wrapper logs for each `function_call` item
 * a Responses call returns: the call the model asked for, which the app runs
 * itself (its own traced tool, if any). It has no output, and the LLM span's
 * output already holds the call, so it isn't bridged. Spans for tools the
 * provider runs (web search, MCP, ...) have output and are, and so are
 * failed calls (with an error). Python's wrapper logs these; JS 4.0.0's
 * `wrapOpenAI` doesn't, and its OpenAI Agents API instrumentation sets
 * `tool_type: "function_call"` with the call's output or error. Same as
 * lmnr-python's `is_function_call_marker`.
 */
const isFunctionCallMarker = (row: Json): boolean =>
  asObject(row.span_attributes).type === "tool" &&
  asObject(row.metadata).tool_type === "function_call" &&
  (row.output === undefined || row.output === null) &&
  (row.error === undefined || row.error === null);

const asObject = (value: unknown): Json =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Json)
    : {};

const isPlainObject = (value: unknown): value is Json =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * Braintrust's merge of a partial row into the span's row: objects merge key
 * by key, everything else is replaced.
 */
const mergeRow = (into: Json, row: Json): void => {
  for (const [key, value] of Object.entries(row)) {
    const current = into[key];
    if (isPlainObject(current) && isPlainObject(value)) {
      const merged = { ...current };
      mergeRow(merged, value);
      into[key] = merged;
    } else {
      into[key] = value;
    }
  }
};

/** Unix seconds (Braintrust's `metrics.start` / `end`) as epoch ms. */
const secondsToMs = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value)
    ? value * 1000
    : undefined;

const nameOf = (row: Json): string => {
  const name = asObject(row.span_attributes).name;
  return typeof name === "string" && name ? name : "span";
};

/** Insert into an insertion-ordered map, evicting the oldest past `max`. */
const setBounded = <V>(
  map: Map<string, V>,
  key: string,
  value: V,
  max: number,
): V | undefined => {
  map.set(key, value);
  if (map.size <= max) return undefined;
  const oldest = map.keys().next().value as string;
  const evicted = map.get(oldest);
  map.delete(oldest);
  return evicted;
};

/** Where a span sits in Laminar's tree; what its children need. */
interface SpanNode {
  traceId: string;
  spanId: string;
  path: string[];
  idsPath: string[];
}

interface OpenSpan {
  node: SpanNode;
  parentSpanId: string | undefined;
  parentPath: string[];
  parentIdsPath: string[];
  context: Context;
  isRoot: boolean;
  row: Json;
  extraAttributes: Attrs;
}

/** Merges each span's rows and emits one Laminar span when it ends. */
export class BraintrustSpanRecorder {
  private readonly open = new Map<string, OpenSpan>();
  private readonly finished = new Map<string, SpanNode>();
  private readonly contexts = new Map<string, Context>();
  // Spans emitted since `takeEmitted()` last read it.
  private emitted = 0;

  constructor(private readonly bridgeVersion: string | undefined) {}

  // --- input ------------------------------------------------------------------

  /**
   * The Laminar context where a span was first logged (in the caller's async
   * context, before its rows reach the background logger).
   */
  linkContext(braintrustSpanId: string, context: Context): void {
    if (
      this.contexts.has(braintrustSpanId) ||
      this.open.has(braintrustSpanId) ||
      this.finished.has(braintrustSpanId)
    ) {
      return;
    }
    setBounded(this.contexts, braintrustSpanId, context, MAX_PENDING_CONTEXTS);
  }

  /**
   * Rows of one flush, in Braintrust's order (a span's first row comes
   * before its children's). Each row is a JSON snapshot.
   */
  onRows(rows: Iterable<Json>): void {
    for (const row of rows) {
      try {
        this.onRow(row);
      } catch (e) {
        logger.debug(
          `Braintrust bridge failed to read a row: ${errorMessage(e)}`,
        );
      }
    }
  }

  private onRow(row: Json): void {
    const spanId = row.span_id;
    if (typeof spanId !== "string" || !spanId || !isProjectLog(row)) return;
    if (row._object_delete) return;
    // Scores or feedback logged after the span ended.
    if (this.finished.has(spanId)) return;
    let openSpan = this.open.get(spanId);
    if (!openSpan) {
      openSpan = this.start(spanId, row);
      if (setBounded(this.open, spanId, openSpan, MAX_OPEN_SPANS)) {
        logger.debug("Braintrust bridge: dropped a span that never ended");
      }
    }
    // A full rewrite of the row.
    if (row._is_merge === false) openSpan.row = {};
    mergeRow(openSpan.row, row);
    const end = asObject(openSpan.row.metrics).end;
    if (end === undefined || end === null) return;
    this.open.delete(spanId);
    setBounded(this.finished, spanId, openSpan.node, MAX_FINISHED_SPANS);
    if (isFunctionCallMarker(openSpan.row)) return;
    this.emit(openSpan);
  }

  // --- tree -------------------------------------------------------------------

  private nodeOf(spanId: string): SpanNode | undefined {
    return this.open.get(spanId)?.node ?? this.finished.get(spanId);
  }

  private start(spanId: string, row: Json): OpenSpan {
    const context = this.contexts.get(spanId) ?? ROOT_CONTEXT;
    this.contexts.delete(spanId);
    const parents = Array.isArray(row.span_parents)
      ? row.span_parents.filter((p: unknown) => typeof p === "string" && p)
      : [];
    const parentId: string | undefined = parents[0];
    const rootSpanId =
      typeof row.root_span_id === "string" && row.root_span_id
        ? row.root_span_id
        : spanId;

    const laminarSpan = trace.getSpan(context);
    const laminarContext = laminarSpan?.spanContext();
    const laminarValid =
      laminarContext !== undefined && trace.isSpanContextValid(laminarContext);
    const laminarPaths = (): [string[], string[]] => {
      const attrs = asObject((laminarSpan as any)?.attributes);
      return [
        Array.isArray(attrs[SPAN_PATH]) ? attrs[SPAN_PATH].map(String) : [],
        Array.isArray(attrs[SPAN_IDS_PATH])
          ? attrs[SPAN_IDS_PATH].map(String)
          : [],
      ];
    };

    const parent = parentId ? this.nodeOf(parentId) : undefined;
    let traceId: string;
    let parentSpanId: string | undefined;
    let parentPath: string[] = [];
    let parentIdsPath: string[] = [];
    if (parent) {
      traceId = parent.traceId;
      parentSpanId = parent.spanId;
      parentPath = [...parent.path];
      parentIdsPath = [...parent.idsPath];
    } else if (parentId) {
      parentSpanId = spanIdOf(parentId);
      if (laminarValid && laminarContext.spanId === parentSpanId) {
        // `@braintrust/otel`'s compat mode: Braintrust took the active
        // Laminar span as its parent, and its trace id.
        traceId = laminarContext.traceId;
        [parentPath, parentIdsPath] = laminarPaths();
      } else {
        // A parent from another process (propagated with `span.export()`)
        // or one that started before the bridge was installed.
        traceId = traceIdOf(rootSpanId);
      }
    } else if (laminarValid) {
      // A Braintrust trace started under a Laminar span joins its trace.
      traceId = laminarContext.traceId;
      parentSpanId = laminarContext.spanId;
      [parentPath, parentIdsPath] = laminarPaths();
    } else {
      traceId = traceIdOf(rootSpanId);
    }

    const ownId = spanIdOf(spanId);
    return {
      node: {
        traceId,
        spanId: ownId,
        path: [...parentPath, nameOf(row)],
        idsPath: [...parentIdsPath, otelSpanIdToUUID(ownId)],
      },
      parentSpanId,
      parentPath,
      parentIdsPath,
      context,
      isRoot: parents.length === 0,
      row: {},
      extraAttributes: {},
    };
  }

  // --- output -----------------------------------------------------------------

  /**
   * Emit every span that hasn't ended, ending now and marked
   * `braintrust.span.incomplete`. For shutdown and process exit, after which
   * its end can't arrive. Latest first, so children end before their
   * parents. Returns how many spans were emitted.
   */
  endOpenSpans(): number {
    const spans = [...this.open].reverse();
    this.open.clear();
    for (const [spanId, openSpan] of spans) {
      setBounded(this.finished, spanId, openSpan.node, MAX_FINISHED_SPANS);
    }
    let emitted = 0;
    for (const [, openSpan] of spans) {
      openSpan.extraAttributes[BRAINTRUST_SPAN_INCOMPLETE] = true;
      try {
        this.emit(openSpan);
        emitted += 1;
      } catch (e) {
        logger.debug(
          `Braintrust bridge failed to record an open span: ${errorMessage(e)}`,
        );
      }
    }
    return emitted;
  }

  private attributes(openSpan: OpenSpan): Attrs {
    const row = openSpan.row;
    const braintrustType = asObject(row.span_attributes).type;
    let metadata = asObject(row.metadata);
    const name = nameOf(row);
    const llm = isLlm(braintrustType);

    const attributes: Attrs = {
      [SPAN_TYPE]: spanType(braintrustType),
      [SPAN_BRIDGE_NAME]: "braintrust",
    };
    if (this.bridgeVersion) {
      attributes[SPAN_BRIDGE_VERSION] = this.bridgeVersion;
    }
    if (typeof row.id === "string") attributes[BRAINTRUST_ROW_ID] = row.id;
    if (typeof row.span_id === "string") {
      attributes[BRAINTRUST_SPAN_ID] = row.span_id;
    }
    if (typeof braintrustType === "string") {
      attributes[BRAINTRUST_SPAN_TYPE] = braintrustType;
    }
    if (openSpan.parentPath.length > 0) {
      attributes[PARENT_SPAN_PATH] = openSpan.parentPath;
      attributes[PARENT_SPAN_IDS_PATH] = openSpan.parentIdsPath;
    }

    Object.assign(
      attributes,
      inputAttributes(braintrustType, row.input, metadata),
      outputAttributes(braintrustType, row.output),
      toolAttributes(braintrustType, name, metadata),
    );
    if (llm) {
      const converted = llmAttributes(metadata, row.output);
      Object.assign(attributes, converted.attributes);
      metadata = converted.rest;
    }
    Object.assign(attributes, metricsAttributes(asObject(row.metrics)));
    // A root span's metadata is the trace's in Braintrust; an LLM span's
    // leftovers (`stream`, response fields) stay on the span.
    const association = associationAttributes(
      metadata,
      row.tags,
      openSpan.isRoot && !llm,
    );
    Object.assign(attributes, association.attributes);
    if (Object.keys(association.rest).length > 0) {
      attributes[BRAINTRUST_METADATA] = toJson(association.rest) ?? "{}";
    }
    const scores = row.scores;
    if (isPlainObject(scores) && Object.keys(scores).length > 0) {
      attributes[BRAINTRUST_SCORES] = toJson(scores) ?? "{}";
    }
    Object.assign(attributes, openSpan.extraAttributes);
    return attributes;
  }

  /**
   * A real span from Laminar's provider, with the row's ids stamped over the
   * SDK's (tracers can't take explicit ids), as the LangSmith bridge does.
   * Started inside the Laminar context the span was logged in, because
   * `LaminarSpanProcessor.onStart` reads association properties
   * (`Laminar.setTraceSessionId`, metadata, ...) from the active context;
   * they are applied after the row's own attributes and win over them.
   */
  private emit(openSpan: OpenSpan): void {
    const { node, parentSpanId, row } = openSpan;
    const metrics = asObject(row.metrics);
    const startMs = secondsToMs(metrics.start) ?? Date.now();
    const endMs = Math.max(secondsToMs(metrics.end) ?? Date.now(), startMs);
    const tracer = getTracerProvider().getTracer(
      "braintrust",
      this.bridgeVersion,
    );
    const parentContext =
      parentSpanId !== undefined
        ? trace.setSpanContext(ROOT_CONTEXT, {
            traceId: node.traceId,
            spanId: parentSpanId,
            traceFlags: TraceFlags.SAMPLED,
            isRemote: false,
          })
        : ROOT_CONTEXT;
    const span = contextApi.with(openSpan.context, () =>
      tracer.startSpan(
        nameOf(row),
        {
          startTime: startMs,
          kind: SpanKind.INTERNAL,
          attributes: this.attributes(openSpan),
        },
        parentContext,
      ),
    );
    if (!span.isRecording()) return;

    const allocatedSpanId = span.spanContext().spanId;
    Object.assign(span.spanContext(), {
      traceId: node.traceId,
      spanId: node.spanId,
    });
    if (allocatedSpanId !== node.spanId) {
      getSpanProcessor()?.dropPathInfo(allocatedSpanId);
    }
    if (parentSpanId !== undefined) {
      Object.assign(span, {
        parentSpanId,
        parentSpanContext: {
          traceId: node.traceId,
          spanId: parentSpanId,
          traceFlags: TraceFlags.SAMPLED,
          isRemote: false,
        },
      });
    } else {
      Object.assign(span, {
        parentSpanId: undefined,
        parentSpanContext: undefined,
      });
    }
    // `onStart` built the path from the SDK-allocated id.
    span.setAttribute(SPAN_PATH, node.path);
    span.setAttribute(SPAN_IDS_PATH, node.idsPath);
    const error = row.error;
    if (error !== undefined && error !== null && error !== "") {
      // Laminar marks a span failed only by an `exception` event.
      span.addEvent("exception", exceptionAttributes(error), endMs);
      span.setStatus({
        code: SpanStatusCode.ERROR,
        message: errorStatusMessage(error),
      });
    }
    span.end(endMs);
    this.emitted += 1;
  }

  /**
   * How many spans were emitted since the last call. The exit hook flushes
   * Laminar's processor only when this is non-zero: Braintrust's last flush
   * emits finished spans too, not only the incomplete ones.
   */
  takeEmitted(): number {
    const emitted = this.emitted;
    this.emitted = 0;
    return emitted;
  }

  clear(): void {
    const dropped = this.open.size;
    this.open.clear();
    this.finished.clear();
    this.contexts.clear();
    if (dropped > 0) {
      logger.debug(
        `Braintrust bridge: dropped ${dropped} spans that had not ended`,
      );
    }
  }
}
