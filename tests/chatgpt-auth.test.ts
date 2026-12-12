import { exportJWK, generateKeyPair, SignJWT, type JWTPayload } from 'jose'
import { createHash } from 'node:crypto'
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { request as httpRequest } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { inspect } from 'node:util'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { ChatGPTAuth } from '../src/main/chatgpt-auth'

const safeStorage = vi.hoisted(() => ({
  isAsyncEncryptionAvailable: vi.fn(async () => true),
  encryptStringAsync: vi.fn(async (text: string) => Buffer.from(text).reverse()),
  decryptStringAsync: vi.fn(async (sealed: Buffer) => ({
    result: Buffer.from(sealed).reverse().toString(),
    shouldReEncrypt: false,
  })),
}))
vi.mock('electron', () => ({ safeStorage }))
vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>()
  return { ...fs, renameSync: vi.fn(fs.renameSync) }
})

const signingKey = await generateKeyPair('RS256')
const foreignKey = await generateKeyPair('RS256')
const jwks = { keys: [{ ...(await exportJWK(signingKey.publicKey)), kid: 'k1', alg: 'RS256' }] }

const issuer = 'https://auth.openai.com'
const tokenURL = `${issuer}/api/accounts/oauth/token`
const revokeURL = `${issuer}/oauth/revoke`
const allScopes = 'openid profile email offline_access resource.invoke chatgpt.tokens.use.direct'
const identityScopes = 'openid profile email'
const live = () => new AbortController().signal
const matching = (pattern: RegExp): unknown => expect.stringMatching(pattern)

type Sent = { url: string; init: RequestInit; form: Record<string, string> }
type Reply = (sent: Sent) => Response | Promise<Response>

class FakeOpenAI {
  sent: Sent[] = []
  opened: URLSearchParams[] = []
  openedURLs: string[] = []
  callbacks: { url: string; status: number }[] = []
  clientId = 'oaiapp_1'
  subject = 'user-1'
  email: string | undefined = 'a@example.com'
  scope = allScopes
  claims: JWTPayload = {}
  key = signingKey.privateKey
  kid = 'k1'
  callback = (parameters: URLSearchParams) => parameters
  overrides = new Map<string, Reply>()
  private issued = 0
  private grants = new Map<string, { authorization: URLSearchParams; clientId: string }>()

  forms(url: string) {
    return this.sent.filter((sent) => sent.url === url).map((sent) => sent.form)
  }

  open = async (url: string) => {
    const authorization = new URL(url).searchParams
    this.openedURLs.push(url)
    this.opened.push(authorization)
    const requested = authorization.get('client_id') ?? ''
    const registering = requested === 'dynamic_agent_client'
    const code = `code-${this.opened.length}`
    this.grants.set(code, { authorization, clientId: registering ? this.clientId : requested })
    const query = this.callback(
      new URLSearchParams({
        code,
        state: authorization.get('state') ?? '',
        ...(registering && { client_id: this.clientId }),
      }),
    )
    const target = `${authorization.get('redirect_uri')}?${query.toString()}`
    this.callbacks.push({ url: target, status: (await fetch(target)).status })
  }

  request = async (url: string, init: RequestInit): Promise<Response> => {
    const form = Object.fromEntries(
      new URLSearchParams(typeof init.body === 'string' ? init.body : ''),
    )
    const sent = { url, init, form }
    this.sent.push(sent)
    const override = this.overrides.get(url)
    if (override) return override(sent)
    if (url === `${issuer}/.well-known/openid-configuration`)
      return Response.json({ issuer, jwks_uri: `${issuer}/jwks`, revocation_endpoint: revokeURL })
    if (url === `${issuer}/jwks`) return Response.json(jwks)
    if (url === revokeURL) return new Response()
    if (url === tokenURL) return this.token(form)
    throw new Error('unexpected-url')
  }

  async token(form: Record<string, string>) {
    const serial = ++this.issued
    const tokens = {
      access_token: `access-${serial}`,
      refresh_token: `refresh-${serial}`,
      token_type: 'Bearer',
      expires_in: 3600,
      scope: this.scope,
    }
    if (form.grant_type === 'refresh_token') return Response.json(tokens)
    const grant = this.grants.get(form.code ?? '')
    this.grants.delete(form.code ?? '')
    const challenge = createHash('sha256')
      .update(form.code_verifier ?? '')
      .digest('base64url')
    if (
      !grant ||
      grant.clientId !== form.client_id ||
      grant.authorization.get('redirect_uri') !== form.redirect_uri ||
      grant.authorization.get('code_challenge') !== challenge
    )
      return Response.json({ error: 'invalid_grant' }, { status: 400 })
    const now = Math.floor(Date.now() / 1000)
    const idToken = await new SignJWT({
      iss: issuer,
      aud: grant.clientId,
      sub: this.subject,
      email: this.email,
      nonce: grant.authorization.get('nonce'),
      iat: now,
      exp: now + 3600,
      ...this.claims,
    })
      .setProtectedHeader({ alg: 'RS256', kid: this.kid })
      .sign(this.key)
    return Response.json({ ...tokens, id_token: idToken })
  }
}

let profile: string
let file: string
let openAI: FakeOpenAI
const changed = vi.fn()

beforeEach(() => {
  profile = mkdtempSync(join(tmpdir(), 'yakusu-chatgpt-test-'))
  file = join(profile, 'chatgpt-accounts.json')
  openAI = new FakeOpenAI()
})
afterEach(() => {
  vi.useRealTimers()
  vi.resetAllMocks()
  rmSync(profile, { recursive: true, force: true })
})

async function start(openExternal = openAI.open) {
  const auth = new ChatGPTAuth(profile, openAI.request, openExternal, changed)
  await auth.load()
  return auth
}

