import assert from 'node:assert/strict'
import { expect, it, vi } from 'vitest'
import { ProviderService, type ProviderHooks } from '../src/main/provider'
const body = (text: string) =>
  new Response(text, { headers: { 'content-type': 'text/event-stream' } })
const token = (value: string) =>
  `data: ${JSON.stringify({ choices: [{ delta: { content: value } }] })}\n\n`
type Request = NonNullable<ConstructorParameters<typeof ProviderService>[1]>
const makeHooks = () => ({
  meta: vi.fn<ProviderHooks['meta']>(),
  text: vi.fn<ProviderHooks['text']>(),
  mark: vi.fn<ProviderHooks['mark']>(),
})
it('streams content immediately and requires a done marker', async () => {
  const request = vi.fn<Request>().mockResolvedValue(body(token('hello') + 'data: [DONE]\n\n'))
  const service = new ProviderService(() => 'fake', request)
  const hooks = makeHooks()
  await service.translate({
    input: 'test',
    system: 'system',
    signal: new AbortController().signal,
    hooks,
  })
  expect(hooks.text).toHaveBeenCalledWith('hello')
  expect(hooks.mark.mock.calls.map(([event]) => event)).toEqual([
    'requestSent',
    'responseHeaders',
    'firstToken',
  ])
  const payload = request.mock.calls[0]?.[1].body
  assert.ok(typeof payload === 'string')
  expect(JSON.parse(payload)).toMatchObject({
    model: 'gpt-6-luna',
    reasoning_effort: 'none',
    stream: true,
    max_completion_tokens: 65_536,
  })
})
it('falls back once on OpenAI 429 with the correct Groq request', async () => {
  const request = vi
    .fn<Request>()
    .mockResolvedValueOnce(new Response('', { status: 429 }))
    .mockResolvedValueOnce(body(token('ok') + 'data: [DONE]\n\n'))
  const service = new ProviderService(() => 'fake', request),
    hooks = makeHooks()
  await service.translate({
    input: 'test',
    system: 'system',
    signal: new AbortController().signal,
    hooks,
  })
  expect(request).toHaveBeenCalledTimes(2)
  expect(request.mock.calls[0]?.[0]).toBe('https://api.openai.com/v1/chat/completions')
  expect(request.mock.calls[1]?.[0]).toBe('https://api.groq.com/openai/v1/chat/completions')
  const payload = request.mock.calls[1]?.[1].body
  assert.ok(typeof payload === 'string')
  expect(JSON.parse(payload)).toMatchObject({
    model: 'openai/gpt-oss-120b',
    reasoning_effort: 'low',
    include_reasoning: false,
    max_completion_tokens: 65_536,
  })
  expect(hooks.meta).toHaveBeenNthCalledWith(
    1,
    expect.objectContaining({ fallback: false, model: 'gpt-6-luna' }),
  )
  expect(hooks.meta).toHaveBeenNthCalledWith(
    2,
    expect.objectContaining({ fallback: true, model: 'openai/gpt-oss-120b' }),
  )
})
it('does not mix fallback output after the first token or accept EOF as done', async () => {
  const request = vi.fn().mockResolvedValue(body(token('partial')))
  const service = new ProviderService(() => 'fake', request)
  await expect(
    service.translate({
      input: 'test',
      system: '',
      signal: new AbortController().signal,
      hooks: makeHooks(),
    }),
  ).rejects.toMatchObject({ code: 'truncated' })
  expect(request).toHaveBeenCalledTimes(1)
})
it('handles missing keys and content refusals without retrying', async () => {
  const request = vi
    .fn()
    .mockResolvedValue(body('data: {"choices":[{"delta":{"refusal":"no"}}]}\n\n'))
  const service = new ProviderService(() => 'fake', request)
  await expect(
    service.translate({
      input: 'test',
      system: '',
      signal: new AbortController().signal,
      hooks: makeHooks(),
    }),
  ).rejects.toMatchObject({ code: 'refused' })
  expect(request).toHaveBeenCalledTimes(1)
  const empty = new ProviderService(() => undefined, request)
  await expect(
    empty.translate({
      input: '',
      system: '',
      signal: new AbortController().signal,
      hooks: makeHooks(),
    }),
  ).rejects.toMatchObject({ code: 'keys' })
})
it('uses Groq when the OpenAI key is absent and honors abort', async () => {
  const controller = new AbortController()
  controller.abort()
  const request = vi.fn().mockRejectedValue(new DOMException('aborted', 'AbortError'))
  const service = new ProviderService((p) => (p === 'groq' ? 'fake' : undefined), request)
  await expect(
    service.translate({
      input: '',
      system: '',
      signal: controller.signal,
      hooks: makeHooks(),
    }),
  ).rejects.toThrow('aborted')
  expect(request).toHaveBeenCalledTimes(1)
  expect(request.mock.calls[0]?.[0]).toBe('https://api.groq.com/openai/v1/chat/completions')
})
