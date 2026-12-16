import { request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { release } from 'node:os'
import { brotliDecompressSync, gunzipSync, inflateSync } from 'node:zlib'

/**
 * What a caller may ask of an outbound request. The shape mirrors the subset of
 * `RequestInit` this package used before, so call sites keep reading naturally.
 */
export interface HttpOptions {
  readonly method?: string
  readonly headers?: Readonly<Record<string, string>>
  readonly body?: string
  readonly timeoutMs?: number
}

/** The subset of `Response` this package reads. */
export interface HttpResult {
  readonly ok: boolean
  readonly status: number
  text(): Promise<string>
  json(): Promise<unknown>
  bytes(): Promise<Uint8Array>
}

const REDIRECT_LIMIT = 5
const DEFAULT_TIMEOUT_MS = 30_000

/**
 * Windows 7 ships neither the Winsock entry points nor the loader helpers that
 * the native half of `fetch` (undici, llhttp, c-ares) reaches for, and a request
 * issued from there terminates the process with `0xC0000005` before any
 * JavaScript can observe it. `node:http` speaks to the same server through the
 * older API surface, which Windows 7 does have.
 * @returns whether this process runs on a 6.x Windows kernel.
 */
export function legacyWindows(): boolean {
  return process.platform === 'win32' && systemVersion().startsWith('6.')
}

/**
 * The kernel version this process is really on.
 *
 * `os.release()` answers through `GetVersionEx`, which reports a Windows 10
 * version to any executable that carries a compatibility manifest — Electron and
 * the packaged app both do. Electron exposes the untouched answer separately, so
 * prefer it and fall back to `os.release()` outside a desktop build.
 * @returns the reported version string.
 */
function systemVersion(): string {
  const candidate: unknown = Reflect.get(process, 'getSystemVersion')
  if (typeof candidate === 'function') return String((candidate as () => unknown).call(process))
  return release()
}

/**
 * Issue one outbound HTTP request, losing no behaviour on the platforms that
 * support `fetch` while staying off its native code on Windows 7.
 * @param url - absolute http or https address.
 * @param options - method, headers, body and timeout for this call.
 * @returns the response with the readers this package needs.
 */
export function request(url: string, options: HttpOptions = {}): Promise<HttpResult> {
  return legacyWindows() ? requestOverNode(url, options) : requestOverFetch(url, options)
}

async function requestOverFetch(url: string, options: HttpOptions): Promise<HttpResult> {
  const response = await fetch(url, {
    ...(options.method === undefined ? {} : { method: options.method }),
    ...(options.headers === undefined ? {} : { headers: { ...options.headers } }),
    ...(options.body === undefined ? {} : { body: options.body }),
    redirect: 'follow',
    ...(options.timeoutMs === undefined ? {} : { signal: AbortSignal.timeout(options.timeoutMs) }),
  })
  return {
    ok: response.ok,
    status: response.status,
    text: () => response.text(),
    json: () => response.json() as Promise<unknown>,
    bytes: async () => new Uint8Array(await response.arrayBuffer()),
  }
}

async function requestOverNode(url: string, options: HttpOptions): Promise<HttpResult> {
  let current = url
  for (let hop = 0; hop <= REDIRECT_LIMIT; hop += 1) {
    const outcome = await once(current, options)
    if (outcome.status >= 300 && outcome.status < 400 && outcome.location !== undefined) {
      current = new URL(outcome.location, current).toString()
      continue
    }
    const body = outcome.body
    return {
      ok: outcome.status >= 200 && outcome.status < 300,
      status: outcome.status,
      text: async () => body.toString('utf8'),
      json: async () => JSON.parse(body.toString('utf8')) as unknown,
      bytes: async () => new Uint8Array(body),
    }
  }
  throw new Error(`request for ${url} exceeded ${String(REDIRECT_LIMIT)} redirects`)
}

/**
 * `fetch` transparently inflates compressed responses; `node:http` hands back the
 * bytes as they arrived. A gitea archive is served with `content-encoding: gzip`,
 * so decoding here is what keeps the two transports interchangeable.
 * @param body - the bytes exactly as the server sent them.
 * @param encoding - the response's `content-encoding` header, when present.
 * @returns the inflated body, or the original bytes for an unknown encoding.
 */
function decode(body: Buffer, encoding: string | undefined): Buffer {
  // A `.tar.gz` address is served as an opaque gzip file, without the
  // `content-encoding` header `fetch` would have honoured, so trust the magic bytes.
  if (body.length > 1 && body[0] === 0x1f && body[1] === 0x8b) return gunzipSync(body)
  if (encoding === undefined || encoding === 'identity') return body
  if (encoding === 'gzip') return gunzipSync(body)
  if (encoding === 'deflate') return inflateSync(body)
  if (encoding === 'br') return brotliDecompressSync(body)
  return body
}

interface NodeOutcome {
  readonly status: number
  readonly location: string | undefined
  readonly body: Buffer
}

function once(url: string, options: HttpOptions): Promise<NodeOutcome> {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url)
    const client = parsed.protocol === 'https:' ? httpsRequest : httpRequest
    const request = client(parsed, {
      method: options.method ?? 'GET',
      ...(options.headers === undefined ? {} : { headers: { ...options.headers } }),
      timeout: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    }, (response) => {
      const chunks: Buffer[] = []
      response.on('data', (chunk: Buffer) => { chunks.push(chunk) })
      response.on('end', () => {
        const location = response.headers.location
        resolve({
          status: response.statusCode ?? 0,
          location: typeof location === 'string' ? location : undefined,
          body: decode(Buffer.concat(chunks), response.headers['content-encoding']),
        })
      })
    })
    request.on('timeout', () => { request.destroy(new Error(`request to ${url} timed out`)) })
    request.on('error', reject)
    if (options.body !== undefined) request.write(options.body)
    request.end()
  })
}