function deferred<T>() {
  let resolve: (value: T) => void = () => {}
  const promise = new Promise<T>((complete) => {
    resolve = complete
  })
  return { promise, resolve }
}

function idleBrowser() {
  const opened = deferred<string>()
  const openExternal = async (url: string) => opened.resolve(url)
  return { opened: opened.promise, openExternal }
}

function pauseNextUnlock(shouldReEncrypt = false) {
  const started = deferred<void>()
  const gate = deferred<void>()
  safeStorage.decryptStringAsync.mockImplementationOnce(async (sealed) => {
    started.resolve()
    await gate.promise
    return { result: Buffer.from(sealed).reverse().toString(), shouldReEncrypt }
  })
  return { started: started.promise, resume: gate.resolve }
}

function redirectURI(url: string) {
  return new URL(url).searchParams.get('redirect_uri') ?? ''
}

function expireAccessTokens() {
  vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 2 * 3_600_000 })
}

const savedHostId = () => {
  const saved: unknown = JSON.parse(readFileSync(file, 'utf8'))
  return saved && typeof saved === 'object' && 'hostId' in saved ? saved.hostId : undefined
}

it('registers an account, then uses it after a restart without signing in again', async () => {
  let hostIdAtOpen: unknown
  const auth = await start(async (url) => {
    hostIdAtOpen = savedHostId()
    await openAI.open(url)
  })
  const account = await auth.signIn()

  expect(account).toEqual({ id: account.id, label: 'a@example.com', status: 'ready' })
  expect(auth.accounts()).toEqual([account])
  expect(changed).toHaveBeenCalledTimes(1)
  expect(changed).toHaveBeenLastCalledWith([account])
  expect(openAI.callbacks).toEqual([{ url: matching(/./), status: 200 }])

  const authorization = Object.fromEntries(openAI.opened[0] ?? [])
  expect(openAI.openedURLs[0]).toMatch(/^https:\/\/auth\.openai\.com\/api\/accounts\/authorize\?/)
  expect(authorization).toEqual({
    client_id: 'dynamic_agent_client',
    agent_name_hint: 'Yakusu',
    ext_agent_host_id: hostIdAtOpen,
    response_type: 'code',
    redirect_uri: matching(/^http:\/\/127\.0\.0\.1:\d+\/auth\/callback$/),
    scope: allScopes,
    resource: 'https://api.openai.com/v1',
    state: matching(/^[\w-]{43}$/),
    nonce: matching(/^[\w-]{43}$/),
    code_challenge_method: 'S256',
    code_challenge: matching(/^[\w-]{43}$/),
  })
  expect(hostIdAtOpen).toMatch(/^urn:uuid:/)
  expect(openAI.forms(tokenURL)).toEqual([
    {
      grant_type: 'authorization_code',
      client_id: 'oaiapp_1',
      code: 'code-1',
      code_verifier: matching(/./),
      redirect_uri: authorization.redirect_uri,
      resource: 'https://api.openai.com/v1',
    },
  ])
  for (const { init } of openAI.sent)
    expect(init).toMatchObject({ redirect: 'error', credentials: 'omit' })

  const requests = openAI.sent.length
  const reopened = await start()
  expect(reopened.accounts()).toEqual([account])
  expect(await reopened.accessToken(account.id, live())).toBe('access-1')
  expect(openAI.sent).toHaveLength(requests)
})

it('stores identity and tokens only as ciphertext in an owner-only file', async () => {
  const auth = new ChatGPTAuth(profile, openAI.request, openAI.open, () => {})
  await auth.load()
  const account = await auth.signIn()
  const contents = readFileSync(file, 'utf8')
  const diagnostics = inspect(auth, { depth: null, showHidden: true }) + JSON.stringify(auth)
  for (const secret of ['access-1', 'refresh-1', 'a@example.com', 'user-1', 'oaiapp_1']) {
    expect(contents).not.toContain(secret)
    expect(diagnostics.includes(secret), secret).toBe(false)
  }
  const saved: unknown = JSON.parse(contents)
  expect(saved).toEqual({
    version: 1,
    hostId: matching(/./),
    accounts: [{ id: account.id, sealed: matching(/./) }],
  })
  expect(statSync(file).mode & 0o777).toBe(0o600)
  expect(readdirSync(profile)).toEqual(['chatgpt-accounts.json'])
})

it('keeps registrations apart when they share an email address', async () => {
  const auth = await start()
  const first = await auth.signIn()
  openAI.clientId = 'oaiapp_2'
  const second = await auth.signIn()

  expect(auth.accounts()).toEqual([
    { id: first.id, label: 'a@example.com', status: 'ready' },
    { id: second.id, label: 'a@example.com (2)', status: 'ready' },
  ])
  expect(await auth.accessToken(first.id, live())).toBe('access-1')
  expect(await auth.accessToken(second.id, live())).toBe('access-2')
  const [one, two] = openAI.opened
  expect(two?.get('ext_agent_host_id')).toBe(one?.get('ext_agent_host_id'))
  for (const name of ['state', 'nonce', 'code_challenge'])
    expect(two?.get(name)).not.toBe(one?.get(name))

  await auth.signOut(first.id)
  expect(await auth.accessToken(second.id, live())).toBe('access-2')
  safeStorage.decryptStringAsync.mockRejectedValueOnce(new Error('locked'))
  expect((await start()).accounts()[1]?.label).toBe('a@example.com (2)')
})

it('does not overwrite a saved account when adding another registration', async () => {
  const auth = await start()
  const first = await auth.signIn()
  await expect(auth.signIn()).rejects.toMatchObject({ code: 'auth' })
  expect(auth.accounts()).toHaveLength(1)
  expect(await auth.accessToken(first.id, live())).toBe('access-1')
})

