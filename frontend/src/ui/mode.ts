// Which backend this page is talking to, as declared by the local server that serves it (vite.config.ts).
// The API does not report its model, so this is the launch mode, never a verified property of a given result.
import { useEffect, useState } from 'react'

export type Modo = 'demo' | 'servicio' | 'desconocido'

// Three separate questions a result answers, so a real provider is never read as real data or real effects.
export const DATOS = 'Incidentes y runbooks sintéticos del repositorio, en cualquier modo: configurar un proveedor real no vuelve reales los datos.'
export const EFECTOS = 'Siempre simulados: el sistema registra qué se habría ejecutado, pero ningún comando se ejecuta en ningún sistema.'

export const MODO: Record<
  Modo,
  { etiqueta: string; corta: string; mini: string; detalle: string; inferencia: string; resultado: string }
> = {
  demo: {
    etiqueta: 'Demostración determinista',
    corta: 'Demostración',
    mini: 'Demo',
    detalle:
      'La API y el worker son los reales; el modelo y la búsqueda de runbooks son un guion de prueba. Sin credenciales, sin llamadas pagas. Las respuestas son simuladas y se repiten igual cada vez.',
    inferencia: 'Modelo simulado con guion fijo. No usa ningún proveedor ni credenciales, y no tiene costo.',
    resultado: 'Respuesta del modelo simulado, no de un proveedor real. Datos sintéticos; toda acción es simulada.',
  },
  servicio: {
    etiqueta: 'Servicio configurado',
    corta: 'Servicio',
    mini: 'Servicio',
    detalle:
      'Cada investigación usa el proveedor de modelo configurado en el backend y puede tener costo. La API no informa qué modelo respondió.',
    inferencia:
      'El proveedor configurado en el backend (OpenAI o Anthropic, según LLM_PROVIDER y LLM_MODEL). Cada investigación hace llamadas que pueden tener costo. La API no informa qué modelo respondió.',
    resultado:
      'Respuesta del proveedor configurado en el backend; esta interfaz no puede verificar cuál fue. Datos sintéticos; toda acción es simulada.',
  },
  desconocido: {
    etiqueta: 'Modo sin confirmar',
    corta: 'Sin confirmar',
    mini: '¿Modo?',
    detalle: 'No se pudo saber si este servidor es la demostración o el servicio configurado. Trata los resultados como no verificados.',
    inferencia: 'Sin confirmar: puede ser el modelo simulado o el proveedor configurado.',
    resultado: 'No se pudo confirmar si la respuesta viene del modelo simulado o de un proveedor real. Datos sintéticos; toda acción es simulada.',
  },
}

export function useModo(): Modo {
  const [modo, setModo] = useState<Modo>('desconocido')
  useEffect(() => {
    let alive = true
    fetch('/__workspace.json', { cache: 'no-store', credentials: 'same-origin' })
      .then((r) => (r.ok ? (r.json() as Promise<{ modo?: unknown }>) : null))
      .then((d) => {
        if (alive) setModo(d?.modo === 'demo' || d?.modo === 'servicio' ? d.modo : 'desconocido')
      })
      .catch(() => alive && setModo('desconocido'))
    return () => {
      alive = false
    }
  }, [])
  return modo
}
