/** Inline text and reference presentation; business rules supply resolved JSON data and actions. */
import type { HTMLAttributes } from 'react'
import { Fragment } from 'react'
import type { ReactNode } from 'react'
import clsx from 'clsx'
import { ReferenceIconRegular, type ReferenceIconKind } from './ReferenceIcon.tsx'
import css from './user-text.module.css'
import markdownCss from './markdown/MarkdownText.module.css'

/** Plain text follows the wrapping and typography of its host. */
export interface UserTextRunProps {
  readonly text: string
}

/**
 * Render an uninterpreted inline text run.
 * @param props - text retained verbatim from the caller's document.
 * @returns one inline run without Markdown or reference recognition.
 */
export function UserTextRun({ text }: UserTextRunProps): ReactNode {
  return <span className={css.plainRun}>{text}</span>
}

/** Presentation selected by a reference renderer, independent of its matching grammar. */
export interface ReferenceChipProps {
  readonly appearance: ReferenceIconKind | 'skill' | 'command'
  /** Decorative icon supplied by the reference owner, in the surrounding text's size. */
  readonly renderIcon?: (props: { size: number; className: string | undefined }) => ReactNode
  /** Explicit object-menu gesture bindings; absent for display-only references. */
  readonly contextMenuProps?: Pick<HTMLAttributes<HTMLElement>, 'onContextMenu' | 'onKeyDown' | 'tabIndex'>
  readonly label: string
  readonly title: string
  /** Absent for display-only references and previews. */
  readonly onActivate?: () => void
}

/**
 * Render a reference label or its explicitly supplied activation action.
 * Text selection and repeated pointer clicks do not activate the reference.
 * @param props - resolved visual fields and optional action from the owning renderer.
 * @returns an inline label, or a keyboard-accessible button when activation is supplied.
 */
export function ReferenceChip({
  appearance, label, title, onActivate, contextMenuProps, renderIcon,
}: ReferenceChipProps): ReactNode {
  const slash = appearance === 'skill' || appearance === 'command'
  const contents = <>
    {!slash && (renderIcon?.({ size: 16, className: css.refIcon })
      ?? <ReferenceIconRegular kind={appearance} size={16} className={css.refIcon} />)}
    {label}
  </>
  const className = clsx(css.refChip, slash && css.slashChip)
  return onActivate === undefined
    ? <span
      {...contextMenuProps}
      className={className}
      data-ref-chip={appearance}
      title={title}
    >{contents}</span>
    : <button
      type="button"
      {...contextMenuProps}
      className={clsx(className, markdownCss.fileMention)}
      data-ref-chip={appearance}
      title={title}
      onClick={(event) => {
        if (event.detail > 1 || (event.detail !== 0 && event.currentTarget.ownerDocument.getSelection()?.isCollapsed === false)) return
        onActivate()
      }}
    >{contents}</button>
}

/** The wire form a session chip serializes to; label is the display text. */
const SESSION_WIRE_RE = /@\[([^\]\n]+)\]\(dsh-session:[^)\s]+\)/gu

/** Sentence punctuation a bare `@name` token may carry without being part of the reference. */
const TRAILING_PUNCTUATION_RE = /[.,;:!?，。；：！？]+$/u

interface DecorationRange {
  readonly start: number
  readonly end: number
  /** Matched source text (hover title). */
  readonly label: string
  readonly kind: 'session' | 'plain'
  /** Pre-resolved display text (wire folds); derived from label when absent. */
  readonly display?: string
}

/** Optional navigation supplied by consumers that can preview references. */
export interface UserTextReferences {
  /** Open a file path decoded from an `@` mention. */
  openFile: (path: string) => void
  /** Open the source of a skill loaded for this message. */
  openSkill: (name: string) => void
}

/**
 * Spans of `text` the caller restored from a redaction placeholder, and the
 * colour to paint them in, so a reader can tell restored values from what they
 * typed.
 */
export interface UserTextHighlight {
  /** Half-open `[start, end)` offsets into the projected text. */
  readonly spans: readonly (readonly [number, number])[]
  /** Any CSS colour; the caller owns the preference behind it. */
  readonly color: string
}

/**
 * Split one sent text into inline plain runs and reference chips.
 * @param text - the logged model text of the message or queue row.
 * @param sessionLabels - exact session mention labels associated by an adjacent recall.
 * @param slashNames - names a `/name` token may decorate as: the skills the
 * host loaded for this message, or the command a command bubble echoes
 * (unsent queue rows pass none).
 * @param slashKind - the chip kind those tokens render as.
 * @param references - optional file and skill preview actions; session and command tokens stay labels.
 * @param highlight - optional spans the caller restored from a redaction placeholder,
 *   painted in the colour it gives so a reader can tell them from ordinary text.
 * @returns inline nodes covering the whole text.
 */
