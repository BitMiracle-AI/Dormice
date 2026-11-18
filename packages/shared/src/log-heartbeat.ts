// Log observability for Raft #198 (lines missing from the journal): tells a
// line lost in the write layer apart from a line that was never produced.
//
// - every produced line carries a process-wide monotonic `seq` (pino mixin)
// - every `intervalMs` a `log.heartbeat{seq, emitted, errors, drops}` line is
//   written; `errors`/`drops` count sonic-boom 'error'/'drop' events
// A gap in `seq` in the journal means the line was lost after pino produced
// it; a continuous `seq` means the line was never logged.
//
// Structural types only: this package must not depend on pino.

export interface HeartbeatLogger {
  info(obj: object, msg?: string): void;
}

/** The slice of a sonic-boom stream the counters listen to. */
export interface HeartbeatStream {
  on(event: 'error' | 'drop', listener: (...args: unknown[]) => void): unknown;
}

export interface LogObservability {
  /** pino `mixin`: stamps each produced line with the next seq. */
  mixin(): { seq: number };
  /** Count 'error'/'drop' events of the log destination. Listeners only
   *  count; they never alter how the stream handles errors (EPIPE etc.). */
  watch(stream: HeartbeatStream): void;
  /** Start the periodic heartbeat; returns a stop function. */
  start(log: HeartbeatLogger, intervalMs?: number): () => void;
  /** Current counters (also what a heartbeat reports). */
  snapshot(): { seq: number; emitted: number; errors: number; drops: number };
}

export const LOG_HEARTBEAT_INTERVAL_MS = 60_000;

export function createLogObservability(): LogObservability {
  let seq = 0;
  let errors = 0;
  let drops = 0;
  const snapshot = () => ({ seq, emitted: seq, errors, drops });
  return {
    mixin() {
      seq += 1;
      return { seq };
    },
    watch(stream) {
      stream.on('error', () => {
        errors += 1;
      });
      stream.on('drop', () => {
        drops += 1;
      });
    },
    // `emitted` is read before the heartbeat line itself is stamped.
    snapshot,
    start(log, intervalMs = LOG_HEARTBEAT_INTERVAL_MS) {
      const timer = setInterval(() => {
        const { emitted, errors: e, drops: d } = snapshot();
        // The heartbeat line gets seq = emitted + 1 from the mixin.
        log.info({ emitted, errors: e, drops: d }, 'log.heartbeat');
      }, intervalMs);
      timer.unref();
      return () => clearInterval(timer);
    },
  };
}