it('reauthorizes with the issued client ID and hints for the same account', async () => {
  const auth = await start()
  const account = await auth.signIn()
  expect(await auth.signIn(account.id)).toEqual(account)

  const again = openAI.opened[1]
  expect(again?.get('client_id')).toBe('oaiapp_1')
  expect(again?.get('login_hint')).toBe('a@example.com')
  expect(again?.get('id_token_hint')).toMatch(/^ey/)
  expect(again?.get('scope')).toBe(allScopes)
  expect(again?.has('agent_name_hint')).toBe(false)
  expect(again?.has('prompt')).toBe(false)
  expect(await auth.accessToken(account.id, live())).toBe('access-2')
})

it.each([
  [
    'client ID',
    0,
    () => {
      openAI.callback = (parameters) => {
        parameters.set('client_id', 'oaiapp_other')
        return parameters
      }
    },
  ],
  [
    'identity',
    1,
    () => {
      openAI.subject = 'user-2'
    },
  ],
])(
  'keeps the old credentials when reauthorization returns another %s',
  async (_, exchanges, change) => {
    const auth = await start()
    const account = await auth.signIn()
    const before = openAI.forms(tokenURL).length
    change()
    await expect(auth.signIn(account.id)).rejects.toMatchObject({ code: 'auth' })
    expect(openAI.forms(tokenURL)).toHaveLength(before + exchanges)
    expect(auth.accounts()).toEqual([account])
    expect(await auth.accessToken(account.id, live())).toBe('access-1')
  },
)

it('stops on denial without exchanging a code', async () => {
  openAI.callback = (parameters) =>
    new URLSearchParams({ error: 'access_denied', state: parameters.get('state') ?? '' })
  const auth = await start()
  await expect(auth.signIn()).rejects.toMatchObject({ code: 'consent' })
  expect(openAI.forms(tokenURL)).toEqual([])
  expect(auth.accounts()).toEqual([])
  await expect(fetch(redirectURI(openAI.openedURLs[0] ?? ''))).rejects.toThrow()
})

it.each<[string, (parameters: URLSearchParams) => void]>([
  ['another OAuth error', (parameters) => parameters.set('error', 'server_error')],
  ['no issued client ID', (parameters) => parameters.delete('client_id')],
  [
    'the registration entrypoint as client ID',
    (parameters) => parameters.set('client_id', 'dynamic_agent_client'),
  ],
  ['no code', (parameters) => parameters.delete('code')],
  ['two codes', (parameters) => parameters.append('code', 'other')],
])('rejects a callback with %s before any exchange', async (_, change) => {
  openAI.callback = (parameters) => {
    change(parameters)
    return parameters
  }
  const auth = await start()
  await expect(auth.signIn()).rejects.toMatchObject({ code: 'auth' })
  expect(openAI.forms(tokenURL)).toEqual([])
})

it('ignores forged callbacks and accepts the real one once', async () => {
  const statuses: (number | undefined)[] = []
  const auth = await start(async (url) => {
    const callback = redirectURI(url)
    const state = new URL(url).searchParams.get('state') ?? ''
    const send = (target: string, options: { method?: string; host?: string } = {}) =>
      new Promise<number | undefined>((resolve, reject) => {
        httpRequest(
          target,
          {
            method: options.method ?? 'GET',
            ...(options.host && { headers: { host: options.host } }),
          },
          (response) => {
            response.resume()
            resolve(response.statusCode)
          },
        )
          .once('error', reject)
          .end()
      })
    const forged = `code=forged&client_id=oaiapp_evil`
    statuses.push(
      await send(`${callback}?${forged}&state=wrong`),
      await send(`${callback}?${forged}`),
      await send(`${callback}?${forged}&state=${state}&state=${state}`),
      await send(`${callback}/more?${forged}&state=${state}`),
      await send(`${callback}?${forged}&state=${state}`, { method: 'POST' }),
      await send(`${callback}?${forged}&state=${state}`, { host: 'evil.example' }),
    )
    await openAI.open(url)
  })
  expect((await auth.signIn()).status).toBe('ready')
  expect(statuses).toEqual([400, 400, 400, 400, 400, 400])
  expect(openAI.forms(tokenURL).map(({ code }) => code)).toEqual(['code-1'])
  await expect(fetch(openAI.callbacks[0]?.url ?? '')).rejects.toThrow()
})

it('cancels a waiting sign-in and closes its callback listener', async () => {
  const browser = idleBrowser()
  const auth = await start(browser.openExternal)
  const result = expect(auth.signIn()).rejects.toMatchObject({ code: 'cancelled' })
  const url = await browser.opened
  auth.cancel()
  await result
  await expect(fetch(redirectURI(url))).rejects.toThrow()
  expect(auth.accounts()).toEqual([])
})

it('gives up on a sign-in that nobody finishes', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const browser = idleBrowser()
  const auth = await start(browser.openExternal)
  const result = expect(auth.signIn()).rejects.toMatchObject({ code: 'cancelled' })
  const url = await browser.opened
  vi.advanceTimersByTime(5 * 60_000)
  await result
  await expect(fetch(redirectURI(url))).rejects.toThrow()
})

it('drops the result of a sign-in that a newer one replaced', async () => {
  const exchanging = deferred<void>()
  const response = deferred<void>()
  openAI.overrides.set(tokenURL, async ({ form }) => {
    openAI.overrides.clear()
    const tokens = await openAI.token(form)
    exchanging.resolve()
    await response.promise
    return tokens
  })
  const auth = await start()
  const first = expect(auth.signIn()).rejects.toMatchObject({ code: 'cancelled' })
  await exchanging.promise
  openAI.clientId = 'oaiapp_2'
  openAI.subject = 'user-2'
  openAI.email = 'b@example.com'
  const second = auth.signIn()
  response.resolve()
  await first
  const account = await second
  expect(openAI.opened[1]?.get('client_id')).toBe('dynamic_agent_client')
  expect(openAI.forms(tokenURL)[1]?.client_id).toBe('oaiapp_2')
  expect(account.label).toBe('b@example.com')
  expect(auth.accounts()).toEqual([account])
})

