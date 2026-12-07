export type ToolTiming = { tool: string; ms: number }
export type AssistantActivity = { id: string; tool: string; label: string; query: string; state: 'running' | 'done' | 'interrupted'; startedAt: number; elapsed: string }
export function activityLabel(tool: string): string {
  return tool === 'search_corpus' ? '检索语料' : tool === 'find_cloze_questions' ? '查找练习' : ''
}
export function timingActivities(tools: ToolTiming[] = []): AssistantActivity[] {
  return tools.filter(tool => activityLabel(tool.tool)).map((tool, index) => ({ id: `timing-${index}`, tool: tool.tool, label: activityLabel(tool.tool), query: '', state: 'done', startedAt: 0, elapsed: (tool.ms / 1000).toFixed(1) }))
}
