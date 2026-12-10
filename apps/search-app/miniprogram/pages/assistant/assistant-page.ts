import { createQuizState, quizResultLabel } from "../../utils/assistant-quiz";
import { API } from "../../config/api";
import { applyAppearance } from "../../utils/appearance";
import { auth, requireLogin, restoreLoginState } from "../../utils/auth";
import { showCommonDialog } from "@dim-sum/common-dialog";
import {
  assistantErrorMessage,
  assistantLogin,
  assistantQuota,
  sendAssistant,
  takeAssistantEntry,
  type AssistantContext,
} from "../../utils/assistant";
import { assistantMarkdown, displayBlocks } from "../../utils/assistant-stream";
import { createRequestId } from "../../utils/identity";
import { track, trackPage } from "../../utils/analytics";
import { observeAudio } from "../../utils/media-analytics";
import { observeAudioLoading } from "../../utils/page-media";
import {
  listConversations,
  cachedConversations,
  invalidateConversations,
  rememberConversation,
  loadConversation,
  deleteConversation,
  conversationGroups,
  historyRows,
} from "../../utils/assistant-history";
import { fetchEntry } from "../../utils/search-v2";
import { createReadingCache } from "../../utils/assistant-readings";
import type { AssistantActivity } from "../../utils/assistant-progress";

function randomExamples(): string[] {
  const pool = Array.from(new Set(API.examples_pool));
  for (let i = pool.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [pool[i], pool[j]] = [pool[j], pool[i]];
  }
  return pool.slice(0, 3);
}

