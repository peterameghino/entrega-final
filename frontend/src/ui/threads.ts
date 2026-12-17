// Geometry of the threads. Transit-style routing: horizontal, rounded turn, one shared vertical lane per source.
import type { Reach, Source } from './reading'

export interface Strand {
  id: string
  src: number
  claim?: string
  hue: number
  d: string
  part: 'in' | 'out' | 'cable' | 'close'
}
export interface End {
  x: number
  y: number
  hue: number
  src: number
  kind: 'loose' | 'bar'
}
export interface Geometry {
  w: number
  h: number
  strands: Strand[]
  ends: End[]
}
type P = [number, number]

const f = (p: P) => `${p[0].toFixed(1)} ${p[1].toFixed(1)}`

/** Orthogonal path with turns of radius r, smaller when a segment is short. */
export function ortho(pts: P[], r = 13): string {
  const p = pts.filter((a, i) => i === 0 || Math.abs(a[0] - pts[i - 1]![0]) + Math.abs(a[1] - pts[i - 1]![1]) > 0.5)
  if (p.length < 2) return ''
  let d = `M${f(p[0]!)}`
  for (let i = 1; i < p.length - 1; i++) {
    const [a, b, c] = [p[i - 1]!, p[i]!, p[i + 1]!]
    const la = Math.hypot(b[0] - a[0], b[1] - a[1])
    const lc = Math.hypot(c[0] - b[0], c[1] - b[1])
    const k = Math.min(r, la / 2, lc / 2)
    const s: P = [b[0] + ((a[0] - b[0]) / la) * k, b[1] + ((a[1] - b[1]) / la) * k]
    const e: P = [b[0] + ((c[0] - b[0]) / lc) * k, b[1] + ((c[1] - b[1]) / lc) * k]
    d += `L${f(s)}Q${f(b)} ${f(e)}`
  }
  return `${d}L${f(p[p.length - 1]!)}`
}

/** Lanes share the gutter; they tighten when a case has many sources. */
const lane = (n: number, room: number) => Math.min(11, room / Math.max(1, n - 1))

