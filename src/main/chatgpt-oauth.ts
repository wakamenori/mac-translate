import { createRemoteJWKSet, customFetch, jwtVerify } from 'jose'
import { createHash } from 'node:crypto'
import { z } from 'zod'
import type { Revocation } from '../shared/settings'
import type { Fetcher } from './provider'

const issuer = 'https://auth.openai.com'
const authorizeEndpoint = `${issuer}/api/accounts/authorize`
const tokenEndpoint = `${issuer}/api/accounts/oauth/token`
const metadataEndpoint = `${issuer}/.well-known/openid-configuration`
const resource = 'https://api.openai.com/v1'
export const registrationClientId = 'dynamic_agent_client'
const requestTimeout = 15_000
const notBeforeLeewaySeconds = 30
const revocationDelays = [0, 500, 1_500]

export const planScopes = ['resource.invoke', 'chatgpt.tokens.use.direct']
const requestedScopes = 'openid profile email offline_access ' + planScopes.join(' ')
const unusableRefreshToken = new Set([
  'invalid_grant',
  'invalid_refresh_token',
  'token_expired',
  'refresh_token_expired',
  'refresh_token_invalidated',
  'refresh_token_reused',
])

export class ChatGPTAuthError extends Error {
  constructor(
    readonly code: 'cancelled' | 'auth' | 'registration' | 'consent' | 'storage' | 'network',
  ) {
    super(code)
    this.name = 'ChatGPTAuthError'
  }
}

export const sessionSchema = z.object({
  accessToken: z.string().min(1),
  refreshToken: z.string().min(1).optional(),
  pendingIdToken: z.string().min(1).optional(),
  scopes: z.array(z.string()),
  expiresAt: z.number(),
})
export type Session = z.infer<typeof sessionSchema>

const openAIEndpoint = z.string().refine((value) => {
  const url = URL.parse(value)
  return url?.protocol === 'https:' && url.origin === issuer && !url.username && !url.password
})
const metadataSchema = z.object({
  issuer: z.literal(issuer),
  jwks_uri: openAIEndpoint,
  revocation_endpoint: openAIEndpoint,
})
const tokensSchema = z.object({
  access_token: z.string().min(1),
  refresh_token: z.string().min(1).optional(),
  id_token: z.string().min(1).optional(),
  token_type: z.string().regex(/^bearer$/i),
  expires_in: z.number().positive(),
  scope: z.string().optional(),
})
const refusalSchema = z.object({
  error: z.union([z.string(), z.object({ code: z.string() }).transform(({ code }) => code)]),
})
const claimsSchema = z.object({
  sub: z.string().min(1),
  exp: z.number().refine((seconds) => seconds * 1_000 > Date.now()),
  nonce: z.string().optional(),
  azp: z.string().optional(),
  email: z.string().min(1).optional().catch(undefined),
})

export function authorizeURL(request: {
  registered: { clientId: string; idToken?: string | undefined; email?: string | undefined } | null
  hostId: string
  redirectURI: string
  state: string
  nonce: string
  verifier: string
  askConsent: boolean
}) {
  const { registered } = request
  const url = new URL(authorizeEndpoint)
  url.search = new URLSearchParams({
    ...(registered
      ? {
          client_id: registered.clientId,
          ...(registered.idToken && { id_token_hint: registered.idToken }),
          ...(registered.email && { login_hint: registered.email }),
        }
      : { client_id: registrationClientId, agent_name_hint: 'Yakusu' }),
    ...(request.askConsent && { prompt: 'consent' }),
    ext_agent_host_id: request.hostId,
    response_type: 'code',
    redirect_uri: request.redirectURI,
    scope: requestedScopes,
    resource,
    state: request.state,
    nonce: request.nonce,
    code_challenge_method: 'S256',
    code_challenge: createHash('sha256').update(request.verifier).digest('base64url'),
  }).toString()
  return url.href
}

const isTransient = (status: number) => status === 408 || status === 429 || status >= 500

