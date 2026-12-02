import assert from "node:assert";
import { after, afterEach, beforeEach, describe, it } from "node:test";

import { ROOT_CONTEXT } from "@opentelemetry/api";

import {
  InMemorySpanExporter,
  type ReadableSpan,
} from "@opentelemetry/sdk-trace";

import {
  getTracer,
  Laminar,
  observe,
  TracingLevel,
  withTracingLevel,
} from "../src/index";
import {
  _resetConfiguration,
  initializeTracing,
} from "../src/opentelemetry-lib/configuration";
import { getParentSpanId } from "../src/opentelemetry-lib/tracing/compat";
import { ASSOCIATION_PROPERTIES_KEY } from "../src/opentelemetry-lib/tracing/context";

const SESSION = "lmnr.association.properties.session_id";
const USER = "lmnr.association.properties.user_id";
const METADATA = "lmnr.association.properties.metadata";

const COMMON_ASSOCIATION_PROPERTIES = {
  metadata: { key: "value" },
  sessionId: "session1",
  userId: "user1",
  spanType: "EVALUATION" as any,
};

function assertAssociationPropertiesPropagated(
  parentSpan: ReadableSpan,
  childSpan: ReadableSpan,
) {
  assert.strictEqual(
    parentSpan.spanContext().traceId,
    childSpan.spanContext().traceId,
  );
  assert.strictEqual(
    getParentSpanId(childSpan),
    parentSpan.spanContext().spanId,
  );

  assert.strictEqual(
    parentSpan.attributes["lmnr.association.properties.metadata.key"],
    "value",
  );
  assert.strictEqual(
    childSpan.attributes["lmnr.association.properties.metadata.key"],
    "value",
  );

  assert.strictEqual(
    parentSpan.attributes["lmnr.association.properties.session_id"],
    "session1",
  );
  assert.strictEqual(
    childSpan.attributes["lmnr.association.properties.session_id"],
    "session1",
  );

  assert.strictEqual(
    parentSpan.attributes["lmnr.association.properties.user_id"],
    "user1",
  );
  assert.strictEqual(
    childSpan.attributes["lmnr.association.properties.user_id"],
    "user1",
  );

  assert.strictEqual(
    parentSpan.attributes["lmnr.association.properties.trace_type"],
    "EVALUATION",
  );
  assert.strictEqual(
    childSpan.attributes["lmnr.association.properties.trace_type"],
    "EVALUATION",
  );
}

void describe("global metadata", () => {
  const exporter = new InMemorySpanExporter();
  void beforeEach(() => {
    _resetConfiguration();
    // This hack allows calling Laminar.initialize() and the tracing double
    // initialization is prevented by the _configuration global variable
    // inside initializeTracing()
    initializeTracing({ exporter, disableBatch: true });
  });
  void afterEach(async () => {
    exporter.reset();
    await Laminar.shutdown();
  });
  void after(async () => {
    await exporter.shutdown();
  });
  void it("propagates the global metadata to observe decorator", () => {
    Laminar.initialize({
      projectApiKey: "test",
      metadata: { key: "value" },
    });
    const result = observe({ name: "test" }, () => 3);
    assert.strictEqual(result, 3);
    const spans = exporter.getFinishedSpans();
    assert.strictEqual(spans.length, 1);
    assert.strictEqual(
      spans[0].attributes["lmnr.association.properties.metadata.key"],
      "value",
    );
  });

  void it("propagates the global metadata to startSpan", () => {
    Laminar.initialize({
      projectApiKey: "test",
      metadata: { key: "value" },
    });
    const spanHandle = Laminar.startSpan({ name: "test" });
    spanHandle.end();

    const spans = exporter.getFinishedSpans();
    assert.strictEqual(spans.length, 1);
    const span = spans[0];
    assert.strictEqual(
      span.attributes["lmnr.association.properties.metadata.key"],
      "value",
    );
  });
});

