/**
 * Model-facing read, read_image, write, edit, and apply_patch tools over `ctx.fs`. This package owns schemas, validation,
 * read windows, formatting, and observation events, never a concrete provider. An optional
 * event policy supplies mutation guards; without one the tools use unconditional provider calls.
 * A call bound to a non-local execution host uses that host's files through the optional
 * `ctx.execHosts` service instead of `ctx.fs` (`ExecHostFiles` from `@deepseek-ai/dsh-fs-exec-host`).
 * @module @deepseek-ai/dsh-tool-fs
 */

import type {} from '@deepseek-ai/dsh-working-directory'
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type {} from '@deepseek-ai/dsh-user-approval'
import { applyReadTool, READ_LIMIT, STREAM_MIN_SIZE } from './read.ts'
import { applyWriteTool } from './write.ts'
import { applyApplyPatchTool } from './apply-patch.ts'
import { applyEditTool } from './edit.ts'
import { applyReadImageTool } from './read-image.ts'
import { applyReadImageTextTool } from './read-image-text.ts'
import { READ_MAX_BYTES, READ_MAX_LINE_LENGTH } from './read-render.ts'
import { FsSandboxController } from './sandbox.ts'
import { CallFileSelection } from './exec-host.ts'

/** Cordis plugin name used by loader diagnostics. */
export const name = 'tool-fs'

/** Services required by the filesystem tool suite. */
export const inject = ['tools', 'fs', 'systemPrompt', 'workingDirectory']

/** Plugin config (all optional — `Config` supplies the defaults). */
export interface Config {
  /** Register `read` and its guidance. Defaults to true. */
  read?: boolean
  /** Register `write` and its guidance. Defaults to true. */
  write?: boolean
  /** Register `edit` and its guidance. Defaults to true. */
  edit?: boolean
  /** Register `apply_patch` and its guidance. Defaults to the resolved `edit` value. */
  applyPatch?: boolean
  /** Default and maximum number of lines returned by one `read` call. */
  readLimit?: number
  /** Maximum characters returned for a single line before truncation. */
  readMaxLineLength?: number
  /** Maximum bytes returned for the selected lines of one `read` call. */
  readMaxBytes?: number
  /** Files at or above this size stream instead of loading whole into memory. */
  readStreamMinSize?: number
  /**
   * Whether the model gets the `read_image` tool at all. Images the user attaches
   * still reach the model through the OCR pipeline; this only removes the tool
   * that would hand raw image pixels to the model. Off by default.
   */
  readImage?: boolean
  /**
   * Whether the model gets the `read_image_text` tool, which reads the text out
   * of an image file with this machine's local recognizer. On by default where a
   * local reader is mounted: it is how a text-only model sees an attached
   * picture without the pixels ever leaving the machine.
   */
  readImageText?: boolean
}

export const Config: z<Config> = z.object({
  read: z.boolean().default(true),
  write: z.boolean().default(true),
  edit: z.boolean().default(true),
  applyPatch: z.boolean(),
  readLimit: z.number().default(READ_LIMIT),
  readMaxLineLength: z.number().default(READ_MAX_LINE_LENGTH),
  readMaxBytes: z.number().default(READ_MAX_BYTES),
  readStreamMinSize: z.number().default(STREAM_MIN_SIZE),
  readImage: z.boolean().default(false),
  readImageText: z.boolean().default(true),
})

/** Configuration after schemastery applied its defaults; `applyPatch` stays unset until {@link resolveConfig}. */
type ParsedConfig = Required<Omit<Config, 'applyPatch'>> & Pick<Config, 'applyPatch'>

/** Configuration with every switch decided. */
type ResolvedConfig = Required<Config>

/** Decide `applyPatch` from `edit` when the composition leaves it unset. */
function resolveConfig(config: ParsedConfig): ResolvedConfig {
  return { ...config, applyPatch: config.applyPatch ?? config.edit }
}

/** Every read cap counts lines/chars/bytes — a positive integer, or windowing arithmetic misbehaves silently. */
function assertPositiveInteger(name: string, value: number): void {
  if (!Number.isInteger(value) || value < 1) {
    throw new Error(`tool-fs: ${name} must be a positive integer`)
  }
}

/** Register the selected filesystem tools; `read_image` additionally requires a mounted attachment store. */
export function apply(ctx: Context, config: Config): void {
  // schemastery (Config) has already filled every defaulted field.
  const resolved = resolveConfig(config as ParsedConfig)
  assertPositiveInteger('readLimit', resolved.readLimit)
  assertPositiveInteger('readMaxLineLength', resolved.readMaxLineLength)
  assertPositiveInteger('readMaxBytes', resolved.readMaxBytes)
  assertPositiveInteger('readStreamMinSize', resolved.readStreamMinSize)
  const selection = new CallFileSelection(ctx)
  if (resolved.read) {
    applyReadTool(ctx, {
      limit: resolved.readLimit,
      maxLineLength: resolved.readMaxLineLength,
      maxBytes: resolved.readMaxBytes,
      streamMinSize: resolved.readStreamMinSize,
    }, selection)
  }
  // read_image is composition-conditional: without a mounted attachment store
  // the deployment cannot durably commit image bytes, so the tool never
  // registers; the execute body keeps a defensive re-check for direct callers.
  // Deployments that redact before storage can also switch the tool off for
  // every composition — the OCR pipeline keeps images readable as text.
  if (resolved.readImage) {
    ctx.inject(['attachments'], (imageCtx) => {
      applyReadImageTool(imageCtx, selection)
    })
  }
  // read_image_text is the text-only counterpart: it exists only while a plugin
  // that can read images locally is mounted, and it never depends on a model
  // accepting pixels. `ctx.inject` keeps the registration and the service
  // lifetime in step, so unmounting the reader unmounts the tool.
  if (resolved.readImageText) {
    ctx.inject(['veil'], (readerCtx) => {
      applyReadImageTextTool(readerCtx, selection)
    })
  }
  // One escalation API shared by the mutating tools: advertisement gating,
  // per-call policy resolution, and denial-marker mapping, all keyed off whether
  // the mounted ctx.fs confines (ctx.fs.sandboxMode).
  if (resolved.write || resolved.edit || resolved.applyPatch) {
    const sandbox = new FsSandboxController(ctx, selection)
    if (resolved.write) applyWriteTool(ctx, sandbox, resolved.edit, selection)
    if (resolved.edit) applyEditTool(ctx, sandbox, selection)
    if (resolved.applyPatch) applyApplyPatchTool(ctx, sandbox, selection)
  }
}