export function projectUserText(
  text: string,
  sessionLabels: readonly string[],
  slashNames: readonly string[] = [],
  slashKind: 'skill' | 'command' = 'skill',
  references?: UserTextReferences,
  highlight?: UserTextHighlight,
): ReactNode {
  const ranges: DecorationRange[] = []
  SESSION_WIRE_RE.lastIndex = 0
  let wire: RegExpExecArray | null
  while ((wire = SESSION_WIRE_RE.exec(text)) !== null) {
    ranges.push({
      start: wire.index,
      end: wire.index + wire[0].length,
      label: wire[0],
      kind: 'session',
      display: wire[1] as string, // non-optional capture in SESSION_WIRE_RE
    })
  }
  for (const rawLabel of [...new Set(sessionLabels)].sort((a, b) => b.length - a.length)) {
    const label = `@${rawLabel}`
    let start = text.indexOf(label)
    while (start >= 0) {
      ranges.push({ start, end: start + label.length, label, kind: 'session' })
      start = text.indexOf(label, start + label.length)
    }
  }
  // A `/` token ends at whitespace or the text end like the host skill
  // gesture; only `@` tokens shed sentence punctuation below.
  const re = /(^|\s)(\/[\w-]+(?=\s|$)|@"[^"\n]+"|@[^\s]+)/gu
  let m: RegExpExecArray | null
  while ((m = re.exec(text)) !== null) {
    const tokenStart = m.index + (m[1] as string).length // (^|\s) captures '' at line start
    const rawLabel = m[2] as string // non-optional alternation capture
    const label = rawLabel.startsWith('@"')
      ? rawLabel
      : rawLabel.replace(TRAILING_PUNCTUATION_RE, '')
    if (label.length <= 1) continue
    if (label.startsWith('/') && !slashNames.includes(label.slice(1))) continue
    ranges.push({ start: tokenStart, end: tokenStart + label.length, label, kind: 'plain' })
  }
  const rankOf = (range: DecorationRange): number => range.kind === 'session' ? 0 : 1
  ranges.sort((a, b) => a.start - b.start || rankOf(a) - rankOf(b) || b.end - a.end)
  const parts: ReactNode[] = []
  let cursor = 0
  // A restored original is ordinary text to every other reader of this string,
  // so it is painted here rather than flagged at the source: the range list
  // arrives already offset into `text`.
  const hits = highlight === undefined
    ? []
    : [...highlight.spans]
      .filter(([start, end]) => start < end)
      .sort((a, b) => a[0] - b[0])
  const pushPlain = (from: number, to: number): void => {
    let at = from
    for (const [start, end] of hits) {
      if (end <= at || start >= to) continue
      const open = Math.max(start, at)
      const close = Math.min(end, to)
      if (open > at) parts.push(<span key={`t${at}`} className={css.plainRun}>{text.slice(at, open)}</span>)
      parts.push(
        <span key={`h${open}`} className={css.restoredHit} style={{ color: highlight?.color }}>{text.slice(open, close)}</span>,
      )
      at = close
    }
    if (at < to) parts.push(<span key={`t${at}`} className={css.plainRun}>{text.slice(at, to)}</span>)
  }
  for (const range of ranges) {
    if (range.start < cursor) continue
    const { start: tokenStart, end, label, kind } = range
    if (tokenStart > cursor) pushPlain(cursor, tokenStart)
    const referenceKind = kind === 'session'
      ? 'session'
      : label.startsWith('@')
        ? label.replace(/^@"|"$/gu, '').endsWith('/') ? 'folder' : 'file'
        : undefined
    const displayLabel = range.display
      ?? (referenceKind === undefined
        ? label
        : referenceKind === 'session'
          ? label.slice(1)
          : label.slice(1).replace(/^"|"$/gu, '').split(/[\\/]/u).filter(Boolean).at(-1) ?? label.slice(1))
    const contents = <>
      {referenceKind !== undefined && (
        <ReferenceIconRegular kind={referenceKind} size={16} className={css.refIcon} />
      )}
      {displayLabel}
    </>
    const open = references === undefined ? undefined
      : referenceKind === 'file'
        ? () => { references.openFile(label.slice(1).replace(/^"|"$/gu, '')) }
        : referenceKind === undefined && slashKind === 'skill'
          ? () => { references.openSkill(label.slice(1)) }
          : undefined
    const className = clsx(css.refChip, referenceKind === undefined && css.slashChip)
    parts.push(open === undefined
      ? <span key={tokenStart} className={className} data-ref-chip={referenceKind ?? slashKind} title={label}>
        {contents}
      </span>
      : <button
        key={tokenStart}
        type="button"
        className={clsx(className, markdownCss.fileMention)}
        data-ref-chip={referenceKind ?? slashKind}
        title={label}
        onClick={(event) => {
          if (event.detail > 1 || (event.detail !== 0 && event.currentTarget.ownerDocument.getSelection()?.isCollapsed === false)) return
          open()
        }}
      >
        {contents}
      </button>)
    cursor = end
  }
  if (parts.length === 0 && hits.length === 0) return <span className={css.plainRun}>{text}</span>
  if (cursor < text.length) pushPlain(cursor, text.length)
  return <>{parts}</>
}

/**
 * Paint the spans of `text` that a caller restored from a redaction placeholder.
 * Ordinary text stays a bare string, so a reader with nothing to restore adds no
 * wrapper element to the surrounding markup.
 * @param text - the already-restored text.
 * @param spans - half-open `[start, end)` offsets holding a restored value.
 * @param color - any CSS colour; the caller owns the preference behind it.
 * @returns the text with each restored run wrapped in the highlight span.
 */
export function highlightRestoredSpans(
  text: string,
  spans: readonly (readonly [number, number])[],
  color: string,
): ReactNode {
  const hits = spans
    .filter(([start, end]) => start < end && end <= text.length)
    .sort((left, right) => left[0] - right[0])
  if (hits.length === 0) return text
  const parts: ReactNode[] = []
  let cursor = 0
  for (const [start, end] of hits) {
    const open = Math.max(start, cursor)
    if (open >= end) continue
    if (open > cursor) parts.push(text.slice(cursor, open))
    parts.push(
      <span key={`h${open}`} className={css.restoredHit} style={{ color }}>{text.slice(open, end)}</span>,
    )
    cursor = end
  }
  if (cursor < text.length) parts.push(text.slice(cursor))
  return <Fragment>{parts}</Fragment>
}
