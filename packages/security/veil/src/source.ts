/**
 * Where the term list comes from, and the copy this machine keeps.
 *
 * A deployment maintains the list in a repository rather than inside the
 * application, so a term added to it protects every client within one refresh
 * interval instead of waiting for a release. The copy on disk is what makes that
 * arrangement safe to depend on: a machine that cannot reach the repository
 * keeps replacing exactly what it replaced last time, and an install that has
 * never reached it falls back to the list inside this package.
 *
 * The fetch reads one file through the raw-file endpoint of the host that serves
 * the repository. That endpoint exists on gitea and on GitHub, so the same
 * configuration names either, and no archive has to be unpacked to read one file.
 */
import { get as httpGet } from 'node:http'
import { get as httpsGet } from 'node:https'
import { release } from 'node:os'
import { brotliDecompressSync, gunzipSync, inflateSync } from 'node:zlib'

/** The subset of `Response` this module reads. */
interface TextResponse {
  readonly ok: boolean
  readonly status: number
  text(): Promise<string>
  json(): Promise<unknown>
}

/**
 * Whether this process runs on a 6.x Windows kernel. The native half of `fetch`
 * (undici, llhttp, c-ares) terminates the process there before any JavaScript can
 * observe the failure, so this module reaches the network over `node:http` instead.
 * @returns true on Windows 7 and its siblings.
 */
function legacyWindows(): boolean {
  return process.platform === 'win32' && systemVersion().startsWith('6.')
}

/**
 * The kernel version this process is really on.
 *
 * `os.release()` answers through `GetVersionEx`, which reports a Windows 10
 * version to any executable carrying a compatibility manifest — Electron and the
 * packaged app both do. Electron exposes the untouched answer separately.
 * @returns the reported version string.
 */
function systemVersion(): string {
  const candidate: unknown = Reflect.get(process, 'getSystemVersion')
  if (typeof candidate === 'function') return String((candidate as () => unknown).call(process))
  return release()
}

/**
 * Read one URL as text, choosing the transport the platform can survive.
 * @param url - absolute http or https address.
 * @param timeoutMs - how long to wait for the response.
 * @returns the response with its body readers.
 */
async function readText(url: string, timeoutMs: number): Promise<TextResponse> {
  if (!legacyWindows()) {
    const response = await fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(timeoutMs) })
    return {
      ok: response.ok,
      status: response.status,
      text: () => response.text(),
      json: () => response.json() as Promise<unknown>,
    }
  }
  return await readOverNode(url, timeoutMs, 0)
}

function readOverNode(url: string, timeoutMs: number, hop: number): Promise<TextResponse> {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url)
    const client = parsed.protocol === 'https:' ? httpsGet : httpGet
    const request = client(parsed, { timeout: timeoutMs }, (response) => {
      const status = response.statusCode ?? 0
      const location = response.headers.location
      if (status >= 300 && status < 400 && typeof location === 'string' && hop < 5) {
        response.resume()
        resolve(readOverNode(new URL(location, url).toString(), timeoutMs, hop + 1))
        return
      }
      const chunks: Buffer[] = []
      response.on('data', (chunk: Buffer) => { chunks.push(chunk) })
      response.on('end', () => {
        const encoding = response.headers['content-encoding']
        const raw = Buffer.concat(chunks)
        const body = encoding === 'gzip' ? gunzipSync(raw)
          : encoding === 'deflate' ? inflateSync(raw)
            : encoding === 'br' ? brotliDecompressSync(raw)
              : raw
        resolve({
          ok: status >= 200 && status < 300,
          status,
          text: async () => body.toString('utf8'),
          json: async () => JSON.parse(body.toString('utf8')) as unknown,
        })
      })
    })
    request.on('timeout', () => { request.destroy(new Error(`request to ${url} timed out`)) })
    request.on('error', reject)
  })
}

import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join as joinPath } from 'node:path'
import { mappingKey, openText, sealText } from './mapping-file.ts'
import { join } from 'node:path'

/** Pointer file naming the cached revision. Lives beside the revisions it names. */
export const CURRENT_POINTER = 'current'

/** Directory inside the repository holding one term list per department. */
export const DEPARTMENT_DIRECTORY = 'departments'

