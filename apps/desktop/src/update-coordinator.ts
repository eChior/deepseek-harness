/** User-authorized downloads and separate installation of one version-bound Desktop release. */

import { existsSync } from 'node:fs'
import type { EventEmitter } from 'node:events'
import { join } from 'node:path'
import { app } from 'electron'
import electronUpdater, { type AppUpdater, type ProgressInfo, type UpdateInfo, type UpdateCheckResult } from 'electron-updater'
import { gt, valid } from 'semver'
import type { DesktopUpdateState } from './ipc.ts'
import { DesktopUpdateHttpExecutor } from './updates/electron-updater/http-executor.ts'
import { installDesktopUpdateProvider } from './updates/electron-updater/provider.ts'
import { DesktopUpdatePreparationError, downloadFailureDetails } from './update-error.ts'
import type { DesktopUpdateChannel } from './update-channel.ts'
import type { DesktopUpdateConfigVersion } from './update-settings.ts'
import { selectUpdateChannel } from './updates/electron-updater/channel.ts'
import { discardDesktopUpdate } from './updates/electron-updater/discard.ts'
import { resolveReleaseFeed } from './update-source.ts'
import { systemVersion } from './win7-environment.ts'

const { autoUpdater } = electronUpdater

/**
 * Feed the running build should read.
 *
 * Windows 7 cannot run the .NET 10 pipeline the modern build ships, so that lane publishes its
 * own `win7-nightly.yml` next to the regular `nightly.yml`. electron-updater resolves the channel
 * name to `<channel>.yml`, so picking the channel is how a 6.x machine avoids being offered the
 * Windows 10 installer — a mismatch here overwrites the working build and Electron 44 refuses to
 * start on that system.
 */
export function updateChannel(osRelease: string = systemVersion(), platform: string = process.platform): string {
  const legacy = platform === 'win32' && osRelease.startsWith('6.')
  return legacy ? 'win7-nightly' : 'nightly'
}

/**
 * The slice of `electron-updater` this coordinator drives: the flags it sets, the three events it
 * listens for, and the calls it makes. `electron-updater` exports a class that keeps private
 * state, so a test cannot assert a plain emitter to `AppUpdater`; naming the members here keeps
 * the network/platform test boundary typed without an assertion to `unknown`.
 */
export interface DesktopUpdaterAdapter extends Pick<EventEmitter, 'on' | 'off' | 'emit'> {
  /** Whether a check downloads without asking; this coordinator always drives both steps itself. */
  autoDownload: boolean
  /** Whether a quit installs whatever finished downloading; installation stays explicit. */
  autoInstallOnAppQuit: boolean
  /** Release channel reported to the feed. */
  channel: string | null
  /** Whether prerelease versions are eligible. */
  allowPrerelease: boolean
  /** Whether a lower version may replace the installed one. */
  allowDowngrade: boolean
  /** Points the updater at this distribution's release feed. */
  setFeedURL(options: Parameters<AppUpdater['setFeedURL']>[0]): void
  /** Resolves the feed's newest release, or `null` when the updater reports none. */
  checkForUpdates(): Promise<{
    isUpdateAvailable: boolean
    updateInfo: { version: string; releaseNotes?: string | ReadonlyArray<{ version: string; note: string | null }> | null }
    cancellationToken?: UpdateCheckResult['cancellationToken']
  } | null>
  /** Downloads the candidate release and resolves with the verified artefact paths. */
  downloadUpdate(cancellationToken?: UpdateCheckResult['cancellationToken']): Promise<readonly string[]>
  /** Quits the application and starts the downloaded installer. */
  quitAndInstall(isSilent?: boolean, isForceRunAfter?: boolean): void
}

/** The packaged updater, viewed through the adapter the coordinator drives. */
const packagedUpdater: DesktopUpdaterAdapter = autoUpdater

/** electron-updater's class supplies members the coordinator does not drive, such as discard internals. */
function asAppUpdater(updater: DesktopUpdaterAdapter): AppUpdater {
  return updater as AppUpdater
}

/** Owns one updater target until its download and installation settle. */
export class DesktopUpdateCoordinator {
  private current: DesktopUpdateState = { phase: 'idle' }
  private release: { kind: 'none' } | { kind: 'checked' | 'downloaded' | 'handed-off'; version: string } = { kind: 'none' }
  private notes: string | undefined
  private disposed = false
  private generation = 0
  private switching = 0
  private downloadGeneration = 0
  private switchTail: Promise<void> = Promise.resolve()
  private cancellation: UpdateCheckResult['cancellationToken']
  private configurationError: 'startup' | 'cleanup' | undefined
  private checkOperation: Promise<DesktopUpdateState> | undefined
  private downloadOperation: Promise<DesktopUpdateState> | undefined
  private installOperation: Promise<DesktopUpdateState> | undefined

