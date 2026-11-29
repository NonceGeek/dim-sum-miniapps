import { restoreLoginState } from '../../utils/auth'
import { showCommonDialog } from '@dim-sum/common-dialog'
import { VideoAnalytics } from '../../utils/media-analytics'
import { PageAudio, videoHandlers } from '../../utils/page-media'
import { track, trackPage } from '../../utils/analytics'
import { readSearchHistory, saveSearchHistory, type SearchHistoryItem } from '../../utils/search-history'
import { openModelViewer } from '../../utils/model-viewer'
import { applyAppearance } from '../../utils/appearance'
import { createRequestId } from '../../utils/identity'
import { fetchSearch, fetchSuggestions, buildSuggestionTags, normalizeEntry, type Suggestion, type DisplayEntry } from '../../utils/search-v2'

function appendEntries(previous: DisplayEntry[], incoming: DisplayEntry[]): DisplayEntry[] {
  const seen = new Set(previous.map(entry => entry.id))
  return [...previous, ...incoming.filter(entry => {
    if (seen.has(entry.id)) return false
    seen.add(entry.id)
    return true
  })]
}

let searchSerial = 0
let filterSerial = 0
let primarySerial = 0
Page({
  data: { resultScrollTop: 0, resultMinHeight: 0, modelScrollOffset: 0, modelViewportTop: 0, modelViewportBottom: 0,
    searchFocused: false, historyOpen: false, historyMatches: [] as SearchHistoryItem[],
    keyword: '', searchedKeyword: '', mediaType: '',
    suggestionScrollLeft: 0, suggestionTags: [] as Suggestion[], selectedSuggestionId: '', primaryLoading: false, primaryError: '',
    similarPageCursor: '0',
    mediaFilters: [{ value: '', label: '全部' }, { value: 'text', label: '纯文本' }, { value: 'audio', label: '音频' }, { value: 'video', label: '视频' }, { value: 'image', label: '图片' }, { value: 'model3d', label: '3D 模型' }],
    direct: [] as DisplayEntry[], related: [] as DisplayEntry[], recommended: [] as DisplayEntry[], requestId: '',
    similarCursor: null as string | null, recommendedCursor: null as string | null,
    primaryCorpusId: null as number | null, semanticStatus: '', primaryStatus: '', semanticLoading: false,
    similarLoading: false, recommendedLoading: false, similarError: '', recommendedError: '',
    playingUrl: '', audioTimes: {} as Record<string, string>,
    loading: false, error: '',
  },
  _sectionPages: { primary: 0, similar: 0, recommended: 0 } as Record<string, number>,
  _impressions: new Set<string>(),
  _sectionObservers: new Map<string, { observer?: WechatMiniprogram.IntersectionObserver }>(),
  clearSectionObservers(sections = ['primary', 'similar', 'recommended']) {
    for (const section of sections) {
      this._sectionObservers.get(section)?.observer?.disconnect()
      this._sectionObservers.delete(section)
    }
  },
  _suggestionScrollOffset: 0,
  _resultViewportHeight: 0,
  _mediaVisible: true,
  _videos: null as VideoAnalytics | null,
  _audio: null as PageAudio | null,
  audio(): PageAudio { return this._audio || (this._audio = new PageAudio()) },
  ...videoHandlers,
  onReady() { this.updateModelViewport() },
  onResize() { this.updateModelViewport() },
  updateModelViewport() {
    this.createSelectorQuery().select('.result-scroll').boundingClientRect(rect => {
      if (!rect || Array.isArray(rect)) return
      this._resultViewportHeight = rect.height
      const info = wx.getSystemInfoSync()
      const tabHeight = 112 * info.windowWidth / 750 + (info.safeArea ? info.screenHeight - info.safeArea.bottom : 0)
      this.setData({ modelViewportTop: rect.top, modelViewportBottom: rect.bottom - tabHeight })
    }).exec()
  },
  onResultScroll(event: WechatMiniprogram.CustomEvent<{ scrollTop: number }>) {
    this.setData({ modelScrollOffset: event.detail.scrollTop })
  },
  onShow() { this._mediaVisible = true; trackPage(this); applyAppearance(this); this.reportSections(['primary', 'similar', 'recommended'], this.data.semanticStatus) },
  onHide() { this.clearSectionObservers(); this._mediaVisible = false; this._videos?.suspend(); this._audio?.stop(); this.setData({ playingUrl: '', historyOpen: false }) },
  onUnload() { this.clearSectionObservers(); ++primarySerial; this._mediaVisible = false; this._videos?.clear(); ++searchSerial; this._audio?.destroy() },
  onLoad(query: { keyword?: string; origin?: string; from?: string }) {
    const keyword = query.keyword ? decodeURIComponent(query.keyword) : ''
    this.setData({ keyword })
    if (keyword) this.search(keyword, false, query.origin === 'history' ? 'history' : 'search_box', query.from !== 'share')
  },
  async search(keyword: string, retry = false, origin = 'search_box', submit = true) {
    this.setData({ historyOpen: false })
    keyword = keyword.trim()
    if (!keyword || keyword.length > 100) {
      wx.showToast({ title: '请输入 1–100 字符的关键词', icon: 'none' })
      return
    }
    if (!retry) {
      try { saveSearchHistory(keyword) } catch (error) { console.warn('History save failed', error) }
    }
    this.resetSuggestionScroll()
    // A scroll command is separate from the position reported by native scrolling.
    this.setData({ resultScrollTop: this.data.modelScrollOffset }, () => {
      this.setData({ resultScrollTop: 0 })
    })
    this.clearSectionObservers()
    const serial = ++searchSerial
    ++filterSerial
    ++primarySerial
    const requestId = retry && this.data.requestId ? this.data.requestId : createRequestId()
    this._sectionPages = { primary: 0, similar: 0, recommended: 0 }; this._impressions = new Set()
    this._videos?.clear()
    this._audio?.stop()
    this.setData({ playingUrl: '' })
    this.setData({ modelScrollOffset: 0, resultMinHeight: 0, suggestionScrollLeft: 0, suggestionTags: [], selectedSuggestionId: '', primaryLoading: false, primaryError: '', similarPageCursor: '0', keyword, searchedKeyword: keyword, requestId, mediaType: '', loading: true, error: '', direct: [], related: [], recommended: [], similarCursor: null, recommendedCursor: null, primaryCorpusId: null, semanticStatus: '', primaryStatus: '', semanticLoading: false, similarLoading: false, recommendedLoading: false, similarError: '', recommendedError: '' })
    if (!retry && submit) track('search_submit', { query: keyword, requestId, origin })
    try {
      const suggestions = fetchSuggestions(keyword).catch(() => null)
      const response = await fetchSearch(keyword, requestId)
      if (serial !== searchSerial) return
      this.setData({ direct: response.primary ? [normalizeEntry(response.primary)] : [], related: appendEntries([], response.similar.map(normalizeEntry)), recommended: appendEntries([], response.recommended.map(normalizeEntry)), primaryCorpusId: response.primary?.corpusId ?? null, similarCursor: response.cursors.similarNext, recommendedCursor: response.cursors.recommendedNext, primaryStatus: response.sectionStatus.primary, semanticStatus: response.sectionStatus.semantic, loading: false })
      this.reportSections(['primary', 'similar', 'recommended'], response.sectionStatus.semantic)
      this.setData({ suggestionTags: buildSuggestionTags(response.primary, []), selectedSuggestionId: response.primary ? String(response.primary.corpusId) : '' })
      const tags = await suggestions
      if (serial === searchSerial && tags) this.setData({ suggestionTags: buildSuggestionTags(response.primary, tags) })
    } catch (_) {
      if (serial === searchSerial) this.setData({ loading: false, error: '搜索暂时失败，请重试' })
    }
  },
  onSuggestionScroll(event: WechatMiniprogram.CustomEvent<{ scrollLeft: number }>) {
    // Record native movement without sending a scroll command back to the view.
    this._suggestionScrollOffset = event.detail.scrollLeft
  },
  resetSuggestionScroll() {
    this.setData({ suggestionScrollLeft: this._suggestionScrollOffset }, () => {
      this._suggestionScrollOffset = 0
      this.setData({ suggestionScrollLeft: 0 })
    })
  },
  async onSuggestionTap(event: WechatMiniprogram.BaseEvent<WechatMiniprogram.IAnyObject, { id: string }>) {
    const tag = this.data.suggestionTags.find(item => item.id === event.currentTarget.dataset.id)
    if (!tag || (tag.id === this.data.selectedSuggestionId && !this.data.primaryError)) return
    const serial = searchSerial
    this.clearSectionObservers(['primary'])
    const selection = ++primarySerial
    this._audio?.stop()
    const original = this.data.suggestionTags.find(item => item.id === String(this.data.primaryCorpusId))
    const remaining = this.data.suggestionTags.filter(item => item.id !== tag.id && item.id !== original?.id)
    const suggestionTags = original ? (tag.id === original.id ? [original, ...remaining] : [original, tag, ...remaining]) : [tag, ...remaining]
    this.resetSuggestionScroll()
    this.setData({ suggestionTags, selectedSuggestionId: tag.id, primaryLoading: true, primaryError: '', playingUrl: '' })
    try {
      const response = await fetchSearch(tag.data, this.data.requestId, { primaryOnly: true })
      if (serial !== searchSerial || selection !== primarySerial) return
      if (response.sectionStatus.primary === 'error') throw new Error('精准匹配加载失败')
      this.setData({ direct: response.primary ? [normalizeEntry(response.primary)] : [], primaryStatus: response.sectionStatus.primary })
      this.reportSections(['primary'], response.sectionStatus.semantic)
    } catch (_) {
      if (serial === searchSerial && selection === primarySerial) this.setData({ primaryError: '精准匹配暂时无法加载，点击标签重试' })
    } finally {
      if (serial === searchSerial && selection === primarySerial) this.setData({ primaryLoading: false })
    }
  },
  onRetry() { this.search(this.data.searchedKeyword, true) },
  async onMediaFilterTap(event: WechatMiniprogram.BaseEvent<WechatMiniprogram.IAnyObject, { value: string }>) {
    const mediaType = event.currentTarget.dataset.value
    if (this.data.loading || mediaType === this.data.mediaType || !this.data.mediaFilters.some(filter => filter.value === mediaType)) return
    this._sectionPages.similar = 0
    this._sectionPages.recommended = 0
    track('media_filter_change', { query: this.data.searchedKeyword, mediaType, previous: this.data.mediaType })
    this.clearSectionObservers(['similar', 'recommended'])
    ++filterSerial
    this._audio?.stop()
    // Clearing the lists can shrink scrollHeight below the current viewport.
    // Keep this query's scroll extent so native scroll-view cannot clamp it upward.
    const resultMinHeight = Math.max(this.data.resultMinHeight, this.data.modelScrollOffset + this._resultViewportHeight)
    this.setData({ resultMinHeight, mediaType, related: [], recommended: [], similarCursor: null, recommendedCursor: null, similarPageCursor: '0', recommendedLoading: false, semanticStatus: 'loading', semanticLoading: false, similarLoading: false, similarError: '', recommendedError: '', playingUrl: '' })
    await this.onSemanticRetry()
  },
  async onSemanticRetry() {
    if (this.data.semanticLoading || this.data.loading) return
    const serial = searchSerial
    const filterVersion = filterSerial
    this.clearSectionObservers(['similar', 'recommended'])
    this.setData({ semanticLoading: true })
    try {
      const response = await fetchSearch(this.data.searchedKeyword, this.data.requestId, { semanticRetry: true, mediaType: this.data.mediaType, primaryCorpusId: this.data.primaryCorpusId })
      if (serial !== searchSerial || filterVersion !== filterSerial) return
      this.setData({ related: appendEntries([], response.similar.map(normalizeEntry)), similarPageCursor: '0', similarCursor: response.cursors.similarNext, semanticStatus: response.sectionStatus.semantic,
        recommended: appendEntries([], response.recommended.map(normalizeEntry)), recommendedCursor: response.cursors.recommendedNext,
      })
      this.reportSections(['similar', 'recommended'], response.sectionStatus.semantic)
    } catch (_) { if (serial === searchSerial && filterVersion === filterSerial) this.setData({ semanticStatus: 'error' }) }
    finally { if (serial === searchSerial && filterVersion === filterSerial) this.setData({ semanticLoading: false }) }
  },
  async onLoadMore(event: WechatMiniprogram.BaseEvent<WechatMiniprogram.IAnyObject, { part: string; replace?: boolean }>) {
    const part = event.currentTarget.dataset.part
    if (part !== 'similar' && part !== 'recommended') return
    const cursor = part === 'similar' ? this.data.similarCursor : this.data.recommendedCursor
    if (this.data.loading || this.data.similarLoading || this.data.semanticLoading || this.data[`${part}Loading`] || cursor === null) return
    if (part === 'similar') { ++filterSerial; this.setData({ recommendedLoading: false }) }
    const serial = searchSerial
    const filterVersion = filterSerial
    const replace = Boolean(event.currentTarget.dataset.replace)
    this.clearSectionObservers([part])
    this.setData({ [`${part}Loading`]: true, [`${part}Error`]: '' })
    try {
      const response = await fetchSearch(this.data.searchedKeyword, this.data.requestId, { part, cursor, mediaType: this.data.mediaType, similarPageCursor: this.data.similarPageCursor, primaryCorpusId: this.data.primaryCorpusId })
      if (serial !== searchSerial || filterVersion !== filterSerial) return
      if (response.sectionStatus.semantic === 'error') throw new Error('分区加载失败')
      const key = part === 'similar' ? 'related' : 'recommended'
      this.setData({ ...(part === 'similar' ? { similarPageCursor: cursor } : {}), [key]: appendEntries(replace ? [] : this.data[key], response[part].map(normalizeEntry)), [`${part}Cursor`]: part === 'similar' ? response.cursors.similarNext : response.cursors.recommendedNext, semanticStatus: response.sectionStatus.semantic })
      this.reportSections([part], response.sectionStatus.semantic, { [part]: response[part].length })
    } catch (_) { if (serial === searchSerial && filterVersion === filterSerial) this.setData({ [`${part}Error`]: '加载失败，点击重试' }) }
    finally { if (serial === searchSerial && filterVersion === filterSerial) this.setData({ [`${part}Loading`]: false }) }
  },
  reportSections(sections: string[], status: string, counts: Record<string, number> = {}) {
    for (const section of sections) {
      const state = section === 'primary' ? this.data.primaryStatus : status
      if (state !== 'success' && state !== 'fallback' && state !== 'error') continue
      const rows = section === 'primary' ? this.data.direct : section === 'similar' ? this.data.related : this.data.recommended
      // Empty primary/recommended sections have no visible section in the template.
      if (section !== 'similar' && !rows.length && state !== 'error') continue
      const signature = JSON.stringify([this.data.requestId, section, section === 'similar' ? this.data.mediaType : '', rows.map(row => row.id), state])
      if (this._impressions.has(signature)) continue
      this.clearSectionObservers([section])
      const pending: { observer?: WechatMiniprogram.IntersectionObserver } = {}
      this._sectionObservers.set(section, pending)
      const props = { query: this.data.searchedKeyword, section, resultCount: counts[section] ?? rows.length, status: state }
      wx.nextTick(() => {
        if (!this._mediaVisible || this._sectionObservers.get(section) !== pending) return
        const observer = this.createIntersectionObserver({ thresholds: [0] })
        pending.observer = observer
        observer.relativeTo('.result-scroll').observe(`#exposure-${section}`, result => {
          if (result.intersectionRatio <= 0 || !this._mediaVisible || this._sectionObservers.get(section) !== pending) return
          if (!this._impressions.has(signature)) {
            this._impressions.add(signature)
            track('search_section_impression', { ...props, page: this._sectionPages[section]++ })
          }
          observer.disconnect()
          this._sectionObservers.delete(section)
        })
      })
    }
  },
  refreshHistorySuggestions() {
    restoreLoginState()
    const { userInfo, accessToken, refreshToken } = getApp<IAppOption>().globalData
    if (!userInfo || !(accessToken || refreshToken)) {
      this.setData({ historyOpen: false, historyMatches: [] })
      return
    }
    try {
      const query = this.data.keyword.trim().toLowerCase()
      const historyMatches = readSearchHistory().filter(item => item.word.toLowerCase().includes(query))
      this.setData({ historyOpen: historyMatches.length > 0, historyMatches })
    } catch (error) {
      console.warn('History load failed', error)
      this.setData({ historyOpen: false, historyMatches: [] })
    }
  },
  onSearchFocus() {
    this.setData({ searchFocused: true })
    this.refreshHistorySuggestions()
  },
  onSearchBlur() { this.setData({ searchFocused: false }) },
  onHistoryDismiss() {
    this.setData({ historyOpen: false, searchFocused: false })
    wx.hideKeyboard()
  },
  onHistorySelect(event: WechatMiniprogram.BaseEvent<WechatMiniprogram.IAnyObject, { word: string }>) {
    const word = event.currentTarget.dataset.word
    this.onHistoryDismiss()
    if (word) this.search(word, false, 'history')
  },
  onHistoryClear() {
    wx.hideKeyboard()
    showCommonDialog(this, {
      title: '清空搜索记录？',
      content: '清空后无法恢复。',
      showCancel: true,
      cancelText: '取消',
      confirmText: '清空',
      onConfirm: () => {
        try {
          wx.removeStorageSync('cantonese-search-history')
          this.setData({ historyOpen: false, historyMatches: [] })
        } catch (_) {
          wx.showToast({ title: '清空失败，请重试', icon: 'none' })
        }
      },
    })
  },
  onSearchChange(event: WechatMiniprogram.CustomEvent<{ value: string }>) {
    this.setData({ keyword: event.detail.value })
    this.refreshHistorySuggestions()
  },
  onSearchSubmit(event?: WechatMiniprogram.CustomEvent<{ value: string }>) {
    const keyword = (event?.detail?.value ?? this.data.keyword).trim()
    if (!keyword) { wx.showToast({ title: '请输入搜索关键词', icon: 'none' }); return }
    this.search(keyword)
  },
  onClearTap() { this.setData({ keyword: '' }); this.refreshHistorySuggestions() },
  onShareAppMessage() {
    const keyword = this.data.searchedKeyword || this.data.keyword
    const shareId = createRequestId()
    track('mp_share', { shareId, channel: 'chat' })
    return { title: "粤语表达分享", path: `/pages/search-result/search-result?keyword=${encodeURIComponent(keyword)}&from=share&sid=${shareId}` }
  },
  onOpenModel(event: WechatMiniprogram.BaseEvent<WechatMiniprogram.IAnyObject, { id: string; url: string }>) {
    openModelViewer(event.currentTarget.dataset.id, event.currentTarget.dataset.url)
  },
  onMediaTap() { /* Keep media taps inside the card from opening entry details. */ },
  onUsageTap(event: WechatMiniprogram.BaseEvent<WechatMiniprogram.IAnyObject, { id: string }>) {
    const id = event.currentTarget.dataset.id
    if (!id) return
    const sections = [['primary', this.data.direct], ['similar', this.data.related], ['recommended', this.data.recommended]] as const
    const found = sections.find(([, rows]) => rows.some(row => row.id === id))
    if (found) track('search_result_click', { query: this.data.searchedKeyword, requestId: this.data.requestId, entryId: id, section: found[0], position: found[1].findIndex(row => row.id === id) })
    wx.navigateTo({ url: `/pages/entry-detail/entry-detail?id=${encodeURIComponent(id)}&query=${encodeURIComponent(this.data.searchedKeyword)}&section=${found?.[0] || ''}`, fail: () => wx.showToast({ title: '详情页面打开失败', icon: 'none' }) })
  },
  videoContext(event: WechatMiniprogram.BaseEvent) {
    const data = event.currentTarget.dataset
    const id = String(data.entryId || '')
    const section = this.data.direct.some(row => row.id === id) ? 'primary' : this.data.related.some(row => row.id === id) ? 'similar' : 'recommended'
    return { entryId: id, query: this.data.searchedKeyword, section }
  },
  onPlayAudio(event: WechatMiniprogram.BaseEvent<WechatMiniprogram.IAnyObject, { url: string }>) {
    const url = event.currentTarget.dataset.url
    const entry = [...this.data.direct, ...this.data.related, ...this.data.recommended].find(row => row.audioUrl === url)
    this.audio().play(url, this.data.playingUrl, (playingUrl: string) => this.setData({ playingUrl }),
      entry ? { entryId: entry.id, surface: 'search_result', schemaVersion: 2, target: 'asset' } : undefined,
      (duration: number) => {
        const seconds = Math.ceil(duration)
        this.setData({ audioTimes: { ...this.data.audioTimes, [url]: `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}` } })
      })
  },
  onPreviewImage(event: WechatMiniprogram.BaseEvent<WechatMiniprogram.IAnyObject, { url: string }>) {
    const url = event.currentTarget.dataset.url
    if (url) wx.previewImage({ urls: [url], fail: () => wx.showToast({ title: '图片打开失败', icon: 'none' }) })
  },
})
export {}
