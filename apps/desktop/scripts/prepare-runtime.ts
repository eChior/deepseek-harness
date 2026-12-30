/** Prepare Desktop resources and publish their versions after every preparation stage succeeds. */

import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { parseArgs } from 'node:util'
import { downloadArtifact } from '@electron/get'
import extractZip from 'extract-zip'
import { readPrimaryRuntime } from '../../../packages/skill/tool-workspace-dependencies/src/index.ts'
import { desktopTargetPlatform, preparedElectronExecutable, resolveDesktopBuildTarget, resolveDesktopTargetBuildPaths } from './desktop-build-paths.mjs'
import { packagingStep } from './packaging-step.mjs'
import { preparePrimaryRuntime } from './prepare-primary-runtime.ts'
import { prepareDesktopCli } from './prepare-cli.ts'
import { prepareCommandLink } from './prepare-command-link.ts'

const BUILD_PATHS = resolveDesktopTargetBuildPaths()
const RUNTIME_ROOT = BUILD_PATHS.runtime

type DesktopTarget = ReturnType<typeof desktopTargetPlatform>

/**
 * Download the pinned Electron distribution, retrying transport failures.
 *
 * The download is one ~110 MB GET from GitHub's release CDN, and it fails often enough to cost
 * a build: the failure arrives as a bare `TypeError: fetch failed` from undici, with no status
 * code to tell a dropped connection from a missing asset. Retrying is therefore the only
 * available response, and the last attempt is the one whose error is reported.
 * @param version - Electron version from the workspace manifest.
 * @param platform - Target platform.
 * @param arch - Target architecture.
 * @returns Path to the downloaded archive.
 */
async function downloadElectron(
  version: string,
  platform: 'darwin' | 'linux' | 'win32',
  arch: 'arm64' | 'x64',
): Promise<string> {
  const attempts = 4
  let last: unknown
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      return await downloadArtifact({ version, platform, arch, artifactName: 'electron', cacheRoot: BUILD_PATHS.downloads })
    } catch (error) {
      last = error
      const detail = error instanceof Error ? error.message : String(error)
      process.stderr.write(`desktop runtime: electron download attempt ${attempt}/${attempts} failed: ${detail}\n`)
      if (attempt < attempts) {
        await new Promise<void>((resolve) => { setTimeout(resolve, 5_000 * attempt) })
      }
    }
  }
  throw last instanceof Error ? last : new Error(`desktop runtime: electron download failed: ${String(last)}`)
}

/** Extract the target Electron distribution and return its embedded Node version. */
async function prepareElectron({ platform, arch }: DesktopTarget): Promise<string> {
  const require = createRequire(import.meta.url)
  const { version } = require('electron/package.json') as { version: string }
  // Windows 7 build: DSH_WIN7_ELECTRON_ARCHIVE names a patched Electron zip, and
  // DSH_WIN7_ELECTRON_DIST names an already unpacked tree; either one skips the download.
  const localElectron = process.env.DSH_WIN7_ELECTRON_ARCHIVE
  const electronDist = process.env.DSH_WIN7_ELECTRON_DIST
  const reuseElectron = localElectron !== undefined && localElectron !== ''
  const reuseDist = electronDist !== undefined && electronDist !== ''
  const archive = reuseElectron
    ? String(localElectron)
    : reuseDist
      ? ''
      : await packagingStep(process.env.DSH_DESKTOP_PACKAGING_RUN_DIR, 'download:electron',
        () => downloadElectron(version, platform, arch))
  rmSync(BUILD_PATHS.electron, { recursive: true, force: true })
  if (reuseDist) {
    await packagingStep(process.env.DSH_DESKTOP_PACKAGING_RUN_DIR, 'copy:electron',
      async () => { cpSync(electronDist as string, BUILD_PATHS.electron, { recursive: true }) })
  } else {
    await packagingStep(process.env.DSH_DESKTOP_PACKAGING_RUN_DIR, 'extract:electron', () => extractZip(archive, { dir: BUILD_PATHS.electron }))
  }
  const executable = preparedElectronExecutable(BUILD_PATHS.electron, platform)
  // A Windows host may not run the target CPU. The workspace Electron is the same release and embeds the same Node, but
  // the Windows 7 build installs it without its binary, so a build for the host's own CPU asks the prepared one.
  const probe = platform === 'win32' && arch !== process.arch ? require('electron') as string : executable
  return execFileSync(probe, ['-p', 'process.versions.node'], {
    encoding: 'utf8', env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
  }).trim()
}

