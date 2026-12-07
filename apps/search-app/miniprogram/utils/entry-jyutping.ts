export function allEntryJyutping(entry: { jyutping?: string | null; content?: { sections?: { jyutping?: string | null }[] } }): string {
  return Array.from(new Set([entry.jyutping, ...(entry.content?.sections || []).map(section => section.jyutping)]
    .flatMap(value => (value || '').split('/')).map(value => value.trim()).filter(Boolean))).join(' / ')
}
