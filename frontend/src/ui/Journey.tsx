// Where the time went, what it cost and the technical record. All figures come from `metricas` and `transiciones`.
import type { Trabajo } from './contract'
import { ESTADO, answerOf, clock, dur, int, proposalOf, riskOf, usd } from './reading'
import { MODO, type Modo } from './mode'
import { useNow } from './useNow'

/** app/hitl.py, in evaluation order. */
const REGLAS: [string, string][] = [
  ['R1', 'No se pidió ninguna acción: solo lectura'],
  ['R2', 'El diagnóstico no fue validado: no se propone nada'],
  ['R3', 'El incidente no identifica un servicio: no se propone nada'],
  ['R6', 'El diagnóstico habla de otro incidente: no se propone nada'],
  ['R4', 'La acción toca un servicio en ejecución: decide una persona'],
  ['R5', 'La acción solo anota el incidente: se registra sin aprobación'],
]

export function Journey({ t, modo }: { t: Trabajo; modo: Modo }) {
  const m = t.metricas
  const waiting = t.estado === 'WAITING_APPROVAL'
  const now = useNow(waiting)
  const open = waiting && t.esperando_desde ? now - Date.parse(t.esperando_desde) : null
  const recovered = m.segmentos.some((s) => s.fase === 'recuperacion')
  const spans: [string, number | null | undefined, string][] = [
    [recovered ? 'En cola y detenida' : 'En cola', m.espera_en_cola_ms, 'cola'],
    ['Trabajo de los agentes', m.ejecucion_ms, 'agentes'],
    [open != null ? 'Tu decisión, hasta ahora' : 'Decisión de una persona', open ?? m.espera_aprobacion_ms, 'persona'],
  ]
  const shown = spans.filter((s): s is [string, number, string] => s[1] != null)
  const total = shown.reduce((a, s) => a + s[1], 0) || 1
  const risk = riskOf(t)
  const proposal = proposalOf(t)
  return (
    <section className="journey" aria-labelledby="recorrido">
      <h2 id="recorrido">En qué se fue el tiempo</h2>
      {shown.length ? (
        <>
          <div className="spans" aria-hidden="true">
            {shown.map(([, ms, k]) => (
              <i key={k} data-k={k} style={{ flexGrow: ms / total }} />
            ))}
          </div>
          <dl className="figures">
            {shown.map(([label, ms, k]) => (
              <div key={k} data-k={k}>
                <dt>{label}</dt>
                <dd>{dur(ms)}</dd>
              </div>
            ))}
            <div>
              <dt>Llamadas al modelo</dt>
              <dd>{int(m.llamadas_llm)}</dd>
            </div>
            <div>
              <dt>Tokens leídos y escritos</dt>
              <dd>
                {int(m.tokens_entrada)} y {int(m.tokens_salida)}
              </dd>
            </div>
            <div>
              <dt>Costo estimado</dt>
              <dd>{usd(m.costo_estimado_usd)}</dd>
            </div>
          </dl>
        </>
      ) : (
        <p className="note">El tramo interrumpido no dejó métricas.</p>
      )}
      {recovered ? <p className="note">Las llamadas cuentan solo el tramo reanudado: el interrumpido no dejó métricas.</p> : null}

      <div className="more">
        <details>
          <summary>Cambios de estado</summary>
          <ol className="log">
            {t.transiciones.map((x, i) => (
              <li key={i}>
                <time dateTime={x.en}>{clock(x.en)}</time>
                <span>
                  <b>{ESTADO[x.estado]}</b> {x.detalle}
                </span>
              </li>
            ))}
          </ol>
          <p className="note">Hora UTC.</p>
        </details>
        <details>
          <summary>Reglas de la política{risk ? `: se aplicó ${risk.regla}` : ''}</summary>
          <ol className="rules">
            {REGLAS.map(([r, x]) => (
              <li key={r} data-on={risk?.regla === r ? '' : undefined}>
                <b>{r}</b>
                <span>
                  {x}
                  {risk?.regla === r ? <span className="sr"> (aplicada)</span> : null}
                </span>
              </li>
            ))}
          </ol>
          <p className="note">Se evalúan en este orden. El modelo no interviene.</p>
        </details>
        {answerOf(t) ? (
          <details>
            <summary>Respuesta completa del agente</summary>
            <p className="raw">{answerOf(t)}</p>
          </details>
        ) : null}
        <details>
          <summary>Datos técnicos</summary>
          <dl className="tech">
            <dt>Tarea</dt>
            <dd translate="no">{t.job_id}</dd>
            {m.segmentos.map((s, i) => (
              <div key={i}>
                <dt>
                  Tramo {i + 1}: {s.fase}
                </dt>
                <dd translate="no">
                  {s.worker}, {dur(s.duracion_ms)}
                  {s.trace_id ? `, traza ${s.trace_id}` : ''}
                </dd>
              </div>
            ))}
            {proposal ? (
              <>
                <dt>Servicio</dt>
                <dd translate="no">{proposal.servicio}</dd>
              </>
            ) : null}
            <dt>Origen de la respuesta</dt>
            <dd>
              {MODO[modo].resultado} Se deduce del modo con que se inició este servidor; la API no lo registra en la tarea.
            </dd>
          </dl>
          <details>
            <summary>Registro JSON</summary>
            <pre tabIndex={0} translate="no">
              {JSON.stringify(t, null, 1)}
            </pre>
          </details>
        </details>
      </div>
    </section>
  )
}
