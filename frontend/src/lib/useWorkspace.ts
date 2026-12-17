// Workspace state: browser-local registry + the latest GET /tasks/{id} for each entry, refreshed by polling.
//
// Polling (scheduling in ./poller.ts): active tasks (not DONE/FAILED/REJECTED) every 1.5 s while the page is visible;
// each terminal task is read once (plus on explicit refresh). Network failures back off up to 15 s and are surfaced,
// never hidden; a manual retry refreshes everything and recurring polling continues. Only GETs are repeated; POSTs live
// in the action functions and are never retried.

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { ApiError, ContractError, UnreachableError, api } from '../api/client'
import type { Salud, Trabajo } from '../api/types'
import { type JobView, isActive, isOlder } from './model'
import { Poller, type RunResult } from './poller'
import { type RegistryEntry, loadRegistry, mergeEntries, safeStorage, saveRegistry } from './registry'

const FAST_MS = 1500
const MAX_BACKOFF_MS = 15000
const HEALTH_MS = 15000

export type HealthState =
  | { kind: 'checking' }
  | { kind: 'ok' | 'degradado'; salud: Salud }
  | { kind: 'unreachable' }

interface Snapshot {
  trabajo: Trabajo | null
  notFound: boolean
}

export function useWorkspace() {
  const storage = useMemo(() => safeStorage(), [])
  const [entries, setEntries] = useState<RegistryEntry[]>(() => loadRegistry(storage))
  const [snaps, setSnaps] = useState<Record<string, Snapshot>>({})
  const [pollError, setPollError] = useState<{ retryInMs: number } | null>(null)
  const [health, setHealth] = useState<HealthState>({ kind: 'checking' })
  const entriesRef = useRef(entries)
  const snapsRef = useRef(snaps)
  entriesRef.current = entries
  snapsRef.current = snaps

  useEffect(() => saveRegistry(storage, entries), [storage, entries])

  const jobs: JobView[] = useMemo(
    () => entries.map((e) => ({ entry: e, trabajo: snaps[e.job_id]?.trabajo ?? null, notFound: snaps[e.job_id]?.notFound ?? false })),
    [entries, snaps],
  )

  // A GET that started before a POST may answer after it: never let an older record replace a newer one.
  const setSnap = useCallback(
    (id: string, s: Snapshot) =>
      setSnaps((prev) => {
        const cur = prev[id]?.trabajo
        if (cur && s.trabajo && isOlder(s.trabajo, cur)) return prev
        return { ...prev, [id]: s }
      }),
    [],
  )

  /** Reads one task. 404 marks it missing; transport errors propagate to the caller. */
  const fetchOne = useCallback(
    async (id: string): Promise<Trabajo | null> => {
      try {
        const t = await api.getTask(id)
        setSnap(id, { trabajo: t, notFound: false })
        return t
      } catch (err) {
        if (err instanceof ApiError && err.status === 404) {
          setSnap(id, { trabajo: null, notFound: true })
          return null
        }
        throw err
      }
    },
    [setSnap],
  )

  /** One polling pass: GET every due task. Stops at the first transport failure (the poller backs off). */
  const tick = useCallback(
    async (all: boolean): Promise<RunResult> => {
      const due = entriesRef.current.filter((e) => {
        const s = snapsRef.current[e.job_id]
        if (all || !s) return true
        return isActive({ entry: e, trabajo: s.trabajo, notFound: s.notFound })
      })
      for (const e of due) {
        try {
          await fetchOne(e.job_id)
        } catch (err) {
          if (err instanceof UnreachableError || err instanceof ContractError || err instanceof ApiError) return 'fail'
          throw err
        }
      }
      return 'ok'
    },
    [fetchOne],
  )
  const tickRef = useRef(tick)
  tickRef.current = tick

  // One poller for the lifetime of the component (StrictMode mounts twice: stop() makes the first one inert).
  const poller = useMemo(
    () =>
      new Poller({
        run: (all) => tickRef.current(all),
        onError: setPollError,
        isVisible: () => document.visibilityState === 'visible',
        fastMs: FAST_MS,
        maxBackoffMs: MAX_BACKOFF_MS,
      }),
    [],
  )

  useEffect(() => {
    poller.start()
    const onVisible = () => {
      if (document.visibilityState === 'visible') void poller.wake()
    }
    document.addEventListener('visibilitychange', onVisible)
    return () => {
      poller.stop()
      document.removeEventListener('visibilitychange', onVisible)
    }
  }, [poller])

  // A newly added task (or a forgotten one) is picked up at once rather than at the next interval.
  useEffect(() => {
    void poller.wake()
  }, [entries, poller])

  const checkHealth = useCallback(async () => {
    try {
      const { salud } = await api.health()
      setHealth({ kind: salud.estado === 'ok' ? 'ok' : 'degradado', salud })
    } catch {
      setHealth({ kind: 'unreachable' })
    }
  }, [])

  useEffect(() => {
    void checkHealth()
    const id = window.setInterval(() => {
      if (document.visibilityState === 'visible') void checkHealth()
    }, HEALTH_MS)
    return () => window.clearInterval(id)
  }, [checkHealth])

  const retryNow = useCallback(async () => {
    await poller.retryNow()
    void checkHealth()
  }, [poller, checkHealth])

  const addEntries = useCallback((extra: RegistryEntry[]) => setEntries((cur) => mergeEntries(cur, extra)), [])
  const forget = useCallback((jobId: string) => {
    setEntries((cur) => cur.filter((e) => e.job_id !== jobId))
    setSnaps((cur) => {
      const { [jobId]: _drop, ...rest } = cur
      return rest
    })
  }, [])

  return { jobs, entries, pollError, health, fetchOne, retryNow, addEntries, forget, setSnap, checkHealth }
}

export type Workspace = ReturnType<typeof useWorkspace>
