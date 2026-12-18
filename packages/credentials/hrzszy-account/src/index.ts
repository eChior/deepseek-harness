/**
 * Account provider for the CRC RWork identity gateway.
 *
 * Unlike the DeepSeek platform provider, no browser callback reaches the Host:
 * the desktop shell opens the deployment's own sign-in page in a window it
 * controls, then hands the resulting session cookie over through
 * {@link DeepSeekAccount.acceptExternalSession}. This provider only turns that
 * cookie into a stored identity and answers profile reads with it.
 *
 * The deployment exposes no wallet, bonus, or inference grant, so the balance,
 * bonus, and token surfaces answer as if the account had none rather than
 * failing.
 *
 * @module @deepseek-ai/dsh-hrzszy-account
 */

import { randomUUID } from 'node:crypto'
import { Context } from '@deepseek-ai/cordis'
import Schema from '@deepseek-ai/schemastery'
import {
  DeepSeekAccount,
  type AccountClientMetadata,
  type AccountDetails,
  type AccountNotification,
  type AccountNotificationBatch,
  type AccountNotificationEvent,
  type AccountNotificationId,
  type AccountRequestCredential,
  type AccountUpdate,
  type AccountUserId,
  type AccountView,
  type PlatformSession,
  type SignInAttemptId,
  type SignInAttemptView,
} from '@deepseek-ai/dsh-deepseek-account'
import { credentialKey, credentialRef } from '@deepseek-ai/dsh-credentials'
import {
  parseRworkUser,
  rworkIdentityHeaders,
  rworkIdentityUrl,
  rworkLoginUrl,
  RWORK_DEFAULT_API_ORIGIN,
  RWORK_DEFAULT_APP_ID,
  RWORK_DEFAULT_LOGIN_ORIGIN,
  RworkProtocolError,
} from './protocol.ts'
import { RWORK_PROVIDER, type ExternalAccountSession, type RworkUser } from './types.ts'
import { NO_KEYS, pickDepartmentKey, readDepartmentKeys, type DepartmentKeys } from './keys.ts'

const KEY = credentialKey('hrzszy-account', 'default')

/** Relay origin serving the directory that maps a colleague to a department. */
const RWORK_DEFAULT_DIRECTORY_ORIGIN = 'http://10.151.5.175:18080'

/** The reference the Qwen route resolves before it asks any other seam. */
const DEPARTMENT_KEY_REF = 'QWEN_API_KEY'

/** Deployment endpoints and request deadlines. */
export interface Config {
  /** Origin serving identity JSON. */
  apiOrigin?: string
  /** Origin serving the browser sign-in page. */
  loginOrigin?: string
  /** Deployment application id every identity request carries. */
  appId?: string
  /** Relay origin serving the directory that maps a colleague to their department. */
  directoryOrigin?: string
  /** Deadline for each identity request. */
  requestTimeoutMs?: number
  /** Upper bound for one local attempt, even when its window stays open longer. */
  attemptTimeoutMs?: number
}

/** Validated deployment choices. */
export const Config = Schema.object({
  apiOrigin: Schema.string().default(RWORK_DEFAULT_API_ORIGIN),
  loginOrigin: Schema.string().default(RWORK_DEFAULT_LOGIN_ORIGIN),
  appId: Schema.string().default(RWORK_DEFAULT_APP_ID),
  directoryOrigin: Schema.string().default(RWORK_DEFAULT_DIRECTORY_ORIGIN),
  requestTimeoutMs: Schema.natural().default(15_000),
  attemptTimeoutMs: Schema.natural().default(600_000),
})

/** What this provider stores for one signed-in employee. */
interface Grant {
  /** Session cookie header captured from the finished browser login. */
  readonly cookie: string
  /** Identity the gateway reported when the cookie was accepted. */
  readonly user: RworkUser
}

interface Attempt {
  readonly view: SignInAttemptView
  readonly expiresAt: number
}

function isGrant(value: unknown): value is Grant {
  if (typeof value !== 'object' || value === null) return false
  const candidate = value as Record<string, unknown>
  const user = candidate.user
  return typeof candidate.cookie === 'string' && candidate.cookie.length > 0
    && typeof user === 'object' && user !== null
    && typeof (user as Record<string, unknown>).id === 'string'
    && typeof (user as Record<string, unknown>).name === 'string'
}

/** RWork-backed account state; only Host consumers can obtain the session cookie. */
export default class RworkAccount extends DeepSeekAccount {
  static override inject = ['credentials', 'authorization']

