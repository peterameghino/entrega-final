// One authored icon set: 20 px grid, 1.75 stroke, round joins.
const P = {
  check: 'M4.5 10.5l3.6 3.6 7.4-8.2',
  cross: 'M5.5 5.5l9 9M14.5 5.5l-9 9',
  alert: 'M10 6.2v4.6M10 13.7v.1M10 2.8l7.6 13.6H2.4z',
  back: 'M11.5 4.5L6 10l5.5 5.5',
  next: 'M8.5 4.5L14 10l-5.5 5.5',
  sun: 'M10 6.6a3.4 3.4 0 100 6.8 3.4 3.4 0 000-6.8M10 2v1.6M10 16.4V18M2 10h1.6M16.4 10H18M4.3 4.3l1.2 1.2M14.5 14.5l1.2 1.2M4.3 15.7l1.2-1.2M14.5 5.5l1.2-1.2',
  moon: 'M16.4 11.9A6.9 6.9 0 018.1 3.6a6.9 6.9 0 108.3 8.3z',
  copy: 'M7.2 7.2h8.6v8.6H7.2zM4.2 12.8V4.2h8.6',
  stop: 'M10 3v14',
  break: 'M3 10h4l1.6-3.4M17 10h-4l-1.6 3.4',
  replay: 'M4.2 10a5.8 5.8 0 105.8-5.8c-2 0-3.7.9-4.8 2.4M4.8 3.4v3.4h3.4',
} as const
export type IconName = keyof typeof P
export function Icon({ name, size = 18 }: { name: IconName; size?: number }) {
  return (
    <svg className="icon" width={size} height={size} viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d={P[name]} />
    </svg>
  )
}