  private readonly onProgress = (progress: ProgressInfo): void => {
    if (this.downloadGeneration !== this.generation || this.downloadOperation === undefined || this.downloaded) return
    const percent = Math.min(100, Math.max(0, progress.percent))
    this.setState({ phase: percent >= 100 ? 'verifying' : 'downloading', ...this.target(), percent })
  }

  private readonly onDownloaded = (info: UpdateInfo): void => {
    if (this.downloadGeneration !== this.generation || this.downloadOperation === undefined || info.version !== this.candidate) return
    this.release = { kind: 'downloaded', version: info.version }
  }

  private readonly onError = (error: Error): void => {
    // Check/download promises own their failures. Installation can fail after quitAndInstall returns.
    if (this.current.phase === 'installing') {
      this.setState(this.failure(error, 'install'))
    }
  }

  /**
   * @param publish - Receives observable states for every Desktop window.
   * @param beforeRestart - Completes task authorization, admission locking, and owned-process shutdown.
   * @param updater - Process-owned Electron updater, replaceable at the network/platform test boundary.
   * @param enabled - Whether this process has a packaged update source.
   * @param currentVersion - Actual installed application version.
   * @param downloadResult - Once per completed download attempt, including platform preparation failures.
   * @param channel - Initial runtime channel; omitted test/local callers retain nightly.
   * @param discard - Clears settled library targets and platform resources before another channel is used.
   * @param feedState - Samples current settings config generation, unlock status, and bundled dsh version for feed headers.
   * @param releaseFeed - Resolves this distribution's Gitea release download directory before each check.
   */
  constructor(
    private readonly publish: (state: DesktopUpdateState) => DesktopUpdateState,
    private readonly beforeRestart: () => Promise<boolean>,
    private readonly updater: DesktopUpdaterAdapter = packagedUpdater,
    private readonly enabled: () => boolean = () => app.isPackaged && existsSync(join(process.resourcesPath, 'app-update.yml')),
    private readonly currentVersion: () => string = () => app.getVersion(),
    private readonly downloadResult?: (success: boolean, reason?: string) => void,
    private channel: DesktopUpdateChannel = 'nightly',
    private readonly discard: (updater: AppUpdater) => Promise<void> = discardDesktopUpdate,
    private readonly feedState?: () => {
      readonly configVersion: DesktopUpdateConfigVersion
      readonly unlocked: boolean
      readonly bundledDshVersion?: string
    },
    private readonly releaseFeed: () => Promise<string> = () => resolveReleaseFeed(),
  ) {
    if (updater === packagedUpdater) {
      // electron-updater omits this internal transport property from its public declarations.
      // Real-Electron qualification exercises the pinned dependency integration.
      const transportOwner = updater as DesktopUpdaterAdapter & { httpExecutor: DesktopUpdateHttpExecutor }
      transportOwner.httpExecutor = new DesktopUpdateHttpExecutor(
        Number(process.env.DSH_DESKTOP_UPDATE_HTTP_IDLE_TIMEOUT_MS ?? 60_000),
        (authInfo, callback) => { updater.emit('login', authInfo, callback) },
      )
      installDesktopUpdateProvider(asAppUpdater(updater), () => {
        const state = this.feedState?.()
        const clientVersion = this.currentVersion()
        return {
          configVersion: state?.configVersion ?? '0',
          channel: this.channel,
          channelSource: state?.unlocked === true ? 'explicit' : 'default',
          clientVersion,
          bundledDshVersion: state?.bundledDshVersion ?? clientVersion,
        }
      })
    }
    this.updater.autoDownload = false
    this.updater.autoInstallOnAppQuit = false
    this.applyChannel(channel)
    this.updater.on('download-progress', this.onProgress)
    this.updater.on('update-downloaded', this.onDownloaded)
    this.updater.on('error', this.onError)
  }

  /** Latest observable state; complete download identity remains main-process-owned. */
  get state(): DesktopUpdateState { return this.current }

  /** Reason ordinary updates are suspended, independently of the last operation result. */
  get configurationFailure(): 'startup' | 'cleanup' | undefined { return this.configurationError }

  /** Selected runtime channel, including while a new feed is being checked. */
  get selectedChannel(): DesktopUpdateChannel { return this.channel }

  /** Revision captured by confirmations so channel changes invalidate old user actions. */
  get revision(): number { return this.generation }

  /**
   * Suspend ordinary updates when settings or previous-target cleanup are invalid.
   * @param detail - File path and safe diagnostic, without document contents.
   * @param reason - Startup validation or retirement of a previous target.
   */
  suspendConfiguration(detail: string, reason: 'startup' | 'cleanup' = 'startup'): void {
    this.configurationError = reason
    this.setState({ phase: 'error', failedOperation: 'configuration', message: detail })
  }