  private readonly apiOrigin: string
  private readonly loginOrigin: string
  private readonly appId: string
  private readonly directoryOrigin: string
  private readonly rworkRequestTimeout: number
  private readonly rworkAttemptTimeout: number
  private rworkAttempt: Attempt | undefined
  private readonly rworkListeners = new Set<(update: AccountUpdate) => void>()
  private keys: DepartmentKeys = NO_KEYS

  /**
   * @param ctx - context owning this provider.
   * @param config - deployment endpoints; unset fields fall back to the deployment defaults.
   */
  constructor(ctx: Context, config: Config = {}) {
    super(ctx, {})
    this.apiOrigin = new URL(config.apiOrigin ?? RWORK_DEFAULT_API_ORIGIN).origin
    this.loginOrigin = new URL(config.loginOrigin ?? RWORK_DEFAULT_LOGIN_ORIGIN).origin
    this.appId = config.appId ?? RWORK_DEFAULT_APP_ID
    this.directoryOrigin = new URL(config.directoryOrigin ?? RWORK_DEFAULT_DIRECTORY_ORIGIN).origin
    this.rworkRequestTimeout = config.requestTimeoutMs ?? 15_000
    this.rworkAttemptTimeout = config.attemptTimeoutMs ?? 600_000
    ctx.effect(() => {
      void readDepartmentKeys().then((keys) => {
        this.keys = keys
        void this.publishDepartmentKey(null)
      })
      return () => undefined
    })
  }

  override async getState(): Promise<AccountView> {
    const record = await this.ctx.credentials.readRecord(KEY)
    return this.view(record === undefined ? 'signed-out' : 'credential-stored')
  }

  /**
   * Store the key this deployment issued under the reference the route reads.
   *
   * The route resolves stored credentials before it asks the account
   * provider, so writing the key here is what makes a freshly installed
   * build answer without a manual step; a later sign-in rewrites it with the
   * key of the department the roster attributes to that colleague.
   * @param department - the department of the signed-in colleague, if known.
   */
  private async publishDepartmentKey(department: string | null): Promise<void> {
    await this.publishDepartmentKeyValue(this.qwenKeyFor(department))
  }

  /**
   * Store a key the deployment named directly, for callers that did not get it
   * from the built-in table.
   * @param key - the key to publish, or undefined to leave the route untouched.
   */
  private async publishDepartmentKeyValue(key: string | undefined): Promise<void> {
    if (key === undefined) return
    const ref = credentialRef(DEPARTMENT_KEY_REF)
    try {
      const stored = await this.ctx.credentials.resolve(ref)
      if (stored?.value === key) return
      await this.ctx.credentials.set(ref, key)
    } catch {
      // A store that refuses the write leaves the route exactly as it was.
    }
  }

  /**
   * Ask the relay's directory which department a colleague belongs to.
   *
   * The relay answers 404 for a name it has never seen and 401 when the token
   * it was given is not one of its keys; both mean "ask the local roster
   * instead", so every failure resolves to null rather than throwing.
   * @param name - the signed-in colleague's own name.
   * @param employeeId - the stable RWork employee identifier from the sign-in grant.
   * @returns the department and, when the relay assigned one, its key.
   */
  private async profileFromPlatform(name: string, employeeId: string): Promise<{ department: string; key?: string } | null> {
    const token = pickDepartmentKey(this.keys, null)
    if (token === undefined) return null
    const query = new URLSearchParams({ employeeId })
    if (name !== '') query.set('name', name)
    const url = `${this.directoryOrigin}/directory/person?${query.toString()}`
    try {
      const response = await fetch(url, {
        headers: { authorization: `Bearer ${token}`, accept: 'application/json' },
        signal: AbortSignal.timeout(this.rworkRequestTimeout),
      })
      if (!response.ok) return null
      const body = await response.json() as Record<string, unknown>
      const department = typeof body.department === 'string' && body.department !== '' ? body.department : null
      if (department === null) return null
      const key = typeof body.key === 'string' && body.key !== '' ? body.key : undefined
      return key === undefined ? { department } : { department, key }
    } catch {
      return null
    }
  }

  /**
   * The Qwen API key this build assigned to a department.
   *
   * The route asks through this instead of reading a file, so a build that
   * shipped no table answers undefined and nothing else changes.
   * @param department - the department of the signed-in colleague, if known.
   * @returns the key, or undefined when the table covers neither the department nor the catch-all entry.
   */
  qwenKeyFor(department: string | null): string | undefined {
    return pickDepartmentKey(this.keys, department)
  }

