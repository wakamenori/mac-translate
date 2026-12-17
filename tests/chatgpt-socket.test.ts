import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer, type IncomingMessage, type Server } from 'node:http'
import type { AddressInfo, Socket } from 'node:net'
import { afterEach, expect, it, vi } from 'vitest'
import { WebSocketServer, type WebSocket } from 'ws'
import { ChatGPTSocket } from '../src/main/chatgpt-socket'
import { ProviderError } from '../src/main/provider'

const body = {
  model: 'gpt-6-luna',
  instructions: 'Translate into Japanese',
  input: [{ role: 'user', content: '[s1] Translate me' }],
  store: false,
  reasoning: { effort: 'none' },
}
const completed = '{"type":"response.completed"}'
const isCompleted = (data: string): boolean => data === completed
const network = { name: 'Error', code: 'network' }

const cleanups: (() => void)[] = []
afterEach(() => {
  vi.restoreAllMocks()
  for (const cleanup of cleanups.splice(0)) cleanup()
  vi.useRealTimers()
})

async function listen(server: Server) {
  const sockets = new Set<Socket>()
  server.on('connection', (socket) => sockets.add(socket))
  cleanups.push(() => {
    for (const socket of sockets) socket.destroy()
    server.close()
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return `ws://127.0.0.1:${(server.address() as AddressInfo).port}/v1/responses`
}

type Peer = { socket: WebSocket; request: IncomingMessage; received: string[]; closed: boolean }

async function fixture({ autoPong = true } = {}) {
  const http = createServer()
  const peers: Peer[] = []
  new WebSocketServer({ server: http, autoPong }).on('connection', (socket, request) => {
    const peer: Peer = { socket, request, received: [], closed: false }
    socket.on('message', (data: Buffer) => peer.received.push(data.toString()))
    socket.on('close', () => (peer.closed = true))
    peers.push(peer)
  })
  const url = await listen(http)
  const client = new ChatGPTSocket(url)
  cleanups.push(() => client.close())
  const controller = new AbortController()
  const run = (onMessage = isCompleted, accountId = 'work', token = 'token-a') =>
    client.run(accountId, token, body, controller.signal, onMessage)
  const received = async (index: number, count = 1) => {
    await vi.waitFor(() => expect(peers[index]?.received).toHaveLength(count))
    const peer = peers[index]
    assert.ok(peer)
    return peer
  }
  const complete = async (index: number) => {
    const peer = await received(index)
    peer.socket.send(completed)
  }
  return { url, client, controller, peers, run, received, complete }
}

it('sends one response.create with the bearer token and resolves at completion', async () => {
  const { run, received } = await fixture()
  const onMessage = vi.fn(isCompleted)
  const done = run(onMessage)
  const peer = await received(0)
  expect(peer.request.headers.authorization).toBe('Bearer token-a')
  expect(JSON.parse(peer.received[0] ?? '')).toEqual({ type: 'response.create', ...body })
  peer.socket.send('{"delta":"訳文"}')
  peer.socket.send(completed)
  expect(await done).toBe(true)
  expect(onMessage.mock.calls).toEqual([['{"delta":"訳文"}'], [completed]])
})

it('reuses one warm socket for sequential requests', async () => {
  const { client, run, peers, received } = await fixture()
  client.warm('work', 'token-a')
  client.warm('work', 'token-a')
  await vi.waitFor(() => expect(peers).toHaveLength(1))
  for (const count of [1, 2]) {
    const done = run()
    client.warm('work', 'token-a')
    const peer = await received(0, count)
    client.warm('work', 'token-a')
    peer.socket.send(completed)
    expect(await done).toBe(true)
  }
  expect(peers).toHaveLength(2)
  expect(peers[1]?.received).toEqual([])
})

it.each([
  ['account', 'home', 'token-a'],
  ['token', 'work', 'token-b'],
])('never reuses a socket after the %s changes', async (_name, accountId, token) => {
  const { run, peers, received, complete } = await fixture()
  const first = run()
  await complete(0)
  await first
  await vi.waitFor(() => expect(peers).toHaveLength(2))
  const second = run(isCompleted, accountId, token)
  const peer = await received(2)
  expect(peer.request.headers.authorization).toBe('Bearer ' + token)
  peer.socket.send(completed)
  expect(await second).toBe(true)
  expect(peers[0]?.received).toHaveLength(1)
  await vi.waitFor(() => expect(peers.slice(0, 2).every((p) => p.closed)).toBe(true))
  expect(peers[1]?.received).toEqual([])
})

it('routes overlapping requests independently and declines a third without replay', async () => {
  const { client, run, peers, received } = await fixture()
  const a = vi.fn(isCompleted)
  const b = vi.fn(isCompleted)
  const first = run(a)
  const one = await received(0)
  const second = run(b)
  const two = await received(1)
  expect(await run()).toBe(false)
  expect(await run(isCompleted, 'home', 'token-b')).toBe(false)
  client.warm('home', 'token-b')
  one.socket.send('first')
  two.socket.send('second')
  two.socket.send(completed)
  expect(await second).toBe(true)
  one.socket.send(completed)
  expect(await first).toBe(true)
  expect(a.mock.calls).toEqual([['first'], [completed]])
  expect(b.mock.calls).toEqual([['second'], [completed]])
  expect(peers.map((p) => p.received.length)).toEqual([1, 1])
})

it('rejects without resending when the socket drops after the request', async () => {
  const { run, peers, received, complete } = await fixture()
  const first = run()
  const peer = await received(0)
  peer.socket.terminate()
  await expect(first).rejects.toBeInstanceOf(ProviderError)
  await expect(first).rejects.toMatchObject(network)
  expect(peers.flatMap((p) => p.received)).toHaveLength(1)
  const second = run()
  await complete(1)
  expect(await second).toBe(true)
})

it('reconnects after the server closes an idle socket', async () => {
  const { run, received, complete } = await fixture()
  const first = run()
  const peer = await received(0)
  peer.socket.send(completed)
  await first
  peer.socket.close()
  await vi.waitFor(() => expect(peer.closed).toBe(true))
  const second = run()
  await complete(1)
  expect(await second).toBe(true)
})

it('keeps healthy sockets after a minute idle and retires both before the server limit', async () => {
  const { run, received, peers, client, complete } = await fixture()
  const first = run()
  await complete(0)
  await first
  await vi.waitFor(() => expect(peers).toHaveLength(2))
  const start = Date.now()
  const clock = vi.spyOn(Date, 'now').mockReturnValue(start + 65_000)
  const second = run()
  const peer = await received(0, 2)
  clock.mockReturnValue(start + 56 * 60_000)
  client.warm('work', 'token-a')
  await vi.waitFor(() => expect(peers[1]?.closed).toBe(true))
  peer.socket.send(completed)
  expect(await second).toBe(true)
  const third = run()
  await complete(2)
  expect(await third).toBe(true)
  await vi.waitFor(() => expect(peer.closed).toBe(true))
})

it('drops an unresponsive socket but keeps a spare that answered its ping', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
  const { run, received, peers, client, complete } = await fixture({ autoPong: false })
  const first = run()
  const one = await received(0)
  one.socket.send(completed)
  await first
  await vi.waitFor(() => expect(peers).toHaveLength(2))
  const two = peers[1]
  assert.ok(two)
  const pings = Promise.all([once(one.socket, 'ping'), once(two.socket, 'ping')])
  await vi.advanceTimersByTimeAsync(30_000)
  await pings
  two.socket.pong()
  // Wait for a round trip before advancing the simulated timeout.
  const acknowledged = once(two.socket, 'pong')
  two.socket.ping()
  await acknowledged
  const closed = once(one.socket, 'close')
  await vi.advanceTimersByTimeAsync(10_000)
  await closed
  const second = run()
  await complete(1)
  expect(await second).toBe(true)
  client.close()
  await vi.waitFor(() => expect(peers.every((p) => p.closed)).toBe(true))
  const count = peers.length
  await vi.advanceTimersByTimeAsync(120_000)
  expect(peers).toHaveLength(count)
})

it('propagates a semantic failure unchanged and discards the socket', async () => {
  const { run, received, complete } = await fixture()
  const refused = new ProviderError('refused')
  const onMessage = vi.fn(() => {
    throw refused
  })
  const first = run(onMessage)
  const peer = await received(0)
  peer.socket.send('refusal')
  peer.socket.send('late')
  await expect(first).rejects.toBe(refused)
  const second = run()
  await complete(1)
  expect(await second).toBe(true)
  expect(onMessage).toHaveBeenCalledTimes(1)
})

it('discards a socket that receives a frame between requests', async () => {
  const { run, received, complete } = await fixture()
  const first = run()
  const peer = await received(0)
  peer.socket.send(completed)
  peer.socket.send('late')
  await first
  await vi.waitFor(() => expect(peer.closed).toBe(true))
  const onMessage = vi.fn(isCompleted)
  const second = run(onMessage)
  await complete(1)
  expect(await second).toBe(true)
  expect(onMessage.mock.calls).toEqual([[completed]])
})

it('aborts at once, stops callbacks and keeps late frames from the next request', async () => {
  const { client, controller, peers, run, received, complete } = await fixture()
  const onMessage = vi.fn(() => {
    controller.abort()
    return false
  })
  const first = run(onMessage)
  const peer = await received(0)
  await vi.waitFor(() => expect(peers).toHaveLength(2))
  expect(peers[1]?.received).toEqual([])
  peer.socket.send('one')
  peer.socket.send('two')
  await expect(first).rejects.toMatchObject({ name: 'AbortError' })
  const next = vi.fn(isCompleted)
  const second = client.run('work', 'token-a', body, new AbortController().signal, next)
  peer.socket.send('three')
  await complete(1)
  expect(await second).toBe(true)
  expect(onMessage).toHaveBeenCalledTimes(1)
  expect(next.mock.calls).toEqual([[completed]])
  await vi.waitFor(() => expect(peer.closed).toBe(true))
})

it('keeps the socket when a late abort runs before the completion promise settles', async () => {
  const { client, controller, run, received } = await fixture()
  const first = run((data) => {
    queueMicrotask(() => controller.abort())
    return isCompleted(data)
  })
  const peer = await received(0)
  peer.socket.send(completed)
  await first
  expect(controller.signal.aborted).toBe(true)
  const second = client.run('work', 'token-a', body, new AbortController().signal, isCompleted)
  await received(0, 2)
  peer.socket.send(completed)
  expect(await second).toBe(true)
  expect(peer.received).toHaveLength(2)
})

it('does not connect when the signal is already aborted', async () => {
  const { controller, peers, run } = await fixture()
  controller.abort()
  await expect(run()).rejects.toBe(controller.signal.reason)
  expect(peers).toHaveLength(0)
})

it('hands an unfinished handshake to the next request without sending cancelled text', async () => {
  const { client, controller, peers, run, received } = await fixture()
  const first = run()
  controller.abort()
  const next = { ...body, input: [{ role: 'user', content: 'New selection' }] }
  const second = client.run('work', 'token-a', next, new AbortController().signal, isCompleted)
  await expect(first).rejects.toBe(controller.signal.reason)
  const peer = await received(0)
  expect(JSON.parse(peer.received[0] ?? '')).toEqual({ type: 'response.create', ...next })
  peer.socket.send(completed)
  expect(await second).toBe(true)
  expect(peers.flatMap((p) => p.received)).toHaveLength(1)
})

it('rejects the active request on close and can be closed repeatedly', async () => {
  const { client, run, received } = await fixture()
  const onMessage = vi.fn(isCompleted)
  const active = run(onMessage)
  const peer = await received(0)
  client.close()
  client.close()
  peer.socket.send(completed)
  await expect(active).rejects.toMatchObject(network)
  await vi.waitFor(() => expect(peer.closed).toBe(true))
  expect(onMessage).not.toHaveBeenCalled()
  const connecting = run()
  client.close()
  await expect(connecting).rejects.toMatchObject(network)
})

it('resolves false when the handshake is refused, redirected or never answered', async () => {
  const target = await fixture()
  const signal = new AbortController().signal
  for (const answer of [
    'HTTP/1.1 401 Unauthorized\r\n\r\n',
    `HTTP/1.1 302 Found\r\nLocation: ${target.url}\r\n\r\n`,
    '',
  ]) {
    const upgrades = vi.fn()
    const http = createServer().on('upgrade', (_request, socket) => {
      upgrades()
      if (answer) socket.end(answer)
    })
    const client = new ChatGPTSocket(await listen(http), 50)
    expect(await client.run('work', 'token-a', body, signal, isCompleted)).toBe(false)
    expect(upgrades).toHaveBeenCalledTimes(1)
  }
  expect(target.peers).toHaveLength(0)
})

it('retires the spare without interrupting a response after a proxy change', async () => {
  const { client, run, received, peers } = await fixture()
  const first = run()
  const peer = await received(0)
  await vi.waitFor(() => expect(peers).toHaveLength(2))
  client.retire()
  await vi.waitFor(() => expect(peers[1]?.closed).toBe(true))
  peer.socket.send(completed)
  expect(await first).toBe(true)
  await vi.waitFor(() => expect(peer.closed).toBe(true))
})