  /**
   * Persist a UI choice, retire the old target, and check the selected feed.
   * Accepted choices serialize; installation cannot start while any choice is pending.
   * Persistence failure leaves the previous channel and target intact. Cleanup failure
   * suspends updates until another explicit switch successfully retires the target.
   * @param channel - Validated UI choice.
   * @param persist - Atomic settings save; rejects before a choice is applied on failure.
   * @returns Whether the selection changed; healthy repeated choices preserve the current operation.
   */
  switchChannel(
    channel: DesktopUpdateChannel,
    persist: () => Promise<void>,
  ): Promise<'applied' | 'unchanged'> {
    this.assertLive()
    if (this.installOperation !== undefined || this.current.phase === 'installing' || this.release.kind === 'handed-off') {
      return Promise.reject(new Error('desktop update: installation is in progress'))
    }
    this.switching++
    const operation = this.switchTail.then(async () => {
      this.assertLive()
      if (channel === this.channel && this.configurationError === undefined) return 'unchanged' as const
      await persist()
      this.generation++
      this.cancellation?.cancel()
      await Promise.allSettled([this.checkOperation, this.downloadOperation])
      this.assertLive()
      this.release = { kind: 'none' }
      this.cancellation = undefined
      try { await this.discard(asAppUpdater(this.updater)) } catch (error) {
        this.suspendConfiguration('desktop update: could not retire the previous update', 'cleanup')
        throw error
      }
      this.channel = channel
      this.applyChannel(channel)
      this.configurationError = undefined
      this.setState({ phase: 'checking' })
      const result = await this.doCheck()
      if (result.phase === 'error') this.setState(result)
      return 'applied' as const
    }).finally(() => { this.switching-- })
    this.switchTail = operation.then(() => {}).catch(() => { /* The caller reports this selection's failure; later choices may retry. */ })
    return operation
  }

  /**
   * Check metadata without downloading, joining any current check.
   * @param manual - Whether a failed check must remain visible in the status indicator.
   * @returns The check result, including a silent automatic failure when applicable.
   */
  async check(manual = false): Promise<DesktopUpdateState> {
    this.assertLive()
    if (this.configurationError !== undefined || this.switching > 0
      || this.downloadOperation !== undefined || this.installOperation !== undefined || this.downloaded) return this.current
    if (!manual && this.current.phase === 'error' && this.current.failedOperation === 'download') return this.current
    this.checkOperation ??= Promise.resolve().then(() => this.doCheck())
      .finally(() => { this.checkOperation = undefined })
    const result = await this.checkOperation
    if (manual && result.phase === 'error') this.setState(result)
    return result
  }

  /**
   * @param version - Version shown in the user's download confirmation.
   * @param revision - Revision captured by the download confirmation; omitted uses the current target.
   * @returns Download readiness or failure, without authorizing installation.
   */
  async download(version: string, revision = this.generation): Promise<DesktopUpdateState> {
    this.assertLive()
    if (revision !== this.generation || this.configurationError !== undefined || this.switching > 0) return this.current
    if (this.downloaded || this.installOperation !== undefined) return this.current
    const generation = this.generation
    this.downloadGeneration = generation
    this.downloadOperation ??= Promise.resolve().then(async () => {
      await this.checkOperation
      if (generation !== this.generation) return this.current
      this.assertLive()
      if (this.candidate === undefined) throw new Error('desktop update: no checked update is available')
      if (version !== this.candidate) throw new Error('desktop update: download confirmation is stale')
      this.setState({ phase: 'downloading', ...this.target(), percent: 0 })
      try {
        await this.updater.downloadUpdate(this.cancellation)
        if (generation !== this.generation || this.disposed) return this.current
        if (!this.downloaded) throw new Error('desktop update: platform preparation did not report readiness')
        this.downloadResult?.(true)
        return this.setState({ phase: 'ready', ...this.target() })
      } catch (error) {
        if (generation !== this.generation || this.disposed) return this.current
        this.release = { kind: 'checked', version }
        this.downloadResult?.(false, error instanceof DesktopUpdatePreparationError ? error.kind : 'download_failed')
        return this.setState(this.failure(error, 'download'))
      }
    }).finally(() => { this.downloadOperation = undefined })
    return this.downloadOperation
  }

