import type { AssistantBlock } from './assistant-stream'

export type QuizQuestion = { questionId: number; scene?: string; stemPre: string; stemPost: string; options: { text: string; jyutping?: string }[]; answerIndex: number; explanation?: string; selectedIndex?: number }
export function createQuizState() {
  const choices = new Map<string, number>()
  return {
    answer(rowId: string, block: number, question: number, option: number) {
      const key = `${rowId}:${block}:${question}`
      if (!choices.has(key)) choices.set(key, option)
    },
    apply(rowId: string, blocks: AssistantBlock[]): AssistantBlock[] {
      return blocks.map((block, index) => {
        if (block.type !== 'quiz') return block
        const questions = (block.questions || []).map((question, qi) => ({ ...question, selectedIndex: choices.get(`${rowId}:${index}:${qi}`) ?? -1 }))
        const answered = questions.filter(question => question.selectedIndex >= 0).length
        return { ...block, questions, answered, correct: questions.filter(question => question.selectedIndex === question.answerIndex).length, complete: questions.length > 0 && answered === questions.length }
      })
    },
    clear() { choices.clear() },
  }
}
export function quizResultLabel(block: AssistantBlock): string {
  const questions = block.questions || []
  const details = questions.map((q, index) => `第 ${index + 1} 题「${q.stemPre}＿${q.stemPost}」选了「${q.options[q.selectedIndex ?? -1]?.text || ''}」${q.selectedIndex === q.answerIndex ? '答对' : '答错'}，答案「${q.options[q.answerIndex]?.text || ''}」`).join('；')
  return `我完成了练习，答对 ${block.correct || 0}/${questions.length} 题：${details}。请讲解我答错的题。`
}