it('does not save when cancelled while the credentials are being encrypted', async () => {
  const sealing = deferred<void>()
  const sealed = deferred<Buffer<ArrayBuffer>>()
  safeStorage.encryptStringAsync.mockImplementationOnce(() => {
    sealing.resolve()
    return sealed.promise
  })
  const auth = await start()
  const result = expect(auth.signIn()).rejects.toMatchObject({ code: 'cancelled' })
  await sealing.promise
  auth.cancel()
  sealed.resolve(Buffer.from('late'))
  await result
  await new Promise((resolve) => setImmediate(resolve))
  expect(auth.accounts()).toEqual([])
  expect((await start()).accounts()).toEqual([])
})

it('reports a browser that cannot open without exposing the authorization URL', async () => {
  const auth = await start(async (url) => {
    throw new Error(url)
  })
  const error: unknown = await auth.signIn().catch((reason: unknown) => reason)
  expect(error).toMatchObject({ code: 'auth', message: 'auth' })
  expect(error).not.toHaveProperty('cause')
})

it.each<[string, () => void]>([
  ['issuer', () => (openAI.claims = { iss: 'https://evil.example' })],
  ['audience', () => (openAI.claims = { aud: 'oaiapp_other' })],
  ['multiple audiences without azp', () => (openAI.claims = { aud: ['oaiapp_1', 'other'] })],
  ['authorized party', () => (openAI.claims = { azp: 'oaiapp_other' })],
  ['expiry', () => (openAI.claims = { exp: Math.floor(Date.now() / 1000) - 1 })],
  ['not-before time', () => (openAI.claims = { nbf: Math.floor(Date.now() / 1000) + 60 })],
  ['nonce', () => (openAI.claims = { nonce: 'replayed' })],
  ['subject', () => (openAI.claims = { sub: '' })],
  ['signature', () => (openAI.key = foreignKey.privateKey)],
])('rejects an ID token with the wrong %s', async (_, change) => {
  change()
  const auth = await start()
  await expect(auth.signIn()).rejects.toMatchObject({ code: 'auth' })
  expect(auth.accounts()).toEqual([])
  expect((await start()).accounts()).toEqual([])
})

it('accepts a signed ID token when the local clock is five seconds behind', async () => {
  const auth = await start()
  const issued = Math.floor(Date.now() / 1000) + 5
  openAI.claims = { iat: issued, nbf: issued }
  const account = await auth.signIn()
  expect(await auth.accessToken(account.id, live())).toBe('access-1')
})

it('reports unreachable signing keys as a network error', async () => {
  openAI.overrides.set(`${issuer}/jwks`, () => new Response(null, { status: 503 }))
  const auth = await start()
  await expect(auth.signIn()).rejects.toMatchObject({ code: 'network' })
  expect(openAI.opened).toEqual([])
  openAI.overrides.clear()
  expect((await auth.signIn()).status).toBe('ready')
})

it('picks up a rotated signing key on the next sign-in', async () => {
  const auth = await start()
  const account = await auth.signIn()
  const rotated = { ...(await exportJWK(foreignKey.publicKey)), kid: 'k2', alg: 'RS256' }
  openAI.key = foreignKey.privateKey
  openAI.kid = 'k2'
  openAI.overrides.set(`${issuer}/jwks`, () => Response.json({ keys: [rotated] }))
  expect(await auth.signIn(account.id)).toEqual(account)
  expect(await auth.accessToken(account.id, live())).toBe('access-2')
})

it.each([
  'https://evil.example/revoke',
  'https://auth.openai.com:444/revoke',
  'https://example@auth.openai.com/revoke',
  'blob:https://auth.openai.com/revoke',
  'not a URL',
])('refuses untrusted revocation endpoint %s', async (endpoint) => {
  const auth = await start()
  openAI.overrides.set(`${issuer}/.well-known/openid-configuration`, () =>
    Response.json({
      issuer,
      jwks_uri: `${issuer}/jwks`,
      revocation_endpoint: endpoint,
    }),
  )
  await expect(auth.signIn()).rejects.toMatchObject({ code: 'network' })
  expect(openAI.sent.filter(({ url }) => !url.startsWith(`${issuer}/`))).toEqual([])
})

it('starts a new registration after a failed identity check', async () => {
  const auth = await start()
  openAI.claims = { nonce: 'other' }
  await expect(auth.signIn()).rejects.toMatchObject({ code: 'auth' })
  openAI.claims = {}
  openAI.clientId = 'oaiapp_2'
  await auth.signIn()
  expect(openAI.opened[1]?.get('client_id')).toBe('dynamic_agent_client')
  expect(openAI.forms(tokenURL)[1]?.client_id).toBe('oaiapp_2')
})

it('reuses a client ID only within the attempt that received invalid_grant', async () => {
  openAI.overrides.set(tokenURL, () => {
    openAI.overrides.clear()
    return Response.json({ error: 'invalid_grant' }, { status: 400 })
  })
  const auth = await start()
  expect((await auth.signIn()).status).toBe('ready')
  expect(openAI.opened.map((opened) => opened.get('client_id'))).toEqual([
    'dynamic_agent_client',
    'oaiapp_1',
  ])
  expect(openAI.opened[1]?.has('agent_name_hint')).toBe(false)
  for (const name of ['state', 'nonce', 'code_challenge'])
    expect(openAI.opened[1]?.get(name)).not.toBe(openAI.opened[0]?.get(name))

  openAI.clientId = 'oaiapp_2'
  await auth.signIn()
  expect(openAI.opened[2]?.get('client_id')).toBe('dynamic_agent_client')
})

