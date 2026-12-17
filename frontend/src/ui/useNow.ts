// Small clock for elapsed times. Task state itself comes from the accepted polling loop (useWorkspace).
import { useEffect, useState } from 'react'

export function useNow(active: boolean, every = 1000): number {
  const [now, setNow] = useState(Date.now)
  useEffect(() => {
    if (!active) return
    setNow(Date.now())
    const id = window.setInterval(() => setNow(Date.now()), every)
    return () => window.clearInterval(id)
  }, [active, every])
  return now
}
