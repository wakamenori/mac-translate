import { safeStorage } from 'electron'
import { randomBytes, randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import type { ChatGPTAccount, Revocation } from '../shared/settings'
import type { Fetcher } from './provider'
import { listenForCallback } from './chatgpt-loopback'
import {
  authorizeURL,
  ChatGPTAuthError,
  ChatGPTOAuth,
  planScopes,
  sessionSchema,
  type Session,
} from './chatgpt-oauth'

export { ChatGPTAuthError }

const signInTimeout = 5 * 60_000
const refreshMargin = 60_000

const registrationSchema = z.object({
  id: z.uuid(),
  clientId: z.string().min(1),
  subject: z.string().min(1),
  email: z.string().optional(),
  label: z.string().min(1),
  credentials: z.union([
    z.literal('signedOut'),
    z.object({ idToken: z.string().min(1), session: sessionSchema.or(z.literal('expired')) }),
  ]),
})
type Registration = z.infer<typeof registrationSchema>

const fileSchema = z.object({
  version: z.literal(1),
  hostId: z.string().min(1),
  accounts: z
    .array(z.object({ id: z.uuid(), sealed: z.base64().min(1) }))
    .refine((accounts) => new Set(accounts.map(({ id }) => id)).size === accounts.length),
})
type Entry = {
  id: string
  sealed: string
  registration: Registration | 'locked'
  unsavedSignOut?: Revocation
}

const randomToken = () => randomBytes(32).toString('base64url')

function assertActive(signal: AbortSignal) {
  if (signal.aborted) throw new ChatGPTAuthError('cancelled')
}

function untilAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => {
      const timeout = signal.reason instanceof DOMException && signal.reason.name === 'TimeoutError'
      reject(new ChatGPTAuthError(timeout ? 'network' : 'cancelled'))
    }
    if (signal.aborted) abort()
    signal.addEventListener('abort', abort, { once: true })
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort))
  })
}

function isFresh({ expiresAt, refreshToken, pendingIdToken }: Session) {
  return (
    !pendingIdToken && Date.now() < expiresAt - (refreshToken === undefined ? 0 : refreshMargin)
  )
}

async function seal(registration: Registration) {
  try {
    return (await safeStorage.encryptStringAsync(JSON.stringify(registration))).toString('base64')
  } catch {
    throw new ChatGPTAuthError('storage')
  }
}

async function unseal({ id, sealed }: { id: string; sealed: string }): Promise<Entry> {
  try {
    const { result, shouldReEncrypt } = await safeStorage.decryptStringAsync(
      Buffer.from(sealed, 'base64'),
    )
    const registration = registrationSchema.parse(JSON.parse(result))
    if (registration.id !== id) return { id, sealed, registration: 'locked' }
    return {
      id,
      sealed: shouldReEncrypt ? await seal(registration).catch(() => sealed) : sealed,
      registration,
    }
  } catch {
    return { id, sealed, registration: 'locked' }
  }
}

export class ChatGPTAuth {
  private readonly file: string
  private readonly oauth: ChatGPTOAuth
  private hostId: string | undefined
  #entries: Entry[] = []
  #announced = '[]'
  private loading: Promise<void> | undefined
  private attempt: { id: string | undefined; controller: AbortController } | undefined
  private readonly queues = new Map<string, Promise<void>>()
  private readonly refreshes = new Map<string, Promise<void>>()
  private readonly signOuts = new Map<string, Promise<Revocation>>()

  constructor(
    private readonly directory: string,
    request: Fetcher,
    private readonly openExternal: (url: string) => Promise<void>,
    private readonly onChange: (accounts: ChatGPTAccount[]) => void,
  ) {
    this.file = join(directory, 'chatgpt-accounts.json')
    this.oauth = new ChatGPTOAuth(request)
  }

  load(): Promise<void> {
    this.loading ??= this.read().catch((error: unknown) => {
      this.loading = undefined
      throw error
    })
    return this.loading
  }

