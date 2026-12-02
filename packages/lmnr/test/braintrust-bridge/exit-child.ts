/**
 * Child process for the bridge's exit tests (`braintrust-bridge.test.ts`):
 * an agent whose `lookup` tool ended (its rows still in Braintrust's queue)
 * and whose `stuck` tool never ends, then a process exit.
 *
 * Modes:
 * - `beforeExit`: nothing keeps the event loop alive (Braintrust's API is a
 *   `fetch` implementation, not a server), so it empties.
 * - `signal`: a long timer keeps the loop alive; the parent sends SIGINT.
 * - `completed`: like `beforeExit`, but every span ended, so only
 *   Braintrust's exit flush produces spans.
 * - `two-bridges`: like `signal`, with the LangSmith bridge installed too,
 *   whose exit hooks share the signal listener.
 *
 * Writes `ready` once the spans are open, and `exported <name> <incomplete>`
 * per span the exporter received (after a delay, so the line only appears if
 * the exit waited for the export). Writes are synchronous: the process may
 * end by a signal right after.
 */
import { writeSync } from "node:fs";

import { ExportResultCode } from "@opentelemetry/core";
import { initLogger } from "braintrust";

import { Laminar, LaminarSpanProcessor } from "../../src/index";
import { FakeBraintrust } from "./fake-braintrust";

// Braintrust only uploads at its exit flush.
process.env.BRAINTRUST_FLUSH_DELAY_MS = "600000";

const mode = process.argv[2];
const write = (line: string) => writeSync(1, `${line}\n`);

Laminar.initialize({
  projectApiKey: "test",
  bridges:
    mode === "two-bridges" ? ["braintrust", "langsmith"] : ["braintrust"],
  spanProcessor: new LaminarSpanProcessor({
    // Batched, as by default: spans wait in the buffer until a flush.
    disableBatch: false,
    exporter: {
      export: (spans: any[], done: (result: any) => void) => {
        setTimeout(() => {
          for (const span of spans) {
            const incomplete = span.attributes["braintrust.span.incomplete"];
            write(`exported ${span.name} ${incomplete === true}`);
          }
          done({ code: ExportResultCode.SUCCESS });
        }, 100);
      },
      shutdown: () => Promise.resolve(),
    } as any,
  }),
});

const fake = new FakeBraintrust();
const logger = initLogger({
  projectName: "p",
  apiKey: "sk-test",
  appUrl: "http://braintrust.test",
  fetch: fake.fetch as typeof fetch,
});

const agent = logger.startSpan({ name: "agent", event: { input: "plan" } });
agent.startSpan({ name: "lookup", type: "tool" }).end();
if (mode === "completed") agent.end();
else agent.startSpan({ name: "stuck", type: "tool" });
if (mode === "signal" || mode === "two-bridges") {
  setTimeout(() => undefined, 60_000);
}
write("ready");