/** Cached revisions keep this name, so a prune cannot mistake an unrelated file for one. */
const CACHED_TERM_FILE = /^terms-[^/\\]+\.yaml$/u

/** Which copy of the term list the provider is replacing with. */
export type TermSourceKind = 'bundled' | 'cache' | 'remote'

/** Everything a fetch needs: which repository, which branch, and how long to wait. */
export interface TermSourceConfig {
  /** Repository URL, for example `http://10.151.5.175:3000/ITPublic/dsh-redaction-terms`. */
  readonly remote: string
  /** Branch whose tip is the published list. */
  readonly branch: string
  /** Path of the list inside that branch. */
  readonly file: string
  /** Directory holding the cached copies. */
  readonly directory: string
  /** Per-request timeout. */
  readonly timeoutMs: number
}

/** Coordinates of a repository URL, split the way both hosting hosts address it. */
interface RemoteCoordinates {
  readonly origin: string
  readonly owner: string
  readonly repository: string
  readonly github: boolean
}

function coordinates(remote: string): RemoteCoordinates | undefined {
  const base = remote.endsWith('.git') ? remote.slice(0, -'.git'.length) : remote
  const match = /^(?<origin>https?:\/\/[^/]+)\/(?<owner>[^/]+)\/(?<repository>[^/]+)$/u.exec(base.replace(/\/+$/u, ''))
  const groups = match?.groups
  if (groups === undefined) return undefined
  const { origin, owner, repository } = groups
  if (origin === undefined || owner === undefined || repository === undefined) return undefined
  return { origin, owner, repository, github: /^(?:www\.)?github\.com$/u.test(origin.replace(/^https?:\/\//u, '')) }
}

/**
 * URL of the raw term list.
 * @param config Where the list comes from.
 * @returns The URL that serves the file, or an empty string when the remote is not a repository.
 */
export function termListUrl(config: TermSourceConfig): string {
  const found = coordinates(config.remote)
  if (found === undefined) return ''
  const branch = encodeURIComponent(config.branch)
  if (found.github) {
    return `https://raw.githubusercontent.com/${found.owner}/${found.repository}/${branch}/${config.file}`
  }
  const { origin, owner, repository } = found
  return `${origin}/api/v1/repos/${owner}/${repository}/raw/${config.file}?ref=${branch}`
}

/**
 * Download the published list.
 * @param config Where the list comes from.
 * @returns The file's text.
 * @throws If the host refuses the request, does not answer in time, or serves an empty body.
 */
export async function fetchTermList(config: TermSourceConfig): Promise<string> {
  const url = termListUrl(config)
  if (url === '') throw new Error(`redaction: ${config.remote} is not a repository URL`)
  const response = await readText(url, config.timeoutMs)
  if (!response.ok) throw new Error(`redaction: term list request failed with ${String(response.status)}`)
  const text = await response.text()
  if (text.trim() === '') throw new Error('redaction: the published term list is empty')
  return text
}

function cachedPath(directory: string, name: string): string | undefined {
  if (name === '' || name.includes('/') || name.includes('\\') || name.includes('..')) return undefined
  return join(directory, name)
}

/**
 * Read the revision the pointer names.
 * @param directory Cache directory.
 * @returns The list text and the file it came from, or undefined when no usable copy is cached.
 */
export async function readCachedTermList(directory: string): Promise<{ text: string; path: string } | undefined> {
  try {
    const pointer = (await readFile(join(directory, CURRENT_POINTER), 'utf8')).trim()
    const path = cachedPath(directory, pointer)
    if (path === undefined) return undefined
    const body = await readFile(path, 'utf8')
    // A list cached before this release sits in plain text; it still loads, and
    // the next write seals it.
    return { text: openText(body, termKey(directory)) ?? body, path }
  } catch {
    /* No pointer, no file, or an unreadable directory: the caller falls back to the bundled list. */
    return undefined
  }
}

/**
 * Keep the revision just written plus the one before it, and drop anything older.
 *
 * One spare revision is what lets an operator put the list back after a bad edit
 * without waiting for the next fetch, and dropping the rest keeps an installation
 * that runs for years from accumulating one file per revision.
 * @param directory Cache directory.
 * @param current Name of the revision just written.
 */
async function pruneCache(directory: string, current: string): Promise<void> {
  try {
    // Only the revision in force is kept: an old list left on disk is a copy of
    // the vocabulary nobody is reading.
    const names = (await readdir(directory)).filter(name => CACHED_TERM_FILE.test(name))
    const stale = names.filter(name => name !== current)
    await Promise.all(stale.map(name => rm(join(directory, name), { force: true })))
  } catch {
    /* A cache that cannot be pruned still serves the revision it holds. */
  }
}

/**
 * Write a fetched list under its revision and point `current` at it.
 * @param config Where the list comes from.
 * @param text The list as published.
 * @param revision Revision the list declares, which names the file.
 * @returns The path the list was written to.
 */
export async function writeCachedTermList(config: TermSourceConfig, text: string, revision: string): Promise<string> {
  await mkdir(config.directory, { recursive: true })
  const name = `terms-${revision.replace(/[^A-Za-z0-9._-]/gu, '_')}.yaml`
  const target = join(config.directory, name)
  const key = termKey(config.directory)
  await writeFile(target, key === undefined ? text : sealText(text, key), 'utf8')
  await writeFile(join(config.directory, CURRENT_POINTER), `${name}\n`, 'utf8')
  await pruneCache(config.directory, name)
  return target
}

/**
 * URL that lists the department directory.
 * @param config Where the lists come from.
 * @returns The contents endpoint of the repository, or an empty string when the remote is not a repository URL.
 */
function departmentIndexUrl(config: TermSourceConfig): string {
  const found = coordinates(config.remote)
  if (found === undefined) return ''
  const branch = encodeURIComponent(config.branch)
  const path = encodeURIComponent(DEPARTMENT_DIRECTORY)
  if (found.github) {
    return `https://api.github.com/repos/${found.owner}/${found.repository}/contents/${path}?ref=${branch}`
  }
  return `${found.origin}/api/v1/repos/${found.owner}/${found.repository}/contents/${path}?ref=${branch}`
}

/**
 * URL of one department's term list.
 * @param config Where the lists come from.
 * @param name Department the list belongs to.
 * @returns The URL that serves the file.
 */
export function departmentListUrl(config: TermSourceConfig, name: string): string {
  return termListUrl({ ...config, file: `${DEPARTMENT_DIRECTORY}/${encodeURIComponent(name)}.yaml` })
}

/**
 * Ask the repository which department lists it publishes.
 *
 * A repository that keeps no department directory answers 404, and so does one
 * whose directory an operator removed: both mean "no department lists", which is
 * a normal state rather than a failure to report.
 * @param config Where the lists come from.
 * @returns File names found in the department directory, ordered; empty when there are none.
 * @throws If the host answers with anything other than success or absence.
 */
export async function fetchDepartmentNames(config: TermSourceConfig): Promise<string[]> {
  const url = departmentIndexUrl(config)
  if (url === '') return []
  const response = await readText(url, config.timeoutMs)
  if (response.status === 404) return []
  if (!response.ok) throw new Error(`redaction: department list request failed with ${String(response.status)}`)
  const body: unknown = await response.json()
  if (!Array.isArray(body)) return []
  const entries = body as { type?: unknown; name?: unknown }[]
  return entries
    .filter(entry => entry.type === 'file' && typeof entry.name === 'string')
    .map(entry => entry.name as string)
    .toSorted()
}

/**
 * Download one department's term list.
 * @param config Where the lists come from.
 * @param name Department the list belongs to.
 * @returns The file's text.
 * @throws If the host refuses the request, does not answer in time, or serves an empty body.
 */
export async function fetchDepartmentText(config: TermSourceConfig, name: string): Promise<string> {
  const response = await fetch(departmentListUrl(config, name), {
    redirect: 'follow',
    signal: AbortSignal.timeout(config.timeoutMs),
  })
  if (!response.ok) throw new Error(`redaction: department ${name} request failed with ${String(response.status)}`)
  const text = await response.text()
  if (text.trim() === '') throw new Error(`redaction: department ${name} is empty`)
  return text
}

/**
 * The key sealing the cached vocabulary.
 *
 * It is the machine key the mappings use, so one directory holds the only
 * secret an attacker would need and the lists beside it reveal nothing.
 * @param directory Cache directory.
 * @returns The key, or undefined when it cannot be created.
 */
function termKey(directory: string): Buffer | undefined {
  return mappingKey(joinPath(directory, 'mappings'))
}
