export type SSEState = { buffer: string; data: string[] }
export function parseSSE(state: SSEState, chunk: string): { state: SSEState; messages: string[] } {
  const lines = (state.buffer + chunk).split('\n')
  const buffer = lines.pop() ?? ''
  let data = [...state.data]
  const messages: string[] = []
  for (const raw of lines) {
    const line = raw.replace(/\r$/, '')
    if (!line) {
      if (data.length) messages.push(data.join('\n'))
      data = []
    } else if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''))
  }
  return { state: { buffer, data }, messages }
}

export async function* readSSE(body: ReadableStream<Uint8Array>) {
  let state: SSEState = { buffer: '', data: [] }
  const decoder = new TextDecoder()
  const reader = body.getReader()
  try {
    while (true) {
      const chunk = await reader.read()
      const parsed = parseSSE(
        state,
        chunk.done ? decoder.decode() : decoder.decode(chunk.value, { stream: true }),
      )
      state = parsed.state
      yield* parsed.messages
      if (chunk.done) return
    }
  } finally {
    await reader.cancel().catch(() => {})
    reader.releaseLock()
  }
}