type ChatRow = {
  action?: boolean;
  fromHistory?: boolean;
  stopped?: boolean;
  id: string;
  role: string;
  text: string;
  nodes: ReturnType<typeof assistantMarkdown>;
  blocks: ReturnType<typeof displayBlocks>;
  status: string;
  error: string;
  elapsed: string;
  activities?: AssistantActivity[];
  progressOpen?: boolean;
  progressTime?: string;
};
// Shared by the AI小助手 tab and the stacked chat page opened from search results / entry details.
export function registerAssistantPage() {
  Page({
    data: {
      authChecking: true,
      examples: randomExamples(),
      input: "",
      hasInput: false,
      inputFocused: false,
      messages: [] as ChatRow[],
      busy: false,
      remaining: null as number | null,
      quotaError: "",
      quotaLabel: "正在查询剩余次数…",
      loggedIn: false,
      bottom: "",
      playingUrl: "",
      historyVisible: false,
      historyLoading: false,
      historyOpening: "",
      historyDeleting: "",
      historyError: "",
      historyGroups: [] as ReturnType<typeof conversationGroups>,
      activeConversation: "",
    },
    _id: "",
    _expired: false,
    _context: { source: "tab" } as AssistantContext,
    onLoad() {
      restoreLoginState();
      this.setData({ loggedIn: !!auth.getAccessToken(), authChecking: true });
    },
    _request: null as ReturnType<typeof sendAssistant> | null,
    _audio: null as WechatMiniprogram.InnerAudioContext | null,
    _audioCancel: undefined as (() => void) | undefined,
    _version: -1,
    _run: 0,
    _quotaSerial: 0,
    _historySerial: 0,
    _quiz: createQuizState(),
    _readings: createReadingCache(fetchEntry),
    refreshReadings() {
      const conversation = this._id,
        version = auth.getSessionVersion();
      const current = () =>
        conversation === this._id && version === auth.getSessionVersion();
      const apply = () => {
        if (current())
          this.setData({
            messages: this.data.messages.map((row) => ({
              ...row,
              blocks: this._readings.apply(row.blocks),
            })),
          });
      };
      apply();
      this._readings
        .load(this.data.messages.flatMap((row) => row.blocks))
        .then(apply);
    },
    _progressTimer: undefined as ReturnType<typeof setInterval> | undefined,
    async onShow() {
      this.setData({ authChecking: true });
      restoreLoginState();
      applyAppearance(this);
      trackPage(this);
      const tab = this.getTabBar();
      if (tab) tab.setData({ value: "/pages/assistant/assistant" });
      if (this._version !== auth.getSessionVersion()) {
        this.reset();
        this._version = auth.getSessionVersion();
      }
      const entry = takeAssistantEntry();
      // A plain tab tap resumes the current conversation; only entries with a first question start a new one.
      if (entry?.text) {
        this.reset();
        this._context = entry.context;
      }
      if (!this._id) this._id = createRequestId();
      const loggedIn = !!auth.getAccessToken();
      this.setData({ loggedIn });
      if (!loggedIn && !(await requireLogin(this, () => this.onShow()))) {
        this.setData({ authChecking: false });
        return;
      }
      this.setData({ loggedIn: true, authChecking: false });
      await this.loadQuota();
      if (entry?.text) this.send(entry.text);
    },
    reset() {
      this._quiz.clear();
      clearInterval(this._progressTimer ?? 0);
      this._progressTimer = undefined;
      this._historySerial++;
      this._run++;
      this._quotaSerial++;
      this._request?.cancel();
      this._request = null;
      this.stopAudio();
      this._id = createRequestId();
      this._expired = false;
      this._context = { source: "tab" };
      this.setData({
        examples: randomExamples(),
        messages: [],
        input: "",
        hasInput: false,
        inputFocused: false,
        busy: false,
        remaining: null,
        quotaError: "",
        quotaLabel: "正在查询剩余次数…",
        historyVisible: false,
        historyLoading: false,
        historyOpening: "",
        historyDeleting: "",
        historyError: "",
        historyGroups: [],
        activeConversation: "",
      });
    },
    onNew() {
      if (
        !this.data.busy &&
        !this.data.historyOpening &&
        !this.data.historyDeleting
      ) {
        this.reset();
        this.loadQuota();
      }
    },
    async onOpenHistory() {
      if (!this.data.loggedIn || this.data.historyDeleting) return;
      const serial = ++this._historySerial,
        version = auth.getSessionVersion();
      const cached = cachedConversations();
      this.setData({
        historyVisible: true,
        historyLoading: cached === null,
        historyError: "",
        historyOpening: "",
        historyGroups: cached === null ? [] : conversationGroups(cached),
      });
      try {
        const result = await listConversations();
        if (
          serial === this._historySerial &&
          version === auth.getSessionVersion()
        )
          this.setData({
            historyGroups: conversationGroups(result.conversations),
          });
      } catch (error) {
        if (
          serial === this._historySerial &&
          version === auth.getSessionVersion()
        )
          this.setData({ historyError: assistantErrorMessage(error) });
      } finally {
        if (serial === this._historySerial)
          this.setData({ historyLoading: false });
      }
    },
    onCloseHistory() {
      this._historySerial++;
      this.setData({
        historyVisible: false,
        historyOpening: "",
        historyLoading: false,
      });
    },
    async onSelectHistory(event: WechatMiniprogram.BaseEvent) {
      const id = event.currentTarget.dataset.id as string;
      if (
        !id ||
        this.data.busy ||
        this.data.historyOpening ||
        this.data.historyDeleting
      )
        return;
      const serial = ++this._historySerial,
        version = auth.getSessionVersion();
      this.setData({ historyOpening: id, historyError: "" });
      try {
        const result = await loadConversation(id);
        if (
          serial !== this._historySerial ||
          version !== auth.getSessionVersion()
        )
          return;
        const messages = historyRows(result.messages);
        this.reset();
        this._id = result.conversation.id;
        this.setData({
          messages: messages.map((row) => ({
            ...row,
            blocks: this._quiz.apply(row.id, row.blocks),
          })),
          activeConversation: this._id,
          bottom: messages.length
            ? `message-${messages[messages.length - 1].id}`
            : "",
        });
        this.refreshReadings();
        this.loadQuota();
      } catch (error) {
        if (
          serial === this._historySerial &&
          version === auth.getSessionVersion()
        )
          this.setData({ historyError: assistantErrorMessage(error) });
      } finally {
        if (serial === this._historySerial)
          this.setData({ historyOpening: "" });
      }
    },
    // Tap the trash icon on the open conversation, or long-press any conversation in the list.
    onDeleteHistory(event: WechatMiniprogram.BaseEvent) {
      const { id, title } = event.currentTarget.dataset as { id?: string; title?: string };
      if (
        !id ||
        this.data.busy ||
        this.data.historyOpening ||
        this.data.historyDeleting
      )
        return;
      const version = auth.getSessionVersion();
      showCommonDialog(this, {
        title: "删除这条对话？",
        content: `删除「${title || "新对话"}」后无法恢复。`,
        showCancel: true,
        cancelText: "取消",
        confirmText: "删除",
        onConfirm: () => this.removeHistory(id, version),
      });
    },
    async removeHistory(id: string, version: number) {
      if (
        version !== auth.getSessionVersion() ||
        this.data.busy ||
        this.data.historyDeleting
      )
        return;
      this.setData({ historyDeleting: id });
      try {
        await deleteConversation(id);
        if (version !== auth.getSessionVersion()) return;
        const groups = conversationGroups(cachedConversations() || []);
        if (this._id === id) {
          const visible = this.data.historyVisible;
          this.reset();
          this.setData({ historyVisible: visible, historyGroups: groups });
          this.loadQuota();
        } else this.setData({ historyGroups: groups });
      } catch (error) {
        if (version === auth.getSessionVersion())
          wx.showToast({ title: assistantErrorMessage(error), icon: "none" });
      } finally {
        if (version === auth.getSessionVersion())
          this.setData({ historyDeleting: "" });
      }
    },
    async loadQuota() {
      const serial = ++this._quotaSerial,
        version = auth.getSessionVersion();
      try {
        const quota = await assistantQuota();
        if (
          serial === this._quotaSerial &&
          version === auth.getSessionVersion()
        )
          this.setData({
            remaining: quota.remaining,
            quotaError: "",
            quotaLabel: `今日剩余 ${quota.remaining}/${quota.limit} 次`,
          });
      } catch (error) {
        if (
          serial === this._quotaSerial &&
          version === auth.getSessionVersion()
        )
          this.setData({
            quotaError: assistantErrorMessage(error),
            quotaLabel: "次数加载失败 · 点此重试",
          });
      }
    },
    onInputFocus() {
      this.setData({ inputFocused: true });
    },
    onInputBlur() {
      this.setData({ inputFocused: false });
    },
    onInput(event: WechatMiniprogram.CustomEvent<{ value: string }>) {
      this.setData({
        input: event.detail.value,
        hasInput: !!event.detail.value.trim(),
      });
    },
    onSend() {
      if (this.data.busy) {
        this.onStop();
        return;
      }
      if (
        !this.data.busy &&
        this.data.remaining !== 0 &&
        this.data.input.trim()
      )
        this.send(this.data.input);
    },
    onStop() {
      if (!this.data.busy) return;
      this._run++;
      clearInterval(this._progressTimer ?? 0);
      this._progressTimer = undefined;
      this._request?.cancel();
      this._request = null;
      const answerId = this.data.messages[this.data.messages.length - 1]?.id;
      this.setData({
        busy: false,
        messages: this.data.messages.map((row) =>
          row.id === answerId && row.role === "assistant"
            ? {
                ...row,
                status: "",
                stopped: true,
                activities: row.activities?.map((activity) =>
                  activity.state === "running"
                    ? { ...activity, state: "interrupted" as const }
                    : activity,
                ),
              }
            : row,
        ),
      });
      invalidateConversations();
      this.loadQuota();
    },
    onQuizAnswer(event: WechatMiniprogram.BaseEvent) {
      const { row, block, question, option } = event.currentTarget.dataset;
      const bi = Number(block),
        qi = Number(question),
        oi = Number(option);
      const message = this.data.messages.find((item) => item.id === row);
      const quiz = message?.blocks[bi];
      const item = quiz?.questions?.[qi];
      if (
        quiz?.type !== "quiz" ||
        !item ||
        item.selectedIndex !== -1 ||
        !Number.isInteger(oi) ||
        !item.options[oi]
      )
        return;
      track("assistant_quiz_answer", {
        conversationId: this._id,
        answerBlockType: "quiz",
        answerBlockIndex: quiz.answerBlockIndex ?? bi,
        questionId: item.questionId,
        optionIndex: oi,
        correct: oi === item.answerIndex,
        questionIndex: qi,
        questionCount: quiz.questions!.length,
        fromHistory: !!message?.fromHistory,
      });
      this._quiz.answer(row, bi, qi, oi);
      this.setData({
        messages: this.data.messages.map((message) =>
          message.id === row
            ? { ...message, blocks: this._quiz.apply(row, message.blocks) }
            : message,
        ),
      });
    },
    onQuizAction(event: WechatMiniprogram.BaseEvent) {
      const { row, block, action } = event.currentTarget.dataset;
      const quiz = this.data.messages.find((item) => item.id === row)?.blocks[
        Number(block)
      ];
      if (quiz?.type !== "quiz" || !quiz.complete || this.data.busy) return;
      this.send(
        action === "explain" ? quizResultLabel(quiz) : "再来一组同类练习",
        "action",
        action === "explain" ? "让AI小助手讲解" : "再来一组同类练习",
      );
    },
    onSuggestion(event: WechatMiniprogram.BaseEvent) {
      if (this.data.busy || this.data.remaining === 0) return;
      const { row, block, index } = event.currentTarget.dataset;
      const position = Number(index);
      const answer = this.data.messages.find((item) => item.id === row)?.blocks[Number(block)];
      const text = row ? answer?.items?.[position] : this.data.examples[position];
      if (!text || (row && answer?.type !== "suggestions")) return;
      track("assistant_suggestion_click", {
        conversationId: this._id,
        origin: row ? "suggestions" : "welcome",
        action: "send", text: text.slice(0, 100), position,
        ...(row && answer ? { answerBlockType: "suggestions", answerBlockIndex: answer.answerBlockIndex ?? Number(block) } : {}),
      });
      this.send(text);
    },
    onToggleProgress(event: WechatMiniprogram.BaseEvent) {
      const id = event.currentTarget.dataset.id;
      this.setData({
        messages: this.data.messages.map((row) =>
          row.id === id ? { ...row, progressOpen: !row.progressOpen } : row,
        ),
      });
    },
    onLogin() {
      requireLogin(this, () => this.onShow()).then((ok) => {
        if (ok) this.onShow();
      });
    },
    async send(
      raw: string,
      kind: "text" | "action" = "text",
      displayText?: string,
    ) {
      const text = (raw || "").trim();
      if (this.data.busy || this.data.remaining === 0) return;
      if (!text || text.length > (kind === "action" ? 1000 : 500)) {
        wx.showToast({ title: "请输入 1–500 字", icon: "none" });
        return;
      }
      if (!(await requireLogin(this, () => this.send(text, kind, displayText))))
        return;
      if (this.data.busy) return;
      if (this._expired) {
        const context = this._context;
        this.reset();
        this._context = context;
      }
      const run = ++this._run,
        version = auth.getSessionVersion(),
        rowId = createRequestId();
      const row = (role: string, value: string): ChatRow => ({
        id: createRequestId(),
        role,
        text: value,
        nodes: [],
        blocks: [],
        status: "",
        error: "",
        elapsed: "",
      });
      const answer = {
        ...row("assistant", ""),
        id: rowId,
        status: "思考中…",
        activities: [],
        progressOpen: true,
        progressTime: "0.0",
      };
      this.setData({
        input: "",
        hasInput: false,
        inputFocused: false,
        busy: true,
        activeConversation: this._id,
        messages: [
          ...this.data.messages,
          {
            ...row("user", kind === "action" ? text : displayText || text),
            action: kind === "action",
          },
          answer,
        ],
        bottom: `message-${rowId}`,
      });
      const current = () =>
        run === this._run && version === auth.getSessionVersion();
      const patch = (data: Partial<ChatRow>) => {
        if (current())
          this.setData({
            messages: this.data.messages.map((item) =>
              item.id === rowId
                ? {
                    ...item,
                    ...data,
                    ...(data.blocks
                      ? { blocks: this._quiz.apply(rowId, data.blocks) }
                      : {}),
                  }
                : item,
            ),
            bottom: `message-${rowId}`,
          });
      };
      const started = Date.now();
      this._progressTimer = setInterval(() => {
        if (!current()) return;
        this.setData({
          messages: this.data.messages.map((item) =>
            item.id === rowId
              ? {
                  ...item,
                  progressTime: ((Date.now() - started) / 1000).toFixed(1),
                  activities: item.activities?.map((activity) =>
                    activity.state === "running"
                      ? {
                          ...activity,
                          elapsed: (
                            (Date.now() - activity.startedAt) /
                            1000
                          ).toFixed(1),
                        }
                      : activity,
                  ),
                }
              : item,
          ),
        });
      }, 500);
      this._request = sendAssistant(
        this._id,
        kind === "action"
          ? { kind: "action", label: text }
          : { kind: "text", text },
        this._context,
        (update) => {
          patch({
            text: update.text,
            nodes: assistantMarkdown(update.text),
            blocks: this._readings.apply(
              displayBlocks(update.blocks).map((block) =>
                block.type === "text"
                  ? { ...block, nodes: assistantMarkdown(block.markdown || "") }
                  : block,
              ),
            ),
            status: update.status,
            activities: update.activities,
            error: update.error || "",
            elapsed:
              update.elapsedMs === undefined
                ? ""
                : (update.elapsedMs / 1000).toFixed(1),
          });
        },
      );
      try {
        await this._request.promise;
        if (current())
          rememberConversation(
            this._id,
            this.data.messages.find((item) => item.role === "user")?.text ||
              text,
          );
      } catch (error) {
        patch({ status: "", error: assistantErrorMessage(error) });
        if (run !== this._run) return;
        const failure = error as {
          code?: string;
          statusCode?: number;
          data?: { code?: string; quota?: { limit?: number } };
        };
        if (failure.data?.code === "QUOTA_EXCEEDED") {
          const limit = failure.data.quota?.limit;
          this.setData({ remaining: 0, quotaLabel: limit ? `今日剩余 0/${limit} 次` : "今日次数已用完" });
        }
        // Keep the error visible; the next message clears the stale rows and starts a new conversation.
        if (failure.statusCode === 404) this._expired = true;
        if (failure.code === "AUTH_REQUIRED" || failure.statusCode === 401) {
          this.reset();
          this.setData({ loggedIn: false });
          assistantLogin(this, () => this.onShow());
        }
      } finally {
        // Look up full readings once per answer, not on every streamed delta.
        this.refreshReadings();
        if (run === this._run) {
          clearInterval(this._progressTimer ?? 0);
          this._progressTimer = undefined;
          this._request = null;
          this.setData({
            busy: false,
            messages: this.data.messages.map((item) =>
              item.id === rowId
                ? {
                    ...item,
                    status: "",
                    activities: item.activities?.map((activity) =>
                      activity.state === "running"
                        ? { ...activity, state: "interrupted" as const }
                        : activity,
                    ),
                  }
                : item,
            ),
          });
          if (current()) {
            invalidateConversations();
            this.loadQuota();
          }
        }
      }
    },
    onEntry(event: WechatMiniprogram.BaseEvent) {
      const id = event.currentTarget.dataset.id;
      if (id) {
        const context = this.answerContext(event);
        if (context) track("assistant_card_click", { ...context, entryId: id });
        wx.navigateTo({
          url: `/pages/entry-detail/entry-detail?id=${encodeURIComponent(id)}`,
        });
      }
    },
    answerContext(event: WechatMiniprogram.BaseEvent) {
      const { row, block, index } = event.currentTarget.dataset;
      const answer = this.data.messages.find((item) => item.id === row)?.blocks[Number(block)];
      if (!answer) return;
      return { conversationId: this._id, answerBlockType: answer.answerBlockType ?? answer.type, answerBlockIndex: answer.answerBlockIndex ?? Number(block), position: Number(index) };
    },
    stopAudio() {
      this._audioCancel?.();
      this._audioCancel = undefined;
      this._audio?.destroy();
      this._audio = null;
      this.setData({ playingUrl: "" });
    },
    onAudio(event: WechatMiniprogram.BaseEvent) {
      const url = event.currentTarget.dataset.url;
      if (url === this.data.playingUrl) {
        this.stopAudio();
        return;
      }
      this.stopAudio();
      if (!url) return;
      const audio = wx.createInnerAudioContext();
      this._audio = audio;
      const cancelLoading = observeAudioLoading(audio);
      const context = this.answerContext(event);
      const observation = context ? observeAudio(audio, url, {
        ...context, surface: "assistant", entryId: event.currentTarget.dataset.id,
        target: context.answerBlockType === "word_card" ? "expression" : "example",
      }) : undefined;
      this._audioCancel = () => { cancelLoading(); observation?.cancel(); };
      audio.onPlay(() => this.setData({ playingUrl: url }));
      audio.onEnded(() => this.stopAudio());
      audio.onError(() => {
        this.stopAudio();
        wx.showToast({ title: "音频播放失败，请重试", icon: "none" });
      });
      audio.src = url;
      audio.play();
    },
    onHide() {
      this.stopAudio();
    },
    onUnload() {
      clearInterval(this._progressTimer ?? 0);
      this._historySerial++;
      this._run++;
      this._quotaSerial++;
      this._request?.cancel();
      this.stopAudio();
    },
  });
}
