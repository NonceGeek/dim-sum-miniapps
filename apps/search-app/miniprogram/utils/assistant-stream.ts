import type { QuizQuestion } from './assistant-quiz'
import { allEntryJyutping } from './entry-jyutping'

/** Incremental UTF-8 and SSE decoding; no TextDecoder dependency on older devices. */
export function createAssistantStream(onEvent: (event: Record<string, any>) => void) {
  let bytes: number[] = [], line = ''
  function lines(text: string) {
    line += text
    let end: number
    while ((end = line.indexOf('\n')) >= 0) {
      const value = line.slice(0, end).replace(/\r$/, '')
      line = line.slice(end + 1)
      if (!value.startsWith('data: ')) continue
      const data = value.slice(6)
      if (data === '[DONE]') continue
      onEvent(JSON.parse(data))
    }
  }
  return {
    feed(chunk: ArrayBuffer) {
      bytes = bytes.concat(Array.from(new Uint8Array(chunk)))
      let text = '', i = 0
      while (i < bytes.length) {
        const first = bytes[i], count = first < 128 ? 1 : first >= 194 && first < 224 ? 2 : first < 240 && first >= 224 ? 3 : first >= 240 && first < 245 ? 4 : 0
        if (!count) { text += '\ufffd'; i++; continue }
        if (i + count > bytes.length) break
        let point = first & (count === 1 ? 127 : (1 << (7 - count)) - 1), valid = true
        for (let j = 1; j < count; j++) { if ((bytes[i + j] & 192) !== 128) { valid = false; break }; point = (point << 6) | (bytes[i + j] & 63) }
        if (!valid || point > 0x10ffff || (point >= 0xd800 && point <= 0xdfff) || (count > 1 && point < [0, 0, 128, 2048, 65536][count])) { text += '\ufffd'; i++; continue }
        text += String.fromCodePoint(point); i += count
      }
      bytes = bytes.slice(i)
      lines(text)
    },
    end() { if (bytes.length) lines('\ufffd'); if (line) lines('\n') },
  }
}

export type AssistantEntry = { entryId: string; entryName: string; jyutping?: string; allJyutping?: string; content?: { sections?: { jyutping?: string | null }[] }; meaning?: string; assets?: { audioUrl?: string }; source?: { categoryName?: string; categoryDisplayName?: string | null } }
export type AssistantBlock = { type: string; answerBlockType?: string; answerBlockIndex?: number; questions?: QuizQuestion[]; answered?: number; correct?: number; complete?: boolean; title?: string; entry?: AssistantEntry; entries?: AssistantEntry[]; items?: string[]; markdown?: string; columns?: string[]; rows?: { label?: string; cells: { kind: string; text?: string; entry?: AssistantEntry; columnLabel?: string; position?: number; nodes?: ReturnType<typeof assistantMarkdown> }[] }[] }
/** Comparison rows become stacked cards on mobile; corpus results reuse example lists. */
export function displayBlocks(blocks: AssistantBlock[]): AssistantBlock[] {
  const displayed = blocks.flatMap((source, index) => {
    const block = { ...source, answerBlockType: source.answerBlockType ?? source.type, answerBlockIndex: source.answerBlockIndex ?? index }
    let position = 0
    if (block.type === 'quiz') return block.questions?.length ? [block] : []
    if (['word_card', 'example_list', 'suggestions', 'text'].includes(block.type)) return [block]
    if (block.type === 'corpus_results') return [{ ...block, type: 'example_list' }]
    if (block.type === 'compare_table') return [{ ...block, rows: (block.rows || []).map(row => ({ ...row, cells: (row.cells || []).map((cell, index) => ({ ...cell, ...(cell.kind === 'entry' && cell.entry ? { position: position++ } : {}), columnLabel: block.columns?.[index] || '', ...(cell.entry ? { entry: { ...cell.entry, allJyutping: allEntryJyutping(cell.entry) } } : {}), ...(cell.kind === 'text' ? { nodes: assistantMarkdown(cell.text || '—') } : {}) })) })) }]
    return []
  })
  return displayed.map(block => ({ ...block,
    ...(block.entry ? { entry: { ...block.entry, allJyutping: allEntryJyutping(block.entry) } } : {}),
    ...(block.entries ? { entries: block.entries.map(entry => ({ ...entry, allJyutping: allEntryJyutping(entry) })) } : {}),
  }))
}

/** Rich-text nodes avoid injecting model-produced HTML. */
export function assistantMarkdown(markdown: string) {
  return markdown.split('\n').map(line => ({ name: 'div', attrs: { style: 'margin-bottom:6px;white-space:pre-wrap' }, children: line.replace(/^\s*[-*]\s+/, '• ').split(/(\*\*[^*]+\*\*)/g).filter(Boolean).map(text => text.startsWith('**') && text.endsWith('**') ? { name: 'strong', children: [{ type: 'text', text: text.slice(2, -2) }] } : { type: 'text', text }) }))
}
