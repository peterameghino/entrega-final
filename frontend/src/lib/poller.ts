// Polling scheduler, independent of React so its lifecycle can be tested with fake timers.
//
// Invariants: at most one run in flight, at most one pending timer, and every finished run schedules the next one
// (unless stopped). A manual retry or a visibility change while a run is in flight is queued, never run in parallel.
// The run callback only performs GETs; this module never issues requests itself.

export type RunResult = 'ok' | 'fail'

export interface PollerTimers {
  setTimeout(fn: () => void, ms: number): unknown
  clearTimeout(handle: unknown): void
}

export interface PollerOptions {
  run: (all: boolean) => Promise<RunResult>
  onError: (state: { retryInMs: number } | null) => void
  isVisible?: () => boolean
  timers?: PollerTimers
  fastMs?: number
  maxBackoffMs?: number
}

export class Poller {
  private readonly o: Required<Omit<PollerOptions, 'timers'>> & { timers: PollerTimers }
  private timer: unknown = undefined
  private running = false
  private queued: { all: boolean } | null = null
  private stopped = true
  private backoff: number
  private failing = false

  constructor(opts: PollerOptions) {
    this.o = {
      isVisible: () => true,
      fastMs: 1500,
      maxBackoffMs: 15000,
      timers: { setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms), clearTimeout: (h) => globalThis.clearTimeout(h as number) },
      ...opts,
    } as Poller['o']
    this.backoff = this.o.fastMs
  }

  get nextDelayMs(): number {
    return this.backoff
  }

  get isRunning(): boolean {
    return !this.stopped
  }

  start(): void {
    if (!this.stopped) return
    this.stopped = false
    void this.cycle(false)
  }

  stop(): void {
    this.stopped = true
    this.queued = null
    this.clear()
  }

  /** Manual recovery: reset the backoff and refresh everything now; recurring polling continues afterwards. */
  retryNow(): Promise<void> {
    this.backoff = this.o.fastMs
    return this.cycle(true)
  }

  /** The page became visible again: refresh now instead of waiting for the pending timer. */
  wake(): Promise<void> {
    return this.cycle(false)
  }

  private clear(): void {
    if (this.timer !== undefined) this.o.timers.clearTimeout(this.timer)
    this.timer = undefined
  }

  private schedule(ms: number): void {
    this.clear()
    this.timer = this.o.timers.setTimeout(() => {
      this.timer = undefined
      void this.cycle(false)
    }, ms)
  }

  private async cycle(all: boolean): Promise<void> {
    if (this.stopped) return
    if (this.running) {
      this.queued = { all: all || (this.queued?.all ?? false) }
      return
    }
    this.running = true
    this.clear()
    try {
      if (all || this.o.isVisible()) {
        let result: RunResult
        try {
          result = await this.o.run(all)
        } catch {
          result = 'fail'
        }
        if (result === 'ok') {
          this.backoff = this.o.fastMs
          if (this.failing) this.o.onError(null)
          this.failing = false
        } else {
          this.backoff = Math.min(this.o.maxBackoffMs, this.backoff * 2)
          this.failing = true
          this.o.onError({ retryInMs: this.backoff })
        }
      }
    } finally {
      this.running = false
    }
    if (this.stopped) return
    const next = this.queued
    this.queued = null
    if (next) await this.cycle(next.all)
    else this.schedule(this.backoff)
  }
}
