import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { expect, it, vi } from 'vitest'
import { HelperClient } from '../src/main/helper'
function fakeChild() {
  return Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    kill: () => true,
  })
}
it('correlates out-of-order split responses and ignores malformed lines', async () => {
  const child = fakeChild(),
    client = new HelperClient(child)
  const a = client.request('frontmost'),
    b = client.request('permissions')
  child.stdout.write('bad\n{"id":2,"result":{"accessibility":true,"postEvent":false}}\n{"id":1,')
  const data = Buffer.from('"result":{"bundleId":"日本語"}}\n')
  for (const byte of data) child.stdout.write(Buffer.from([byte]))
  expect(await a).toEqual({ bundleId: '日本語' })
  expect(await b).toEqual({ accessibility: true, postEvent: false })
  client.stop()
})
it('rejects a timeout, an invalid result and requests during or after child exit', async () => {
  vi.useFakeTimers()
  const child = fakeChild(),
    client = new HelperClient(child)
  const a = expect(client.request('frontmost', undefined, 10)).rejects.toThrow('helper-timeout')
  await vi.advanceTimersByTimeAsync(11)
  await a
  const b = expect(client.request('frontmost')).rejects.toThrow('bundleId')
  child.stdout.write('{"id":2,"result":{"bundleId":5}}\n')
  await b
  const c = expect(client.request('permissions')).rejects.toThrow('helper-unavailable')
  child.emit('exit')
  await c
  await expect(client.request('frontmost')).rejects.toThrow('helper-unavailable')
  client.stop()
  vi.useRealTimers()
})
