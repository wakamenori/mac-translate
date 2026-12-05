import { z } from 'zod'
import { parseSSE, type SSEState } from '../shared/sse'
import type { Meta, Direction } from '../shared/session'
import { keyPhraseSchema } from '../shared/keyphrase-schema'
import { keyPhrasePrompt } from '../shared/prompts'
import type { Settings } from '../shared/settings'
import type { Provider } from './settings'
const config = {
  groq: {
    origin: 'https://api.groq.com',
    path: '/openai/v1/chat/completions',
    model: 'openai/gpt-oss-120b',
    extra: { reasoning_effort: 'low', include_reasoning: false },
  },
  openai: {
    origin: 'https://api.openai.com',
    path: '/v1/chat/completions',
    model: 'gpt-6-luna',
    extra: { reasoning_effort: 'none' },
  },
}
const chunkSchema = z.object({
  choices: z
    .array(
      z.object({
        delta: z.object({
          content: z.string().nullable().optional(),
          refusal: z.string().nullable().optional(),
        }),
        finish_reason: z.string().nullable().optional(),
      }),
    )
    .optional(),
  error: z.unknown().optional(),
})
const jsonResponseSchema = z.object({
  choices: z.array(
    z.object({
      message: z.object({
        content: z.string().nullable(),
        refusal: z.string().nullable().optional(),
      }),
    }),
  ),
})
export class ProviderError extends Error {
  constructor(
    public code: 'keys' | 'network' | 'truncated' | 'refused' | 'api',
    public status = 0,
  ) {
    super(code)
  }
}
export type ProviderHooks = {
  meta: (meta: Meta) => void
  text: (text: string) => void
  mark: (event: 'requestSent' | 'responseHeaders' | 'firstToken', model: string) => void
}
type Fetcher = (url: string, init: RequestInit) => Promise<Response>
export class ProviderService {
  constructor(
    private key: (provider: Provider) => string | undefined,
    private request: Fetcher = fetch,
    private preconnect: (origin: string) => void = () => {},
  ) {}
  warm() {
    for (const provider of ['groq', 'openai'] as const) {
      if (this.key(provider)) this.preconnect(config[provider].origin)
    }
  }
  async translate(args: {
    input: string
    system: string
    direction: Direction | null
    signal: AbortSignal
    hooks: ProviderHooks
  }) {
    const first = this.key('groq') ? 'groq' : 'openai'
    if (!this.key(first)) throw new ProviderError('keys')
    let emitted = false
    const run = async (provider: Provider, fallback: boolean) => {
      const model = config[provider].model
      args.hooks.meta({ direction: args.direction, model, fallback })
      const response = await this.call(
        provider,
        args.system,
        args.input,
        true,
        args.signal,
        () => args.hooks.mark('requestSent', model),
        () => args.hooks.mark('responseHeaders', model),
      )
      if (!response.body) throw new ProviderError('network')
      let state: SSEState = { buffer: '', data: [] }
      let done = false
      const decoder = new TextDecoder()
      const reader = response.body.getReader()
      try {
        while (true) {
          const chunk = await reader.read()
          const parsed = parseSSE(
            state,
            chunk.done ? decoder.decode() : decoder.decode(chunk.value, { stream: true }),
          )
          state = parsed.state
          for (const data of parsed.messages) {
            if (data === '[DONE]') {
              done = true
              break
            }
            const value = chunkSchema.parse(JSON.parse(data))
            if (value.error) throw new ProviderError('api')
            for (const choice of value.choices ?? []) {
              if (choice.delta.refusal || choice.finish_reason === 'content_filter')
                throw new ProviderError('refused')
              if (choice.finish_reason === 'length') throw new ProviderError('truncated')
              if (choice.delta.content) {
                if (!emitted) args.hooks.mark('firstToken', model)
                emitted = true
                args.hooks.text(choice.delta.content)
              }
            }
          }
          if (done || chunk.done) break
        }
      } finally {
        await reader.cancel().catch(() => {})
        reader.releaseLock()
      }
      if (!done || !emitted) throw new ProviderError('truncated')
    }
    try {
      await run(first, first === 'openai')
    } catch (error) {
      if (args.signal.aborted) throw error
      const retryStatus =
        error instanceof ProviderError && (error.status === 429 || error.status >= 500)
      const beforeToken =
        !emitted &&
        !(
          error instanceof ProviderError &&
          (error.code === 'refused' ||
            (error.status >= 400 && error.status < 500 && error.status !== 429))
        )
      if (first !== 'groq' || !this.key('openai') || emitted || !(retryStatus || beforeToken))
        throw error
      await run('openai', true)
    }
  }
  async keyPhrase(input: string, settings: Settings, signal: AbortSignal) {
    const provider = this.key('groq') ? 'groq' : 'openai'
    const run = async (p: Provider) => {
      const response = await this.call(p, keyPhrasePrompt(settings), input, false, signal)
      const json = jsonResponseSchema.parse(await response.json())
      const message = json.choices[0]?.message
      if (message?.refusal || !message?.content) throw new ProviderError('refused')
      return keyPhraseSchema.parse(JSON.parse(message.content))
    }
    try {
      return await run(provider)
    } catch (error) {
      if (
        signal.aborted ||
        provider !== 'groq' ||
        !this.key('openai') ||
        (error instanceof ProviderError &&
          error.status >= 400 &&
          error.status < 500 &&
          error.status !== 429)
      )
        throw error
      return run('openai')
    }
  }
  private async call(
    provider: Provider,
    system: string,
    input: string,
    stream: boolean,
    signal: AbortSignal,
    sent?: () => void,
    headers?: () => void,
  ) {
    const key = this.key(provider)
    if (!key) throw new ProviderError('keys')
    const c = config[provider]
    sent?.()
    const response = await this.request(c.origin + c.path, {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.any([signal, AbortSignal.timeout(45000)]),
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
      body: JSON.stringify({
        model: c.model,
        messages: [
          { role: 'system', content: system },
          { role: 'user', content: input },
        ],
        stream,
        max_completion_tokens: stream ? 65_536 : 700,
        ...c.extra,
        ...(!stream ? { response_format: { type: 'json_object' } } : {}),
      }),
    })
    headers?.()
    if (!response.ok) {
      await response.body?.cancel()
      throw new ProviderError('api', response.status)
    }
    return response
  }
}