it('stops after one fresh authorization when both codes fail', async () => {
  const auth = await start()
  openAI.overrides.set(tokenURL, () => Response.json({ error: 'invalid_grant' }, { status: 400 }))
  await expect(auth.signIn()).rejects.toMatchObject({ code: 'auth' })
  expect(openAI.opened).toHaveLength(2)
  openAI.overrides.clear()
  await auth.signIn()
  expect(openAI.opened[2]?.get('client_id')).toBe('dynamic_agent_client')
})

it.each([
  identityScopes,
  identityScopes + ' chatgpt.tokens.use.direct',
  identityScopes + ' resource.invoke',
])('asks for consent if the granted scopes are only %s', async (scope) => {
  openAI.scope = scope
  const auth = await start()
  const account = await auth.signIn()
  expect(account.status).toBe('consent')
  const requests = openAI.sent.length
  await expect(auth.accessToken(account.id, live())).rejects.toMatchObject({ code: 'consent' })
  expect(openAI.sent).toHaveLength(requests)
  expect((await start()).accounts()).toEqual([account])

  openAI.scope = allScopes
  expect(await auth.signIn(account.id)).toEqual({ ...account, status: 'ready' })
  expect(openAI.opened[1]?.get('prompt')).toBe('consent')
  expect(openAI.opened[1]?.get('scope')).toBe(allScopes)
  expect(await auth.accessToken(account.id, live())).toBe('access-2')
})

it('stops inference if refresh drops the plan grant', async () => {
  const auth = await start()
  const account = await auth.signIn()
  expireAccessTokens()
  openAI.scope = identityScopes
  await expect(auth.accessToken(account.id, live())).rejects.toMatchObject({ code: 'consent' })
  expect((await start()).accounts()).toEqual([{ ...account, status: 'consent' }])
})

async function issueRefreshID(
  subject: string,
  key = signingKey.privateKey,
  claims: JWTPayload = {},
) {
  const renewed = await new SignJWT(claims)
    .setProtectedHeader({ alg: 'RS256', kid: 'k1' })
    .setIssuer(issuer)
    .setAudience(openAI.clientId)
    .setSubject(subject)
    .setIssuedAt(claims.iat)
    .setExpirationTime('1h')
    .sign(key)
  openAI.overrides.set(tokenURL, () =>
    Response.json({
      token_type: 'Bearer',
      access_token: 'new',
      refresh_token: 'rotated',
      expires_in: 3600,
      id_token: renewed,
    }),
  )
  return renewed
}

it('uses the renewed ID token only after verifying its identity', async () => {
  const auth = await start()
  const account = await auth.signIn()
  expireAccessTokens()
  const renewed = await issueRefreshID(openAI.subject)
  expect(await auth.accessToken(account.id, live())).toBe('new')
  openAI.overrides.clear()
  await (await start()).signIn(account.id)
  expect(openAI.opened[1]?.get('id_token_hint')).toBe(renewed)
})

it('keeps the rotated token when the clock trails the issuer on refresh', async () => {
  const auth = await start()
  const account = await auth.signIn()
  expireAccessTokens()
  const issued = Math.floor(Date.now() / 1000) + 5
  await issueRefreshID(openAI.subject, signingKey.privateKey, { iat: issued, nbf: issued })
  expect(await auth.accessToken(account.id, live())).toBe('new')
  await (await start()).signOut(account.id)
  expect(openAI.forms(revokeURL)[0]?.token).toBe('rotated')
})

it.each(['subject', 'signature'])('stops using a session with a bad refreshed %s', async (what) => {
  const auth = await start()
  const account = await auth.signIn()
  expireAccessTokens()
  if (what === 'subject') await issueRefreshID('user-2')
  else await issueRefreshID(openAI.subject, foreignKey.privateKey)
  await expect(auth.accessToken(account.id, live())).rejects.toMatchObject({ code: 'auth' })
  expect((await start()).accounts()[0]?.status).toBe('signedOut')
})

it('recovers a rotated token after a signing key outage without replaying the old token', async () => {
  const auth = await start()
  const account = await auth.signIn()
  expireAccessTokens()
  await issueRefreshID(openAI.subject)
  openAI.overrides.set(`${issuer}/jwks`, () => new Response(null, { status: 503 }))
  await expect(auth.accessToken(account.id, live())).rejects.toMatchObject({ code: 'network' })
  const reopened = await start()
  await expect(reopened.accessToken(account.id, live())).rejects.toMatchObject({ code: 'network' })
  openAI.overrides.clear()
  expect(await reopened.accessToken(account.id, live())).toBe('new')
  expect(openAI.forms(tokenURL)).toHaveLength(2)
  await reopened.signOut(account.id)
  expect(openAI.forms(revokeURL)[0]?.token).toBe('rotated')
})

it('does not reuse a spent refresh token if its replacement is missing', async () => {
  const auth = await start()
  const account = await auth.signIn()
  expireAccessTokens()
  openAI.overrides.set(tokenURL, () =>
    Response.json({
      token_type: 'Bearer',
      access_token: 'new',
      scope: allScopes,
      expires_in: 3600,
    }),
  )
  expect(await auth.accessToken(account.id, live())).toBe('new')
  vi.setSystemTime(Date.now() + 4_000_000)
  await expect(auth.accessToken(account.id, live())).rejects.toMatchObject({ code: 'auth' })
  expect(openAI.forms(tokenURL)).toHaveLength(2)
})

