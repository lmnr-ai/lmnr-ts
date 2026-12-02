/**
 * Records the source SDK's spans still open when the process is about to
 * exit (LangSmith runs, Braintrust spans).
 *
 * A bridged span reaches Laminar when it ends, so a span cut off by the exit
 * would be lost, while the source SDK keeps it as in progress (it sent the
 * span's start already). Python does this with one `atexit` hook; Node has no
 * single exit point an asynchronous export can run in:
 *
 * - `beforeExit`: the event loop is empty, so a span still open never ends
 *   (an abandoned async generator, an awaited promise that never settles).
 *   The export keeps the loop alive; the event fires again afterwards, with
 *   nothing left to end.
 * - `SIGINT` / `SIGTERM`: Node exits at once by default, and any listener
 *   turns that off. So the hook acts only when it is the sole listener: it
 *   removes itself, exports (at most `SIGNAL_FLUSH_TIMEOUT_MS`), and raises
 *   the signal again, which now exits the way it would have. With another
 *   listener the app owns the signal, and `Laminar.shutdown()` in its
 *   handler ends the open spans (the bridge's `onShutdown`).
 * - `process.exit()` and `exit` listeners can't wait for an export: spans
 *   still open there are lost, like any span not yet exported.
 */
import { errorMessage } from "@lmnr-ai/types";

import { initializeLogger } from "../../../utils";

const logger = initializeLogger();

const EXIT_SIGNALS = ["SIGINT", "SIGTERM"] as const;

// A second Ctrl-C exits at once anyway: the hook is gone by then.
const SIGNAL_FLUSH_TIMEOUT_MS = 3_000;

export class ExitHooks {
  private installed = false;

  /**
   * @param label the bridge, for log messages ("LangSmith bridge").
   * @param endOpen emits the open spans and returns how many. May be async
   *   when the source SDK has to deliver its last records first.
   * @param flush exports Laminar's pending spans.
   */
  constructor(
    private readonly label: string,
    private readonly endOpen: () => number | Promise<number>,
    private readonly flush: () => Promise<void>,
  ) {}

  install(): void {
    if (this.installed) return;
    this.installed = true;
    process.on("beforeExit", this.onBeforeExit);
    for (const signal of EXIT_SIGNALS) process.on(signal, this.onSignal);
  }

  uninstall(): void {
    if (!this.installed) return;
    this.installed = false;
    process.removeListener("beforeExit", this.onBeforeExit);
    for (const signal of EXIT_SIGNALS) {
      process.removeListener(signal, this.onSignal);
    }
  }

  private readonly onBeforeExit = (): void => {
    const flushIfEnded = (ended: number): Promise<void> | undefined =>
      ended === 0 ? undefined : this.flush();
    const ended = this.end();
    const done =
      typeof ended === "number"
        ? flushIfEnded(ended)
        : ended.then(flushIfEnded);
    done?.catch((e: unknown) => {
      logger.debug(`${this.label} exit flush failed: ${errorMessage(e)}`);
    });
  };

  private readonly onSignal = (signal: NodeJS.Signals): void => {
    if (process.listenerCount(signal) > 1) return;
    this.uninstall();
    let raised = false;
    const exit = () => {
      if (raised) return;
      raised = true;
      process.kill(process.pid, signal);
    };
    const timer = setTimeout(exit, SIGNAL_FLUSH_TIMEOUT_MS);
    const flushIfEnded = async (ended: number): Promise<void> => {
      if (ended > 0) await this.flush();
    };
    Promise.resolve(this.end())
      .then(flushIfEnded)
      .catch((e: unknown) => {
        logger.debug(
          `${this.label} flush on ${signal} failed: ${errorMessage(e)}`,
        );
      })
      .finally(() => {
        clearTimeout(timer);
        exit();
      });
  };

  private end(): number | Promise<number> {
    const failed = (e: unknown): number => {
      logger.debug(
        `${this.label}: ending open spans failed: ${errorMessage(e)}`,
      );
      return 0;
    };
    try {
      const ended = this.endOpen();
      return typeof ended === "number" ? ended : ended.catch(failed);
    } catch (e) {
      return failed(e);
    }
  }
}
