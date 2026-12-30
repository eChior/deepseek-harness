/** Prepare pinned, relocatable script interpreters without installing into the build host. */

import { execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { cpSync, globSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { cp } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import extractZip from 'extract-zip'
import { x as extractTar } from 'tar'
import { copyPrimaryRuntime, parsePrimaryRuntime, workspaceDependencyPaths, type PrimaryRuntimeManifest } from '@deepseek-ai/dsh-tool-workspace-dependencies'
import { acceptsNpmPlatform } from '../npm-platform.ts'
import lock from './lock.json' with { type: 'json' }
import { prunePrimaryRuntimePythonTests } from './prune-python-tests.ts'

/**
 * Download or reuse an archive only when its bytes match the release lock.
 * @param url - Locked archive URL.
 * @param sha256 - Expected hexadecimal digest for the selected algorithm.
 * @param cache - Download cache directory.
 * @param algorithm - Digest algorithm; npm archives use SHA-512.
 * @returns Verified local archive path.
 */
export async function downloadPrimaryRuntimeAsset(url: string, sha256: string, cache: string, algorithm: 'sha256' | 'sha512' = 'sha256'): Promise<string> {
  mkdirSync(cache, { recursive: true })
  const destination = join(cache, sha256)
  let bytes: Buffer
  let cached = true
  try { bytes = readFileSync(destination) } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    cached = false
    const timeout = Number(process.env.DSH_RESOURCE_DOWNLOAD_TIMEOUT_MS ?? '300000')
    if (!Number.isSafeInteger(timeout) || timeout < 1 || timeout > 2_147_483_647) throw new Error('DSH_RESOURCE_DOWNLOAD_TIMEOUT_MS must be an integer from 1 to 2147483647')
    const response = await fetch(url, { signal: AbortSignal.timeout(timeout) })
    if (!response.ok) throw new Error(`primary runtime download: ${String(response.status)} ${url}`)
    bytes = Buffer.from(await response.arrayBuffer())
  }
  if (createHash(algorithm).update(bytes).digest('hex') !== sha256) {
    rmSync(destination, { force: true })
    throw new Error(`primary runtime download: checksum mismatch for ${url}`)
  }
  if (cached) return destination
  const temporary = join(cache, `.${randomUUID()}`)
  try {
    writeFileSync(temporary, bytes)
    renameSync(temporary, destination)
  } finally {
    rmSync(temporary, { force: true })
  }
  return destination
}

/** Pinned npm tarball, without dependency resolution or lifecycle scripts. */
export interface RuntimeNpmArchive {
  /** Exact published package name. */
  readonly name: string
  /** Exact published version. */
  readonly version: string
  /** Registry tarball URL. */
  readonly url: string
  /** npm SHA-512 integrity. */
  readonly integrity: string
}

/**
 * Download and unpack one locked npm package without running its scripts.
 * @param artifact - Published tarball identity and integrity.
 * @param destination - Empty package directory.
 * @param cache - Verified archive cache.
 * @returns Resolves after package identity validation.
 */
export async function downloadRuntimeNpmPackage(artifact: RuntimeNpmArchive, destination: string, cache: string): Promise<void> {
  if (!/^sha512-[A-Za-z0-9+/]+={0,2}$/u.test(artifact.integrity)) throw new Error(`runtime download: invalid integrity for ${artifact.name}`)
  const checksum = Buffer.from(artifact.integrity.slice(7), 'base64').toString('hex')
  const archive = await downloadPrimaryRuntimeAsset(artifact.url, checksum, cache, 'sha512')
  mkdirSync(destination, { recursive: true })
  await extractTar({ file: archive, cwd: destination, strip: 1 })
  const installed = JSON.parse(readFileSync(join(destination, 'package.json'), 'utf8')) as { name?: string; version?: string }
  if (installed.name !== artifact.name || installed.version !== artifact.version) throw new Error(`runtime download: package identity mismatch for ${artifact.name}`)
}

/**
 * Locate the locked Node archive. `DSH_PRIMARY_RUNTIME_NODE_ARCHIVE` names a local build, such as the
 * Windows 7 Node, used instead of nodejs.org; it must still match the locked digest.
 * @param filename - Official archive filename, whose top-level directory the local build must reproduce.
 * @param sha256 - Locked SHA-256 digest.
 * @param cache - Download cache directory.
 * @returns Verified local archive path.
 */
async function nodeArchive(filename: string, sha256: string, cache: string): Promise<string> {
  const local = process.env.DSH_PRIMARY_RUNTIME_NODE_ARCHIVE
  if (local === undefined || local === '') return downloadPrimaryRuntimeAsset(`https://nodejs.org/dist/v${lock.nodeVersion}/${filename}`, sha256, cache)
  if (createHash('sha256').update(readFileSync(local)).digest('hex') !== sha256) throw new Error(`primary runtime: checksum mismatch for DSH_PRIMARY_RUNTIME_NODE_ARCHIVE=${local}`)
  return resolve(local)
}

/**
 * Select the locked Node digest for a target. Windows 7 builds use a locally rebuilt Node archive whose digest
 * differs from the official nodejs.org archive, so that digest is selected only when the Windows 7 payload is active.
 * @param target - Target interpreter platform.
 * @param runtimeLock - Locked interpreter and runtime inputs.
 * @param includeWin7 - Whether the Windows 7 payload is being assembled.
 * @returns Expected SHA-256 digest for the Node archive.
 */
export function primaryRuntimeNodeSha256(
  target: PrimaryRuntimeTarget, runtimeLock: typeof lock = lock, includeWin7 = false,
): string {
  const artifact = runtimeLock.targets[target]
  const win7 = includeWin7 && target === 'win-x64' && 'nodeSha256Win7' in artifact ? artifact.nodeSha256Win7 : undefined
  return win7 ?? artifact.nodeSha256
}

/**
 * Prepare the locked standalone Node independently of Python and pnpm.
 * @param target - Target interpreter platform.
 * @param destination - Directory receiving bin/node and LICENSE.
 * @param cache - Verified archive cache.
 * @param includeWin7 - Whether the Windows 7 payload is being assembled.
 * @returns Resolves after extracting the interpreter.
 */
export async function downloadNodeRuntime(
  target: PrimaryRuntimeTarget, destination: string, cache: string, includeWin7 = false,
): Promise<void> {
  const artifact = lock.targets[target]
  const filename = `node-v${lock.nodeVersion}-${artifact.nodeArchive}`
  const archive = await nodeArchive(filename, primaryRuntimeNodeSha256(target, lock, includeWin7), cache)
  const staging = mkdtempSync(join(tmpdir(), 'dsh-node-'))
  try {
    if (target.startsWith('win-')) await extractZip(archive, { dir: staging })
    else await extractTar({ file: archive, cwd: staging })
    const source = join(staging, filename.replace(/\.(?:zip|tar\.gz)$/u, ''))
    mkdirSync(join(destination, 'bin'), { recursive: true })
    cpSync(join(source, ...(target.startsWith('win-') ? ['node.exe'] : ['bin', 'node'])),
      join(destination, 'bin', target.startsWith('win-') ? 'node.exe' : 'node'))
    cpSync(join(source, 'LICENSE'), join(destination, 'LICENSE'))
  } finally {
    rmSync(staging, { recursive: true, force: true })
  }
}

async function pythonArchive(target: keyof typeof lock.targets, cache: string): Promise<string> {
  const artifact = lock.targets[target]
  const filename = `cpython-${lock.pythonVersion}+${lock.pythonRelease}-${artifact.pythonTarget}-install_only_stripped.tar.gz`
  return downloadPrimaryRuntimeAsset(`https://github.com/astral-sh/python-build-standalone/releases/download/${lock.pythonRelease}/${encodeURIComponent(filename)}`, artifact.pythonSha256, cache)
}

/**
 * Unpack the target's Python into `dependencies/python`. win-x64 uses the PythonVista NuGet build of the
 * locked CPython release, which also runs on Windows 7 SP1 with KB2533623; other targets use python-build-standalone.
 * @param target - Runtime target.
 * @param dependencies - Payload dependencies directory.
 * @param staging - Scratch directory on the same volume as `dependencies`.
 * @param cache - Verified archive cache.
 * @returns Resolves after `dependencies/python` holds the interpreter.
 */
async function unpackPython(target: PrimaryRuntimeTarget, dependencies: string, staging: string, cache: string): Promise<void> {
  if (target !== 'win-x64') {
    await extractTar({ file: await pythonArchive(target, cache), cwd: dependencies })
    return
  }
  const { url, sha256 } = lock.targets['win-x64'].pythonNupkg
  const unpacked = join(staging, 'python-nupkg')
  await extractZip(await downloadPrimaryRuntimeAsset(url, sha256, cache), { dir: unpacked })
  renameSync(join(unpacked, 'tools'), join(dependencies, 'python'))
}

/**
 * Python distributions a target installs: the shared map plus the target's own additions. win-x64 adds the PDF
 * libraries (pdfplumber, pdfminer.six, PyMuPDF and their dependencies) for the Windows 7 build; their
 * newest releases do not cover every target.
 * @param target - Runtime target.
 * @param runtimeLock - Locked interpreter and wheel inputs.
 * @param includeWin7 - Include the Windows 7-only PDF distributions when true.
 * @returns Distribution names and versions recorded in runtime.json.
 */
export function primaryRuntimePythonPackages(
  target: PrimaryRuntimeTarget, runtimeLock: typeof lock = lock, includeWin7 = false,
): Record<string, string> {
  const artifact = runtimeLock.targets[target]
  return { ...runtimeLock.pythonPackages, ...(includeWin7 && 'pythonPackages' in artifact ? artifact.pythonPackages : {}) }
}

function normalizeDistributionName(name: string): string {
  return name.toLowerCase().replace(/[-_.]+/gu, '-')
}

/**
 * Locked wheels whose distributions the selected runtime installs. Windows 7-only PDF wheels
 * are admitted only when `includeWin7` is true, keeping standard Windows payloads free of them.
 * @param target - Runtime target.
 * @param runtimeLock - Locked interpreter and wheel inputs.
 * @param includeWin7 - Include the Windows 7-only PDF wheels when true.
 * @returns Locked wheel records in extraction order.
 */
export function primaryRuntimeWheels(
  target: PrimaryRuntimeTarget, runtimeLock: typeof lock = lock, includeWin7 = false,
) {
  const declared = new Set(Object.keys(primaryRuntimePythonPackages(target, runtimeLock, includeWin7)).map(normalizeDistributionName))
  return [...runtimeLock.targets[target].wheels, ...runtimeLock.wheels]
    .filter((wheel) => {
      const name = basename(new URL(wheel.url).pathname).split('-')[0] ?? ''
      return declared.has(normalizeDistributionName(name))
    })
}

/**
 * Locate a locked wheel. An entry with `win7Shim` is a Windows 7 rebuild of the PyPI wheel at its URL: its native
 * code imports Windows 8+ functions through the named shim DLL, which the rebuild carries (dsh-win7's
 * scripts/build-win7-python-wheels.ps1). `DSH_WIN7_PYTHON_WHEELS` names the directory holding the rebuilds under
 * their PyPI file names; each must match the locked digest, so the original wheel is never used in its place.
 * @param wheel - Locked wheel record.
 * @param cache - Download cache directory.
 * @returns Verified local archive path.
 */
export async function primaryRuntimeWheelArchive(
  wheel: { readonly url: string; readonly sha256: string; readonly win7Shim?: string }, cache: string,
): Promise<string> {
  if (wheel.win7Shim === undefined) return downloadPrimaryRuntimeAsset(wheel.url, wheel.sha256, cache)
  const filename = basename(new URL(wheel.url).pathname)
  const directory = process.env.DSH_WIN7_PYTHON_WHEELS
  if (directory === undefined || directory === '') {
    throw new Error(`primary runtime: ${filename} is a Windows 7 rebuild carrying ${wheel.win7Shim}; set DSH_WIN7_PYTHON_WHEELS to its directory`)
  }
  const local = resolve(directory, filename)
  if (createHash('sha256').update(readFileSync(local)).digest('hex') !== wheel.sha256) throw new Error(`primary runtime: checksum mismatch for ${local}`)
  return local
}

/**
 * Identify the inputs that assemble one target's payload, excluding unrelated target locks.
 * @param target - Runtime target whose archives are installed.
 * @param runtimeLock - Locked interpreter and wheel inputs.
 * @param pnpmVersion - Package-manager version copied into the payload.
 * @param includeWin7 - Include the Windows 7-only rebuilds when true.
 * @returns SHA-256 payload identity for installation reuse.
 */
export function primaryRuntimePayloadDigest(
  target: keyof typeof lock.targets, runtimeLock: typeof lock, pnpmVersion: string | undefined, includeWin7 = false,
): string {
  const { pythonVersion, pythonRelease, nodeVersion, wheels, pythonPackages } = runtimeLock
  // Identity preserves key order within the selected target, wheel records and distribution map, plus wheel-entry order.
  // Bump format when extraction or assembly changes payload bytes without changing locked inputs.
  return createHash('sha256').update(JSON.stringify({
    format: 8, target, pythonVersion, pythonRelease, nodeVersion: pnpmVersion === undefined ? undefined : nodeVersion,
    artifact: runtimeLock.targets[target], wheels, pythonPackages, pnpm: pnpmVersion, win7: includeWin7,
  })).digest('hex')
}

/**
 * Unpack a locked library wheel, retaining auxiliary scripts in its distribution data directory.
 * @param archive - Hash-verified wheel archive.
 * @param destination - Absolute site-packages directory.
 * @returns Resolves after extraction without command wrappers; rejects other wheel installation schemes.
 */
export async function unpackPrimaryRuntimeWheel(archive: string, destination: string): Promise<void> {
  await extractZip(archive, {
    dir: destination,
    onEntry: (entry) => {
      const [directory, scheme] = entry.fileName.split('/')
      if (directory?.endsWith('.data') && scheme !== '' && scheme !== 'scripts') {
        throw new Error(`primary runtime: wheel requires unsupported installation paths: ${entry.fileName}`)
      }
    },
  })
}

/**
 * Remove packages bundled directly under pnpm's dist/node_modules whose npm `os`/`cpu` fields exclude the target.
 * The pnpm tarball carries every platform's optional native packages, such as `@reflink/reflink-darwin-x64`.
 * Nested node_modules and the `libc` field are not inspected; pnpm 11 bundles neither nested native packages nor Linux variants.
 * @param pnpm - Unpacked pnpm package directory.
 * @param platform - Target Node.js platform.
 * @param arch - Target Node.js architecture.
 * @throws When a bundled package manifest is missing or has invalid `os`/`cpu` fields.
 */
export function prunePnpmForeignNativePackages(pnpm: string, platform: NodeJS.Platform, arch: NodeJS.Architecture): void {
  const modules = join(pnpm, 'dist', 'node_modules')
  const directories = (parent: string): string[] => readdirSync(parent, { withFileTypes: true })
    .filter(entry => entry.isDirectory() && entry.name !== '.bin').map(entry => join(parent, entry.name))
  for (const directory of directories(modules).flatMap(entry => basename(entry).startsWith('@') ? directories(entry) : [entry])) {
    const { os, cpu } = JSON.parse(readFileSync(join(directory, 'package.json'), 'utf8')) as { os?: unknown; cpu?: unknown }
    let admitted: boolean
    try { admitted = acceptsNpmPlatform(os, platform) && acceptsNpmPlatform(cpu, arch) } catch (error) {
      throw new Error(`primary runtime: ${directory}/package.json: ${(error as Error).message}`, { cause: error })
    }
    if (!admitted) rmSync(directory, { recursive: true })
  }
}

/** A locked interpreter and wheel target. */
export type PrimaryRuntimeTarget = keyof typeof lock.targets

/** Resource preparation inputs shared by builds and explicit SDK downloads. */
export interface PreparePrimaryRuntimeOptions {
  /** Target whose archives and wheels are downloaded. */
  readonly target: PrimaryRuntimeTarget
  /** Resource directory receiving primary-runtime/. */
  readonly output: string
  /** SHA-256-addressed archive cache. */
  readonly cache: string
  /** Carrier release recorded in the legacy desktopVersion manifest field. */
  readonly version: string
  /** Locked npm pnpm tarball for installed carriers; build hosts otherwise copy their installed pnpm. */
  readonly pnpmArchive?: RuntimeNpmArchive
  /** Omit Node.js and pnpm for carriers providing only Python. */
  readonly pythonOnly?: boolean
}

/**
 * Materialize locked interpreters and libraries without executing target code.
 * @param options - Explicit target and carrier-owned output locations.
 * @returns Resolves after the complete payload has been copied to the output directory.
 */
export async function preparePrimaryRuntime(options: PreparePrimaryRuntimeOptions): Promise<void> {
  const { target } = options
  const paths = { runtime: resolve(options.output), downloads: resolve(options.cache) }
  mkdirSync(paths.runtime, { recursive: true })
  mkdirSync(paths.downloads, { recursive: true })
  const staging = mkdtempSync(join(tmpdir(), 'dsh-primary-'))
  try {
    const output = join(staging, 'payload')
    const dependencies = join(output, 'dependencies')
    mkdirSync(dependencies, { recursive: true })
    let platform: NodeJS.Platform = 'darwin'
    if (target.startsWith('win-')) platform = 'win32'
    else if (target.startsWith('linux-')) platform = 'linux'
    const [, arch] = target.split('-')
    if (arch !== 'x64' && arch !== 'arm64') throw new Error(`primary runtime: unsupported architecture for ${target}`)
    // Win7 rebuilds carry their own shims and are supplied only when the Win7 build names their directory.
    const includeWin7 = process.env.DSH_WIN7_PYTHON_WHEELS !== undefined && process.env.DSH_WIN7_PYTHON_WHEELS !== ''
    let pnpmVersion: string | undefined
    if (!options.pythonOnly) {
      const node = join(dependencies, 'node')
      await downloadNodeRuntime(target, node, paths.downloads, includeWin7)
      mkdirSync(join(node, 'node_modules'))
      writeFileSync(join(node, 'node_modules', 'README.txt'), 'Reserved for bundled Node packages. pnpm uses its default installation directories.\n')
      if (options.pnpmArchive !== undefined) {
        pnpmVersion = options.pnpmArchive.version
        await downloadRuntimeNpmPackage(options.pnpmArchive, join(dependencies, 'pnpm'), paths.downloads)
      } else {
        const pnpmManifest = createRequire(import.meta.url).resolve('pnpm')
        pnpmVersion = (JSON.parse(readFileSync(pnpmManifest, 'utf8')) as { version: string }).version
        await cp(dirname(pnpmManifest), join(dependencies, 'pnpm'), { recursive: true, dereference: true })
      }
      prunePnpmForeignNativePackages(join(dependencies, 'pnpm'), platform, arch)
    }
    await unpackPython(target, dependencies, staging, paths.downloads)
    const manifest: PrimaryRuntimeManifest = {
      desktopVersion: options.version,
      platform,
      arch,
      payloadDigest: primaryRuntimePayloadDigest(target, lock, pnpmVersion, includeWin7),
      python: lock.pythonVersion,
      ...(pnpmVersion === undefined ? {} : { node: lock.nodeVersion, pnpm: pnpmVersion }),
      pythonPackages: primaryRuntimePythonPackages(target, lock, includeWin7),
    }
    const entries = workspaceDependencyPaths(output, manifest)
    for (const wheel of primaryRuntimeWheels(target, lock, includeWin7)) {
      await unpackPrimaryRuntimeWheel(await primaryRuntimeWheelArchive(wheel, paths.downloads), entries.pythonPackages)
    }
    pruneInterpreter(join(dependencies, 'python'))
    prunePrimaryRuntimePythonTests(entries.pythonPackages)
    writeFileSync(join(output, 'runtime.json'), `${JSON.stringify(manifest, undefined, 2)}\n`)
    const destination = join(paths.runtime, 'primary-runtime')
    rmSync(destination, { recursive: true, force: true })
    await copyPrimaryRuntime(output, destination, manifest)
  } finally {
    rmSync(staging, { recursive: true, force: true })
  }
}

/**
 * Directories a packaged interpreter never loads: the IDE sample code, the bytecode
 * compiler's test corpus and the Tk data behind tkinter. pip and ensurepip stay, so
 * `python -m venv` can still seed a pip-enabled environment and the smoke check can
 * verify the installed distributions against the lock.
 */
const UNNEEDED_INTERPRETER_PATHS = [
  'Lib/idlelib',
  'Lib/lib2to3',
  'Lib/test',
  'tcl',
] as const

/**
 * Delete the parts of a freshly unpacked interpreter that no shipped script imports.
 * @param root - Directory holding `python.exe` and `Lib`.
 */
function pruneInterpreter(root: string): void {
  for (const relative of UNNEEDED_INTERPRETER_PATHS) {
    for (const match of globSync(relative, { cwd: root })) rmSync(join(root, match), { recursive: true, force: true })
  }
}

/**
 * Execute the native payload's interpreters, package manager and Python libraries.
 * @param root - Final payload directory, including any platform signatures.
 * @param environment - Scrubbed subprocess environment; defaults to excluding credential-shaped names.
 */
export function smokePrimaryRuntime(root: string, environment: NodeJS.ProcessEnv = Object.fromEntries(
  Object.entries(process.env).filter(([name]) => !/(?:KEY|SECRET|TOKEN|PASSWORD)/iu.test(name)),
)): void {
  const manifest = parsePrimaryRuntime(JSON.parse(readFileSync(join(root, 'runtime.json'), 'utf8')))
  if (manifest.platform !== process.platform || manifest.arch !== process.arch) return
  if (Object.keys(manifest.pythonPackages).length === 0) throw new Error('primary runtime: missing Python distribution versions; prepare the payload before running its smoke checks.')
  const entries = workspaceDependencyPaths(root, manifest)
  if (manifest.platform !== 'win32') {
    const interpreter = `python${manifest.python.split('.').slice(0, 2).join('.')}`
    for (const name of ['python', 'python3']) {
      const path = join(dirname(entries.python), name)
      if (!lstatSync(path).isSymbolicLink() || readlinkSync(path) !== interpreter) {
        throw new Error(`primary runtime: Python commands must be relative aliases of ${interpreter}`)
      }
    }
    if (!lstatSync(join(dirname(entries.python), interpreter)).isFile()) throw new Error('primary runtime: versioned Python must be a regular file')
  }
  const options = { stdio: 'inherit', timeout: 120_000, env: environment } as const
  execFileSync(entries.python, ['-I', '-B', '-c', 'import decimal, xml.parsers.expat, lzma, uuid'], options)
  execFileSync(entries.python, ['-I', '-B', join(import.meta.dirname, 'smoke.py'), JSON.stringify(manifest.pythonPackages),
    manifest.python], options)
  execFileSync(entries.python, ['-I', '-B', '-m', 'pip', 'check'], options)
  if (entries.node !== undefined) execFileSync(entries.node, ['-e', `if (process.versions.node !== ${JSON.stringify(manifest.node)}) process.exit(1)`], options)
  if (entries.pnpm !== undefined && entries.node !== undefined) execFileSync(entries.node, [entries.pnpm, '--version'], options)
}

if (import.meta.main) {
  const { values } = parseArgs({ options: {
    target: { type: 'string' }, output: { type: 'string' }, cache: { type: 'string' },
    'python-only': { type: 'boolean', default: false },
  } })
  if (!values.target || !Object.hasOwn(lock.targets, values.target) || !values.output) {
    throw new Error(`Usage: pnpm run prepare:primary-runtime --target <${Object.keys(lock.targets).join('|')}> --output <directory> [--cache <directory>] [--python-only]`)
  }
  const { version } = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as { version: string }
  const output = resolve(values.output)
  await preparePrimaryRuntime({
    target: values.target as PrimaryRuntimeTarget, output,
    cache: values.cache ?? join(tmpdir(), 'dsh-primary-runtime-downloads'), version,
    pythonOnly: values['python-only'],
  })
  smokePrimaryRuntime(join(output, 'primary-runtime'))
}