it('refreshes once for concurrent callers and saves the rotated token', async () => {
  const auth = await start()
  const account = await auth.signIn()
  changed.mockClear()
  expireAccessTokens()
  const tokens = await Promise.all([1, 2, 3].map(() => auth.accessToken(account.id, live())))
  expect(tokens).toEqual(['access-2', 'access-2', 'access-2'])
  expect(openAI.forms(tokenURL).slice(1)).toEqual([
    {
      grant_type: 'refresh_token',
      client_id: 'oaiapp_1',
      refresh_token: 'refresh-1',
      resource: 'https://api.openai.com/v1',
    },
  ])
  expect(changed).not.toHaveBeenCalled()

  expireAccessTokens()
  expect(await (await start()).accessToken(account.id, live())).toBe('access-3')
  expect(openAI.forms(tokenURL).at(-1)?.refresh_token).toBe('refresh-2')
})

it('shares one failed refresh between concurrent callers', async () => {
  const auth = await start()
  const account = await auth.signIn()
  expireAccessTokens()
  openAI.overrides.set(tokenURL, () => new Response(null, { status: 503 }))
  const results = await Promise.allSettled([1, 2].map(() => auth.accessToken(account.id, live())))
  expect(results.map(({ status }) => status)).toEqual(['rejected', 'rejected'])
  expect(openAI.forms(tokenURL)).toHaveLength(2)
})

it('finishes a refresh whose only caller gave up', async () => {
  const auth = await start()
  const account = await auth.signIn()
  expireAccessTokens()
  const refreshing = deferred<void>()
  const response = deferred<void>()
  openAI.overrides.set(tokenURL, async ({ form }) => {
    refreshing.resolve()
    await response.promise
    return openAI.token(form)
  })
  const caller = new AbortController()
  const result = expect(auth.accessToken(account.id, caller.signal)).rejects.toMatchObject({
    code: 'cancelled',
  })
  await refreshing.promise
  caller.abort()
  await result
  const next = auth.accessToken(account.id, live())
  response.resolve()
  expect(await next).toBe('access-2')
  expect(openAI.forms(tokenURL)).toHaveLength(2)
})

it('reports a request deadline as a network error without signing out', async () => {
  const auth = await start()
  const account = await auth.signIn()
  const signal = AbortSignal.abort(new DOMException('deadline', 'TimeoutError'))
  await expect(auth.accessToken(account.id, signal)).rejects.toMatchObject({ code: 'network' })
  expect(await auth.accessToken(account.id, live())).toBe('access-1')
})

it.each([
  { error: 'invalid_grant' },
  { error: { code: 'refresh_token_reused' } },
  { error: { code: 'refresh_token_expired' } },
])('requires a new sign-in after the terminal refresh error %j', async (body) => {
  const auth = await start()
  const account = await auth.signIn()
  changed.mockClear()
  expireAccessTokens()
  openAI.overrides.set(tokenURL, () => Response.json(body, { status: 400 }))
  await expect(auth.accessToken(account.id, live())).rejects.toMatchObject({ code: 'auth' })
  expect(auth.accounts()).toEqual([{ ...account, status: 'signedOut' }])
  expect(changed).toHaveBeenCalledTimes(1)
  await expect(auth.accessToken(account.id, live())).rejects.toMatchObject({ code: 'auth' })
  expect(openAI.forms(tokenURL)).toHaveLength(2)

  openAI.overrides.clear()
  const reopened = await start()
  expect(reopened.accounts()).toEqual([{ ...account, status: 'signedOut' }])
  expect(await reopened.signIn(account.id)).toEqual(account)
  expect(openAI.opened[1]?.get('client_id')).toBe('oaiapp_1')
  expect(openAI.opened[1]?.has('id_token_hint')).toBe(true)
})

it.each<[string, string, Reply]>([
  ['a server error', 'network', () => new Response('oops', { status: 503 })],
  ['rate limiting', 'network', () => Response.json({}, { status: 429 })],
  ['a malformed success', 'network', () => Response.json({})],
  ['a lost connection', 'network', () => Promise.reject(new Error('offline'))],
  [
    'invalid_client',
    'registration',
    () => Response.json({ error: 'invalid_client' }, { status: 401 }),
  ],
])('keeps credentials when a refresh fails with %s', async (_, code, reply) => {
  const auth = await start()
  const account = await auth.signIn()
  expireAccessTokens()
  openAI.overrides.set(tokenURL, reply)
  await expect(auth.accessToken(account.id, live())).rejects.toMatchObject({ code })
  expect(auth.accounts()).toEqual([account])
  openAI.overrides.clear()
  expect(await auth.accessToken(account.id, live())).toBe('access-2')
})

it('uses the current token when an early refresh fails before it expires', async () => {
  const auth = await start()
  const account = await auth.signIn()
  vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 3_570_000 })
  openAI.overrides.set(tokenURL, () => new Response(null, { status: 503 }))
  expect(await auth.accessToken(account.id, live())).toBe('access-1')
  expect(openAI.forms(tokenURL)).toHaveLength(2)
})

it('keeps a rotated token in memory when it cannot be saved', async () => {
  const auth = await start()
  const account = await auth.signIn()
  expireAccessTokens()
  vi.mocked(renameSync).mockImplementationOnce(() => {
    throw new Error('disk-full')
  })
  await expect(auth.accessToken(account.id, live())).rejects.toMatchObject({ code: 'storage' })
  expect(await auth.accessToken(account.id, live())).toBe('access-2')
})

