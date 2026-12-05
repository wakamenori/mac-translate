import { expect, it, vi } from 'vitest'
import { ProviderService } from '../src/main/provider'
const body = (text: string) =>
  new Response(text, { headers: { 'content-type': 'text/event-stream' } })
const token = (value: string) =>
  `data: ${JSON.stringify({ choices: [{ delta: { content: value } }] })}\n\n`
const makeHooks = () => ({ meta: vi.fn(), text: vi.fn(), mark: vi.fn() })
it('streams content immediately and requires a done marker', async () => {
  const request = vi.fn().mockResolvedValue(body(token('hello') + 'data: [DONE]\n\n'))
  const service = new ProviderService(() => 'fake', request)
  const hooks = makeHooks()
  await service.translate({
    input: 'test',
    system: 'system',
    direction: null,
    signal: new AbortController().signal,
    hooks,
  })
  expect(hooks.text).toHaveBeenCalledWith('hello')
  expect(hooks.mark.mock.calls.map((call) => call[0])).toEqual([
    'requestSent',
    'responseHeaders',
    'firstToken',
  ])
  expect(JSON.parse(request.mock.calls[0][1].body)).toMatchObject({
    model: 'openai/gpt-oss-120b',
    reasoning_effort: 'low',
    include_reasoning: false,
    stream: true,
    max_completion_tokens: 65_536,
  })
})
it('falls back once on Groq 429 with the correct OpenAI request', async () => {
  const request = vi
    .fn()
    .mockResolvedValueOnce(new Response('', { status: 429 }))
    .mockResolvedValueOnce(body(token('ok') + 'data: [DONE]\n\n'))
  const service = new ProviderService(() => 'fake', request),
    hooks = makeHooks()
  await service.translate({
    input: 'test',
    system: 'system',
    direction: null,
    signal: new AbortController().signal,
    hooks,
  })
  expect(request).toHaveBeenCalledTimes(2)
  expect(request.mock.calls[1][0]).toBe('https://api.openai.com/v1/chat/completions')
  expect(JSON.parse(request.mock.calls[1][1].body)).toMatchObject({
    model: 'gpt-6-luna',
    max_completion_tokens: 65_536,
  })
  expect(hooks.meta.mock.calls[1][0]).toMatchObject({ fallback: true, model: 'gpt-6-luna' })
})
it('does not mix fallback output after the first token or accept EOF as done', async () => {
  const request = vi.fn().mockResolvedValue(body(token('partial')))
  const service = new ProviderService(() => 'fake', request)
  await expect(
    service.translate({
      input: 'test',
      system: '',
      direction: null,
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
      direction: null,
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
      direction: null,
      signal: new AbortController().signal,
      hooks: makeHooks(),
    }),
  ).rejects.toMatchObject({ code: 'keys' })
})
it('uses OpenAI when the Groq key is absent and honors abort', async () => {
  const controller = new AbortController()
  controller.abort()
  const request = vi.fn().mockRejectedValue(new DOMException('aborted', 'AbortError'))
  const service = new ProviderService((p) => (p === 'openai' ? 'fake' : undefined), request)
  await expect(
    service.translate({
      input: '',
      system: '',
      direction: null,
      signal: controller.signal,
      hooks: makeHooks(),
    }),
  ).rejects.toThrow('aborted')
  expect(request).toHaveBeenCalledTimes(1)
  expect(request.mock.calls[0][0]).toBe('https://api.openai.com/v1/chat/completions')
})
