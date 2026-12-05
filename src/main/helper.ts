import type { Readable, Writable } from 'node:stream'
import { z } from 'zod'
import { StringDecoder } from 'node:string_decoder'
const schemas = {
  permissions: z.object({ accessibility: z.boolean(), postEvent: z.boolean() }),
  frontmost: z.object({ bundleId: z.string() }),
  copySelection: z.discriminatedUnion('ok', [
    z.object({ ok: z.literal(true), text: z.string() }),
    z.object({ ok: z.literal(false), reason: z.string() }),
  ]),
  detectLanguage: z.object({ language: z.string().nullable(), confidence: z.number() }),
}
type Operation = keyof typeof schemas
const envelope = z.object({ id: z.number(), result: z.unknown() })
export class HelperClient {
  private nextId = 0
  private buffer = ''
  private decoder = new StringDecoder('utf8')
  private pending = new Map<
    number,
    {
      resolve: (value: unknown) => void
      reject: (error: Error) => void
      timer: ReturnType<typeof setTimeout>
    }
  >()
  constructor(
    private child: {
      stdin: Writable
      stdout: Readable
      on(event: 'exit' | 'error', listener: () => void): unknown
      kill(): unknown
    },
  ) {
    child.stdout.on('data', (chunk: Buffer) => {
      this.buffer += this.decoder.write(chunk)
      const lines = this.buffer.split('\n')
      this.buffer = lines.pop() ?? ''
      for (const line of lines) {
        const parsed = envelope.safeParse(this.parseJSON(line))
        if (!parsed.success) continue
        const pending = this.pending.get(parsed.data.id)
        if (!pending) continue
        clearTimeout(pending.timer)
        this.pending.delete(parsed.data.id)
        pending.resolve(parsed.data.result)
      }
    })
    child.on('exit', () => this.failAll())
    child.on('error', () => this.failAll())
    // Without a listener, a write to a helper that just exited raises an unhandled EPIPE and takes the app down.
    child.stdin.on('error', () => this.failAll())
  }
  private parseJSON(line: string): unknown {
    try {
      return JSON.parse(line)
    } catch {
      return null
    }
  }
  private failAll() {
    for (const item of this.pending.values()) {
      clearTimeout(item.timer)
      item.reject(new Error('helper-unavailable'))
    }
    this.pending.clear()
  }
  request<K extends Operation>(
    op: K,
    text?: string,
    timeout?: number,
  ): Promise<z.infer<(typeof schemas)[K]>>
  async request(op: Operation, text?: string, timeout = 1800) {
    const id = ++this.nextId
    const result = await new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error('helper-timeout'))
      }, timeout)
      this.pending.set(id, { resolve, reject, timer })
      this.child.stdin.write(JSON.stringify({ id, op, text }) + '\n', (error) => {
        if (error) {
          clearTimeout(timer)
          this.pending.delete(id)
          reject(new Error('helper-unavailable'))
        }
      })
    })
    return schemas[op].parse(result)
  }
  stop() {
    this.failAll()
    this.child.kill()
  }
}