void describe("association properties", () => {
  const exporter = new InMemorySpanExporter();
  void beforeEach(() => {
    _resetConfiguration();
    initializeTracing({ exporter, disableBatch: true });
  });
  void afterEach(() => {
    exporter.reset();
  });
  void after(async () => {
    await exporter.shutdown();
  });

  void it("propagates the association properties through withSpan", () => {
    const parentSpanHandle = Laminar.startSpan({
      name: "parent",
      ...COMMON_ASSOCIATION_PROPERTIES,
    });
    Laminar.withSpan(parentSpanHandle, () => {
      const result = observe({ name: "test" }, () => 3);
      assert.strictEqual(result, 3);
    });
    parentSpanHandle.end();
    const spans = exporter.getFinishedSpans();
    assert.strictEqual(spans.length, 2);
    const parentSpan = spans.find((span) => span.name === "parent");
    const childSpan = spans.find((span) => span.name === "test");

    assertAssociationPropertiesPropagated(parentSpan!, childSpan!);
  });

  void it("propagates the association properties through observe decorator", () => {
    const result = observe(
      {
        name: "parentSpan",
        ...COMMON_ASSOCIATION_PROPERTIES,
      },
      () => {
        const childResult = observe({ name: "childSpan" }, () => 3);
        return childResult;
      },
    );
    assert.strictEqual(result, 3);
    const spans = exporter.getFinishedSpans();
    assert.strictEqual(spans.length, 2);
    const parentSpan = spans.find((span) => span.name === "parentSpan");
    const childSpan = spans.find((span) => span.name === "childSpan");

    assertAssociationPropertiesPropagated(parentSpan!, childSpan!);
  });

  void it("propagates the association properties through observe to startActiveSpan", () => {
    const result = observe(
      {
        name: "parentSpan",
        ...COMMON_ASSOCIATION_PROPERTIES,
      },
      () => {
        const tracer = getTracer();
        return tracer.startActiveSpan("childSpan", (span) => {
          span.end();
          return 3;
        });
      },
    );
    assert.strictEqual(result, 3);
    const spans = exporter.getFinishedSpans();
    assert.strictEqual(spans.length, 2);
    const parentSpan = spans.find((span) => span.name === "parentSpan");
    const childSpan = spans.find((span) => span.name === "childSpan");

    assertAssociationPropertiesPropagated(parentSpan!, childSpan!);
  });

  void it("propagates the association properties through startActiveSpan", () => {
    const parentSpanHandle = Laminar.startActiveSpan({
      name: "parent",
      ...COMMON_ASSOCIATION_PROPERTIES,
    });

    const result = observe({ name: "test" }, () => 3);
    assert.strictEqual(result, 3);
    parentSpanHandle.end();
    const spans = exporter.getFinishedSpans();
    assert.strictEqual(spans.length, 2);
    const parentSpan = spans.find((span) => span.name === "parent");
    const childSpan = spans.find((span) => span.name === "test");

    assertAssociationPropertiesPropagated(parentSpan!, childSpan!);
  });

  void it("takes association properties from the context passed to startSpan", () => {
    // The active context has none: they come only from the passed context
    const ctx = ROOT_CONTEXT.setValue(ASSOCIATION_PROPERTIES_KEY, {
      sessionId: "passed-session",
      userId: "passed-user",
      metadata: { key: "passed" },
    });
    Laminar.startSpan({ name: "span", context: ctx }).end();

    const [span] = exporter.getFinishedSpans();
    assert.strictEqual(span.attributes[SESSION], "passed-session");
    assert.strictEqual(span.attributes[USER], "passed-user");
    assert.strictEqual(span.attributes[`${METADATA}.key`], "passed");
  });

  void it("prefers the passed context's association properties over the active ones", () => {
    const ctx = ROOT_CONTEXT.setValue(ASSOCIATION_PROPERTIES_KEY, {
      sessionId: "passed-session",
      metadata: { passed: "yes" },
    });
    observe(
      {
        name: "outer",
        sessionId: "active-session",
        userId: "active-user",
        metadata: { active: "yes" },
      },
      () => Laminar.startSpan({ name: "span", context: ctx }).end(),
    );

    const span = exporter.getFinishedSpans().find((s) => s.name === "span")!;
    assert.strictEqual(span.attributes[SESSION], "passed-session");
    // What the passed context doesn't set still comes from the active one
    assert.strictEqual(span.attributes[USER], "active-user");
    assert.strictEqual(span.attributes[`${METADATA}.passed`], "yes");
    assert.strictEqual(span.attributes[`${METADATA}.active`], "yes");
  });

  void it("keeps the active association properties for a span isolated on ROOT_CONTEXT", () => {
    // openai-agents and the LangSmith bridge parent from a ROOT_CONTEXT-based
    // context to isolate the span tree, and still join an enclosing session
    observe({ name: "outer", sessionId: "active-session" }, () => {
      Laminar.startSpan({ name: "span", context: ROOT_CONTEXT }).end();
      getTracer().startSpan("otel", {}, ROOT_CONTEXT).end();
    });

    for (const name of ["span", "otel"]) {
      const span = exporter.getFinishedSpans().find((s) => s.name === name)!;
      assert.strictEqual(span.attributes[SESSION], "active-session");
    }
  });

  void it("takes the tracing level from the active context, not the passed one", () => {
    // A context rebuilt from a span (`setAssociationProperties`) defaults its
    // tracing level to ALL, which must not override an enclosing
    // `withTracingLevel` (Bugbot, PR #392)
    const ctx = ROOT_CONTEXT.setValue(ASSOCIATION_PROPERTIES_KEY, {
      sessionId: "passed-session",
      tracingLevel: TracingLevel.ALL,
    });
    withTracingLevel(TracingLevel.META_ONLY, () =>
      observe({ name: "outer" }, () => {
        Laminar.startSpan({ name: "span", context: ctx }).end();
        getTracer().startSpan("otel", {}, ctx).end();
      }),
    );

    for (const name of ["span", "otel"]) {
      const span = exporter.getFinishedSpans().find((s) => s.name === name)!;
      assert.strictEqual(
        span.attributes["lmnr.internal.tracing_level"],
        TracingLevel.META_ONLY,
        name,
      );
      assert.strictEqual(span.attributes[SESSION], "passed-session");
    }
  });
});