it('revokes and clears credentials on sign-out but keeps the registration', async () => {
  const auth = await start()
  const account = await auth.signIn()
  changed.mockClear()
  expect(await auth.signOut(account.id)).toBe('confirmed')
  expect(openAI.forms(revokeURL)).toEqual([
    { token: 'refresh-1', token_type_hint: 'refresh_token', client_id: 'oaiapp_1' },
  ])
  expect(changed).toHaveBeenCalledTimes(1)
  await expect(auth.accessToken(account.id, live())).rejects.toMatchObject({ code: 'auth' })
  expect(await auth.signOut(account.id)).toBe('confirmed')
  expect(openAI.forms(revokeURL)).toHaveLength(1)

  const reopened = await start()
  expect(reopened.accounts()).toEqual([{ ...account, status: 'signedOut' }])
  expect(await reopened.signIn(account.id)).toEqual(account)
  const again = openAI.opened[1]
  expect(again?.get('client_id')).toBe('oaiapp_1')
  expect(again?.get('login_hint')).toBe('a@example.com')
  expect(again?.has('id_token_hint')).toBe(false)
  expect(again?.get('ext_agent_host_id')).toBe(openAI.opened[0]?.get('ext_agent_host_id'))
})

it.each<[string, number, Reply]>([
  ['stays unavailable', 3, () => new Response(null, { status: 503 })],
  ['refuses', 1, () => new Response(null, { status: 400 })],
])('clears local tokens when revocation %s', async (_, attempts, reply) => {
  const auth = await start()
  const account = await auth.signIn()
  openAI.overrides.set(revokeURL, reply)
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const result = auth.signOut(account.id)
  await vi.runAllTimersAsync()
  await vi.waitFor(async () => {
    await vi.runAllTimersAsync()
    expect(openAI.forms(revokeURL)).toHaveLength(attempts)
  })
  expect(await result).toBe('unconfirmed')
  expect((await start()).accounts()).toEqual([{ ...account, status: 'signedOut' }])
})

it('signs out during a refresh without bringing the credentials back', async () => {
  const auth = await start()
  const account = await auth.signIn()
  expireAccessTokens()
  const refreshing = deferred<void>()
  const response = deferred<void>()
  openAI.overrides.set(tokenURL, async ({ form }) => {
    refreshing.resolve()
    await response.promise
    return openAI.token(form)
  })
  const token = expect(auth.accessToken(account.id, live())).rejects.toMatchObject({ code: 'auth' })
  await refreshing.promise
  const signedOut = auth.signOut(account.id)
  await Promise.resolve()
  const pending = auth.settle()
  expect(pending).toBeDefined()
  expect(auth.accounts()).toEqual([{ ...account, status: 'signedOut' }])
  response.resolve()
  await pending
  expect(auth.settle()).toBeUndefined()
  expect((await start()).accounts()).toEqual([{ ...account, status: 'signedOut' }])
  expect(await signedOut).toBe('confirmed')
  await token
  expect(openAI.forms(revokeURL).map((form) => form.token)).toEqual(['refresh-2'])
})

it('cancels a pending reauthorization when its account signs out', async () => {
  const account = await (await start()).signIn()
  const browser = idleBrowser()
  const auth = await start(browser.openExternal)
  const result = expect(auth.signIn(account.id)).rejects.toMatchObject({ code: 'cancelled' })
  await browser.opened
  await auth.signOut(account.id)
  await result
  expect(auth.accounts()).toEqual([{ ...account, status: 'signedOut' }])
})

it.each(['confirmed', 'unconfirmed'])(
  'lets the user retry saving a %s sign-out',
  async (result) => {
    const auth = await start()
    const account = await auth.signIn()
    if (result === 'unconfirmed')
      openAI.overrides.set(revokeURL, () => new Response(null, { status: 400 }))
    safeStorage.encryptStringAsync.mockRejectedValueOnce(new Error('locked'))
    await expect(auth.signOut(account.id)).rejects.toMatchObject({ code: 'storage' })
    expect(auth.accounts()).toEqual([{ ...account, status: 'signOutFailed' }])
    await expect(auth.accessToken(account.id, live())).rejects.toMatchObject({ code: 'auth' })
    expect(await auth.signOut(account.id)).toBe(result)
    expect(openAI.forms(revokeURL)).toHaveLength(1)
    expect(auth.accounts()).toEqual([{ ...account, status: 'signedOut' }])
    expect((await start()).accounts()[0]?.status).toBe('signedOut')
  },
)

it('does not open the browser when credentials could not be stored', async () => {
  safeStorage.isAsyncEncryptionAvailable.mockResolvedValue(false)
  const auth = await start()
  await expect(auth.signIn()).rejects.toMatchObject({ code: 'storage' })
  expect(openAI.opened).toEqual([])
  expect(existsSync(file)).toBe(false)
})

it('refuses a damaged file without overwriting it', async () => {
  writeFileSync(file, '{"version":1')
  const auth = new ChatGPTAuth(profile, openAI.request, openAI.open, changed)
  await expect(auth.load()).rejects.toMatchObject({ code: 'storage' })
  await expect(auth.signIn()).rejects.toMatchObject({ code: 'storage' })
  expect(readFileSync(file, 'utf8')).toBe('{"version":1')
})

it('loads again once the keychain is available', async () => {
  const account = await (await start()).signIn()
  safeStorage.isAsyncEncryptionAvailable.mockResolvedValueOnce(false)
  const auth = new ChatGPTAuth(profile, openAI.request, openAI.open, changed)
  await expect(auth.load()).rejects.toMatchObject({ code: 'storage' })
  changed.mockClear()
  await auth.retryUnlock()
  expect(auth.accounts()).toEqual([account])
  expect(changed).toHaveBeenCalledWith([account])
})

