import { z } from 'zod'

// Matches the public dsh-client-connection clientRequestSchema (0.2.2-rc.1).
// The dependency is deliberately only zod, not the host Connection module:
// even an installation without host peers must serve its disabled status.
export const clientRequestSchema = z.object({
  type: z.literal('client-request'),
  rpcId: z.string(),
  method: z.string(),
  payload: z.unknown(),
})

export const ok = (value) => ({ ok: true, value })
export const fail = (code, message, details = {}) => ({ ok: false, error: { code, message, details } })

// Only known, JSON-shaped diagnostic fields cross the Connection boundary.
export function errorResponse(error) {
  const code = typeof error?.code === 'string' && /^[a-z][a-z0-9-]{0,63}$/u.test(error.code)
    ? error.code : 'internal'
  const details = {}
  if (['preflight', 'build', 'apk', 'install', 'verify', 'launch', 'observe', 'stop'].includes(error?.stage)) details.stage = error.stage
  if (Number.isInteger(error?.exitCode)) details.exitCode = error.exitCode
  if (typeof error?.signal === 'string' && error.signal.length < 40) details.signal = error.signal
  if (Number.isSafeInteger(error?.revision)) details.revision = error.revision
  return fail(code, error instanceof Error ? error.message : String(error), details)
}

export async function serveEnvelope(request, expected, dispatch) {
  let body
  try {
    body = await request.json()
  } catch {
    return new Response('body is not JSON', { status: 400 })
  }
  const envelope = clientRequestSchema.safeParse(body)
  if (!envelope.success) return new Response('invalid client-request envelope', { status: 400 })
  const message = envelope.data
  let result
  if (message.method !== expected) {
    result = fail('bad-request', 'method does not match endpoint')
  } else {
    try {
      result = await dispatch(message.payload)
    } catch (error) {
      result = errorResponse(error)
    }
  }
  return Response.json({ type: 'server-response', rpcId: message.rpcId, result })
}