  /**
   * Install a prepared target after a separate user confirmation.
   * @param version - Exact version displayed in the confirmation, never a renderer-selected URL.
   * @param revision - Revision captured when the confirmation began; omitted uses the current target.
   * @returns Installation handoff or a recoverable preparation error.
   */
  async install(version: string, revision = this.generation): Promise<DesktopUpdateState> {
    this.assertLive()
    if (revision !== this.generation) return this.current
    if (this.configurationError !== undefined || this.switching > 0) throw new Error('desktop update: channel selection is not ready')
    if (!this.downloaded || this.downloadOperation !== undefined || version !== this.candidate) throw new Error('desktop update: confirmed target is not ready')
    this.installOperation ??= Promise.resolve().then(async () => {
      this.setState({ phase: 'installing', ...this.target() })
      try {
        if (!await this.beforeRestart()) return this.setState({ phase: 'ready', ...this.target() })
        this.assertLive()
        this.release = { kind: 'handed-off', version }
        // A silent install leaves no window on screen between this process exiting and the
        // app reopening, so the user cannot tell whether the install is running or stuck.
        // The builder ships a non-oneClick NSIS wizard, so an interactive install shows its
        // own progress and completion page while the app is gone.
        this.updater.quitAndInstall(false, true)
        return this.current
      } catch (error) {
        if (this.current.phase === 'error' && this.current.failedOperation === 'install') return this.current
        return this.setState(this.failure(error, 'install'))
      }
    }).finally(() => { this.installOperation = undefined })
    return this.installOperation
  }

  /** Remove owned listeners and prevent pending library operations from publishing into closed UI. */
  dispose(): void {
    this.disposed = true
    this.updater.off('download-progress', this.onProgress)
    this.updater.off('update-downloaded', this.onDownloaded)
    // Pending updater promises can still emit EventEmitter errors during shutdown.
    void Promise.allSettled([this.checkOperation, this.downloadOperation, this.installOperation, this.switchTail])
      .then(() => { this.updater.off('error', this.onError) })
  }

  /**
   * Apply the 0.3.0 channel flags, then pin a Windows 7 machine to its own 6.x feed.
   * @param channel - Selected settings channel.
   */
  private applyChannel(channel: DesktopUpdateChannel): void {
    selectUpdateChannel(asAppUpdater(this.updater), channel)
    const legacy = updateChannel()
    if (legacy === 'win7-nightly') this.updater.channel = legacy
  }

  /** Channel name requested from the feed; Windows 7 keeps its legacy lane regardless of settings. */
  private feedChannel(): string {
    const legacy = updateChannel()
    return legacy === 'win7-nightly' ? legacy : this.channel
  }

  private get candidate(): string | undefined { return this.release.kind === 'none' ? undefined : this.release.version }

  private get downloaded(): boolean { return this.release.kind === 'downloaded' || this.release.kind === 'handed-off' }

  private assertLive(): void {
    if (this.disposed) throw new Error('desktop update: coordinator is disposed')
  }

  private setState(state: DesktopUpdateState): DesktopUpdateState {
    if (!this.disposed) {
      this.current = state
      this.publish(state)
    }
    return state
  }

  private failure(error: unknown, failedOperation: 'check' | 'download' | 'install'): DesktopUpdateState {
    return { phase: 'error', ...this.target(), failedOperation,
      message: error instanceof Error ? error.message : String(error),
      ...(failedOperation === 'download' ? downloadFailureDetails(error) : {}),
      ...(error instanceof DesktopUpdatePreparationError ? {
        preparationFailure: error.kind,
        ...(error.technicalDetails === undefined ? {} : { technicalDetails: error.technicalDetails }),
      } : {}) }
  }

  private target(): { version?: string; releaseNotes?: string } {
    return this.candidate === undefined ? {} : {
      version: this.candidate,
      ...(this.notes === undefined ? {} : { releaseNotes: this.notes }),
    }
  }

  private async doCheck(): Promise<DesktopUpdateState> {
    const generation = this.generation
    try {
      this.assertLive()
      if (!this.enabled()) throw new Error('desktop update: this application has no packaged update source')
      // The packaged feed points at the public origin; this distribution publishes to its own
      // repository and Gitea serves each release from the tag directory, so re-point first.
      this.updater.setFeedURL({ provider: 'generic', url: await this.releaseFeed(), channel: this.feedChannel() })
      const result = await this.updater.checkForUpdates()
      if (generation !== this.generation || this.disposed) return this.current
      if (result === null) throw new Error('desktop update: no check result was returned')
      this.cancellation = result.cancellationToken
      const version = result.updateInfo.version
      if (valid(version) === null) throw new Error('desktop update: feed version is invalid')
      this.release = result.isUpdateAvailable && gt(version, this.currentVersion())
        ? { kind: 'checked', version } : { kind: 'none' }
      this.notes = typeof result.updateInfo.releaseNotes === 'string' && result.updateInfo.releaseNotes.trim() !== ''
        ? result.updateInfo.releaseNotes : undefined
      return this.setState(this.candidate === undefined
        ? { phase: 'idle' }
        : { phase: 'available', ...this.target() })
    } catch (error) {
      if (generation !== this.generation || this.disposed) return this.current
      return this.failure(error, 'check')
    }
  }
}
