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
  listenerCount(event: 'error'): number;
}

export interface LogObservability {
  /** pino `mixin`: stamps each produced line with the next seq. */
  mixin(): { seq: number };
  /** Count 'error'/'drop' events of the log destination. Attaching an
   *  'error' listener would normally swallow errors that used to crash the
   *  process, so it keeps the old semantics (see watch below). */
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
      // pino's filterBrokenPipe handles EPIPE itself; for any other error it
      // removes itself and re-emits, which used to hit a listener-less
      // emitter and crash the process. With our listener attached that
      // re-emit would be swallowed, so: count each error object once (it
      // arrives twice, first emit and re-emit) and, when we are the only
      // listener left (the re-emit) and it is not EPIPE, rethrow to keep
      // the original crash semantics.
      const seen = new WeakSet<object>();
      stream.on('error', (err) => {
        const e = err as { code?: string } | null;
        if (e !== null && typeof e === 'object') {
          if (!seen.has(e)) {
            seen.add(e);
            errors += 1;
          }
        } else {
          errors += 1;
        }
        if (e?.code !== 'EPIPE' && stream.listenerCount('error') === 1) {
          throw err;
        }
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