function parseJSON(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

function toSession(tokens: z.infer<typeof tokensSchema>, requestedAt: number, previous?: Session) {
  return {
    accessToken: tokens.access_token,
    refreshToken: tokens.refresh_token,
    scopes: tokens.scope?.split(/\s+/).filter(Boolean) ?? previous?.scopes ?? [],
    expiresAt: requestedAt + tokens.expires_in * 1_000,
  }
}

export class ChatGPTOAuth {
  private metadata: z.infer<typeof metadataSchema> | undefined
  private keys: ReturnType<typeof createRemoteJWKSet> | undefined

  constructor(private readonly request: Fetcher) {}

  async exchange(
    grant: { clientId: string; code: string; verifier: string; redirectURI: string },
    signal: AbortSignal,
  ) {
    const requestedAt = Date.now()
    const tokens = await this.requestTokens(
      {
        grant_type: 'authorization_code',
        client_id: grant.clientId,
        code: grant.code,
        code_verifier: grant.verifier,
        redirect_uri: grant.redirectURI,
      },
      signal,
    )
    if ('refused' in tokens) {
      if (tokens.refused === 'invalid_grant') return
      throw new ChatGPTAuthError('auth')
    }
    if (!tokens.id_token) throw new ChatGPTAuthError('auth')
    return { idToken: tokens.id_token, session: toSession(tokens, requestedAt) }
  }

  async refresh(account: { clientId: string; subject: string }, idToken: string, session: Session) {
    if (session.pendingIdToken) return this.verifyRenewal(account, idToken, session)
    if (session.refreshToken === undefined) return { idToken, session: 'expired' as const }
    const requestedAt = Date.now()
    const tokens = await this.requestTokens({
      grant_type: 'refresh_token',
      client_id: account.clientId,
      refresh_token: session.refreshToken,
    })
    if ('refused' in tokens) {
      if (tokens.refused && unusableRefreshToken.has(tokens.refused))
        return { idToken, session: 'expired' as const }
      throw new ChatGPTAuthError(tokens.refused === 'invalid_client' ? 'registration' : 'network')
    }
    return this.verifyRenewal(account, idToken, {
      ...toSession(tokens, requestedAt, session),
      pendingIdToken: tokens.id_token,
    })
  }

  private async verifyRenewal(
    { clientId, subject }: { clientId: string; subject: string },
    idToken: string,
    next: Session,
  ) {
    const { pendingIdToken, ...session } = next
    if (!pendingIdToken) return { idToken, session }
    try {
      await this.verifyIDToken(pendingIdToken, clientId, { subject })
      return { idToken: pendingIdToken, session }
    } catch (error) {
      if (error instanceof ChatGPTAuthError && error.code === 'network')
        return { idToken, session: next }
      return { idToken, session: 'expired' as const }
    }
  }

  async revoke(clientId: string, refreshToken: string): Promise<Revocation> {
    for (const delay of revocationDelays) {
      if (delay) await new Promise((resolve) => setTimeout(resolve, delay))
      try {
        const { revocation_endpoint } = await this.discover()
        const { status } = await this.postForm(revocation_endpoint, {
          token: refreshToken,
          token_type_hint: 'refresh_token',
          client_id: clientId,
        })
        if (status === 200) return 'confirmed'
        if (!isTransient(status)) return 'unconfirmed'
      } catch {}
    }
    return 'unconfirmed'
  }

  async signingKeys() {
    const { jwks_uri } = await this.discover()
    this.keys ??= createRemoteJWKSet(new URL(jwks_uri), {
      cooldownDuration: 0,
      [customFetch]: async (url) => Response.json(await this.getJSON(url)),
    })
    if (!this.keys.fresh)
      await this.keys.reload().catch(() => {
        throw new ChatGPTAuthError('network')
      })
    return this.keys
  }

  async verifyIDToken(
    idToken: string,
    clientId: string,
    expected: { nonce: string } | { subject: string },
  ) {
    const keys = await this.signingKeys()
    try {
      const { payload } = await jwtVerify(idToken, keys, {
        issuer,
        audience: clientId,
        algorithms: ['RS256'],
        clockTolerance: notBeforeLeewaySeconds,
        requiredClaims: ['sub', 'iat', 'exp'],
      })
      const claims = claimsSchema.parse(payload)
      const multipleAudiences = Array.isArray(payload.aud) && payload.aud.length > 1
      if (
        ('nonce' in expected && claims.nonce !== expected.nonce) ||
        ('subject' in expected && claims.sub !== expected.subject) ||
        ((multipleAudiences || claims.azp !== undefined) && claims.azp !== clientId)
      )
        throw new ChatGPTAuthError('auth')
      return { subject: claims.sub, email: claims.email }
    } catch (error) {
      throw error instanceof ChatGPTAuthError ? error : new ChatGPTAuthError('auth')
    }
  }

  private async discover() {
    if (!this.metadata) {
      const parsed = metadataSchema.safeParse(await this.getJSON(metadataEndpoint))
      if (!parsed.success) throw new ChatGPTAuthError('network')
      this.metadata = parsed.data
    }
    return this.metadata
  }

  private async requestTokens(form: Record<string, string>, signal?: AbortSignal) {
    const { status, body } = await this.postForm(tokenEndpoint, { ...form, resource }, signal)
    if (status === 200) {
      const tokens = tokensSchema.safeParse(body)
      if (tokens.success) return tokens.data
      throw new ChatGPTAuthError('network')
    }
    if (isTransient(status)) throw new ChatGPTAuthError('network')
    return { refused: refusalSchema.safeParse(body).data?.error }
  }

  private async getJSON(url: string) {
    const { status, body } = await this.send(url, { headers: { Accept: 'application/json' } })
    if (status !== 200 || body === undefined) throw new ChatGPTAuthError('network')
    return body
  }

  private postForm(url: string, form: Record<string, string>, signal?: AbortSignal) {
    return this.send(
      url,
      {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: new URLSearchParams(form).toString(),
      },
      signal,
    )
  }

  private async send(url: string, init: RequestInit, signal?: AbortSignal) {
    const timeout = AbortSignal.timeout(requestTimeout)
    try {
      const response = await this.request(url, {
        ...init,
        redirect: 'error',
        credentials: 'omit',
        cache: 'no-store',
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      })
      return { status: response.status, body: parseJSON(await response.text()) }
    } catch {
      throw new ChatGPTAuthError(signal?.aborted ? 'cancelled' : 'network')
    }
  }
}
