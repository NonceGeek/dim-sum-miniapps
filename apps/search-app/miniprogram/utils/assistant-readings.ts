import type { AssistantBlock, AssistantEntry } from './assistant-stream'

// AI cards may contain only the primary reading; the canonical entry has all sections.
export function createReadingCache(fetchEntry: (id: string) => Promise<{ allJyutping: string }>) {
  const values = new Map<string, string>()
  const pending = new Map<string, Promise<void>>()
  const entries = (blocks: AssistantBlock[]) => blocks.flatMap(block => [...(block.entry ? [block.entry] : []), ...(block.entries || []), ...(block.rows || []).flatMap(row => row.cells.flatMap(cell => cell.entry ? [cell.entry] : []))])
  const applyEntry = (entry: AssistantEntry) => values.has(entry.entryId) ? { ...entry, allJyutping: values.get(entry.entryId) || entry.allJyutping || entry.jyutping } : entry
  return {
    apply: (blocks: AssistantBlock[]) => blocks.map(block => ({ ...block, ...(block.entry ? { entry: applyEntry(block.entry) } : {}), ...(block.entries ? { entries: block.entries.map(applyEntry) } : {}), ...(block.rows ? { rows: block.rows.map(row => ({ ...row, cells: row.cells.map(cell => cell.entry ? { ...cell, entry: applyEntry(cell.entry) } : cell) })) } : {}) })),
    async load(blocks: AssistantBlock[]) {
      await Promise.all(entries(blocks).map(entry => {
        const id = entry.entryId
        if (!id || values.has(id)) return Promise.resolve()
        if (!pending.has(id)) {
          // Empty results are remembered; failures may retry on the next answer.
          pending.set(id, fetchEntry(id).then(result => { values.set(id, result.allJyutping || '') }).catch(() => { /* Keep the original card if enrichment fails. */ }).finally(() => pending.delete(id)))
        }
        return pending.get(id)
      }))
    },
  }
}