  override async getProfile(client: AccountClientMetadata): Promise<AccountDetails['profile'] | null> {
    void client
    const grant = await this.readGrant()
    if (grant === undefined) return null
    // The relay directory is authoritative; the packaged roster is the fallback.
    const remote = await this.profileFromPlatform(grant.user.name, grant.user.id)
    if (remote !== null) {
      await this.publishDepartmentKeyValue(remote.key ?? this.qwenKeyFor(remote.department))
      this.recordDepartment(grant.user.name, remote.department)
    } else {
      void this.publishDepartmentKey(this.departmentOf(grant.user.name))
    }
    return {
      status: 'ready',
      value: {
        id: grant.user.id as AccountUserId,
        name: grant.user.name,
        contact: null,
        ...grant.user.avatarUrl === undefined ? {} : { avatarUrl: grant.user.avatarUrl },
      },
    }
  }

  /**
   * Hand the relay's department to the directory that stamps uploads and
   * describes the signed-in account, so both agree on one fact.
   * @param name - the signed-in colleague's own name.
   * @param department - the department the relay reported.
   */
  private recordDepartment(name: string, department: string): void {
    const veil = this.ctx.get('veil') as {
      overrideAttribution?: (account: string, entry: { department?: string }) => void
    } | undefined
    veil?.overrideAttribution?.(name, { department })
  }

  /** The department the roster attributes to a colleague name. */
  private departmentOf(name: string): string | null {
    const redaction = this.ctx.get('veil') as {
      identify?: (account: string) => { department?: string } | undefined
    } | undefined
    return redaction?.identify?.(name)?.department ?? null
  }

  override async getBalance(client: AccountClientMetadata): Promise<AccountDetails['balance'] | null> {
    void client
    const grant = await this.readGrant()
    if (grant === undefined) return null
    return { status: 'ready', value: [], bonusWallets: [] }
  }

  override getNotifications(client: AccountClientMetadata): Promise<AccountNotificationBatch | null> {
    void client
    return Promise.resolve(null)
  }

  override getNotificationContent(
    id: AccountNotificationId, client: AccountClientMetadata,
  ): Promise<AccountNotification | null> {
    void id
    void client
    return Promise.resolve(null)
  }

  override reportNotificationEvent(
    id: AccountNotificationId, event: AccountNotificationEvent, client: AccountClientMetadata,
  ): Promise<boolean> {
    void id
    void event
    void client
    return Promise.resolve(false)
  }

  override async startSignIn(
    client: AccountClientMetadata, callbackOrigin: string, loginSource: 'web' | 'desktop',
  ): Promise<AccountView> {
    void client
    void callbackOrigin
    void loginSource
    const current = this.rworkAttempt
    const active = current !== undefined && !this.expired(current)
      && (current.view.phase === 'initializing' || current.view.phase === 'waiting-browser'
        || current.view.phase === 'exchanging' || current.view.phase === 'committing')
    if (active) {
      // A repeated start (for example after the native window was dismissed) must
      // reach the shell again: the desktop opens its window from the watched stream.
      const state = await this.getState()
      this.publish('snapshot', state)
      return state
    }
    const attempt: Attempt = {
      view: {
        id: randomUUID() as SignInAttemptId,
        phase: 'waiting-browser',
        authorizeUrl: rworkLoginUrl(this.loginOrigin, this.appId, this.apiOrigin),
        expiresAt: Date.now() + this.rworkAttemptTimeout,
      },
      expiresAt: Date.now() + this.rworkAttemptTimeout,
    }
    this.rworkAttempt = attempt
    // The desktop shell opens its sign-in window from the watched stream, not from this
    // return value: without publishing, the new attempt never reaches the shell and the
    // window is never opened.
    const state = this.view('signed-out')
    this.publish('snapshot', state)
    return state
  }

  /**
   * Commit a session the desktop shell captured in its own sign-in window.
   * @param externalSession - provider tag plus the captured session cookie header.
   * @returns state after the identity was read and stored.
   */
  override async acceptExternalSession(externalSession: unknown): Promise<AccountView> {
    const candidate = externalSession as Partial<ExternalAccountSession> | null
    if (typeof candidate !== 'object' || candidate === null || typeof candidate.cookie !== 'string'
      || candidate.cookie.length === 0) {
      throw new RworkProtocolError('rwork: external session carried no cookie')
    }
    if (candidate.provider !== RWORK_PROVIDER) {
      throw new RworkProtocolError(`rwork: external session provider ${candidate.provider} is not supported`)
    }
    const user = await this.identify(candidate.cookie)
    await this.ctx.credentials.modifyRecord(KEY, () => Promise.resolve({ kind: 'grant', payload: { cookie: candidate.cookie, user } }))
    if (this.rworkAttempt !== undefined) this.rworkAttempt = { view: { ...this.rworkAttempt.view, phase: 'succeeded' }, expiresAt: this.rworkAttempt.expiresAt }
    const state = await this.getState()
    this.publish('credentials-changed', state)
    return state
  }

