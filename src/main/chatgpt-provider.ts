import { setTimeout as delay } from 'node:timers/promises'
import { z } from 'zod'
import type { ChatGPTSelection } from '../shared/settings'
import { modelSlugSchema } from '../shared/settings-schema'
import { readSSE } from '../shared/sse'
import { ChatGPTAuthError } from './chatgpt-oauth'
import { ChatGPTSocket, socketEndpoint } from './chatgpt-socket'
import { ProviderError, type Fetcher, type ProviderHooks, type TranslationInput } from './provider'

const socketModel = 'gpt-6-luna'
const warmInterval = 30_000
const api = 'https://api.openai.com/v1'
const responsesEndpoint = api + '/responses'
const catalog = z.object({ models: z.array(z.unknown()) })
const listedModel = z.object({
  slug: modelSlugSchema,
  display_name: z.string().min(1).max(128),
  visibility: z.literal('list'),
})
const errorFields = z.object({ code: z.string().nullish(), param: z.string().nullish() })
const apiError = z.object({ error: errorFields.optional(), detail: z.string().optional() })
type ErrorFields = z.infer<typeof errorFields>
const streamEvent = z.object({
  type: z.string(),
  status: z.number().int().optional(),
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

function failureCode(status: number, error?: ErrorFields) {
  const code = error?.code
  if (code === 'subscription_sharing_usage_limit_exceeded') return 'limit'
  if (status === 401 || code === 'subscription_sharing_invalid_user') return 'auth'
  if (status === 403 || code === 'subscription_sharing_user_not_eligible') return 'restricted'
  if (error?.param === 'model' || code === 'model_not_found') return 'model'
  if (status === 429 || status >= 500 || code === 'subscription_sharing_usage_unavailable')
    return 'network'
  return 'api'
}

export class ChatGPTResponseError extends ProviderError {
  readonly diagnostic

  constructor(
    response: Response | number,
    shape: 'error' | 'detail' | 'stream' | 'other',
    error?: ErrorFields,
  ) {
    const status = typeof response === 'number' ? response : response.status
    super(failureCode(status, error), status)
    const code = error?.code
    const requestId =
      typeof response === 'number' ? undefined : response.headers.get('x-request-id')
    this.diagnostic = {
      status,
      shape,
      requestId: requestId?.match(/^req_[a-zA-Z0-9_-]{8,96}$/)?.[0],
      code: code?.match(
        /^(?:(?:subscription_sharing|chatpass_v2)_[a-z_]{1,64}|model_not_found|rate_limit_exceeded)$/,
      )?.[0],
      param: error?.param?.match(/^(?:model|input|instructions|stream|store)$/)?.[0],
    }
  }
}

async function checkResponse(response: Response) {
  if (response.ok) return
  const { data } = apiError.safeParse(await response.json().catch(() => null))
  const shape = data?.error ? 'error' : data?.detail !== undefined ? 'detail' : 'other'
  throw new ChatGPTResponseError(response, shape, data?.error)
}

function createResponseHandler(model: string, hooks: ProviderHooks, signal: AbortSignal) {
  let firstEvent = true
  let emitted = false
  return (data: string, httpResponse?: Response) => {
    if (firstEvent && !httpResponse) hooks.mark('socketFirstEvent', model)
    firstEvent = false
    signal.throwIfAborted()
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
        return true
      case 'response.refusal.delta':
      case 'response.refusal.done':
        throw new ProviderError('refused')
      case 'response.incomplete':
        throw new ProviderError(
          event.response?.incomplete_details?.reason === 'content_filter' ? 'refused' : 'truncated',
        )
      case 'response.failed':
      case 'error':
        throw new ChatGPTResponseError(
          httpResponse ?? event.status ?? 0,
          'stream',
          event.response?.error ?? event.error ?? event,
        )
    }
    return false
  }
}

export class ChatGPTProvider {
  private warming?: AbortController

  constructor(
    private readonly accessToken: (accountId: string, signal: AbortSignal) => Promise<string>,
    private readonly request: Fetcher,
    private readonly resolveProxy: (url: string) => Promise<string>,
    private readonly socket: Pick<
      ChatGPTSocket,
      'warm' | 'close' | 'retire' | 'run'
    > = new ChatGPTSocket(),
  ) {}

  // Node ws bypasses Chromium's proxy stack. PAC rules can differ by scheme.
  private async directRoute(signal: AbortSignal) {
    const routes = Promise.all([
      this.resolveProxy(responsesEndpoint),
      this.resolveProxy(socketEndpoint),
    ])
    const direct = await Promise.race([
      routes.then((values) => values.every((value) => value === 'DIRECT')),
      delay(1000, false, { signal, ref: false }),
    ]).catch(() => false)
    if (!direct && !signal.aborted) this.socket.retire()
    return direct
  }

  async warm(selection: ChatGPTSelection) {
    if (selection.model !== socketModel) return
    const { accountId } = selection
    this.warming?.abort()
    const controller = new AbortController()
    this.warming = controller

    const replenish = setTimeout(() => {
      void this.warm(selection).catch(() => {})
    }, warmInterval).unref()
    controller.signal.addEventListener('abort', () => clearTimeout(replenish), { once: true })

    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(15000)])
    try {
      const token = await this.accessToken(accountId, signal)
      if (signal.aborted) return
      const direct = await this.directRoute(signal)
      if (direct && !signal.aborted) this.socket.warm(accountId, token)
    } catch (error) {
      if (!signal.aborted && error instanceof ChatGPTAuthError && error.code !== 'network')
        this.close()
      throw error
    }
  }

  close() {
    this.warming?.abort()
    this.socket.close()
  }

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
    const luna = model === socketModel
    const useSocket = luna && (await this.directRoute(deadline))
    deadline.throwIfAborted()
    hooks.meta({ model, fallback: false })
    hooks.mark('requestSent', model)
    const body = {
      model,
      instructions: system,
      input: [{ role: 'user', content: input }],
      store: false,
      ...(luna && { reasoning: { effort: 'none' } }),
    }

    const receive = createResponseHandler(model, hooks, deadline)
    if (useSocket) {
      const completed = await this.socket.run(accountId, token, body, deadline, receive)
      if (completed) return
      deadline.throwIfAborted()
    }

    const response = await this.request(responsesEndpoint, {
      method: 'POST',
      redirect: 'error',
      signal: deadline,
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
      body: JSON.stringify({ ...body, stream: true }),
    })
    hooks.mark('responseHeaders', model)
    await checkResponse(response)
    if (!response.body) throw new ProviderError('network')
    for await (const data of readSSE(response.body)) {
      if (data === '[DONE]') break
      if (receive(data, response)) return
    }
    throw new ProviderError('truncated')
  }
}
