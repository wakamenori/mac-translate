import WebSocket from 'ws'
import { ProviderError } from './provider'

export const socketEndpoint = 'wss://api.openai.com/v1/responses'
// Cancelling a response costs its socket, so a spare keeps the next request off the handshake.
const maxConnections = 2
// The server cuts a socket at 60 minutes, even in the middle of a response.
const maxConnectionAge = 55 * 60_000
const pingInterval = 30_000
const pongTimeout = 10_000

type SocketRequest = {
  payload: string
  sent: boolean
  onMessage: (data: string) => boolean
  resolve: (sent: boolean) => void
  reject: (error: unknown) => void
}

type Connection = {
  accountId: string
  token: string
  socket: WebSocket
  createdAt: number
  retiring?: boolean
  request?: SocketRequest
  heartbeat?: NodeJS.Timeout
  pongDeadline?: NodeJS.Timeout
}

export class ChatGPTSocket {
  private readonly connections = new Set<Connection>()

  constructor(
    private readonly url = socketEndpoint,
    private readonly handshakeTimeout = 5000,
  ) {}

  warm(accountId: string, token: string) {
    this.acquire(accountId, token)
  }

  // Stop direct traffic on a route change, but let already sent responses finish.
  retire() {
    for (const connection of this.connections) {
      if (connection.request?.sent) connection.retiring = true
      else this.discard(connection)
    }
  }

  close() {
    for (const connection of this.connections)
      this.discard(connection, new ProviderError('network'))
  }

  /** Resolves false only when nothing was sent, so the caller can safely use HTTP instead. */
  async run(
    accountId: string,
    token: string,
    body: object,
    signal: AbortSignal,
    onMessage: SocketRequest['onMessage'],
  ): Promise<boolean> {
    signal.throwIfAborted()
    const connection = this.acquire(accountId, token)
    if (!connection) return false
    const payload = JSON.stringify({ type: 'response.create', ...body })
    let request: SocketRequest
    const abort = () => {
      if (connection.request !== request) return
      if (request.sent) return this.discard(connection, signal.reason)
      // An unfinished handshake can serve the next request.
      delete connection.request
      request.reject(signal.reason)
    }

    return new Promise<boolean>((resolve, reject) => {
      request = { payload, sent: false, onMessage, resolve, reject }
      connection.request = request
      signal.addEventListener('abort', abort, { once: true })
      if (connection.socket.readyState === WebSocket.OPEN) this.send(connection)
    }).finally(() => signal.removeEventListener('abort', abort))
  }

  private acquire(accountId: string, token: string) {
    let open: Connection | undefined
    let connecting: Connection | undefined
    for (const connection of this.connections) {
      if (connection.request) continue
      const { readyState } = connection.socket
      const reusable =
        connection.accountId === accountId &&
        connection.token === token &&
        Date.now() - connection.createdAt < maxConnectionAge
      if (reusable && readyState === WebSocket.OPEN) open ??= connection
      else if (reusable && readyState === WebSocket.CONNECTING) connecting ??= connection
      else this.discard(connection)
    }
    if (open) return open
    if (connecting) return connecting
    if (this.connections.size >= maxConnections) return
    return this.connect(accountId, token)
  }

  private connect(accountId: string, token: string) {
    const socket = new WebSocket(this.url, {
      headers: { Authorization: 'Bearer ' + token },
      followRedirects: false,
      handshakeTimeout: this.handshakeTimeout,
      perMessageDeflate: false,
    })
    const connection: Connection = { accountId, token, socket, createdAt: Date.now() }
    this.connections.add(connection)
    socket.on('open', () => {
      connection.heartbeat = setInterval(() => this.ping(connection), pingInterval)
      this.send(connection)
    })
    socket.on('pong', () => clearTimeout(connection.pongDeadline))
    socket.on('message', (data: Buffer) => this.receive(connection, data.toString()))
    socket.on('error', () => this.discard(connection))
    socket.on('close', () => this.discard(connection))
    return connection
  }

  private ping(connection: Connection) {
    connection.pongDeadline = setTimeout(() => this.discard(connection), pongTimeout)
    connection.socket.ping()
  }

  private send({ accountId, token, socket, request }: Connection) {
    if (!request) return
    request.sent = true
    socket.send(request.payload)
    if (this.connections.size < maxConnections) this.connect(accountId, token)
  }

  private receive(connection: Connection, data: string) {
    // A response in progress proves the socket is alive even when its pong is late.
    clearTimeout(connection.pongDeadline)
    const { request } = connection
    // A frame that belongs to no request could otherwise reach the next one.
    if (!request) return this.discard(connection)
    try {
      if (!request.onMessage(data) || connection.request !== request) return
    } catch (error) {
      return this.discard(connection, error)
    }
    delete connection.request
    request.resolve(true)
    if (connection.retiring) this.discard(connection)
  }

  private discard(connection: Connection, error?: unknown) {
    if (!this.connections.delete(connection)) return
    const { request, socket } = connection
    delete connection.request
    clearInterval(connection.heartbeat)
    clearTimeout(connection.pongDeadline)
    socket.terminate()
    if (!request) return
    if (!request.sent && error === undefined) return request.resolve(false)
    request.reject(error ?? new ProviderError('network'))
  }
}