/**
 * Copy the npm CLI beside the pnpm CLI.
 *
 * pnpm falls back to `npm install` when it prepares a git-hosted package without a pnpm
 * lockfile (`@pnpm/prepare-package` picks the package manager from the lockfiles it finds and
 * defaults to npm), so a plugin without a lockfile would otherwise fail with `'npm' is not
 * recognized`. npm ships with full Node.js installations but not inside the packaged runtime,
 * so the workspace copy — resolved through the pnpm virtual store — is staged here.
 */
function prepareNpm(): string {
  const require = createRequire(import.meta.url)
  // The npm manifest does not export ./bin, so the entry is joined from the resolved package root.
  const packageDir = dirname(require.resolve('npm/package.json'))
  const manifest = JSON.parse(readFileSync(join(packageDir, 'package.json'), 'utf8')) as { version?: unknown }
  if (typeof manifest.version !== 'string') throw new Error('desktop runtime: npm manifest has no version')
  if (!existsSync(join(packageDir, 'bin', 'npm-cli.js'))) throw new Error('desktop runtime: npm package has no bin/npm-cli.js')
  const destination = join(RUNTIME_ROOT, 'npm')
  rmSync(destination, { recursive: true, force: true })
  cpSync(packageDir, destination, { recursive: true })
  return manifest.version
}

/**
 * Windows 7 build: unpack the bundled PowerShell 7.2 into runtime/pwsh when
 * DSH_WIN7_PWSH_ARCHIVE names its zip; DSH_WIN7_PWSH_SHA256 must match the archive.
 */
async function prepareWin7Pwsh(): Promise<void> {
  const archive = process.env.DSH_WIN7_PWSH_ARCHIVE
  if (archive === undefined || archive === '') return
  const expected = process.env.DSH_WIN7_PWSH_SHA256?.toLowerCase()
  const actual = createHash('sha256').update(readFileSync(archive)).digest('hex')
  if (expected !== actual) throw new Error(`desktop runtime: DSH_WIN7_PWSH_ARCHIVE has SHA-256 ${actual}, expected DSH_WIN7_PWSH_SHA256 ${String(expected)}`)
  const destination = join(RUNTIME_ROOT, 'pwsh')
  await extractZip(archive, { dir: destination })
  if (!existsSync(join(destination, 'pwsh.exe'))) throw new Error('desktop runtime: DSH_WIN7_PWSH_ARCHIVE has no top-level pwsh.exe')
}

function prepareCli({ platform, arch }: DesktopTarget): void {
  cpSync(join(import.meta.dirname, 'node-bin'), join(RUNTIME_ROOT, 'bin'), { recursive: true })
  chmodSync(join(RUNTIME_ROOT, 'bin', 'node'), 0o755)
  const cli = join(RUNTIME_ROOT, 'cli')
  prepareDesktopCli(cli, platform)
  if (platform === 'darwin') {
    const minimumVersion = execFileSync('/usr/libexec/PlistBuddy', [
      '-c', 'Print LSMinimumSystemVersion', join(BUILD_PATHS.electron, 'Electron.app', 'Contents', 'Info.plist'),
    ], { encoding: 'utf8' }).trim()
    prepareCommandLink(cli, arch, minimumVersion)
  }
  cpSync(join(import.meta.dirname, '..', 'lib', 'command-manager-entry.js'), join(cli, 'command-manager.js'))
  cpSync(join(import.meta.dirname, 'command-path.ps1'), join(cli, 'command-path.ps1'))
}

