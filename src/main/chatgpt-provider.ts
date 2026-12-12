import { z } from 'zod'
import type { ChatGPTSelection } from '../shared/settings'
import { modelSlugSchema } from '../shared/settings-schema'
import { readSSE } from '../shared/sse'
import { ProviderError, type Fetcher, type TranslationInput } from './provider'

const api = 'https://api.openai.com/v1'
const catalog = z.object({ models: z.array(z.unknown()) })
const listedModel = z.object({
  slug: modelSlugSchema,
  display_name: z.string().min(1).max(128),
  visibility: z.literal('list'),
})
const errorFields = z.object({ code: z.string().nullish(), param: z.string().nullish() })
const apiError = z.object({ error: errorFields })
const streamEvent = z.object({
  type: z.string(),
  delta: z.unknown().optional(),
  code: z.string().nullish(),
  error: errorFields.nullish(),
  response: z
    .object({
      status: z.string().optional(),
      error: errorFields.nullish(),
      incomplete_details: z.object({ reason: z.string() }).nullish(),
    })
    .optional(),
})

function parseEvent(data: string) {
  try {
    return streamEvent.parse(JSON.parse(data))
  } catch {
    throw new ProviderError('api')
  }
}

function failure(status: number, error?: z.infer<typeof errorFields> | null) {
  const code = error?.code
  if (code === 'subscription_sharing_usage_limit_exceeded')
    return new ProviderError('limit', status)
  if (status === 401 || code === 'subscription_sharing_invalid_user')
    return new ProviderError('auth', status)
  if (status === 403 || code === 'subscription_sharing_user_not_eligible')
    return new ProviderError('restricted', status)
  if (error?.param === 'model' || code === 'model_not_found')
    return new ProviderError('model', status)
  if (status === 429 || status >= 500 || code === 'subscription_sharing_usage_unavailable')
    return new ProviderError('network', status)
  return new ProviderError('api', status)
}

async function checkResponse(response: Response) {
  if (response.ok) return
  const body = apiError.safeParse(await response.json().catch(() => null))
  throw failure(response.status, body.data?.error)
}

export class ChatGPTProvider {
  constructor(
    private accessToken: (accountId: string, signal: AbortSignal) => Promise<string>,
    private request: Fetcher,
  ) {}

  async models(accountId: string) {
    const signal = AbortSignal.timeout(15000)
    const token = await this.accessToken(accountId, signal)
    signal.throwIfAborted()
    const response = await this.request(api + '/models', {
      method: 'GET',
      headers: { Authorization: 'Bearer ' + token },
      redirect: 'error',
      cache: 'no-store',
      signal,
    })
    await checkResponse(response)
    const result = catalog.safeParse(await response.json())
    const models = result.data?.models.flatMap((entry) => {
      const { data } = listedModel.safeParse(entry)
      return data ? [{ slug: data.slug, name: data.display_name }] : []
    })
    if (!models?.length) throw new ProviderError('model')
    return models
  }

  async translate(
    { accountId, model }: ChatGPTSelection,
    { input, system, signal, hooks }: TranslationInput,
  ) {
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(45000)])
    const token = await this.accessToken(accountId, deadline)
    deadline.throwIfAborted()
    hooks.meta({ model, fallback: false })
    hooks.mark('requestSent', model)
    const response = await this.request(api + '/responses', {
      method: 'POST',
      redirect: 'error',
      signal: deadline,
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
      body: JSON.stringify({
        model,
        instructions: system,
        input: [{ role: 'user', content: input }],
        stream: true,
        store: false,
      }),
    })
    hooks.mark('responseHeaders', model)
    await checkResponse(response)
    if (!response.body) throw new ProviderError('network')
    let emitted = false
    for await (const data of readSSE(response.body)) {
      deadline.throwIfAborted()
      if (data === '[DONE]') break
      const event = parseEvent(data)
      switch (event.type) {
        case 'response.output_text.delta':
          if (typeof event.delta !== 'string') throw new ProviderError('api')
          if (!event.delta) break
          if (!emitted) hooks.mark('firstToken', model)
          emitted = true
          hooks.text(event.delta)
          break
        case 'response.completed':
          if (!emitted || (event.response?.status && event.response.status !== 'completed'))
            throw new ProviderError('truncated')
          return
        case 'response.refusal.delta':
        case 'response.refusal.done':
          throw new ProviderError('refused')
        case 'response.incomplete':
          throw new ProviderError(
            event.response?.incomplete_details?.reason === 'content_filter'
              ? 'refused'
              : 'truncated',
          )
        case 'response.failed':
        case 'error':
          throw failure(response.status, event.response?.error ?? event.error ?? event)
      }
    }
    throw new ProviderError('truncated')
  }
}
