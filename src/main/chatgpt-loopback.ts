import { createServer } from 'node:http'
import { ChatGPTAuthError, registrationClientId } from './chatgpt-oauth'

const callbackPath = '/auth/callback'
const page = `<!doctype html>
<html lang="ja">
<meta charset="utf-8">
<title>Yakusu</title>
<p>Yakusuに戻ってください。このタブは閉じてかまいません。</p>
</html>
`
const headers = {
  'Cache-Control': 'no-store',
  'Content-Security-Policy': "default-src 'none'",
  'Referrer-Policy': 'no-referrer',
  Connection: 'close',
}

function readCallback(callback: URLSearchParams, requestedClientId: string | undefined) {
  const [error, code, clientId] = ['error', 'code', 'client_id'].map((name) => {
    const values = callback.getAll(name)
    if (values.length > 1) throw new ChatGPTAuthError('auth')
    return values[0]
  })
  if (error === 'access_denied') throw new ChatGPTAuthError('consent')
  if (error !== undefined || !code) throw new ChatGPTAuthError('auth')
  const issued = clientId ?? requestedClientId
  if (
    !issued ||
    issued === registrationClientId ||
    (requestedClientId && issued !== requestedClientId)
  )
    throw new ChatGPTAuthError('auth')
  return { code, clientId: issued }
}

export async function listenForCallback(state: string, requestedClientId: string | undefined) {
  let host = ''
  let deliver: (parameters: URLSearchParams) => void = () => {}
  const callback = new Promise<URLSearchParams>((resolve) => {
    deliver = resolve
  })
  const server = createServer((request, response) => {
    const query = request.url?.startsWith(`${callbackPath}?`)
      ? new URLSearchParams(request.url.slice(callbackPath.length))
      : undefined
    const states = query?.getAll('state')
    if (
      !server.listening ||
      !query ||
      request.method !== 'GET' ||
      request.headers.host !== host ||
      states?.length !== 1 ||
      states[0] !== state
    ) {
      response.writeHead(400, headers).end()
      return
    }
    server.close()
    response.once('close', () => deliver(query))
    response.writeHead(200, { ...headers, 'Content-Type': 'text/html; charset=utf-8' }).end(page)
  })
  await new Promise<void>((resolve, reject) => {
    server.on('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('loopback-address')
  host = `127.0.0.1:${address.port}`
  return {
    redirectURI: `http://${host}${callbackPath}`,
    callback: callback.then((query) => readCallback(query, requestedClientId)),
    close: () => {
      server.close()
      server.closeAllConnections()
    },
  }
}
