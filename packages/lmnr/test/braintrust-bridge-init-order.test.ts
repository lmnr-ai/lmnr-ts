/**
 * `Laminar.initialize({ bridges: ["braintrust"] })` before Braintrust has
 * created its global state (4.x creates it on first use, e.g. `initLogger`).
 * Its own file, so node:test runs it in a fresh process where the state
 * slot is still empty.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, describe, it } from "node:test";

import { InMemorySpanExporter } from "@opentelemetry/sdk-trace";
import { initLogger, traced } from "braintrust";

import { Laminar, LaminarSpanProcessor, observe } from "../src/index";
import { FakeBraintrust } from "./braintrust-bridge/fake-braintrust";

process.env.BRAINTRUST_FLUSH_DELAY_MS = "600000";

// 4.x; 3.x creates its state (`"braintrust-state"`) at import, so there the
// test covers a slot that is already set.
const IS_V3: boolean = JSON.parse(
  readFileSync(require.resolve("braintrust/package.json"), "utf8"),
).version.startsWith("3.");
const STATE_KEY = Symbol.for(
  IS_V3 ? "braintrust-state" : "braintrust-state-v4",
);

void describe("Braintrust bridge init order", () => {
  const fake = new FakeBraintrust();

  after(async () => {
    if (Laminar.initialized()) await Laminar.shutdown();
    await fake.close();
  });

  void it("attaches when Braintrust creates its state after Laminar.initialize", async () => {
    const global = globalThis as unknown as Record<symbol, unknown>;
    assert.strictEqual(global[STATE_KEY] === undefined, !IS_V3);
    const exporter = new InMemorySpanExporter();
    Laminar.initialize({
      projectApiKey: "test",
      spanProcessor: new LaminarSpanProcessor({ exporter, disableBatch: true }),
      bridges: ["braintrust"],
    });

    await fake.start();
    const logger = initLogger({
      projectName: "p",
      apiKey: "sk-test",
      appUrl: fake.url,
    });
    assert.ok(global[STATE_KEY], "Braintrust stored its state");
    await observe({ name: "outer" }, async () => {
      await traced(async () => "ok", { name: "agent" });
    });
    await logger.flush();

    const spans = exporter.getFinishedSpans();
    const outer = spans.find((s) => s.name === "outer");
    const agent = spans.find((s) => s.name === "agent");
    assert.ok(outer && agent, spans.map((s) => s.name).join());
    assert.strictEqual(
      agent.spanContext().traceId,
      outer.spanContext().traceId,
    );
    assert.ok(fake.rows().some((r) => r.span_attributes?.name === "agent"));

    // Shutdown leaves Braintrust's state as a plain data property.
    await Laminar.shutdown();
    const slot = Object.getOwnPropertyDescriptor(global, STATE_KEY);
    assert.ok(slot && "value" in slot && slot.value);
  });
});
