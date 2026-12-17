import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Poller, type RunResult } from './poller'

// A fake server: the poller's run callback "GETs" the current state; tests flip availability and state.
function harness() {
  const server = { up: true, estado: 'RUNNING' }
  const seen: string[] = []
  const errors: ({ retryInMs: number } | null)[] = []
  let inFlight = 0
  let maxInFlight = 0
  const run = vi.fn(async (): Promise<RunResult> => {
    inFlight++
    maxInFlight = Math.max(maxInFlight, inFlight)
    await Promise.resolve() // a real await, like fetch
    inFlight--
    if (!server.up) return 'fail'
    seen.push(server.estado)
    return 'ok'
  })
  const poller = new Poller({ run, onError: (e) => errors.push(e), fastMs: 1500, maxBackoffMs: 15000 })
  return { server, seen, errors, run, poller, maxInFlight: () => maxInFlight }
}

const flush = async () => {
  for (let i = 0; i < 5; i++) await Promise.resolve()
}

describe('Poller recovery (regression: manual retry used to stop recurring polling)', () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  it('detects interruption, recovers manually, resumes periodic polling and shows later server changes', async () => {
    const h = harness()
    h.poller.start()
    await flush()
    expect(h.seen).toEqual(['RUNNING'])

    // Interruption is detected and surfaced with a growing backoff.
    h.server.up = false
    await vi.advanceTimersByTimeAsync(1500)
    expect(h.errors.at(-1)).toEqual({ retryInMs: 3000 })
    await vi.advanceTimersByTimeAsync(3000)
    expect(h.errors.at(-1)).toEqual({ retryInMs: 6000 })

    // Manual recovery succeeds and clears the error.
    h.server.up = true
    await h.poller.retryNow()
    expect(h.errors.at(-1)).toBeNull()
    expect(h.run).toHaveBeenLastCalledWith(true)

    // Periodic polling resumes on its own, at the fast interval, without any further manual action.
    const before = h.run.mock.calls.length
    await vi.advanceTimersByTimeAsync(1500 * 4)
    expect(h.run.mock.calls.length - before).toBe(4)

    // A later server-side change appears without a manual refresh.
    h.server.estado = 'DONE'
    await vi.advanceTimersByTimeAsync(1500)
    expect(h.seen.at(-1)).toBe('DONE')
    h.poller.stop()
  })

  it('never runs two passes at once nor keeps two loops alive, however retries and wakes interleave', async () => {
    const h = harness()
    h.poller.start()
    void h.poller.retryNow()
    void h.poller.retryNow()
    void h.poller.wake()
    await flush()
    await vi.advanceTimersByTimeAsync(0)
    expect(h.maxInFlight()).toBe(1)
    const base = h.run.mock.calls.length
    await vi.advanceTimersByTimeAsync(1500 * 10)
    // One loop: exactly one pass per interval (two loops would give ~20).
    expect(h.run.mock.calls.length - base).toBe(10)
    expect(vi.getTimerCount()).toBe(1)
    h.poller.stop()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('stop then start (React StrictMode remount) leaves a single loop', async () => {
    const h = harness()
    h.poller.start()
    h.poller.stop()
    h.poller.start()
    await flush()
    await vi.advanceTimersByTimeAsync(0)
    const base = h.run.mock.calls.length
    await vi.advanceTimersByTimeAsync(1500 * 6)
    expect(h.run.mock.calls.length - base).toBe(6)
    expect(vi.getTimerCount()).toBe(1)
    h.poller.stop()
  })

  it('keeps scheduling while hidden without fetching, and a thrown error counts as a failure', async () => {
    let visible = false
    const run = vi.fn(async (): Promise<RunResult> => {
      throw new Error('boom')
    })
    const errors: unknown[] = []
    const p = new Poller({ run, onError: (e) => errors.push(e), isVisible: () => visible })
    p.start()
    await vi.advanceTimersByTimeAsync(1500 * 3)
    expect(run).not.toHaveBeenCalled()
    expect(vi.getTimerCount()).toBe(1)
    visible = true
    await p.wake()
    expect(errors.at(-1)).toEqual({ retryInMs: 3000 })
    expect(vi.getTimerCount()).toBe(1)
    p.stop()
  })
})
