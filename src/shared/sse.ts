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