it('retries only locked records and keeps another account signed out during recovery', async () => {
  const before = await start()
  const first = await before.signIn()
  openAI.clientId = 'oaiapp_2'
  const second = await before.signIn()
  safeStorage.decryptStringAsync.mockRejectedValueOnce(new Error('locked'))
  const auth = await start()
  safeStorage.decryptStringAsync.mockClear()
  const gate = pauseNextUnlock()
  const recovery = auth.retryUnlock()
  await gate.started
  await auth.signOut(second.id)
  gate.resume()
  await recovery
  expect(safeStorage.decryptStringAsync).toHaveBeenCalledTimes(1)
  expect(auth.accounts()).toEqual([first, { ...second, status: 'signedOut' }])
  expect(await auth.accessToken(first.id, live())).toBe('access-1')
  expect((await start()).accounts()).toEqual(auth.accounts())
})

it('does not let a failed concurrent unlock hide a successful one', async () => {
  const account = await (await start()).signIn()
  safeStorage.decryptStringAsync.mockRejectedValueOnce(new Error('locked'))
  const auth = await start()
  const gate = pauseNextUnlock()
  safeStorage.decryptStringAsync.mockRejectedValueOnce(new Error('locked'))
  const first = auth.retryUnlock()
  await gate.started
  await auth.retryUnlock()
  gate.resume()
  await first
  expect(auth.accounts()).toEqual([account])
  expect(await auth.accessToken(account.id, live())).toBe('access-1')
})

it('never restores a removed registration when a pending unlock rotates its encryption', async () => {
  const account = await (await start()).signIn()
  safeStorage.decryptStringAsync.mockRejectedValueOnce(new Error('locked'))
  const auth = await start()
  const gate = pauseNextUnlock(true)
  const unlocking = auth.retryUnlock()
  await gate.started
  await auth.forget(account.id)
  gate.resume()
  await unlocking
  expect(auth.accounts()).toEqual([])
  expect((await start()).accounts()).toEqual([])
})

it('requires sign-out before forgetting a registration and keeps the installation ID', async () => {
  const auth = await start()
  const first = await auth.signIn()
  await expect(auth.forget(first.id)).rejects.toMatchObject({ code: 'auth' })
  expect(await auth.accessToken(first.id, live())).toBe('access-1')
  await auth.signOut(first.id)
  await auth.forget(first.id)
  expect(changed).toHaveBeenLastCalledWith([])
  const reopened = await start()
  expect(reopened.accounts()).toEqual([])
  await reopened.signIn()
  expect(openAI.opened[1]?.get('ext_agent_host_id')).toBe(
    openAI.opened[0]?.get('ext_agent_host_id'),
  )
  expect(openAI.opened[1]?.get('client_id')).toBe('dynamic_agent_client')
})

it('can remove a locked account while preserving the others and retries a failed write', async () => {
  const before = await start()
  const first = await before.signIn()
  openAI.clientId = 'oaiapp_2'
  const second = await before.signIn()
  safeStorage.decryptStringAsync.mockRejectedValueOnce(new Error('lost'))
  const auth = await start()
  vi.mocked(renameSync).mockImplementationOnce(() => {
    throw new Error('disk')
  })
  await expect(auth.forget(first.id)).rejects.toMatchObject({ code: 'storage' })
  expect(auth.accounts()[0]?.status).toBe('locked')
  await auth.forget(first.id)
  const reopened = await start()
  expect(reopened.accounts()).toEqual([second])
  expect(await reopened.accessToken(second.id, live())).toBe('access-2')
  expect(openAI.forms(revokeURL)).toHaveLength(0)
})

it('cannot bring a removed account back with a pending reauthorization', async () => {
  const auth = await start()
  const account = await auth.signIn()
  await auth.signOut(account.id)
  const { opened, openExternal } = idleBrowser()
  const reopened = await start(openExternal)
  const result = expect(reopened.signIn(account.id)).rejects.toMatchObject({ code: 'cancelled' })
  await opened
  await reopened.forget(account.id)
  await result
  expect((await start()).accounts()).toEqual([])
})

it('keeps an undecryptable record on disk while other accounts work', async () => {
  const before = await start()
  const first = await before.signIn()
  openAI.clientId = 'oaiapp_2'
  openAI.email = 'b@example.com'
  const second = await before.signIn()

  safeStorage.decryptStringAsync.mockRejectedValueOnce(new Error('key-lost'))
  const auth = await start()
  expect(auth.accounts()).toEqual([
    { id: first.id, label: '読み込めないアカウント (1)', status: 'locked' },
    second,
  ])
  await expect(auth.accessToken(first.id, live())).rejects.toMatchObject({ code: 'storage' })
  await auth.signOut(second.id)
  expect((await start()).accounts()).toEqual([first, { ...second, status: 'signedOut' }])
})

it('re-encrypts records after the keychain key rotates', async () => {
  const account = await (await start()).signIn()
  const before = readFileSync(file, 'utf8')
  safeStorage.decryptStringAsync.mockImplementationOnce(async (sealed) => ({
    result: Buffer.from(sealed).reverse().toString(),
    shouldReEncrypt: true,
  }))
  safeStorage.encryptStringAsync.mockResolvedValueOnce(Buffer.from('new-key'))
  expect((await start()).accounts()).toEqual([account])
  expect(readFileSync(file, 'utf8')).not.toBe(before)
  expect(readFileSync(file, 'utf8')).toContain(Buffer.from('new-key').toString('base64'))
})

it('rejects unknown accounts without opening a browser', async () => {
  const auth = await start()
  await expect(auth.signIn('missing')).rejects.toMatchObject({ code: 'auth' })
  await expect(auth.accessToken('missing', live())).rejects.toMatchObject({ code: 'auth' })
  expect(openAI.opened).toEqual([])
})
