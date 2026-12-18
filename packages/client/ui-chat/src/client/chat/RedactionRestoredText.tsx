/** Mark originals restored from redaction placeholders inside sent user messages. */
import type { UserTextNodeProps } from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { UserTextRule } from '@deepseek-ai/dsh-client-ui-conversation/client'
import { highlightRestoredSpans, type UserTextHighlight } from '@deepseek-ai/dsh-client-ui-primitives/client'

declare module '@deepseek-ai/dsh-client-ui-conversation/client' {
  interface UserTextDataMap {
    /** One rendered range of an original restored from a redaction placeholder. */
    redactionRestored: {
      /** Reader-selected colour for restored originals. */
      readonly color: string
    }
  }

  interface UserTextFacts {
    /** Restored ranges in the displayed text and the colour chosen for them. */
    readonly redactionHighlight: UserTextHighlight
  }
}

/**
 * Claim every restored range before rules that would otherwise style the value
 * as a reference or credential. Plain text outside those ranges keeps its
 * normal UserText rendering.
 */
export const redactionRestoredRule: UserTextRule<'redactionRestored'> = {
  id: 'redactionRestored',
  order: -10,
  match(text, from, context) {
    const highlight = context.read('redactionHighlight')
    if (highlight === undefined) return undefined
    let next: { readonly start: number; readonly end: number } | undefined
    for (const [start, end] of highlight.spans) {
      if (end <= start || end <= from || end > text.length) continue
      const clipped = Math.max(start, from)
      if (next === undefined || clipped < next.start) next = { start: clipped, end }
    }
    return next === undefined
      ? undefined
      : { id: 'redactionRestored', start: next.start, end: next.end, data: { color: highlight.color } }
  },
}

/**
 * Paint one restored original with the reader's colour and restored-value emphasis.
 * @param props - rule-produced restored node and its raw displayed text.
 * @returns inline highlighted text that keeps its original characters.
 */
export function RedactionRestoredText({ node, raw }: UserTextNodeProps<'redactionRestored'>) {
  return <>{highlightRestoredSpans(raw, [[0, raw.length]], node.data.color)}</>
}
