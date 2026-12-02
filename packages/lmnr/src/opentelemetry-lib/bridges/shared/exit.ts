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
 *   turns that off. So every installed hook shares ONE listener (with two
 *   bridges, two listeners would each see the other and neither would act,
 *   leaving the process running), which acts only when it is the sole
 *   listener: it removes itself, runs every hook's export (at most
 *   `SIGNAL_FLUSH_TIMEOUT_MS`), and raises the signal again, which now exits
 *   the way it would have. With another listener the app owns the signal,
 *   and `Laminar.shutdown()` in its handler ends the open spans (the
 *   bridges' `onShutdown`).
 * - `process.exit()` and `exit` listeners can't wait for an export: spans
 *   still open there are lost, like any span not yet exported.
 */
import { errorMessage } from "@lmnr-ai/types";

import { initializeLogger } from "../../../utils";

const logger = initializeLogger();

const EXIT_SIGNALS = ["SIGINT", "SIGTERM"] as const;

// A second Ctrl-C exits at once anyway: the hook is gone by then.
const SIGNAL_FLUSH_TIMEOUT_MS = 3_000;

// The installed hooks, and the one signal listener they share.
const signalHooks = new Set<ExitHooks>();

const onSignal = (signal: NodeJS.Signals): void => {
  if (process.listenerCount(signal) > 1) return;
  const hooks = [...signalHooks];
  for (const hook of hooks) hook.uninstall();
  let raised = false;
  const exit = () => {
    if (raised) return;
    raised = true;
    process.kill(process.pid, signal);
  };
  const timer = setTimeout(exit, SIGNAL_FLUSH_TIMEOUT_MS);
  Promise.all(hooks.map((hook) => hook.exportOnSignal(signal))).finally(() => {
    clearTimeout(timer);
    exit();
  });
};

export class ExitHooks {
  private installed = false;

  /**
   * @param label the bridge, for log messages ("LangSmith bridge").
   * @param endOpen emits the open spans and returns how many spans were
   *   emitted (Laminar's processor is flushed only if any). May be async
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
    if (signalHooks.size === 0) {
      for (const signal of EXIT_SIGNALS) process.on(signal, onSignal);
    }
    signalHooks.add(this);
  }

  uninstall(): void {
    if (!this.installed) return;
    this.installed = false;
    process.removeListener("beforeExit", this.onBeforeExit);
    signalHooks.delete(this);
    if (signalHooks.size === 0) {
      for (const signal of EXIT_SIGNALS) {
        process.removeListener(signal, onSignal);
      }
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

  /** The export on a signal; never rejects. For the shared listener. */
  exportOnSignal = async (signal: NodeJS.Signals): Promise<void> => {
    try {
      if ((await this.end()) > 0) await this.flush();
    } catch (e) {
      logger.debug(
        `${this.label} flush on ${signal} failed: ${errorMessage(e)}`,
      );
    }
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
