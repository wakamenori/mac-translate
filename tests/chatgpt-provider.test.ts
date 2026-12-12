import assert from 'node:assert/strict'
import { expect, it, vi } from 'vitest'
import { ChatGPTProvider } from '../src/main/chatgpt-provider'
import type { Fetcher, ProviderHooks } from '../src/main/provider'

const choice = { kind: 'chatgpt', accountId: 'work', model: 'plan-model' } as const
const event = (type: string, fields = {}) =>
  'event: ' + type + '\r\ndata: ' + JSON.stringify({ type, ...fields }) + '\r\n\r\n'
const delta = event('response.output_text.delta', { delta: '[s1] 訳文' })
const complete = event('response.completed', { response: { status: 'completed' } })
const limit = { code: 'subscription_sharing_usage_limit_exceeded' }

function fixture() {
  const request = vi.fn<Fetcher>()
  const token = vi.fn(async (_id: string, _signal: AbortSignal) => 'fake-plan-token')
  const service = new ChatGPTProvider(token, request)
  const controller = new AbortController()
  const hooks = {
    text: vi.fn<ProviderHooks['text']>(),
    meta: vi.fn<ProviderHooks['meta']>(),
    mark: vi.fn<ProviderHooks['mark']>(),
  }
  const translate = () =>
    service.translate(choice, {
      input: '[s1] Translate me',
      system: 'Translate into Japanese',
      signal: controller.signal,
      hooks,
    })
  return { service, translate, request, token, hooks, controller }
}

it('offers only listed models in account order and uses the selected account for each lookup', async () => {
  const { service, request, token } = fixture()
  request.mockResolvedValueOnce(
    Response.json({
      models: [
        { slug: 'b', display_name: 'B', visibility: 'list' },
        { slug: 'internal', display_name: 'Internal', visibility: 'hide' },
        { slug: 'a', display_name: 'A', visibility: 'list' },
      ],
    }),
  )
  expect(await service.models('home')).toEqual([
    { slug: 'b', name: 'B' },
    { slug: 'a', name: 'A' },
  ])
  expect(request.mock.calls[0]?.[0]).toBe('https://api.openai.com/v1/models')
  request.mockResolvedValueOnce(Response.json({ models: [] }))
  await expect(service.models('work')).rejects.toMatchObject({ code: 'model' })
  expect(token.mock.calls.map(([id]) => id)).toEqual(['home', 'work'])
})

it('sends the selected model, streams translated UTF-8 only and waits for response.completed', async () => {
  const { request, hooks, translate, token } = fixture()
  const stream = new TransformStream<Uint8Array>()
  const writer = stream.writable.getWriter()
  request.mockResolvedValueOnce(new Response(stream.readable))
  const done = translate()
  const encoder = new TextEncoder()
  const bytes = encoder.encode(
    event('response.created') +
      event('response.reasoning_summary_text.delta', { delta: 'secret' }) +
      delta,
  )
  for (const byte of bytes) await writer.write(Uint8Array.of(byte))
  await vi.waitFor(() => expect(hooks.text.mock.calls).toEqual([['[s1] 訳文']]))
  await writer.write(encoder.encode(complete))
  await done
  expect(token.mock.calls[0]?.[0]).toBe('work')
  expect(request).toHaveBeenCalledTimes(1)
  const [url, init] = request.mock.calls[0] ?? []
  expect(url).toBe('https://api.openai.com/v1/responses')
  expect(init).toMatchObject({
    method: 'POST',
    redirect: 'error',
    headers: { Authorization: 'Bearer fake-plan-token' },
  })
  assert.ok(typeof init?.body === 'string')
  expect(JSON.parse(init.body)).toEqual({
    model: 'plan-model',
    instructions: 'Translate into Japanese',
    input: [{ role: 'user', content: '[s1] Translate me' }],
    stream: true,
    store: false,
  })
  expect(hooks.mark.mock.calls.map(([mark]) => mark)).toEqual([
    'requestSent',
    'responseHeaders',
    'firstToken',
  ])
})

it.each([
  ['interrupted stream', delta, 'truncated'],
  ['Chat Completions sentinel', delta + 'data: [DONE]\n\n', 'truncated'],
  ['empty output', complete, 'truncated'],
  ['incomplete', delta + event('response.incomplete'), 'truncated'],
  ['refusal', event('response.refusal.delta', { delta: 'no' }), 'refused'],
  [
    'content filter',
    event('response.incomplete', {
      response: { incomplete_details: { reason: 'content_filter' } },
    }),
    'refused',
  ],
  [
    'usage after first token',
    delta + event('response.failed', { response: { error: limit } }),
    'limit',
  ],
  ['error event', event('error', limit), 'limit'],
  ['malformed SSE', 'data: {\n\n', 'api'],
])('stops on %s without sending the text elsewhere', async (_, body, code) => {
  const { translate, request } = fixture()
  request.mockResolvedValueOnce(new Response(body))
  await expect(translate()).rejects.toMatchObject({ code })
  expect(request).toHaveBeenCalledTimes(1)
})

it.each([
  [401, { detail: 'denied' }, 'auth'],
  [403, { error: { code: 'subscription_sharing_user_not_eligible' } }, 'restricted'],
  [429, { error: limit }, 'limit'],
  [429, { error: { code: 'rate_limit_exceeded' } }, 'network'],
  [
    400,
    { error: { code: 'subscription_sharing_unsupported_capability', param: 'model' } },
    'model',
  ],
  [503, { error: { code: 'subscription_sharing_usage_unavailable' } }, 'network'],
])('handles HTTP %i without changing billing paths', async (status, body, code) => {
  const { translate, request } = fixture()
  request.mockResolvedValueOnce(Response.json(body, { status }))
  await expect(translate()).rejects.toMatchObject({ code, status })
  expect(request).toHaveBeenCalledTimes(1)
})

it('never sends cancelled text after a slow token refresh', async () => {
  const { translate, request, controller, token } = fixture()
  token.mockImplementationOnce(async () => {
    controller.abort()
    return 'new-token'
  })
  const done = translate()
  await expect(done).rejects.toMatchObject({ name: 'AbortError' })
  expect(request).not.toHaveBeenCalled()
})

it.each([
  [{ detail: 'private context' }, 'detail', undefined],
  [{ error: { ...limit, message: 'private context' } }, 'error', limit.code],
  [{ error: { code: 'fake-plan-token', param: 'private context' } }, 'error', undefined],
])('retains only support identifiers from %j', async (body, shape, code) => {
  const { translate, request } = fixture()
  request.mockResolvedValueOnce(
    Response.json(body, { status: 429, headers: { 'x-request-id': 'req_0123456789abcdef' } }),
  )
  const failure = await translate().catch((error: unknown) => error)
  expect(failure).toMatchObject({
    diagnostic: { status: 429, shape, code, requestId: 'req_0123456789abcdef' },
  })
  expect(JSON.stringify(failure)).not.toMatch(/private context|fake-plan-token|Translate me/)
})
