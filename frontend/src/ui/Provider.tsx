// What a result is made of (inference, data, effects) and how to switch the backend to a real provider.
// Credentials are configured on the server only: this page never asks for, receives or stores them.
import { DATOS, EFECTOS, MODO, type Modo } from './mode'

export function Facts({ modo }: { modo: Modo }) {
  return (
    <dl className="kv facts" data-testid="ejes">
      <dt>Inferencia</dt>
      <dd>{MODO[modo].inferencia}</dd>
      <dt>Datos</dt>
      <dd>{DATOS}</dd>
      <dt>Efectos</dt>
      <dd>{EFECTOS}</dd>
    </dl>
  )
}

export function ProviderSetup({ id }: { id: string }) {
  return (
    <details className="provider-setup" data-testid={`proveedor-${id}`}>
      <summary>Cómo usar un proveedor real</summary>
      <ol>
        <li>
          En la raíz del repositorio, copia <code translate="no">.env.example</code> a <code translate="no">.env</code> y completa{' '}
          <code translate="no">LLM_PROVIDER</code> (<code translate="no">openai</code> o <code translate="no">anthropic</code>),{' '}
          <code translate="no">LLM_MODEL</code> y la clave de ese proveedor (<code translate="no">OPENAI_API_KEY</code> o{' '}
          <code translate="no">ANTHROPIC_API_KEY</code>).
        </li>
        <li>
          Levanta el servicio con la interfaz: <code translate="no">docker compose --profile ui up -d --build</code>, y abre{' '}
          <code translate="no">http://127.0.0.1:5180</code> (o el puerto de <code translate="no">UI_PORT</code>). El encabezado dirá «Servicio».
        </li>
      </ol>
      <p className="note">
        No hace falta cambiar código. La clave queda en el servidor: esta página nunca la pide ni la recibe. Cada investigación
        hace llamadas pagas al proveedor. Los datos siguen siendo los sintéticos del repositorio y las acciones siguen siendo
        simuladas.
      </p>
    </details>
  )
}
