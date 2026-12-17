import assert from 'node:assert/strict'
import { expect, it, onTestFinished, vi } from 'vitest'
import { ChatGPTAuthError } from '../src/main/chatgpt-oauth'
import { ChatGPTProvider } from '../src/main/chatgpt-provider'
import type { ChatGPTSocket } from '../src/main/chatgpt-socket'
import type { Fetcher, ProviderHooks } from '../src/main/provider'

const choice = { kind: 'chatgpt', accountId: 'work', model: 'plan-model' } as const
const event = (type: string, fields = {}) =>
  'event: ' + type + '\r\ndata: ' + JSON.stringify({ type, ...fields }) + '\r\n\r\n'
const delta = event('response.output_text.delta', { delta: '[s1] 訳文' })
const complete = event('response.completed', { response: { status: 'completed' } })
const limit = { code: 'subscription_sharing_usage_limit_exceeded' }

const luna = { ...choice, model: 'gpt-6-luna' }

function fixture(model: string = choice.model) {
  const request = vi.fn<Fetcher>()
  const token = vi.fn(async (_id: string, _signal: AbortSignal) => 'fake-plan-token')
  const resolveProxy = vi.fn(async (_url: string) => 'DIRECT')
  const socket = {
    warm: vi.fn<ChatGPTSocket['warm']>(),
    close: vi.fn<ChatGPTSocket['close']>(),
    retire: vi.fn<ChatGPTSocket['retire']>(),
    run: vi.fn<ChatGPTSocket['run']>(),
  }
  const service = new ChatGPTProvider(token, request, resolveProxy, socket)
  onTestFinished(() => {
    service.close()
    vi.useRealTimers()
  })
  const controller = new AbortController()
  const hooks = {
    text: vi.fn<ProviderHooks['text']>(),
    meta: vi.fn<ProviderHooks['meta']>(),
    mark: vi.fn<ProviderHooks['mark']>(),
  }
  const translate = () =>
    service.translate(
      { ...choice, model },
      {
        input: '[s1] Translate me',
        system: 'Translate into Japanese',
        signal: controller.signal,
        hooks,
      },
    )
  return { service, translate, request, token, hooks, controller, socket, resolveProxy }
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
  const { request, hooks, translate, token, resolveProxy } = fixture()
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
  expect(resolveProxy).not.toHaveBeenCalled()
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

it('streams Luna over the selected plan socket without storing context or requesting reasoning', async () => {
  const { translate, socket, request, hooks } = fixture(luna.model)
  socket.run.mockImplementation(async (id, token, body, signal, receive) => {
    expect(id).toBe('work')
    expect(token).toBe('fake-plan-token')
    expect(signal.aborted).toBe(false)
    expect(body).toEqual({
      model: luna.model,
      instructions: 'Translate into Japanese',
      input: [{ role: 'user', content: '[s1] Translate me' }],
      reasoning: { effort: 'none' },
      store: false,
    })
    expect(receive(JSON.stringify({ type: 'response.created' }))).toBe(false)
    expect(receive(JSON.stringify({ type: 'response.output_text.delta', delta: '訳' }))).toBe(false)
    expect(hooks.text).toHaveBeenCalledWith('訳')
    return receive(
      JSON.stringify({ type: 'response.completed', response: { status: 'completed' } }),
    )
  })
  await translate()
  expect(request).not.toHaveBeenCalled()
  expect(hooks.mark.mock.calls.map(([name]) => name)).toEqual([
    'requestSent',
    'socketFirstEvent',
    'firstToken',
  ])
})

it('uses the same plan and reasoning over HTTP only if the socket could not submit', async () => {
  const { translate, socket, request } = fixture(luna.model)
  socket.run.mockResolvedValue(false)
  request.mockResolvedValue(new Response(delta + complete))
  await translate()
  expect(socket.run).toHaveBeenCalledTimes(1)
  expect(request).toHaveBeenCalledTimes(1)
  const [url, init] = request.mock.calls[0] ?? []
  expect(url).toBe('https://api.openai.com/v1/responses')
  expect(init?.headers).toMatchObject({ Authorization: 'Bearer fake-plan-token' })
  assert.ok(typeof init?.body === 'string')
  expect(JSON.parse(init.body)).toEqual({ ...socket.run.mock.calls[0]?.[2], stream: true })
})

it.each([
  [{ type: 'error', error: limit }, 'limit'],
  [{ type: 'response.failed', response: { error: limit } }, 'limit'],
  [{ type: 'response.incomplete' }, 'truncated'],
  [{ type: 'response.refusal.delta' }, 'refused'],
  [{ type: 'response.completed' }, 'truncated'],
])('does not replay a rejected socket request over HTTP (%j)', async (message, code) => {
  const { translate, socket, request } = fixture(luna.model)
  socket.run.mockImplementation(async (_id, _token, _body, _signal, receive) =>
    receive(JSON.stringify(message)),
  )
  await expect(translate()).rejects.toMatchObject({ code })
  expect(request).not.toHaveBeenCalled()
})

it('does not submit cancelled work when a connection attempt fails', async () => {
  const { translate, socket, request, controller } = fixture(luna.model)
  socket.run.mockImplementation(async () => {
    controller.abort()
    return false
  })
  await expect(translate()).rejects.toMatchObject({ name: 'AbortError' })
  expect(request).not.toHaveBeenCalled()
})

it('does not reopen a signed-out socket after awaiting a token', async () => {
  const { service, socket, token } = fixture()
  token.mockImplementationOnce(async () => {
    service.close()
    return 'stale'
  })
  await service.warm(luna)
  expect(socket.warm).not.toHaveBeenCalled()
  await service.warm(choice)
  expect(socket.warm).not.toHaveBeenCalled()
  await service.warm(luna)
  expect(socket.warm).toHaveBeenCalledWith('work', 'fake-plan-token')
})

it('replenishes the selected plan with a fresh token, then stops on close', async () => {
  vi.useFakeTimers()
  const { service, socket, token, request } = fixture()
  await service.warm(luna)
  await service.warm(luna)
  token.mockResolvedValueOnce('renewed')
  await vi.advanceTimersByTimeAsync(30_000)
  expect(socket.warm.mock.calls).toEqual([
    ['work', 'fake-plan-token'],
    ['work', 'fake-plan-token'],
    ['work', 'renewed'],
  ])
  service.close()
  await vi.advanceTimersByTimeAsync(90_000)
  expect(token).toHaveBeenCalledTimes(3)
  expect(socket.close).toHaveBeenCalledTimes(1)
  expect(socket.run).not.toHaveBeenCalled()
  expect(request).not.toHaveBeenCalled()
})

it('recovers from an offline warmup and never restarts a previous account', async () => {
  vi.useFakeTimers()
  const { service, socket, token } = fixture()
  await service.warm(luna)
  service.close()
  token.mockRejectedValueOnce(new ChatGPTAuthError('network'))
  await expect(service.warm({ ...luna, accountId: 'home' })).rejects.toThrow('network')
  await vi.advanceTimersByTimeAsync(30_000)
  expect(socket.warm.mock.calls).toEqual([
    ['work', 'fake-plan-token'],
    ['home', 'fake-plan-token'],
  ])
  token.mockRejectedValueOnce(new ChatGPTAuthError('auth'))
  await vi.advanceTimersByTimeAsync(30_000)
  expect(socket.close).toHaveBeenCalledTimes(2)
  await service.warm(choice)
  await vi.advanceTimersByTimeAsync(60_000)
  expect(token).toHaveBeenCalledTimes(4)
})

it.each([
  ['wss', 'PROXY proxy.example:3128; DIRECT'],
  ['https', 'SOCKS5 proxy.example:1080'],
  ['wss', ''],
])('uses session HTTP without opening sockets when %s resolves to %j', async (scheme, route) => {
  const { service, translate, resolveProxy, socket, request } = fixture(luna.model)
  resolveProxy.mockImplementation(async (url) =>
    url === scheme + '://api.openai.com/v1/responses' ? route : 'DIRECT',
  )
  request.mockResolvedValue(new Response(delta + complete))
  await service.warm(luna)
  await translate()
  expect(socket.warm).not.toHaveBeenCalled()
  expect(socket.run).not.toHaveBeenCalled()
  expect(request).toHaveBeenCalledTimes(1)
  const [url, init] = request.mock.calls[0] ?? []
  expect(url).toBe('https://api.openai.com/v1/responses')
  assert.ok(typeof init?.body === 'string')
  expect(JSON.parse(init.body)).toMatchObject({ reasoning: { effort: 'none' }, stream: true })
})

it('rechecks the route after warming and falls back on proxy lookup failure', async () => {
  const { service, translate, resolveProxy, socket, request } = fixture(luna.model)
  await service.warm(luna)
  expect(socket.warm).toHaveBeenCalledOnce()
  resolveProxy.mockRejectedValue(new Error('PAC unavailable'))
  request.mockResolvedValue(new Response(delta + complete))
  await translate()
  expect(socket.retire).toHaveBeenCalledOnce()
  expect(socket.run).not.toHaveBeenCalled()
  expect(request).toHaveBeenCalledOnce()
})

it('honors cancellation during proxy resolution', async () => {
  const { translate, resolveProxy, controller, socket, request } = fixture(luna.model)
  resolveProxy.mockImplementation(async () => {
    controller.abort()
    return 'DIRECT'
  })
  await expect(translate()).rejects.toMatchObject({ name: 'AbortError' })
  expect(socket.run).not.toHaveBeenCalled()
  expect(request).not.toHaveBeenCalled()
})

it('uses HTTP when proxy resolution stalls', async () => {
  const { translate, resolveProxy, socket, request } = fixture(luna.model)
  resolveProxy.mockReturnValue(new Promise(() => {}))
  request.mockResolvedValue(new Response(delta + complete))
  await translate()
  expect(socket.run).not.toHaveBeenCalled()
  expect(request).toHaveBeenCalledOnce()
})