  async retryUnlock() {
    await this.load()
    const locked = this.#entries.filter((entry) => entry.registration === 'locked')
    if (locked.length) {
      await this.requireEncryption()
      const updates = new Map<Entry, Entry>()
      await Promise.all(
        locked.map(async (entry) => {
          const restored = await unseal(entry)
          if (restored.registration !== 'locked') updates.set(entry, restored)
        }),
      )
      const current = this.#entries
      this.#entries = current.map((entry) => updates.get(entry) ?? entry)
      this.persistRotatedKeys(current)
    }
    this.announce(true)
  }

  async forget(id: string): Promise<void> {
    if (this.attempt?.id === id) this.cancel()
    await this.load()
    await this.exclusive(id, async () => {
      const entry = this.#entries.find((item) => item.id === id)
      if (!entry) return
      const { registration } = entry
      if (
        entry.unsavedSignOut ||
        (registration !== 'locked' &&
          registration.credentials !== 'signedOut' &&
          registration.credentials.session !== 'expired')
      )
        throw new ChatGPTAuthError('auth')
      if (!this.hostId) throw new ChatGPTAuthError('storage')
      const entries = this.#entries.filter((item) => item !== entry)
      this.write(this.hostId, entries)
      this.#entries = entries
      this.announce()
    })
  }

