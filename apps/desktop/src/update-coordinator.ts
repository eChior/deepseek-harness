/** User-authorized downloads and separate installation of one version-bound Desktop release. */

import { existsSync } from 'node:fs'
import type { EventEmitter } from 'node:events'
import { join } from 'node:path'
import { app } from 'electron'
import electronUpdater, { type AppUpdater, type ProgressInfo, type UpdateInfo } from 'electron-updater'
import { gt, valid } from 'semver'
import type { DesktopUpdateState } from './ipc.ts'
import { DesktopUpdateHttpExecutor } from './update-http-executor.ts'
import { DesktopUpdatePreparationError } from './update-error.ts'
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
  } | null>
  /** Downloads the candidate release and resolves with the verified artefact paths. */
  downloadUpdate(): Promise<readonly string[]>
  /** Quits the application and starts the downloaded installer. */
  quitAndInstall(isSilent?: boolean, isForceRunAfter?: boolean): void
}

/** The packaged updater, viewed through the adapter the coordinator drives. */
const packagedUpdater: DesktopUpdaterAdapter = autoUpdater

/** Owns one updater target until its download and installation settle. */
export class DesktopUpdateCoordinator {
  private current: DesktopUpdateState = { phase: 'idle' }
  private candidate: string | undefined
  private notes: string | undefined
  private downloaded = false
  private disposed = false
  private checkOperation: Promise<DesktopUpdateState> | undefined
  private downloadOperation: Promise<DesktopUpdateState> | undefined
  private installOperation: Promise<DesktopUpdateState> | undefined

  private readonly onProgress = (progress: ProgressInfo): void => {
    if (this.downloadOperation === undefined || this.downloaded) return
    const percent = Math.min(100, Math.max(0, progress.percent))
    this.setState({ phase: percent >= 100 ? 'verifying' : 'downloading', ...this.target(), percent })
  }

  private readonly onDownloaded = (info: UpdateInfo): void => {
    if (this.downloadOperation === undefined || info.version !== this.candidate) return
    this.downloaded = true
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
   */
  constructor(
    private readonly publish: (state: DesktopUpdateState) => DesktopUpdateState,
    private readonly beforeRestart: () => Promise<boolean>,
    private readonly updater: DesktopUpdaterAdapter = packagedUpdater,
    private readonly enabled: () => boolean = () => app.isPackaged && existsSync(join(process.resourcesPath, 'app-update.yml')),
    private readonly currentVersion: () => string = () => app.getVersion(),
    private readonly downloadResult?: (success: boolean, reason?: string) => void,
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
    }
    this.updater.autoDownload = false
    this.updater.autoInstallOnAppQuit = false
    this.updater.channel = updateChannel()
    this.updater.allowPrerelease = true
    // Selecting a channel can enable downgrade in electron-updater.
    this.updater.allowDowngrade = false
    this.updater.on('download-progress', this.onProgress)
    this.updater.on('update-downloaded', this.onDownloaded)
    this.updater.on('error', this.onError)
  }

  /** Latest observable state; complete download identity remains main-process-owned. */
  get state(): DesktopUpdateState { return this.current }

  /**
   * Check metadata without downloading, joining any current check.
   * @param manual - Whether a failed check must remain visible in the status indicator.
   * @returns The check result, including a silent automatic failure when applicable.
   */
  async check(manual = false): Promise<DesktopUpdateState> {
    this.assertLive()
    if (this.downloadOperation !== undefined || this.installOperation !== undefined || this.downloaded) return this.current
    if (!manual && this.current.phase === 'error' && this.current.failedOperation === 'download') return this.current
    this.checkOperation ??= Promise.resolve().then(() => this.doCheck())
      .finally(() => { this.checkOperation = undefined })
    const result = await this.checkOperation
    if (manual && result.phase === 'error') this.setState(result)
    return result
  }

  /**
   * @param version - Version shown in the user's download confirmation.
   * @returns Download readiness or failure, without authorizing installation.
   */
  async download(version: string): Promise<DesktopUpdateState> {
    this.assertLive()
    if (this.downloaded || this.installOperation !== undefined) return this.current
    this.downloadOperation ??= Promise.resolve().then(async () => {
      await this.checkOperation
      this.assertLive()
      if (this.candidate === undefined) throw new Error('desktop update: no checked update is available')
      if (version !== this.candidate) throw new Error('desktop update: download confirmation is stale')
      this.setState({ phase: 'downloading', ...this.target(), percent: 0 })
      try {
        await this.updater.downloadUpdate()
        if (!this.downloaded) throw new Error('desktop update: platform preparation did not report readiness')
        this.downloadResult?.(true)
        return this.setState({ phase: 'ready', ...this.target() })
      } catch (error) {
        this.downloaded = false
        this.downloadResult?.(false, error instanceof DesktopUpdatePreparationError ? error.kind : 'download_failed')
        return this.setState(this.failure(error, 'download'))
      }
    }).finally(() => { this.downloadOperation = undefined })
    return this.downloadOperation
  }

  /**
   * Install a prepared target after a separate user confirmation.
   * @param version - Exact version displayed in the confirmation, never a renderer-selected URL.
   * @returns Installation handoff or a recoverable preparation error.
   */
  async install(version: string): Promise<DesktopUpdateState> {
    this.assertLive()
    if (!this.downloaded || this.downloadOperation !== undefined || version !== this.candidate) throw new Error('desktop update: confirmed target is not ready')
    this.installOperation ??= Promise.resolve().then(async () => {
      this.setState({ phase: 'installing', ...this.target() })
      try {
        if (!await this.beforeRestart()) return this.setState({ phase: 'ready', ...this.target() })
        this.assertLive()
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
    void Promise.allSettled([this.checkOperation, this.downloadOperation, this.installOperation])
      .then(() => { this.updater.off('error', this.onError) })
  }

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
    try {
      this.assertLive()
      if (!this.enabled()) throw new Error('desktop update: this application has no packaged update source')
      // The packaged feed points at the public origin; this distribution publishes to its own
      // repository and Gitea serves each release from the tag directory, so re-point first.
      this.updater.setFeedURL({ provider: 'generic', url: await this.releaseFeed(), channel: updateChannel() })
      const result = await this.updater.checkForUpdates()
      if (result === null) throw new Error('desktop update: no check result was returned')
      const version = result.updateInfo.version
      if (valid(version) === null) throw new Error('desktop update: feed version is invalid')
      this.candidate = result.isUpdateAvailable && gt(version, this.currentVersion()) ? version : undefined
      this.notes = typeof result.updateInfo.releaseNotes === 'string' && result.updateInfo.releaseNotes.trim() !== ''
        ? result.updateInfo.releaseNotes : undefined
      return this.setState(this.candidate === undefined
        ? { phase: 'idle' }
        : { phase: 'available', ...this.target() })
    } catch (error) {
      return this.failure(error, 'check')
    }
  }
}