export function weave(root: HTMLElement, sources: Pick<Source, 'hue'>[], reach: Reach, wide: boolean): Geometry {
  const R = root.getBoundingClientRect()
  const box = (el: Element) => {
    const b = el.getBoundingClientRect()
    return { l: b.left - R.left, r: b.right - R.left, t: b.top - R.top, b: b.bottom - R.top, cy: (b.top + b.bottom) / 2 - R.top, state: el.closest('li')?.dataset.state }
  }
  const n = sources.length
  const LANE = lane(n, wide ? 36 : 33)
  const strands: Strand[] = []
  const ends: End[] = []
  const done = (): Geometry => ({ w: R.width, h: R.height, strands, ends })
  const node = (k: string) => {
    const e = root.querySelector(`[data-node="${k}"]`)
    return e ? box(e) : null
  }
  const validador = node('validador')
  const politica = node('politica')
  const persona = node('persona')
  const efecto = node('efecto')
  const col = root.querySelector('[data-col="claims"]')
  const src = [...root.querySelectorAll('[data-src]')].map((e) => {
    const b = box(e)
    return { x: wide ? b.r : b.l, y: b.cy }
  })
  if (!src.length || !col || !validador) return done()

  const C = box(col)
  const hue = (i: number) => sources[i]?.hue ?? 0
  const gy = (i: number) => validador.cy + (i - (n - 1) / 2) * Math.min(9, 34 / Math.max(1, n))
  const laneL = (i: number) => (wide ? C.l - 20 - i * LANE : 9 + i * LANE)
  const laneR = (i: number) => C.r + 20 + (n - 1 - i) * LANE
  const stopsBefore = reach === 'suelto' || reach === 'roto'

  if (reach === 'roto') {
    src.forEach((s, i) => {
      const x = wide ? s.x + 26 + i * 8 : laneL(i)
      const pts: P[] = wide ? [[s.x, s.y], [x, s.y]] : [[s.x, s.y], [x, s.y], [x, s.y + 26]]
      strands.push({ id: `cut-${i}`, src: i, hue: hue(i), part: 'in', d: ortho(pts) })
      const end = pts[pts.length - 1]!
      ends.push({ x: end[0], y: end[1], hue: hue(i), src: i, kind: 'loose' })
    })
    return done()
  }

  // Sources -> claims and, on wide screens, claims -> validator.
  const reached = new Set<number>()
  for (const el of root.querySelectorAll<HTMLElement>('[data-claim]')) {
    const b = box(el)
    const cites = (el.dataset.cites ?? '').split(',').filter(Boolean).map(Number)
    const key = el.dataset.claim!
    let y0 = Math.min(b.cy, b.t + 27) - ((cites.length - 1) * 8) / 2
    if (wide) {
      // Nearly level with one of its sources: move the whole group, so no strand gets a pointless kink.
      const j = cites.findIndex((i, k) => src[i] && Math.abs(src[i]!.y - (y0 + k * 8)) < 14)
      if (j >= 0) y0 = src[cites[j]!]!.y - j * 8
    }
    cites.forEach((i, j) => {
      const s = src[i]
      if (!s) return
      const y = y0 + j * 8
      const base = { src: i, claim: key, hue: hue(i) }
      strands.push({ ...base, id: `in-${key}-${i}`, part: 'in', d: ortho([[s.x, s.y], [laneL(i), s.y], [laneL(i), y], [b.l + 2, y]]) })
      reached.add(i)
      if (!wide) return
      if (stopsBefore) {
        const x = b.r + 16 + (j % 3) * 9
        strands.push({ ...base, id: `out-${key}-${i}`, part: 'out', d: ortho([[b.r - 2, y], [x, y]]) })
        ends.push({ x, y, hue: hue(i), src: i, kind: 'loose' })
      } else {
        strands.push({ ...base, id: `out-${key}-${i}`, part: 'out', d: ortho([[b.r - 2, y], [laneR(i), y], [laneR(i), gy(i)], [validador.l + 8, gy(i)]]) })
      }
    })
  }
  // Narrow screens: each source runs down its own lane in the margin, like a branch graph.
  if (!wide)
    for (const i of reached) {
      const s = src[i]!
      const x = laneL(i)
      const y = stopsBefore ? validador.t - 22 : gy(i)
      const last: P[] = stopsBefore ? [[x, y]] : [[x, y], [validador.l + 8, y]]
      strands.push({ id: `out-${i}`, src: i, hue: hue(i), part: 'out', d: ortho([[s.x, s.y], [x, s.y], ...last]) })
      if (stopsBefore) ends.push({ x, y, hue: hue(i), src: i, kind: 'loose' })
    }
  if (stopsBefore || reach === 'rechazado_validador' || reach === 'sin_aprobar' || !politica || !persona || !efecto) return done()

  // The cable: validator -> policy -> person. Where it stops is the outcome.
  // After an approval the missing piece is its own strand, so it can be seen closing. A low-risk action goes around.
  const half = politica.r + (persona.l - politica.r) * 0.45
  const signed = persona.state === 'signed'
  for (const i of reached) {
    const y = gy(i)
    const base = { src: i, hue: hue(i) }
    const from: P = [validador.r - 8, y]
    if (reach === 'efecto' && !signed) {
      const up = persona.t - 9 - (reached.size - 1 - i) * 6
      const [a, b] = [persona.l - 5 - (reached.size - 1 - i) * 3, persona.r + 5 + (reached.size - 1 - i) * 3]
      strands.push({ ...base, id: `cable-${i}`, part: 'cable', d: ortho([from, [a, y], [a, up], [b, up], [b, y], [efecto.l + 8, y]], 8) })
      continue
    }
    const stop = reach === 'tendido' || reach === 'lectura' ? politica.l + 8 : half
    strands.push({ ...base, id: `cable-${i}`, part: 'cable', d: `M${f(from)}L${f([stop, y])}` })
    if (signed) strands.push({ ...base, id: `close-${i}`, part: 'close', d: `M${f([half, y])}L${f([reach === 'efecto' ? efecto.l + 8 : persona.l + 8, y])}` })
    if (reach === 'abierto') ends.push({ x: stop, y, hue: hue(i), src: i, kind: 'loose' })
    if (reach === 'cortado') ends.push({ x: stop, y, hue: hue(i), src: i, kind: 'bar' })
  }
  return done()
}
