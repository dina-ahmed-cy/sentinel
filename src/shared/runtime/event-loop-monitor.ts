import { monitorEventLoopDelay, performance, type EventLoopUtilization, type IntervalHistogram } from 'node:perf_hooks';

export interface EventLoopStats {
  /** Event-loop delay percentiles in milliseconds since the last reset */
  delayMs: { p50: number; p90: number; p99: number; max: number; mean: number };
  /** Fraction of time the event loop was busy since the last reset (0 to 1) */
  utilization: number;
  sinceResetMs: number;
}

/**
 * Measures how responsive the main thread's event loop is.
 *
 * monitorEventLoopDelay samples, every `resolution` ms, how late a timer fires.
 * A blocked loop (for example a 15 ms synchronous computation) shows up as a
 * high delay. Event-loop utilization (ELU) is the share of time the loop was
 * running JavaScript or native work instead of waiting for I/O.
 */
export class EventLoopMonitor {
  private histogram: IntervalHistogram;
  private eluStart: EventLoopUtilization;
  private resetAt = performance.now();

  constructor(private readonly resolutionMs = 10) {
    this.histogram = monitorEventLoopDelay({ resolution: resolutionMs });
    this.histogram.enable();
    this.eluStart = performance.eventLoopUtilization();
  }

  reset(): void {
    this.histogram.reset();
    this.eluStart = performance.eventLoopUtilization();
    this.resetAt = performance.now();
  }

  stats(): EventLoopStats {
    const ns = (v: number) => Math.round((v / 1e6) * 100) / 100;
    const elu = performance.eventLoopUtilization(this.eluStart);
    return {
      delayMs: {
        p50: ns(this.histogram.percentile(50)),
        p90: ns(this.histogram.percentile(90)),
        p99: ns(this.histogram.percentile(99)),
        max: ns(this.histogram.max),
        mean: ns(this.histogram.mean),
      },
      utilization: Math.round(elu.utilization * 1000) / 1000,
      sinceResetMs: Math.round(performance.now() - this.resetAt),
    };
  }

  stop(): void {
    this.histogram.disable();
  }
}