async function main(): Promise<void> {
  const { values } = parseArgs({ options: { 'defer-primary-runtime-smoke': { type: 'boolean', default: false } } })
  const target = desktopTargetPlatform(resolveDesktopBuildTarget())
  rmSync(RUNTIME_ROOT, { recursive: true, force: true })
  mkdirSync(RUNTIME_ROOT, { recursive: true })
  // DSH_WIN7_RUNTIME_DIST copies an already prepared runtime tree (primary-runtime + pwsh).
  const runtimeDist = process.env.DSH_WIN7_RUNTIME_DIST
  const preparePrimary = () => packagingStep(process.env.DSH_DESKTOP_PACKAGING_RUN_DIR, 'prepare:primary-runtime', async () => {
    if (runtimeDist !== undefined && runtimeDist !== '') {
      cpSync(runtimeDist, RUNTIME_ROOT, { recursive: true })
      // The packaged runtime accepts only the primary-runtime pnpm layout. A legacy
      // Windows 7 distribution can also carry a top-level pnpm tree; drop it when the
      // primary runtime is present so the two package managers never ship together.
      if (existsSync(join(RUNTIME_ROOT, 'primary-runtime', 'runtime.json'))) {
        rmSync(join(RUNTIME_ROOT, 'pnpm'), { recursive: true, force: true })
      }
      return
    }
    await preparePrimaryRuntime({ deferSmoke: values['defer-primary-runtime-smoke'] })
  })
  let nodeVersion: string
  if (target.platform === 'win32') {
    const [electron, primary] = await Promise.allSettled([prepareElectron(target), preparePrimary()])
    if (electron.status === 'rejected') throw electron.reason
    if (primary.status === 'rejected') throw primary.reason
    nodeVersion = electron.value
  } else {
    nodeVersion = await prepareElectron(target)
    await preparePrimary()
  }
  // Lay our office skill assets (including its document checker) over the
  // runtime tree on every platform; a copied Win7 tree carries only its
  // third-party skills.
  const officeRequire = createRequire(import.meta.url)
  cpSync(join(dirname(officeRequire.resolve('@deepseek-ai/dsh-skill-office/package.json')), 'assets'),
    join(RUNTIME_ROOT, 'office-skills'), { recursive: true, force: true })
  let pnpm: string | undefined
  const primaryRuntimeRoot = join(RUNTIME_ROOT, 'primary-runtime')
  if (existsSync(join(primaryRuntimeRoot, 'runtime.json'))) {
    pnpm = (await readPrimaryRuntime(primaryRuntimeRoot)).pnpm
  } else {
    // A legacy Windows 7 runtime distribution predates the primary-runtime layout.
    const legacyPnpm = join(RUNTIME_ROOT, 'pnpm', 'package.json')
    if (existsSync(legacyPnpm)) {
      const legacy = JSON.parse(readFileSync(legacyPnpm, 'utf8')) as { version?: unknown }
      if (typeof legacy.version === 'string') pnpm = legacy.version
    }
  }
  if (pnpm === undefined) throw new Error('desktop runtime: primary-runtime manifest has no pnpm version')
  const npmVersion = prepareNpm()
  await packagingStep(process.env.DSH_DESKTOP_PACKAGING_RUN_DIR, 'prepare:win7-pwsh', prepareWin7Pwsh)
  await packagingStep(process.env.DSH_DESKTOP_PACKAGING_RUN_DIR, 'prepare:cli', async () => { prepareCli(target) })
  writeFileSync(join(RUNTIME_ROOT, 'versions.json'), `${JSON.stringify({
    schemaVersion: 1,
    node: nodeVersion,
    pnpm,
    npm: npmVersion,
  }, undefined, 2)}\n`)
}

await main()