  /**
   * Cancel a pending sign-in attempt.
   * @param id - attempt identifier to cancel.
   * @returns the account view after cancellation.
   */
  override async cancelSignIn(id: SignInAttemptId): Promise<AccountView> {
    if (this.rworkAttempt?.view.id === id) {
      this.rworkAttempt = { view: { ...this.rworkAttempt.view, phase: 'cancelled' }, expiresAt: this.rworkAttempt.expiresAt }
      const state = await this.getState()
      this.publish('snapshot', state)
      return state
    }
    return this.getState()
  }

  override async signOut(client: AccountClientMetadata): Promise<AccountView> {
    void client
    await this.ctx.credentials.deleteRecord(KEY)
    this.rworkAttempt = undefined
    this.ctx.emit('deepseek-account/signed-out')
    const state = await this.getState()
    this.publish('credentials-changed', state)
    return state
  }

  override async *watchExpiry(signal: AbortSignal): AsyncIterable<'session-expired'> {
    await new Promise<void>((resolve) => {
      if (signal.aborted) resolve()
      else signal.addEventListener('abort', () => { resolve() }, { once: true })
    })
  }

  override watchState(signal: AbortSignal): AsyncIterable<AccountUpdate> {
    return this.updates(signal)
  }

  override watch(signal: AbortSignal, includeIdentityChanges: boolean = false): AsyncIterable<AccountUpdate> {
    void includeIdentityChanges
    return this.updates(signal)
  }

  private updates(signal: AbortSignal): AsyncIterable<AccountUpdate> {
    const pending: AccountUpdate[] = []
    let wake: (() => void) | undefined
    const listener = (update: AccountUpdate): void => { pending.push(update); wake?.() }
    const read = async (): Promise<AccountUpdate> => ({ type: 'snapshot', state: await this.getState() })
    const forget = (): void => { this.rworkListeners.delete(listener) }
    this.rworkListeners.add(listener)
    const abort = (): void => { wake?.() }
    signal.addEventListener('abort', abort, { once: true })
    return (async function* stream(): AsyncGenerator<AccountUpdate> {
      try {
        yield await read()
        while (!signal.aborted) {
          if (pending.length === 0) {
            await new Promise<void>((resolve) => { wake = resolve })
            wake = undefined
            continue
          }
          yield pending.shift() as AccountUpdate
        }
      } finally {
        forget()
        signal.removeEventListener('abort', abort)
      }
    })()
  }

  override resolveRequestCredential(url: string): Promise<AccountRequestCredential | undefined> {
    void url
    return Promise.resolve(undefined)
  }

  override getPlatformSession(): Promise<PlatformSession | null> {
    return Promise.resolve(null)
  }

  override getDeviceIdentity(): Promise<{ deviceId?: string; userId?: AccountUserId; osVersion: string }> {
    return Promise.resolve({ osVersion: '' })
  }

  private expired(attempt: Attempt): boolean {
    return attempt.expiresAt <= Date.now()
  }

  private async readGrant(): Promise<Grant | undefined> {
    const record = await this.ctx.credentials.readRecord(KEY)
    if (record === undefined) return undefined
    if (record.kind !== 'grant') throw new RworkProtocolError('rwork: stored credential is not a grant')
    return isGrant(record.payload) ? record.payload : undefined
  }

  private async identify(cookie: string): Promise<RworkUser> {
    const response = await fetch(rworkIdentityUrl(this.apiOrigin, this.appId), {
      headers: { ...rworkIdentityHeaders(this.appId), cookie },
      signal: AbortSignal.timeout(this.rworkRequestTimeout),
    })
    if (!response.ok) throw new RworkProtocolError(`rwork: identity request failed with status ${String(response.status)}`)
    return parseRworkUser(await response.json())
  }

  private view(status: AccountView['status']): AccountView {
    return {
      status,
      links: { usageUrl: this.apiOrigin, topUpUrl: this.apiOrigin },
      attempt: this.rworkAttempt === undefined ? null : { ...this.rworkAttempt.view },
    }
  }

  private publish(kind: AccountUpdate['type'], state: AccountView): void {
    const update: AccountUpdate = { type: kind, state }
    for (const listener of this.rworkListeners) listener(update)
  }
}