  accounts(): ChatGPTAccount[] {
    return this.#entries.map(({ id, registration, unsavedSignOut }, index) => {
      if (registration === 'locked')
        return { id, label: `読み込めないアカウント (${index + 1})`, status: 'locked' }
      return {
        id,
        label: registration.label,
        status: unsavedSignOut ? 'signOutFailed' : this.connection(registration).status,
      }
    })
  }

  private newLabel(name = 'ChatGPT') {
    const accounts = this.accounts()
    const used = new Set(accounts.map(({ label }) => label))
    if (!used.has(name) && !accounts.some((account) => account.status === 'locked')) return name
    let ordinal = accounts.length + 1
    while (used.has(`${name} (${ordinal})`)) ordinal++
    return `${name} (${ordinal})`
  }

  signIn(id?: string): Promise<ChatGPTAccount> {
    this.cancel()
    const controller = new AbortController()
    const attempt = { id, controller }
    this.attempt = attempt
    const timer = setTimeout(() => controller.abort(), signInTimeout)
    return untilAborted(this.authorize(id, controller.signal), controller.signal).finally(() => {
      clearTimeout(timer)
      if (this.attempt === attempt) this.attempt = undefined
    })
  }

  cancel(): void {
    this.attempt?.controller.abort()
    this.attempt = undefined
  }

  settle() {
    const updates = [...this.refreshes.values(), ...this.signOuts.values()]
    return updates.length ? Promise.allSettled(updates) : undefined
  }

  async signOut(id: string): Promise<Revocation> {
    if (this.attempt?.id === id) this.cancel()
    await this.load()
    const running = this.signOuts.get(id)
    if (running) return running
    const ending = this.exclusive(id, async () => {
      try {
        return await this.endSession(id)
      } finally {
        this.signOuts.delete(id)
        this.announce()
      }
    })
    this.signOuts.set(id, ending)
    this.announce()
    return ending
  }

  async accessToken(id: string, signal: AbortSignal): Promise<string> {
    await untilAborted(this.load(), signal)
    if (!isFresh(this.usableSession(id).session)) {
      let refresh = this.refreshes.get(id)
      if (!refresh) {
        refresh = this.exclusive(id, () => this.refresh(id)).finally(() =>
          this.refreshes.delete(id),
        )
        this.refreshes.set(id, refresh)
      }
      await untilAborted(refresh, signal)
    }
    const { session } = this.usableSession(id)
    if (session.pendingIdToken || Date.now() >= session.expiresAt)
      throw new ChatGPTAuthError('network')
    return session.accessToken
  }

  private async authorize(id: string | undefined, signal: AbortSignal) {
    await this.load()
    const target =
      id === undefined ? undefined : await this.exclusive(id, async () => this.find(id))
    if (id !== undefined && !target) throw new ChatGPTAuthError('auth')
    const hostId = await this.prepareStorage()
    assertActive(signal)
    await this.oauth.signingKeys()
    assertActive(signal)

    let grant = await this.requestGrant(hostId, target, signal)
    if (!grant.credentials) grant = await this.requestGrant(hostId, target, signal, grant.clientId)
    const { credentials, clientId, nonce } = grant
    if (!credentials) throw new ChatGPTAuthError('auth')
    const identity = await this.oauth.verifyIDToken(credentials.idToken, clientId, { nonce })
    if (target && target.subject !== identity.subject) throw new ChatGPTAuthError('auth')
    const registration = {
      id: target?.id ?? randomUUID(),
      clientId,
      subject: identity.subject,
      email: identity.email ?? target?.email,
      label: target?.label ?? this.newLabel(identity.email),
      credentials,
    }
    await this.exclusive(registration.id, () => this.save(registration, signal))
    const account = this.accounts().find((saved) => saved.id === registration.id)
    if (!account) throw new ChatGPTAuthError('storage')
    return account
  }

  private async requestGrant(
    hostId: string,
    target: Registration | undefined,
    signal: AbortSignal,
    requestedClientId = target?.clientId,
  ) {
    const secrets = { state: randomToken(), nonce: randomToken(), verifier: randomToken() }
    const loopback = await listenForCallback(secrets.state, requestedClientId).catch(() => {
      throw new ChatGPTAuthError('network')
    })
    let callback: Awaited<typeof loopback.callback>
    try {
      assertActive(signal)
      const url = authorizeURL({
        ...secrets,
        hostId,
        redirectURI: loopback.redirectURI,
        registered: requestedClientId
          ? {
              clientId: requestedClientId,
              email: target?.email,
              idToken:
                target?.credentials === 'signedOut' ? undefined : target?.credentials.idToken,
            }
          : null,
        askConsent: target !== undefined && this.connection(target).status === 'consent',
      })
      const openFailed = new Promise<never>((_, reject) => {
        this.openExternal(url).catch(() => reject(new ChatGPTAuthError('auth')))
      })
      callback = await untilAborted(Promise.race([loopback.callback, openFailed]), signal)
    } finally {
      loopback.close()
    }

    const { code, clientId } = callback
    if (
      !target &&
      this.#entries.some(
        ({ registration }) => registration !== 'locked' && registration.clientId === clientId,
      )
    )
      throw new ChatGPTAuthError('auth')
    const credentials = await this.oauth.exchange(
      { clientId, code, verifier: secrets.verifier, redirectURI: loopback.redirectURI },
      signal,
    )
    assertActive(signal)
    return { credentials, clientId, nonce: secrets.nonce }
  }

  private async refresh(id: string) {
    const { registration, idToken, session } = this.usableSession(id)
    if (isFresh(session)) return
    let credentials: Exclude<Registration['credentials'], 'signedOut'>
    try {
      credentials = await this.oauth.refresh(registration, idToken, session)
    } catch (error) {
      if (
        error instanceof ChatGPTAuthError &&
        error.code === 'network' &&
        Date.now() < session.expiresAt
      )
        return
      throw error
    }
    await this.replaceSession({ ...registration, credentials })
    if (credentials.session === 'expired') throw new ChatGPTAuthError('auth')
  }

  private async endSession(id: string): Promise<Revocation> {
    const registration = this.find(id)
    if (!registration) return 'confirmed'
    const { clientId, credentials } = registration
    const session = credentials === 'signedOut' ? 'expired' : credentials.session
    const result =
      session !== 'expired' && session.refreshToken
        ? await this.oauth.revoke(clientId, session.refreshToken)
        : (this.#entries.find((entry) => entry.id === id)?.unsavedSignOut ?? 'confirmed')
    await this.replaceSession({ ...registration, credentials: 'signedOut' }, result)
    return result
  }

  private async replaceSession(next: Registration, signOut?: Revocation) {
    try {
      await this.save(next)
    } catch (error) {
      // A rotated or revoked token is unusable even if the disk write fails.
      const entry = this.#entries.find(({ id }) => id === next.id)
      if (entry) {
        entry.registration = next
        if (signOut) entry.unsavedSignOut = signOut
      }
      this.announce()
      throw error
    }
  }

  private find(id: string) {
    const entry = this.#entries.find((saved) => saved.id === id)
    if (entry?.registration === 'locked') throw new ChatGPTAuthError('storage')
    return entry?.registration
  }

  private connection({ id, credentials }: Registration) {
    if (credentials === 'signedOut' || credentials.session === 'expired' || this.signOuts.has(id))
      return { status: 'signedOut' } as const
    const { session, idToken } = credentials
    if (!planScopes.every((scope) => session.scopes.includes(scope)))
      return { status: 'consent' } as const
    return { status: 'ready', session, idToken } as const
  }

  private usableSession(id: string) {
    const registration = this.find(id)
    if (!registration) throw new ChatGPTAuthError('auth')
    const connection = this.connection(registration)
    if (connection.status !== 'ready')
      throw new ChatGPTAuthError(connection.status === 'consent' ? 'consent' : 'auth')
    return { registration, idToken: connection.idToken, session: connection.session }
  }

  private exclusive<T>(id: string, work: () => Promise<T>): Promise<T> {
    const result = (this.queues.get(id) ?? Promise.resolve()).then(work)
    this.queues.set(
      id,
      result.then(
        () => {},
        () => {},
      ),
    )
    return result
  }

  private async read() {
    let text: string
    try {
      text = readFileSync(this.file, 'utf8')
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return
      throw new ChatGPTAuthError('storage')
    }
    let saved: z.infer<typeof fileSchema>
    try {
      saved = fileSchema.parse(JSON.parse(text))
    } catch {
      throw new ChatGPTAuthError('storage')
    }
    if (saved.accounts.length) await this.requireEncryption()
    this.#entries = await Promise.all(saved.accounts.map(unseal))
    this.hostId = saved.hostId
    this.persistRotatedKeys(saved.accounts)
    this.#announced = JSON.stringify(this.accounts())
  }

  private persistRotatedKeys(previous: { sealed: string }[]) {
    if (
      this.hostId &&
      this.#entries.some(({ sealed }, index) => sealed !== previous[index]?.sealed)
    ) {
      try {
        this.write(this.hostId, this.#entries)
      } catch {}
    }
  }

  private async requireEncryption() {
    if (!(await safeStorage.isAsyncEncryptionAvailable().catch(() => false)))
      throw new ChatGPTAuthError('storage')
  }

  private async prepareStorage() {
    await this.requireEncryption()
    const hostId = this.hostId ?? `urn:uuid:${randomUUID()}`
    if (!this.hostId) {
      this.write(hostId, this.#entries)
      this.hostId = hostId
    }
    return hostId
  }

  private async save(registration: Registration, signal?: AbortSignal) {
    const entry = { id: registration.id, sealed: await seal(registration), registration }
    if (signal) assertActive(signal)
    if (!this.hostId) throw new ChatGPTAuthError('storage')
    const entries = this.#entries.some(({ id }) => id === entry.id)
      ? this.#entries.map((saved) => (saved.id === entry.id ? entry : saved))
      : [...this.#entries, entry]
    this.write(this.hostId, entries)
    this.#entries = entries
    this.announce()
  }

  private write(hostId: string, entries: Entry[]) {
    const temporary = `${this.file}.${randomUUID()}.tmp`
    const contents: z.infer<typeof fileSchema> = {
      version: 1,
      hostId,
      accounts: entries.map(({ id, sealed }) => ({ id, sealed })),
    }
    try {
      mkdirSync(this.directory, { recursive: true, mode: 0o700 })
      writeFileSync(temporary, JSON.stringify(contents), { flag: 'wx', mode: 0o600, flush: true })
      renameSync(temporary, this.file)
    } catch {
      try {
        rmSync(temporary, { force: true })
      } catch {}
      throw new ChatGPTAuthError('storage')
    }
  }

  private announce(force = false) {
    const accounts = this.accounts()
    const current = JSON.stringify(accounts)
    if (!force && current === this.#announced) return
    this.#announced = current
    this.onChange(accounts)
  }
}
