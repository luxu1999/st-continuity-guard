/**
 * st-continuity-guard — SillyTavern Extension Entrypoint
 *
 * Keeps AI grounded in prior story facts, prevents confabulation (无中生有),
 * and strictly tracks ONLY the user's currently selected Swipe on every floor —
 * even if a message was regenerated 10+ times and switched back and forth.
 *
 * Zero external runtime dependencies — compatible with both Official SillyTavern
 * and Rust-SillyTavern (Windows .exe & Android .apk).
 */

import {
  SETTINGS_KEY,
  SCHEMA_VERSION,
  PROMPT_POSITION,
  PROMPT_ROLE,
  POSITION_LABELS,
  ROLE_LABELS,
  FACT_CATEGORIES,
  CONTEXT_PROFILES,
  DEFAULT_CONTINUITY_PROTOCOL,
  createEmptyChatLedger,
  normalizeChatLedger,
  normalizeSettings,
} from './src/defaults.js';
import { ContinuityInjector } from './src/injector.js';
import {
  distillActiveBranchFacts,
  auditLatestReply,
  reviseReplyWithFindings,
  repairMarkupOnlyWithAi,
  detectRefusalInReply,
  rewriteRefusedChapter,
  runAutoReviewPipeline,
} from './src/auditor.js';
import { inferExpectedMarkupProfile, inspectAndRepairMarkup } from './src/markupGuard.js';
import { runContinuityDiagnostics } from './src/diagnostics.js';
import { openContinuityInspectorModal } from './src/inspector.js';

const ROOT_ID = 'st_continuity_guard_settings';
const MENU_INSPECT_ID = 'st_cg_menu_inspect';
const MENU_DISTILL_ID = 'st_cg_menu_distill';
const MENU_AUDIT_ID = 'st_cg_menu_audit';
const MASK_STYLE_ID = 'st_cg_draft_mask_style';
const SHIELD_BAR_ID = 'st_cg_draft_shield_bar';

const AUTO_REVIEW_MODE_LABELS = {
  one_pass_revise: '审修合一 · 省钱提速版（推荐：最多共调用 2 次模型，无问题极速放行，有问题当场出定稿）',
  surgical_revise: '两步精修 · 严格版（先查后改：无问题 2 次，有问题共 3 次模型调用）',
  regenerate_with_fix: '带纠偏指令自动重生成新 Swipe（消耗一次整章重生成）',
  audit_only: '仅自动核查并弹窗提醒（不改正文）',
};

function esc(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function getContextSafe() {
  try {
    return window.SillyTavern?.getContext?.() || null;
  } catch {
    return null;
  }
}

function notify(level, msg) {
  const t = window.toastr;
  if (t && typeof t[level] === 'function') {
    t[level](msg, 'Continuity Guard');
  } else {
    console.info(`[st-continuity-guard][${level}] ${msg}`);
  }
}

function fillComposerInput(text) {
  const ta = document.getElementById('send_textarea');
  if (!ta) return false;
  const nativeSetter = Object.getOwnPropertyDescriptor(
    window.HTMLTextAreaElement.prototype,
    'value',
  )?.set;
  if (nativeSetter) {
    nativeSetter.call(ta, text);
  } else {
    ta.value = text;
  }
  ta.dispatchEvent(new Event('input', { bubbles: true }));
  ta.focus();
  return true;
}

class ContinuityGuardApp {
  constructor() {
    this.injector = new ContinuityInjector();
    this.activeTab = 'ledger';
    this.settings = null;
    this.rootEl = null;
    this.bodyEl = null;
    this.busyDistill = false;
    this.busyAudit = false;
    this.busyRevise = false;
    this.lastDiag = null;
    this.initialized = false;

    // Hands-free automatic post-generation self-check & revision state
    this._lastGenMode = null;
    this._autoReviewInFlight = false;
    this._autoReviewCancel = false;
    this._autoReviewChatId = null;
    this._autoReviewStage = null;
    this._oneShotCorrection = '';
    this._skipNextAutoReviewOnce = false;
    this._reviewedFingerprints = new Set();
  }

  getSettings() {
    const ctx = getContextSafe();
    const bag = ctx?.extensionSettings || window.__RST_ST_SHIM__?.extension_settings;
    if (bag && typeof bag === 'object') {
      if (!bag[SETTINGS_KEY]) {
        bag[SETTINGS_KEY] = normalizeSettings(null);
        this._needsInitialPersist = true;
      } else if (!this.settings) {
        const prevSchema = Number(bag[SETTINGS_KEY]?.schemaVersion) || 0;
        bag[SETTINGS_KEY] = normalizeSettings(bag[SETTINGS_KEY]);
        if (prevSchema < SCHEMA_VERSION) this._needsInitialPersist = true;
      }
      this.settings = bag[SETTINGS_KEY];
      return this.settings;
    }
    if (!this.settings) this.settings = normalizeSettings(null);
    return this.settings;
  }

  saveSettings() {
    const ctx = getContextSafe();
    const bag = ctx?.extensionSettings || window.__RST_ST_SHIM__?.extension_settings;
    if (bag && this.settings) {
      bag[SETTINGS_KEY] = this.settings;
    }
    try {
      ctx?.saveSettingsDebounced?.();
    } catch {
      // ignore
    }
  }

  getOrCreateChatLedger(chatId) {
    const s = this.getSettings();
    if (!chatId) return createEmptyChatLedger();
    if (!s.chatLedgers[chatId]) {
      s.chatLedgers[chatId] = createEmptyChatLedger();
    } else {
      s.chatLedgers[chatId] = normalizeChatLedger(s.chatLedgers[chatId]);
    }
    return s.chatLedgers[chatId];
  }

  rememberReviewedKey(key) {
    if (!key) return;
    this._reviewedFingerprints.add(key);
    if (this._reviewedFingerprints.size > 200) {
      const first = this._reviewedFingerprints.values().next().value;
      if (first) this._reviewedFingerprints.delete(first);
    }
  }

  /**
   * Non-destructively blurs the unchecked draft text on a single floor via a temporary <style> tag
   * (zero DOM mutation inside React-managed message cards, safe across virtual-scroll recycling).
   */
  setDraftMask(floorIndex, enabled) {
    if (typeof document === 'undefined') return;
    const existing = document.getElementById(MASK_STYLE_ID);
    if (!enabled || typeof floorIndex !== 'number') {
      existing?.remove();
      return;
    }
    const css = `
      .mes[mesid="${floorIndex}"] .mes_text,
      .mes[data-mesid="${floorIndex}"] .mes_text {
        filter: blur(7px) !important;
        opacity: 0.24 !important;
        pointer-events: none !important;
        user-select: none !important;
        transition: filter 0.22s ease, opacity 0.22s ease !important;
      }
    `;
    const styleEl = existing || document.createElement('style');
    styleEl.id = MASK_STYLE_ID;
    styleEl.textContent = css;
    if (!existing) document.head.appendChild(styleEl);
  }

  /**
   * Floating top-center progress pill shown while hands-free auto-audit / auto-revision runs,
   * always visible even when the chat jumps to the top of a long chapter.
   */
  showDraftShield({ floorIndex, stage, message, masked }) {
    if (typeof document === 'undefined') return;
    let bar = document.getElementById(SHIELD_BAR_ID);
    if (!bar) {
      bar = document.createElement('div');
      bar.id = SHIELD_BAR_ID;
      bar.className = 'st-cg-shield-bar';
      document.body.appendChild(bar);
    }
    bar.dataset.stage = stage || 'auditing';
    bar.innerHTML = `
      <span class="st-cg-spinner" aria-hidden="true"></span>
      <span class="st-cg-shield-text">
        <strong>Continuity Guard · #${esc(floorIndex)}</strong>
        <span>${esc(message)}</span>
      </span>
      <span class="st-cg-shield-actions">
        ${masked ? `<button type="button" class="st-cg-shield-btn" data-shield-reveal>👁 先看初稿</button>` : ''}
        <button type="button" class="st-cg-shield-btn" data-shield-cancel>✕ 取消</button>
      </span>
    `;
    bar.querySelector('[data-shield-reveal]')?.addEventListener('click', () => {
      this.setDraftMask(null, false);
      bar.querySelector('[data-shield-reveal]')?.remove();
    });
    bar.querySelector('[data-shield-cancel]')?.addEventListener('click', () => {
      this.abortAutoReviewInFlight();
      notify('info', '已取消本轮自动审校/重写，保留当前原文。');
    });
  }

  clearDraftShield() {
    this.setDraftMask(null, false);
    if (typeof document !== 'undefined') {
      document.getElementById(SHIELD_BAR_ID)?.remove();
    }
  }

  /**
   * Commits revised text onto the exact target floor + active swipe in both
   * Rust-SillyTavern (`saveChat()` patches SQLite & reloads React cleanly) and Official SillyTavern.
   */
  async applyRevisedTextToHost({ floorIndex, swipeId, revisedText }) {
    const liveCtx = getContextSafe();
    const chat = Array.isArray(liveCtx?.chat) ? liveCtx.chat : [];
    const target = chat[floorIndex];
    if (!target) {
      throw new Error(`无法定位第 #${floorIndex} 楼，未能写回修订稿。`);
    }
    target.mes = revisedText;
    if (Array.isArray(target.swipes)) {
      const sid = typeof swipeId === 'number' ? swipeId : Number(target.swipe_id) || 0;
      if (sid >= 0 && sid < target.swipes.length) {
        target.swipes[sid] = revisedText;
      }
    }
    // IMPORTANT: invoke saveChat() immediately on THIS `liveCtx` before calling getContextSafe() again!
    if (typeof liveCtx.saveChat === 'function') {
      await liveCtx.saveChat();
    }
    // Official SillyTavern UI refresh hooks (no-op on Rust-SillyTavern where saveChat reloads chat)
    if (typeof liveCtx.updateMessageBlock === 'function') {
      try {
        liveCtx.updateMessageBlock(floorIndex, target);
      } catch {
        // ignore
      }
    }
    try {
      const evName = liveCtx?.eventTypes?.MESSAGE_UPDATED || 'message_updated';
      liveCtx?.eventSource?.emit?.(evName, floorIndex);
    } catch {
      // ignore
    }
  }

  abortAutoReviewInFlight() {
    this._autoReviewCancel = true;
    if (this._autoReviewAbortController) {
      try {
        this._autoReviewAbortController.abort();
      } catch {
        // ignore
      }
      this._autoReviewAbortController = null;
    }
    this.clearDraftShield();
  }

  publishRefusalCoordinationFlag(ctx = null) {
    try {
      const s = this.getSettings();
      const liveCtx = ctx || getContextSafe();
      const active = Boolean(
        s?.enabled &&
          s?.refusalRewrite?.enabled &&
          typeof liveCtx?.generateRaw === 'function',
      );
      globalThis.__ST_CG_HANDLES_REFUSAL__ = active;
    } catch {
      // ignore
    }
  }

  async handleAutoReviewOnGenerationEnded(report) {
    const s = this.getSettings();
    const finishedMode = this._lastGenMode;
    this._lastGenMode = null;

    // Never auto-review user impersonation drafts
    if (finishedMode === 'impersonate') return;
    if (this._skipNextAutoReviewOnce) {
      this._skipNextAutoReviewOnce = false;
      return;
    }
    const autoReviewOn = Boolean(s.autoReview?.enabled);
    const markupGuardOn = Boolean(s.markupGuard?.enabled);
    const refusalRewriteOn = Boolean(s.refusalRewrite?.enabled);
    if ((!s.enabled) || (!autoReviewOn && !markupGuardOn && !refusalRewriteOn) || !report?.allowed || !report?.chatId) {
      return;
    }
    if (this._autoReviewInFlight) return;

    const visible = report.branchState?.visibleFloors || [];
    if (visible.length < 2) return;
    const tail = visible[visible.length - 1];
    if (!tail || tail.role !== 'assistant') return;

    const initialKey = `${report.chatId}:${tail.index}:${tail.swipeId}:${tail.hash}`;
    if (this._reviewedFingerprints.has(initialKey)) return;

    const ctx = getContextSafe();
    this.publishRefusalCoordinationFlag(ctx);
    if ((autoReviewOn || refusalRewriteOn) && typeof ctx?.generateRaw !== 'function' && !markupGuardOn) return;

    const ledger = this.getOrCreateChatLedger(report.chatId);
    const preRefusal = refusalRewriteOn ? detectRefusalInReply(tail.text, s, ctx) : { isRefusal: false };
    const willInvokeAi = Boolean(autoReviewOn || preRefusal.isRefusal || s.markupGuard?.aiRepairWhenAutoReviewOff);
    const shouldMask = Boolean(
      (autoReviewOn || preRefusal.isRefusal) &&
        s.autoReview.maskDraftWhileReviewing &&
        (preRefusal.isRefusal || s.autoReview.mode !== 'audit_only'),
    );
    let maskCurrentlyVisible = shouldMask;

    this._autoReviewInFlight = true;
    this._autoReviewCancel = false;
    this._autoReviewChatId = report.chatId;
    const abortCtrl = typeof AbortController === 'function' ? new AbortController() : null;
    this._autoReviewAbortController = abortCtrl;
    const initialStageMsg = preRefusal.isRefusal
      ? `检测到拒答（${preRefusal.reason}），正在由审校模型直接重写正文（本轮第 2 次调用）…`
      : s.autoReview.mode === 'one_pass_revise'
        ? '正在自动审校本章剧情与前端代码（无问题秒放行，有问题同一次出定稿）…'
        : '正在自动复检本章连续性与前端排版…';
    this._autoReviewStage = willInvokeAi
      ? {
          stage: preRefusal.isRefusal ? 'rewriting_refusal' : 'auditing',
          floorIndex: tail.index,
          message: initialStageMsg,
        }
      : null;
    this.updateHeaderSummary();

    let triggerRegenWithFix = null;

    try {
      if (shouldMask) {
        this.setDraftMask(tail.index, true);
      }
      if (autoReviewOn || preRefusal.isRefusal) {
        this.showDraftShield({
          floorIndex: tail.index,
          stage: preRefusal.isRefusal ? 'rewriting_refusal' : 'auditing',
          message: initialStageMsg,
          masked: maskCurrentlyVisible,
        });
      }

      const res = await runAutoReviewPipeline({
        settings: s,
        chatId: report.chatId,
        getChat: () => {
          const c = getContextSafe();
          return Array.isArray(c?.chat) ? c.chat : [];
        },
        ledger,
        ctx,
        signal: abortCtrl?.signal,
        applyRevisedText: async ({ floorIndex, swipeId, revisedText }) => {
          await this.applyRevisedTextToHost({ floorIndex, swipeId, revisedText });
          // Stamp post-revision fingerprint so it won't re-trigger
          const postBranch = this.syncInjection({ isRegenerating: false })?.branchState;
          const postFloor = postBranch?.floorMap?.get(floorIndex);
          if (postFloor) {
            this.rememberReviewedKey(
              `${report.chatId}:${postFloor.index}:${postFloor.swipeId}:${postFloor.hash}`,
            );
          }
        },
        onStageChange: (info) => {
          this._autoReviewStage = info;
          maskCurrentlyVisible = Boolean(document.getElementById(MASK_STYLE_ID));
          this.showDraftShield({
            floorIndex: info.floorIndex,
            stage: info.stage,
            message: info.message,
            masked: maskCurrentlyVisible,
          });
          this.updateHeaderSummary();
        },
        isCancelled: () => this._autoReviewCancel,
      });

      this.rememberReviewedKey(initialKey);
      this.saveSettings();
      this.syncInjection({ isRegenerating: false });

      if (res.status === 'refusal_rewritten') {
        notify(
          'success',
          `🛡️ 第 #${tail.index} 楼检测到拒答，已由第 2 次审校模型直接重写完整正文（主+副共 2 次调用，面板可一键还原）。`,
        );
      } else if (res.status === 'refusal_rewrite_failed') {
        notify(
          'warning',
          `🛡️ 第 #${tail.index} 楼检测到拒答，但模型重写未生效（${res.reason || '已保留原稿'}）。`,
        );
      } else if (res.status === 'clean' && autoReviewOn) {
        notify('success', `✅ 第 #${tail.index} 楼自动审校通过，剧情连贯且排版完整。`);
      } else if (res.status === 'markup_fixed_locally') {
        const cnt = res.localMarkup?.localFixes?.length || 1;
        notify(
          'success',
          `🧩 第 #${tail.index} 楼已本地自动补齐 ${cnt} 处前端标签/代码残缺（0 额外模型调用，面板可对比或还原）。`,
        );
      } else if (res.status === 'markup_fixed_ai') {
        const cnt = res.lastRevisionMeta?.markupFixes?.length || 1;
        notify(
          'success',
          `🧩 第 #${tail.index} 楼已自动补全 ${cnt} 处残缺前端代码并恢复排版（面板可对比或还原）。`,
        );
      } else if (res.status === 'markup_issues_reported') {
        const cnt = res.localMarkup?.unresolvedIssues?.length || 1;
        notify(
          'warning',
          `🧩 检测到第 #${tail.index} 楼有 ${cnt} 处前端代码/标签残缺，可打开面板点击「检查/修复本楼代码」。`,
        );
      } else if (res.status === 'revised' || res.status === 'revised_clean') {
        const fixedCount =
          (res.lastRevisionMeta?.hallucinations?.length || 0) +
          (res.lastRevisionMeta?.contradictions?.length || 0) +
          (res.lastRevisionMeta?.infoLeaks?.length || 0) +
          (res.lastRevisionMeta?.timelineErrors?.length || 0) +
          (res.lastRevisionMeta?.markupFixes?.length || 0);
        const modeTag = res.mode === 'one_pass_revise' ? '审修合一·共2次调用' : '定点精修';
        notify(
          'success',
          `✨ 第 #${tail.index} 楼已自动修正 ${fixedCount || 1} 处幻觉/时间/泄密或排版问题（${modeTag}，面板可对比或还原）。`,
        );
      } else if (res.status === 'issues_reported_revision_skipped') {
        notify(
          'warning',
          `⚠️ 第 #${tail.index} 楼检测到疑似幻觉/矛盾或代码残缺，但本次未写回定稿（${res.reason || '已保留原稿'}），可在面板一键手动修订。`,
        );
      } else if (res.status === 'issues_reported') {
        notify(
          'warning',
          `⚠️ 第 #${tail.index} 楼自动复检发现疑似幻觉/矛盾，请打开 Continuity Guard 查看详情。`,
        );
      } else if (res.status === 'request_regenerate_with_fix' && res.suggestedFix) {
        triggerRegenWithFix = res.suggestedFix;
      }
    } catch (err) {
      const isAbort =
        this._autoReviewCancel ||
        err?.name === 'AbortError' ||
        /aborted/i.test(String(err?.message || ''));
      if (!isAbort) {
        notify(
          'warning',
          `自动审校/重写未完成（已保留原章节）：${err?.message || String(err)}`,
        );
      }
    } finally {
      this._autoReviewAbortController = null;
      this.clearDraftShield();
      this._autoReviewInFlight = false;
      this._autoReviewStage = null;
      this._autoReviewChatId = null;
      this.updateHeaderSummary();
      if (this.bodyEl) this.renderBody();
    }

    // Execute optional `regenerate_with_fix` AFTER releasing lock & shield so generation runs cleanly
    if (triggerRegenWithFix && !this._autoReviewCancel) {
      const liveCtx = getContextSafe();
      if (typeof liveCtx?.Generate === 'function') {
        this._oneShotCorrection = triggerRegenWithFix;
        this._skipNextAutoReviewOnce = (Number(s.autoReview.maxPasses) || 1) <= 1;
        this.syncInjection({
          isRegenerating: true,
          oneShotCorrection: this._oneShotCorrection,
        });
        notify('info', `🔄 第 #${tail.index} 楼发现疑似幻觉/矛盾，正在携带纠偏指令自动重新生成…`);
        void liveCtx.Generate('regenerate');
      }
    }
  }

  async handleManualSurgicalRevise() {
    if (this.busyRevise || this._autoReviewInFlight) return null;
    const ctx = getContextSafe();
    const chatId = ctx?.chatId ? String(ctx.chatId) : '';
    const chat = Array.isArray(ctx?.chat) ? ctx.chat : [];
    if (!chatId || chat.length < 2) {
      notify('warning', '请先打开包含 AI 回复的聊天记录。');
      return null;
    }
    const ledger = this.getOrCreateChatLedger(chatId);
    const audit = ledger.lastAuditReport;
    if (!audit || audit.verdict !== 'issues') {
      notify('info', '请先点击「核查最新回复」定位问题，再执行定点修订。');
      return null;
    }

    this.busyRevise = true;
    this.renderBody();
    try {
      const rev = await reviseReplyWithFindings({ chat, ledger, ctx, auditReport: audit });
      await this.applyRevisedTextToHost({
        floorIndex: rev.floorIndex,
        swipeId: rev.swipeId,
        revisedText: rev.revisedText,
      });
      ledger.lastAutoRevision = {
        revisedAt: new Date().toISOString(),
        floorIndex: rev.floorIndex,
        swipeId: rev.swipeId,
        swipeCount: rev.swipeCount,
        originalText: rev.originalText,
        revisedText: rev.revisedText,
        hallucinations: audit.hallucinations || [],
        contradictions: audit.contradictions || [],
        summary: audit.summary,
      };
      this.saveSettings();
      const postReport = this.syncInjection({ isRegenerating: false });
      const postFloor = postReport.branchState?.floorMap?.get(rev.floorIndex);
      if (postFloor) {
        this.rememberReviewedKey(
          `${chatId}:${postFloor.index}:${postFloor.swipeId}:${postFloor.hash}`,
        );
      }
      notify('success', `✨ 第 #${rev.floorIndex} 楼已完成定点修订并保存（可随时一键还原初稿）。`);
      return rev;
    } catch (err) {
      notify('error', `定点修订失败：${err?.message || String(err)}`);
      return null;
    } finally {
      this.busyRevise = false;
      this.renderBody();
    }
  }

  async handleManualMarkupRepair() {
    if (this.busyRevise || this._autoReviewInFlight) return null;
    const ctx = getContextSafe();
    const chatId = ctx?.chatId ? String(ctx.chatId) : '';
    const chat = Array.isArray(ctx?.chat) ? ctx.chat : [];
    if (!chatId || chat.length === 0) {
      notify('warning', '请先打开包含 AI 回复的聊天记录。');
      return null;
    }
    const report = this.syncInjection({ isRegenerating: false });
    const visible = report.branchState?.visibleFloors || [];
    const lastAiPos = [...visible].reverse().findIndex((f) => f.role === 'assistant');
    if (lastAiPos < 0) {
      notify('warning', '当前聊天没有可检查的 AI 回复楼层。');
      return null;
    }
    const targetPos = visible.length - 1 - lastAiPos;
    const targetFloor = visible[targetPos];
    const priorFloors = visible.slice(0, targetPos);
    const profile = inferExpectedMarkupProfile(priorFloors);
    const check = inspectAndRepairMarkup(targetFloor.text, profile, { localAutoRepair: true });

    if (!check.locallyFixed && check.unresolvedIssues.length === 0) {
      notify('success', `✅ 第 #${targetFloor.index} 楼前端排版标签与代码完整无缺，无需修复。`);
      return check;
    }

    const ledger = this.getOrCreateChatLedger(chatId);
    this.busyRevise = true;
    this.renderBody();
    try {
      let finalText = check.repairedText;
      const fixes = [...check.localFixes];
      if (check.unresolvedIssues.length > 0 && typeof ctx?.generateRaw === 'function') {
        const aiFixed = await repairMarkupOnlyWithAi({ chat, ctx, markupCheck: check });
        finalText = aiFixed.revisedText;
        fixes.push(...check.unresolvedIssues.map((u) => `AI 补全：${u.summary}`));
      }
      if (finalText !== targetFloor.text) {
        await this.applyRevisedTextToHost({
          floorIndex: targetFloor.index,
          swipeId: targetFloor.swipeId,
          revisedText: finalText,
        });
        ledger.lastAutoRevision = {
          revisedAt: new Date().toISOString(),
          floorIndex: targetFloor.index,
          swipeId: targetFloor.swipeId,
          swipeCount: targetFloor.swipeCount,
          originalText: targetFloor.text,
          revisedText: finalText,
          hallucinations: [],
          contradictions: [],
          markupFixes: fixes,
          summary: `已修复 ${fixes.length} 处前端代码/预设标签残缺。`,
        };
        this.saveSettings();
        const postReport = this.syncInjection({ isRegenerating: false });
        const postFloor = postReport.branchState?.floorMap?.get(targetFloor.index);
        if (postFloor) {
          this.rememberReviewedKey(
            `${chatId}:${postFloor.index}:${postFloor.swipeId}:${postFloor.hash}`,
          );
        }
        notify('success', `🧩 第 #${targetFloor.index} 楼前端排版代码已修复（共 ${fixes.length} 处，可随时一键还原）。`);
      } else {
        notify('warning', `检测到 ${check.unresolvedIssues.length} 处残缺，但未能通过 AI 补全，已保留原稿。`);
      }
      return check;
    } catch (err) {
      notify('error', `修复前端代码失败：${err?.message || String(err)}`);
      return null;
    } finally {
      this.busyRevise = false;
      this.renderBody();
    }
  }

  async handleUndoLastAutoRevision() {
    const ctx = getContextSafe();
    const chatId = ctx?.chatId ? String(ctx.chatId) : '';
    if (!chatId) return;
    const ledger = this.getOrCreateChatLedger(chatId);
    const rev = ledger.lastAutoRevision;
    if (!rev || typeof rev.originalText !== 'string') {
      notify('warning', '当前聊天没有可还原的修订记录。');
      return;
    }
    const chat = Array.isArray(ctx?.chat) ? ctx.chat : [];
    const target = chat[rev.floorIndex];
    if (!target) {
      notify('warning', `第 #${rev.floorIndex} 楼已不存在，无法还原。`);
      return;
    }
    if (typeof target.swipe_id === 'number' && target.swipe_id !== rev.swipeId) {
      notify(
        'warning',
        `第 #${rev.floorIndex} 楼当前已切换至第 ${target.swipe_id + 1} 页，请先切回第 ${rev.swipeId + 1} 页再还原。`,
      );
      return;
    }
    try {
      await this.applyRevisedTextToHost({
        floorIndex: rev.floorIndex,
        swipeId: rev.swipeId,
        revisedText: rev.originalText,
      });
      ledger.lastAutoRevision = null;
      this.saveSettings();
      this.syncInjection({ isRegenerating: false });
      this.renderBody();
      notify('success', `已将第 #${rev.floorIndex} 楼还原为修订前初稿。`);
    } catch (err) {
      notify('error', `还原初稿失败：${err?.message || String(err)}`);
    }
  }

  async handleManualRefusalRewrite() {
    if (this.busyRevise || this._autoReviewInFlight) return null;
    const ctx = getContextSafe();
    const chatId = ctx?.chatId ? String(ctx.chatId) : '';
    const chat = Array.isArray(ctx?.chat) ? ctx.chat : [];
    if (!chatId || chat.length < 2) {
      notify('warning', '请先打开包含 AI 回复的聊天记录（开场白不支持重写）。');
      return null;
    }
    const ledger = this.getOrCreateChatLedger(chatId);
    this.busyRevise = true;
    this.renderBody();
    try {
      const rw = await rewriteRefusedChapter({
        chat,
        ledger,
        ctx,
        settings: this.getSettings(),
        refusalReason: '用户手动触发审校模型重写正文',
      });
      if (!rw.ok || !rw.revision) {
        notify('warning', rw.reason || '模型重写未生效，已保留原稿。');
        return null;
      }
      await this.applyRevisedTextToHost({
        floorIndex: rw.revision.floorIndex,
        swipeId: rw.revision.swipeId,
        revisedText: rw.revision.revisedText,
      });
      ledger.lastAutoRevision = {
        revisedAt: new Date().toISOString(),
        floorIndex: rw.revision.floorIndex,
        swipeId: rw.revision.swipeId,
        swipeCount: rw.revision.swipeCount,
        originalText: rw.revision.originalText,
        revisedText: rw.revision.revisedText,
        hallucinations: [],
        contradictions: [],
        infoLeaks: [],
        timelineErrors: [],
        markupFixes: rw.revision.markupFixes || [],
        refusalRewritten: true,
        summary: '已由审校模型手动重写完整正文。',
      };
      this.saveSettings();
      const postReport = this.syncInjection({ isRegenerating: false });
      const postFloor = postReport.branchState?.floorMap?.get(rw.revision.floorIndex);
      if (postFloor) {
        this.rememberReviewedKey(
          `${chatId}:${postFloor.index}:${postFloor.swipeId}:${postFloor.hash}`,
        );
      }
      notify('success', `🛡️ 已由审校模型重写第 #${rw.revision.floorIndex} 楼正文（面板可一键还原）。`);
      return rw.revision;
    } catch (err) {
      notify('error', `拒答重写失败：${err?.message || String(err)}`);
      return null;
    } finally {
      this.busyRevise = false;
      this.renderBody();
    }
  }

  syncInjection(opts = {}) {
    const ctx = getContextSafe();
    const s = this.getSettings();
    const report = this.injector.sync(s, ctx, opts);
    this.publishRefusalCoordinationFlag(ctx);
    this.updateHeaderSummary();
    return report;
  }

  async openInspector() {
    const report = this.syncInjection();
    await openContinuityInspectorModal(report);
  }

  async handleDistillActiveBranch({ silent = false } = {}) {
    if (this.busyDistill) return null;
    const ctx = getContextSafe();
    const chatId = ctx?.chatId ? String(ctx.chatId) : '';
    const chat = Array.isArray(ctx?.chat) ? ctx.chat : [];
    if (!chatId || chat.length === 0) {
      if (!silent) notify('warning', '请先打开一个包含对话内容的聊天记录。');
      return null;
    }
    this.busyDistill = true;
    this.renderBody();
    try {
      const ledger = this.getOrCreateChatLedger(chatId);
      const { facts, branchState } = await distillActiveBranchFacts({
        chat,
        ledger,
        ctx,
        settings: this.getSettings(),
      });
      this.saveSettings();
      this.syncInjection();
      if (!silent) {
        notify(
          'success',
          `已按当前选定分支（${branchState.visibleFloors.length} 楼）提炼 ${facts.length} 条硬事实并绑定 Swipe 指纹。`,
        );
      }
      return facts;
    } catch (err) {
      if (!silent) notify('error', `AI 整理账本失败：${err?.message || String(err)}`);
      return null;
    } finally {
      this.busyDistill = false;
      this.renderBody();
    }
  }

  async handleAuditLatest() {
    if (this.busyAudit) return null;
    const ctx = getContextSafe();
    const chatId = ctx?.chatId ? String(ctx.chatId) : '';
    const chat = Array.isArray(ctx?.chat) ? ctx.chat : [];
    if (!chatId || chat.length === 0) {
      notify('warning', '请先打开一个包含 AI 回复的聊天记录。');
      return null;
    }
    this.busyAudit = true;
    this.activeTab = 'audit';
    this.renderTabs();
    this.renderBody();
    try {
      const ledger = this.getOrCreateChatLedger(chatId);
      const result = await auditLatestReply({
        chat,
        ledger,
        ctx,
        settings: this.getSettings(),
      });
      this.saveSettings();
      if (result.verdict === 'clean') {
        notify('success', `第 #${result.targetFloorIndex} 楼核查通过：${result.summary}`);
      } else {
        notify('warning', `第 #${result.targetFloorIndex} 楼发现疑似幻觉或矛盾，请查看核查面板。`);
      }
      return result;
    } catch (err) {
      notify('error', `连续性核查失败：${err?.message || String(err)}`);
      return null;
    } finally {
      this.busyAudit = false;
      this.renderBody();
    }
  }

  async handleRunDiagnostics() {
    const ctx = getContextSafe();
    const report = this.syncInjection();
    this.lastDiag = await runContinuityDiagnostics({
      settings: this.getSettings(),
      report,
      ctx,
    });
    this.activeTab = 'diagnostics';
    this.renderTabs();
    this.renderBody();
    return this.lastDiag;
  }

  init() {
    if (this.initialized) return;
    this.initialized = true;

    this.getSettings();
    if (this._needsInitialPersist) {
      this._needsInitialPersist = false;
      this.saveSettings();
    }

    this.mountSettingsDrawer();
    this.mountExtensionsMenuShortcuts();
    this.bindHostEvents();
    this.registerSlashCommands();
    this.syncInjection();
  }

  bindHostEvents() {
    const ctx = getContextSafe();
    const es = ctx?.eventSource;
    const ev = ctx?.eventTypes || {};
    if (!es || typeof es.on !== 'function') return;

    const refresh = () => {
      this.syncInjection({ isRegenerating: false });
      if (this.bodyEl) this.renderBody();
    };

    const cancelIfDifferentChat = () => {
      const live = getContextSafe();
      const curId = live?.chatId ? String(live.chatId) : '';
      if (this._autoReviewInFlight && curId !== this._autoReviewChatId) {
        this.abortAutoReviewInFlight();
      }
      refresh();
    };

    const cancelIfInFlight = () => {
      if (this._autoReviewInFlight) {
        this.abortAutoReviewInFlight();
      }
      refresh();
    };

    for (const evtName of [
      ev.APP_READY || 'app_ready',
      ev.SETTINGS_LOADED || 'settings_loaded',
      ev.CHAT_LOADED || 'chatLoaded',
      ev.MESSAGE_SENT || 'message_sent',
      ev.MESSAGE_RECEIVED || 'message_received',
    ]) {
      es.on(evtName, refresh);
    }

    es.on(ev.CHAT_CHANGED || 'chat_id_changed', cancelIfDifferentChat);
    for (const evtName of [
      ev.MESSAGE_EDITED || 'message_edited',
      ev.MESSAGE_DELETED || 'message_deleted',
      ev.MESSAGE_SWIPED || 'message_swiped',
    ]) {
      es.on(evtName, cancelIfInFlight);
    }

    // Critical Swipe Hygiene: when regenerating the tail AI floor, exclude that tail floor
    // from the Continuity Ledger during THIS generation so the rejected swipe never leaks back!
    // When continuing (`continue`) into a new floor below `#N`, INCLUDE `#N` so continuity flows seamlessly.
    es.on(ev.GENERATION_STARTED || 'generation_started', (mode) => {
      if (this._autoReviewInFlight) {
        this.abortAutoReviewInFlight();
      }
      this._lastGenMode = typeof mode === 'string' ? mode : 'normal';
      const isRegen = mode === 'regenerate' || mode === 'swipe';
      const isContinueOrNormal = mode === 'normal' || mode === 'continue';
      if (!isRegen) this._oneShotCorrection = '';
      this.syncInjection({
        isRegenerating: isRegen,
        includeTailAssistant: isContinueOrNormal,
        oneShotCorrection: isRegen ? this._oneShotCorrection : '',
      });
    });

    // Impersonate drafts user text into composer input — NEVER trigger continuity auto-review!
    es.on(ev.IMPERSONATE_READY || 'impersonate_ready', () => {
      this._lastGenMode = 'impersonate';
      if (this._autoReviewInFlight) {
        this.abortAutoReviewInFlight();
      }
    });

    es.on(ev.GENERATION_STOPPED || 'generation_stopped', () => {
      if (this._autoReviewInFlight) {
        this.abortAutoReviewInFlight();
      }
      this._lastGenMode = null;
      this._oneShotCorrection = '';
      this._skipNextAutoReviewOnce = false;
      refresh();
    });

    es.on(ev.GENERATION_ENDED || 'generation_ended', () => {
      this._oneShotCorrection = '';
      const report = this.syncInjection({ isRegenerating: false });
      if (this.bodyEl) this.renderBody();

      // Hands-free Automatic Self-Check & Auto-Revise Pipeline (ON by default!)
      void this.handleAutoReviewOnGenerationEnded(report);

      // Optional auto-distill every N new floors (off by default: everyNFloors === 0)
      const s = this.getSettings();
      const interval = Number(s.autoDistill?.everyNFloors) || 0;
      if (
        interval > 0 &&
        report.allowed &&
        report.chatId &&
        !this.busyDistill
      ) {
        const ledger = this.getOrCreateChatLedger(report.chatId);
        const curCount = report.branchState?.visibleFloors?.length ?? 0;
        const prevCount = Number(ledger.lastDistilledFloorCount) || 0;
        if (curCount >= interval && curCount - prevCount >= interval) {
          void this.handleDistillActiveBranch({ silent: true });
        }
      }
    });
  }

  registerSlashCommands() {
    const ctx = getContextSafe();
    const reg = ctx?.registerSlashCommand;
    if (typeof reg !== 'function') return;

    reg('cg-inspect', async () => {
      await this.openInspector();
      return '已打开 Continuity Guard 注入检查器';
    });

    reg('cg-distill', async () => {
      const facts = await this.handleDistillActiveBranch();
      return facts ? `已整理 ${facts.length} 条前文事实` : '未完成整理';
    });

    reg('cg-audit', async () => {
      const res = await this.handleAuditLatest();
      return res ? res.summary : '未完成核查';
    });

    reg('cg-revise', async () => {
      const res = await this.handleAuditLatest();
      if (!res) return '未完成核查';
      if (res.verdict === 'clean') return `连续性良好：${res.summary}`;
      const rev = await this.handleManualSurgicalRevise();
      return rev ? `已自动定点修订第 #${rev.floorIndex} 楼` : '修订未完成';
    });

    reg('cg-markup', async () => {
      const check = await this.handleManualMarkupRepair();
      if (!check) return '未完成代码检查';
      return check.locallyFixed || check.unresolvedIssues.length > 0
        ? `已检查并处理前端代码/标签（本地修复 ${check.localFixes.length} 处，复杂残缺 ${check.unresolvedIssues.length} 处）`
        : '前端代码与排版标签完整无缺';
    });

    reg('cg-rewrite', async () => {
      const rev = await this.handleManualRefusalRewrite();
      return rev ? `已由审校模型重写第 #${rev.floorIndex} 楼正文` : '未完成正文重写';
    });

    reg('cg-pin', (_args, value) => {
      const text = String(value ?? '').trim();
      const liveCtx = getContextSafe();
      const chatId = liveCtx?.chatId ? String(liveCtx.chatId) : '';
      if (!chatId) {
        notify('warning', '请先打开一个聊天后再锁定事实。');
        return '未打开聊天';
      }
      if (!text) {
        notify('info', '用法：/cg-pin 琴左手昨日被魔物划伤，目前绑着绷带');
        return '请输入要锁定的事实内容';
      }
      const ledger = this.getOrCreateChatLedger(chatId);
      ledger.pinnedFacts.unshift({
        id: `pin_${Date.now()}`,
        category: 'world',
        text,
        enabled: true,
        boundFloor: null,
        boundSwipeId: null,
        boundHash: null,
        createdAt: new Date().toISOString(),
      });
      this.saveSettings();
      this.syncInjection();
      this.renderBody();
      notify('success', `已锁定既定事实：${text}`);
      return `已锁定：${text}`;
    });

    reg('cg-secret', (_args, value) => {
      const text = String(value ?? '').trim();
      const liveCtx = getContextSafe();
      const chatId = liveCtx?.chatId ? String(liveCtx.chatId) : '';
      if (!chatId) {
        notify('warning', '请先打开一个聊天后再添加信息隔离记录。');
        return '未打开聊天';
      }
      if (!text) {
        notify('info', '用法：/cg-secret 仅主角与C在密室知晓此事，B、M及其他角色完全不知情');
        return '请输入需信息隔离的私密事实';
      }
      const ledger = this.getOrCreateChatLedger(chatId);
      ledger.pinnedFacts.unshift({
        id: `sec_${Date.now()}`,
        category: 'secret',
        text,
        enabled: true,
        boundFloor: null,
        boundSwipeId: null,
        boundHash: null,
        createdAt: new Date().toISOString(),
      });
      this.saveSettings();
      this.syncInjection();
      this.renderBody();
      notify('success', `🔒 已添加信息隔离规则（防上帝视角）：${text}`);
      return `已锁定信息隔离：${text}`;
    });
  }

  mountExtensionsMenuShortcuts() {
    const menu = document.getElementById('extensionsMenu');
    if (!menu) return;

    const addItem = (id, icon, label, handler) => {
      if (document.getElementById(id)) return;
      const item = document.createElement('div');
      item.id = id;
      item.className = 'list-group-item';
      item.innerHTML = `<i class="${icon} extensionsMenuExtensionButton"></i><span>${esc(label)}</span>`;
      item.addEventListener('click', handler);
      menu.appendChild(item);
    };

    addItem(MENU_INSPECT_ID, 'fa-solid fa-eye', '连续性守护 · 查看注入事实', () => {
      void this.openInspector();
    });
    addItem(MENU_DISTILL_ID, 'fa-solid fa-wand-magic-sparkles', '连续性守护 · AI 整理当前分支账本', () => {
      void this.handleDistillActiveBranch();
    });
    addItem(MENU_AUDIT_ID, 'fa-solid fa-magnifying-glass-chart', '连续性守护 · 核查最新楼是否无中生有', () => {
      void this.handleAuditLatest();
    });
  }

  mountSettingsDrawer() {
    const host =
      document.getElementById('extensions_settings2') ||
      document.getElementById('extensions_settings');
    if (!host) return;

    const existing = document.getElementById(ROOT_ID);
    if (existing) existing.remove();

    const wrapper = document.createElement('div');
    wrapper.id = ROOT_ID;
    wrapper.innerHTML = `
      <div class="inline-drawer">
        <div class="inline-drawer-toggle inline-drawer-header">
          <b>🧭 Continuity Guard · 剧情连续性与防幻觉守护</b>
          <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
        </div>
        <div class="inline-drawer-content">
          <div class="st-cg-root">
            <div class="st-cg-topbar">
              <div class="st-cg-status-line">
                <label class="st-cg-switch-label">
                  <input type="checkbox" data-cg-master />
                  <span>启用守护</span>
                </label>
                <label class="st-cg-switch-label" title="每次 AI 回复完成后自动复检并在发现幻觉/矛盾/泄密/代码残缺时自动修订为定稿">
                  <input type="checkbox" data-cg-autoreview />
                  <span>🤖 自动审校定稿</span>
                </label>
                <span class="st-cg-badge" data-cg-status-badge>初始化中…</span>
                <span class="st-cg-badge" data-cg-token-badge>~0 tok</span>
              </div>
              <div class="st-cg-actions">
                <button type="button" class="st-cg-btn" data-cg-act="inspect">👁 查看注入</button>
                <button type="button" class="st-cg-btn" data-cg-act="distill">✨ AI 整理账本</button>
                <button type="button" class="st-cg-btn is-primary" data-cg-act="audit">🔍 核查最新回复</button>
              </div>
            </div>
            <div class="st-cg-tabs" data-cg-tabs></div>
            <div class="st-cg-body" data-cg-body></div>
          </div>
        </div>
      </div>
    `;

    host.appendChild(wrapper);
    this.rootEl = wrapper;
    this.bodyEl = wrapper.querySelector('[data-cg-body]');

    // Let the host's native `.inline-drawer-toggle` delegation open/close the accordion cleanly
    // (never toggle `contentEl.style.display` here, otherwise bubbling causes an immediate open+close!).
    // Only refresh panel contents on the next frame after the host opens the drawer.
    const drawerEl = wrapper.querySelector('.inline-drawer');
    const toggleBtn = wrapper.querySelector('.inline-drawer-toggle');
    const contentEl = wrapper.querySelector('.inline-drawer-content');
    toggleBtn?.addEventListener('click', () => {
      window.requestAnimationFrame(() => {
        const isNowOpen =
          drawerEl?.classList.contains('rst-drawer-open') ||
          contentEl?.style.display === 'block' ||
          contentEl?.style.display === 'flex';
        if (isNowOpen) {
          this.syncInjection();
          this.renderBody();
        }
      });
    });

    // Master switch
    const masterCb = wrapper.querySelector('[data-cg-master]');
    masterCb.checked = Boolean(this.getSettings().enabled);
    masterCb.addEventListener('change', () => {
      const s = this.getSettings();
      s.enabled = masterCb.checked;
      this.saveSettings();
      this.syncInjection();
      this.renderBody();
    });

    // Quick hands-free auto-review toggle
    const autoCb = wrapper.querySelector('[data-cg-autoreview]');
    if (autoCb) {
      autoCb.checked = Boolean(this.getSettings().autoReview?.enabled);
      autoCb.addEventListener('change', () => {
        const s = this.getSettings();
        s.autoReview.enabled = autoCb.checked;
        this.saveSettings();
        this.updateHeaderSummary();
        if (this.activeTab === 'audit') this.renderBody();
      });
    }

    // Topbar buttons
    wrapper.querySelector('[data-cg-act="inspect"]')?.addEventListener('click', () => {
      void this.openInspector();
    });
    wrapper.querySelector('[data-cg-act="distill"]')?.addEventListener('click', () => {
      void this.handleDistillActiveBranch();
    });
    wrapper.querySelector('[data-cg-act="audit"]')?.addEventListener('click', () => {
      void this.handleAuditLatest();
    });

    this.renderTabs();
    this.renderBody();
    this.updateHeaderSummary();
  }

  updateHeaderSummary() {
    if (!this.rootEl) return;
    const s = this.getSettings();
    const r = this.injector.lastReport;
    const masterCb = this.rootEl.querySelector('[data-cg-master]');
    if (masterCb) masterCb.checked = Boolean(s.enabled);
    const autoCb = this.rootEl.querySelector('[data-cg-autoreview]');
    if (autoCb) autoCb.checked = Boolean(s.autoReview?.enabled);

    const statusBadge = this.rootEl.querySelector('[data-cg-status-badge]');
    const tokenBadge = this.rootEl.querySelector('[data-cg-token-badge]');
    if (statusBadge) {
      if (this._autoReviewInFlight && this._autoReviewStage) {
        statusBadge.textContent = `🤖 ${this._autoReviewStage.message}`;
        statusBadge.className = 'st-cg-badge is-warn';
      } else if (!r || !r.allowed) {
        statusBadge.textContent = r?.scopeReason || '未激活';
        statusBadge.className = 'st-cg-badge is-warn';
      } else {
        const swipeCount = r.branchState?.multiSwipeFloors?.length ?? 0;
        const divCount = r.reconciled?.divergedFloors?.length ?? 0;
        statusBadge.textContent =
          divCount > 0
            ? `已切分支 · 隔离 ${r.reconciled.quarantinedAi.length} 条旧页AI事实`
            : swipeCount > 0
              ? `生效中 · 已锁 ${swipeCount} 处当前Swipe`
              : `生效中 · ${r.branchState?.visibleFloors?.length ?? 0} 楼`;
        statusBadge.className = divCount > 0 ? 'st-cg-badge is-warn' : 'st-cg-badge is-ok';
      }
    }
    if (tokenBadge) {
      tokenBadge.textContent = `~${r?.totalTokens ?? 0} tok`;
    }
  }

  renderTabs() {
    if (!this.rootEl) return;
    const tabsEl = this.rootEl.querySelector('[data-cg-tabs]');
    if (!tabsEl) return;
    const tabs = [
      { id: 'ledger', label: '📌 事实账本' },
      { id: 'protocol', label: '🛡️ 防幻觉规则' },
      { id: 'audit', label: '🤖 自动审校/修订' },
      { id: 'branches', label: '🔀 分支/Swipe追踪' },
      { id: 'diagnostics', label: '🩺 失忆自检' },
    ];
    tabsEl.innerHTML = tabs
      .map(
        (t) =>
          `<button type="button" class="st-cg-tab-btn ${this.activeTab === t.id ? 'is-active' : ''}" data-tab="${t.id}">${t.label}</button>`,
      )
      .join('');
    tabsEl.querySelectorAll('button[data-tab]').forEach((btn) => {
      btn.addEventListener('click', () => {
        this.activeTab = btn.dataset.tab;
        this.renderTabs();
        this.renderBody();
      });
    });
  }

  renderBody() {
    if (!this.bodyEl) return;
    const s = this.getSettings();
    const r = this.injector.lastReport || this.syncInjection();

    if (this.activeTab === 'ledger') {
      this.renderLedgerTab(s, r);
    } else if (this.activeTab === 'protocol') {
      this.renderProtocolTab(s);
    } else if (this.activeTab === 'audit') {
      this.renderAuditTab(s, r);
    } else if (this.activeTab === 'branches') {
      this.renderBranchesTab(s, r);
    } else {
      this.renderDiagnosticsTab(s, r);
    }
  }

  renderLedgerTab(s, r) {
    const chatId = r.chatId;
    const ledger = chatId ? this.getOrCreateChatLedger(chatId) : createEmptyChatLedger();
    const rec = r.reconciled;
    const local = r.localSnapshot;
    const catMap = new Map(FACT_CATEGORIES.map((c) => [c.id, c.label]));
    const catOptions = FACT_CATEGORIES.map(
      (c) => `<option value="${esc(c.id)}">${esc(c.label)}</option>`,
    ).join('');

    const pinnedHtml =
      ledger.pinnedFacts.length === 0
        ? `<div class="st-cg-muted">暂无手动锁定的事实。可随时添加关键约定、人物伤势、物品归属或你定下的世界规则，AI 永远优先遵守。</div>`
        : ledger.pinnedFacts
            .map((pf) => {
              const isQuarantined = rec.quarantinedPinned.some((q) => q.fact.id === pf.id);
              return `
                <div class="st-cg-fact-item ${isQuarantined ? 'is-quarantined' : ''}">
                  <label class="st-cg-fact-main">
                    <input type="checkbox" data-pin-toggle="${esc(pf.id)}" ${pf.enabled !== false ? 'checked' : ''} />
                    <span class="st-cg-badge">${esc(catMap.get(pf.category) || pf.category)}</span>
                    ${typeof pf.boundFloor === 'number' ? `<span class="st-cg-badge">#${pf.boundFloor}·页${(pf.boundSwipeId ?? 0) + 1}</span>` : ''}
                    <span>${esc(pf.text)}</span>
                  </label>
                  <button type="button" class="st-cg-icon-btn" data-pin-del="${esc(pf.id)}" title="删除">✕</button>
                </div>
              `;
            })
            .join('');

    const aiActiveHtml =
      rec.activeAi.length === 0
        ? `<div class="st-cg-muted">${
            rec.quarantinedAi.length > 0
              ? `原 AI 账本中的 ${rec.quarantinedAi.length} 条事实因切换 Swipe 已自动隔离（绝不串戏）。本地实时抽取已自动接管当前选中页；如需更深提炼请点右上角「✨ AI 整理账本」。`
              : '尚未运行 AI 深度整理（平时默认零额外 API 费用，依靠下方本地实时抽取；长对话建议每隔十几楼点一次「✨ AI 整理账本」）。'
          }</div>`
        : rec.activeAi
            .map((af) => {
              const floorTag =
                typeof af.sourceFloor === 'number'
                  ? `#${af.sourceFloor}${typeof af.sourceSwipeId === 'number' ? `·页${af.sourceSwipeId + 1}` : ''}`
                  : '全局';
              return `
                <div class="st-cg-fact-item">
                  <div class="st-cg-fact-main">
                    <span class="st-cg-badge">${esc(catMap.get(af.category) || af.category)}</span>
                    <span class="st-cg-badge is-ok">${esc(floorTag)}</span>
                    <span>${esc(af.text)}</span>
                  </div>
                  <div class="st-cg-row">
                    <button type="button" class="st-cg-icon-btn" data-ai-pin="${esc(af.id)}" title="转为永久锁定事实">📌</button>
                    <button type="button" class="st-cg-icon-btn" data-ai-del="${esc(af.id)}" title="删除">✕</button>
                  </div>
                </div>
              `;
            })
            .join('');

    const localSummaryHtml =
      local.recentSummaries.length === 0 && local.recentUserDirectives.length === 0
        ? `<div class="st-cg-muted">当前聊天暂无可抽取内容。</div>`
        : `
          ${
            local.latestSceneTime
              ? `<div class="st-cg-line"><strong>最新时间：</strong>${esc(local.latestSceneTime.value)} <span class="st-cg-badge">#${local.latestSceneTime.floorIndex}${local.latestSceneTime.swipeCount > 1 ? `·页${local.latestSceneTime.swipeId + 1}/${local.latestSceneTime.swipeCount}` : ''}</span></div>`
              : ''
          }
          ${
            local.recentUserDirectives.length > 0
              ? `<div class="st-cg-subhead">玩家近期言行保护（防预设正则隐藏用户发言，共 ${local.recentUserDirectives.length} 条）</div>` +
                local.recentUserDirectives
                  .map(
                    (u) =>
                      `<div class="st-cg-mini-line"><span class="st-cg-badge">#${u.floorIndex}</span> ${esc(u.text)}</div>`,
                  )
                  .join('')
              : ''
          }
          ${
            local.recentSummaries.length > 0
              ? `<div class="st-cg-subhead">⏱️ 近期逐楼精确时间轴与在场记录（严格按当前选中 Swipe 实时抽取，共 ${local.recentSummaries.length} 条）</div>` +
                local.recentSummaries
                  .map(
                    (item) =>
                      `<div class="st-cg-mini-line"><span class="st-cg-badge">#${item.floorIndex}${item.swipeCount > 1 ? `·页${item.swipeId + 1}/${item.swipeCount}` : ''}</span>${item.sceneTime ? ` <span class="st-cg-badge is-ok">⏱ ${esc(item.sceneTime)}</span>` : ''}${item.location ? ` <span class="st-cg-badge">📍 ${esc(item.location)}</span>` : ''}${item.presentChars ? ` <span class="st-cg-badge">👥 ${esc(item.presentChars)}</span>` : ''} ${esc(item.text)}</div>`,
                  )
                  .join('')
              : ''
          }
        `;

    this.bodyEl.innerHTML = `
      <div class="st-cg-card">
        <div class="st-cg-card-head">
          <strong>📌 手动锁定事实（当前聊天专属 · 最高优先级）</strong>
          <span class="st-cg-muted">${chatId ? `生效 ${rec.activePinned.length} 条` : '请先打开一个聊天'}</span>
        </div>
        ${
          chatId
            ? `
          <div class="st-cg-row">
            <select class="st-cg-select" data-pin-cat style="flex:0 0 135px;">${catOptions}</select>
            <input type="text" class="st-cg-input" data-pin-input placeholder="输入不可篡改的事实（如：琴左肩有伤 / 魔王约定三日后回蒙德）…" />
            <button type="button" class="st-cg-btn is-primary" data-pin-add>+ 锁定</button>
          </div>
          <label class="st-cg-check-inline">
            <input type="checkbox" data-pin-bind-tail />
            <span>绑定到当前最新楼层及所选 Swipe（若以后切走该楼 Swipe 则自动失效）</span>
          </label>
        `
            : ''
        }
        <div class="st-cg-fact-list">${pinnedHtml}</div>
      </div>

      <div class="st-cg-card">
        <div class="st-cg-card-head">
          <strong>✨ AI 深度提炼账本（自动绑定来源楼层与 Swipe 指纹）</strong>
          <div class="st-cg-row">
            <button type="button" class="st-cg-btn is-primary" data-act-distill ${this.busyDistill ? 'disabled' : ''}>
              ${this.busyDistill ? '整理中…' : '✨ AI 整理当前分支'}
            </button>
            ${
              ledger.aiFacts.length > 0
                ? `<button type="button" class="st-cg-btn" data-act-clear-ai>清空</button>`
                : ''
            }
          </div>
        </div>
        ${
          rec.restoredFromArchive > 0
            ? `<div class="st-cg-banner is-ok">已从分支缓存自动恢复当前选定 Swipe 对应的 ${rec.restoredFromArchive} 条历史提炼事实。</div>`
            : ''
        }
        ${
          rec.quarantinedAi.length > 0
            ? `<div class="st-cg-banner is-warn">检测到楼层切换了 Swipe 或被修改，已自动屏蔽 ${rec.quarantinedAi.length} 条旧版本 AI 事实，防止串戏。</div>`
            : ''
        }
        <div class="st-cg-fact-list">${aiActiveHtml}</div>
      </div>

      <div class="st-cg-card">
        <div class="st-cg-card-head">
          <strong>⚡ 本地零费用实时抽取（切 Swipe 毫秒级同步）</strong>
          <span class="st-cg-badge is-ok">0 API 消耗</span>
        </div>
        <div class="st-cg-local-preview">${localSummaryHtml}</div>
      </div>
    `;

    // Wire events
    this.bodyEl.querySelector('[data-pin-add]')?.addEventListener('click', () => {
      const inp = this.bodyEl.querySelector('[data-pin-input]');
      const cat = this.bodyEl.querySelector('[data-pin-cat]')?.value || 'world';
      const bindTail = Boolean(this.bodyEl.querySelector('[data-pin-bind-tail]')?.checked);
      const text = (inp?.value || '').trim();
      if (!text || !chatId) return;

      const tail = r.branchState.visibleFloors[r.branchState.visibleFloors.length - 1];
      ledger.pinnedFacts.unshift({
        id: `pin_${Date.now()}`,
        category: cat,
        text,
        enabled: true,
        boundFloor: bindTail && tail ? tail.index : null,
        boundSwipeId: bindTail && tail ? tail.swipeId : null,
        boundHash: bindTail && tail ? tail.hash : null,
        createdAt: new Date().toISOString(),
      });
      this.saveSettings();
      this.syncInjection();
      this.renderBody();
    });

    this.bodyEl.querySelectorAll('[data-pin-toggle]').forEach((cb) => {
      cb.addEventListener('change', () => {
        const pf = ledger.pinnedFacts.find((x) => x.id === cb.dataset.pinToggle);
        if (pf) {
          pf.enabled = cb.checked;
          this.saveSettings();
          this.syncInjection();
          this.updateHeaderSummary();
        }
      });
    });

    this.bodyEl.querySelectorAll('[data-pin-del]').forEach((btn) => {
      btn.addEventListener('click', () => {
        ledger.pinnedFacts = ledger.pinnedFacts.filter((x) => x.id !== btn.dataset.pinDel);
        this.saveSettings();
        this.syncInjection();
        this.renderBody();
      });
    });

    this.bodyEl.querySelectorAll('[data-ai-pin]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const af = rec.activeAi.find((x) => x.id === btn.dataset.aiPin);
        if (!af) return;
        ledger.pinnedFacts.unshift({
          id: `pin_${Date.now()}`,
          category: af.category,
          text: af.text,
          enabled: true,
          boundFloor: null,
          boundSwipeId: null,
          boundHash: null,
          createdAt: new Date().toISOString(),
        });
        this.saveSettings();
        this.syncInjection();
        this.renderBody();
        notify('success', '已转为永久锁定事实。');
      });
    });

    this.bodyEl.querySelectorAll('[data-ai-del]').forEach((btn) => {
      btn.addEventListener('click', () => {
        ledger.aiFacts = ledger.aiFacts.filter((x) => x.id !== btn.dataset.aiDel);
        this.saveSettings();
        this.syncInjection();
        this.renderBody();
      });
    });

    this.bodyEl.querySelector('[data-act-distill]')?.addEventListener('click', () => {
      void this.handleDistillActiveBranch();
    });

    this.bodyEl.querySelector('[data-act-clear-ai]')?.addEventListener('click', () => {
      ledger.aiFacts = [];
      ledger.aiCoveredFloors = {};
      this.saveSettings();
      this.syncInjection();
      this.renderBody();
    });
  }

  renderProtocolTab(s) {
    const posOpts = (sel) =>
      Object.entries(POSITION_LABELS)
        .map(
          ([k, label]) =>
            `<option value="${k}" ${Number(k) === Number(sel) ? 'selected' : ''}>${esc(label)}</option>`,
        )
        .join('');
    const roleOpts = (sel) =>
      Object.entries(ROLE_LABELS)
        .map(
          ([k, label]) =>
            `<option value="${k}" ${Number(k) === Number(sel) ? 'selected' : ''}>${esc(label)}</option>`,
        )
        .join('');

    this.bodyEl.innerHTML = `
      <div class="st-cg-card">
        <div class="st-cg-card-head">
          <label class="st-cg-check-inline">
            <input type="checkbox" data-cfg="proto_enabled" ${s.protocol.enabled ? 'checked' : ''} />
            <strong>🛡️ 核心协议：先查前文 & 严禁无中生有</strong>
          </label>
          <button type="button" class="st-cg-btn" data-act="reset-proto">恢复默认规则</button>
        </div>
        <div class="st-cg-grid-3">
          <label class="st-cg-field">
            <span class="st-cg-field-label">注入位置</span>
            <select class="st-cg-select" data-cfg="proto_pos">${posOpts(s.protocol.position)}</select>
          </label>
          <label class="st-cg-field">
            <span class="st-cg-field-label">插入深度 (@D)</span>
            <input type="number" min="0" max="99" class="st-cg-input" data-cfg="proto_depth" value="${s.protocol.depth}" />
          </label>
          <label class="st-cg-field">
            <span class="st-cg-field-label">消息角色</span>
            <select class="st-cg-select" data-cfg="proto_role">${roleOpts(s.protocol.role)}</select>
          </label>
        </div>
        <textarea class="st-cg-textarea" rows="8" data-cfg="proto_text">${esc(s.protocol.content)}</textarea>
      </div>

      <div class="st-cg-card">
        <div class="st-cg-card-head">
          <strong>🚀 上下文容量模式（按次中转站 / 大上下文推荐）</strong>
        </div>
        <div class="st-cg-muted" style="margin-bottom:8px;">
          按次计费或 200K+ 大上下文中转站无需抠门省 Token；开启「充裕上下文全景模式」后，事实账本、逐楼时间轴与后台审校都会保留更长更完整的剧情原文，显著降低遗忘与误判。
        </div>
        <div class="st-cg-btn-row" style="gap:8px;flex-wrap:wrap;">
          <button type="button" class="st-cg-btn ${s.contextProfile === 'high_fidelity' ? 'st-cg-btn-primary' : ''}" data-act="profile-high">
            🚀 充裕上下文 · 按次全景（6000T / 近30楼时间轴 / 审校60楼×2400字）
          </button>
          <button type="button" class="st-cg-btn ${s.contextProfile === 'standard' ? 'st-cg-btn-primary' : ''}" data-act="profile-std">
            💰 精简省流 · 按量节省（1600T / 近8楼时间轴 / 审校20楼×650字）
          </button>
        </div>
      </div>

      <div class="st-cg-card">
        <div class="st-cg-card-head">
          <label class="st-cg-check-inline">
            <input type="checkbox" data-cfg="ledger_enabled" ${s.ledgerInjection.enabled ? 'checked' : ''} />
            <strong>📋 前文事实账本注入配置</strong>
          </label>
        </div>
        <div class="st-cg-grid-3">
          <label class="st-cg-field">
            <span class="st-cg-field-label">注入位置</span>
            <select class="st-cg-select" data-cfg="ledger_pos">${posOpts(s.ledgerInjection.position)}</select>
          </label>
          <label class="st-cg-field">
            <span class="st-cg-field-label">插入深度 (@D)</span>
            <input type="number" min="0" max="99" class="st-cg-input" data-cfg="ledger_depth" value="${s.ledgerInjection.depth}" />
          </label>
          <label class="st-cg-field">
            <span class="st-cg-field-label">账本 Token 预算上限</span>
            <input type="number" min="300" max="12000" step="100" class="st-cg-input" data-cfg="ledger_budget" value="${s.ledgerInjection.maxBudgetTokens}" />
          </label>
        </div>
        <div class="st-cg-grid-2">
          <label class="st-cg-check-inline"><input type="checkbox" data-cfg="inc_pinned" ${s.ledgerInjection.includePinnedFacts ? 'checked' : ''} /><span>包含手动锁定事实</span></label>
          <label class="st-cg-check-inline"><input type="checkbox" data-cfg="inc_ai" ${s.ledgerInjection.includeAiFacts ? 'checked' : ''} /><span>包含 AI 整理事实</span></label>
          <label class="st-cg-check-inline"><input type="checkbox" data-cfg="inc_time" ${s.ledgerInjection.includeLocalTimeline ? 'checked' : ''} /><span>包含最新时空与状态追踪</span></label>
          <label class="st-cg-check-inline"><input type="checkbox" data-cfg="inc_user" ${s.ledgerInjection.includeRecentUserDirectives ? 'checked' : ''} /><span>保护近期玩家言行（防隐藏用户正则）</span></label>
          <label class="st-cg-check-inline"><input type="checkbox" data-cfg="inc_sum" ${s.ledgerInjection.includeLocalSummaries ? 'checked' : ''} /><span>包含近期剧情脉络摘要</span></label>
          <label class="st-cg-check-inline"><input type="checkbox" data-cfg="exclude_tail_regen" ${s.swipeGuard.excludeTailOnRegenerate ? 'checked' : ''} /><span>重生成保护：最新 AI 楼层待发出下条消息后再写入账本（防重生成串入旧稿）</span></label>
          <label class="st-cg-check-inline"><input type="checkbox" data-cfg="strict_swipe" ${s.swipeGuard.strictSwipeIsolation ? 'checked' : ''} /><span>严格 Swipe 隔离（切页立刻屏蔽旧页AI事实）</span></label>
        </div>
        <div class="st-cg-grid-3">
          <label class="st-cg-field">
            <span class="st-cg-field-label">本地抽取最近摘要楼数</span>
            <input type="number" min="1" max="60" class="st-cg-input" data-cfg="max_sum" value="${s.ledgerInjection.maxLocalSummaries}" />
          </label>
          <label class="st-cg-field">
            <span class="st-cg-field-label">保护最近玩家消息数</span>
            <input type="number" min="1" max="30" class="st-cg-input" data-cfg="max_user" value="${s.ledgerInjection.maxRecentUserDirectives}" />
          </label>
          <label class="st-cg-field">
            <span class="st-cg-field-label">每 N 楼自动 AI 整理（0=仅手动）</span>
            <input type="number" min="0" max="100" class="st-cg-input" data-cfg="auto_distill_n" value="${s.autoDistill.everyNFloors}" />
          </label>
        </div>
      </div>
    `;

    const bind = (key, fn) => {
      const el = this.bodyEl.querySelector(`[data-cfg="${key}"]`);
      if (!el) return;
      const evt = el.tagName === 'TEXTAREA' || el.type === 'number' ? 'input' : 'change';
      el.addEventListener(evt, () => {
        fn(el);
        this.saveSettings();
        this.syncInjection();
      });
    };

    bind('proto_enabled', (el) => { s.protocol.enabled = el.checked; });
    bind('proto_pos', (el) => { s.protocol.position = Number(el.value); });
    bind('proto_depth', (el) => { s.protocol.depth = Math.max(0, Number(el.value) || 0); });
    bind('proto_role', (el) => { s.protocol.role = Number(el.value); });
    bind('proto_text', (el) => { s.protocol.content = el.value; });

    bind('ledger_enabled', (el) => { s.ledgerInjection.enabled = el.checked; });
    bind('ledger_pos', (el) => { s.ledgerInjection.position = Number(el.value); });
    bind('ledger_depth', (el) => { s.ledgerInjection.depth = Math.max(0, Number(el.value) || 0); });
    bind('ledger_budget', (el) => {
      s.ledgerInjection.maxBudgetTokens = Math.max(300, Math.min(12000, Number(el.value) || 6000));
    });
    bind('inc_pinned', (el) => { s.ledgerInjection.includePinnedFacts = el.checked; });
    bind('inc_ai', (el) => { s.ledgerInjection.includeAiFacts = el.checked; });
    bind('inc_time', (el) => { s.ledgerInjection.includeLocalTimeline = el.checked; });
    bind('inc_user', (el) => { s.ledgerInjection.includeRecentUserDirectives = el.checked; });
    bind('inc_sum', (el) => { s.ledgerInjection.includeLocalSummaries = el.checked; });
    bind('exclude_tail_regen', (el) => { s.swipeGuard.excludeTailOnRegenerate = el.checked; });
    bind('strict_swipe', (el) => { s.swipeGuard.strictSwipeIsolation = el.checked; });
    bind('max_sum', (el) => {
      s.ledgerInjection.maxLocalSummaries = Math.max(1, Math.min(60, Number(el.value) || 30));
    });
    bind('max_user', (el) => {
      s.ledgerInjection.maxRecentUserDirectives = Math.max(1, Math.min(30, Number(el.value) || 15));
    });
    bind('auto_distill_n', (el) => {
      s.autoDistill.everyNFloors = Math.max(0, Math.min(100, Number(el.value) || 0));
    });

    const applyProfile = (profileKey) => {
      const prof = CONTEXT_PROFILES[profileKey];
      if (!prof) return;
      s.contextProfile = profileKey;
      s.ledgerInjection.maxBudgetTokens = prof.maxBudgetTokens;
      s.ledgerInjection.maxLocalSummaries = prof.maxLocalSummaries;
      s.ledgerInjection.maxRecentUserDirectives = prof.maxRecentUserDirectives;
      this.saveSettings();
      this.syncInjection();
      this.renderBody();
      notify('success', `已切换为「${prof.label}」`);
    };
    this.bodyEl.querySelector('[data-act="profile-high"]')?.addEventListener('click', () => applyProfile('high_fidelity'));
    this.bodyEl.querySelector('[data-act="profile-std"]')?.addEventListener('click', () => applyProfile('standard'));

    this.bodyEl.querySelector('[data-act="reset-proto"]')?.addEventListener('click', () => {
      s.protocol.content = DEFAULT_CONTINUITY_PROTOCOL;
      this.saveSettings();
      this.syncInjection();
      this.renderBody();
      notify('info', '已恢复默认防幻觉与前文核对协议。');
    });
  }

  renderAuditTab(s, r) {
    const ledger = r.chatId ? this.getOrCreateChatLedger(r.chatId) : createEmptyChatLedger();
    const audit = ledger.lastAuditReport;
    const lastRev = ledger.lastAutoRevision;
    const ar = s.autoReview;
    const mg = s.markupGuard;
    const rr = s.refusalRewrite;
    const rrPatternsText = (rr.patterns || []).join('\n');
    const learnedProfile = inferExpectedMarkupProfile(r.branchState?.visibleFloors || []);
    const modeOpts = Object.entries(AUTO_REVIEW_MODE_LABELS)
      .map(
        ([k, label]) =>
          `<option value="${esc(k)}" ${ar.mode === k ? 'selected' : ''}>${esc(label)}</option>`,
      )
      .join('');

    const learnedTagsDesc =
      learnedProfile.expectedTags.length > 0 || learnedProfile.expectsHtmlFence || learnedProfile.expectsInlineHtml
        ? [
            ...learnedProfile.expectedTags.map((t) => `<${t}>`),
            ...(learnedProfile.expectsHtmlFence ? ['```html```卡片'] : []),
            ...(learnedProfile.expectsInlineHtml ? ['内嵌HTML/CSS'] : []),
          ].join(' · ')
        : '随对话自动学习中（当前仍会实时检测所有未闭合标签与 HTML 语法）';

    this.bodyEl.innerHTML = `
      <div class="st-cg-card">
        <div class="st-cg-card-head">
          <label class="st-cg-check-inline">
            <input type="checkbox" data-ar="enabled" ${ar.enabled ? 'checked' : ''} />
            <strong>🤖 自动闭环审校与静默修正（每章生成后全自动运行）</strong>
          </label>
          <span class="st-cg-badge ${ar.enabled ? 'is-ok' : 'is-warn'}">${ar.enabled ? '全自动开启' : '已暂停'}</span>
        </div>
        <div class="st-cg-muted">
          无需手动敲命令：每次 AI 写完新的一章后，自动对照前文正史与当前选定 Swipe 检查是否有无中生有、前后矛盾或排版残缺；<strong>默认「审修合一」封顶仅调用 2 次模型，无问题极速放行，发现问题同一次直接交付定稿</strong>（随时可一键还原初稿）。
        </div>
        <div class="st-cg-grid-3">
          <label class="st-cg-field" style="grid-column: span 2;">
            <span class="st-cg-field-label">查出问题后的自动处理策略</span>
            <select class="st-cg-select" data-ar="mode">${modeOpts}</select>
          </label>
          <label class="st-cg-field">
            <span class="st-cg-field-label">最多自动修订轮次（防死循环）</span>
            <select class="st-cg-select" data-ar="maxPasses">
              <option value="1" ${Number(ar.maxPasses) === 1 ? 'selected' : ''}>1 轮（快速定稿 · 推荐）</option>
              <option value="2" ${Number(ar.maxPasses) === 2 ? 'selected' : ''}>2 轮（修订后再复检一次）</option>
            </select>
          </label>
        </div>
        <div class="st-cg-grid-2">
          <label class="st-cg-check-inline">
            <input type="checkbox" data-ar="mask" ${ar.maskDraftWhileReviewing ? 'checked' : ''} />
            <span>审校通过前暂遮初稿（直接看到最终定稿，随时可点「先看初稿」）</span>
          </label>
          <label class="st-cg-field">
            <span class="st-cg-field-label">忽略短于 N 字的极短回复</span>
            <input type="number" min="10" max="500" class="st-cg-input" data-ar="minChars" value="${ar.minCharsToAudit}" />
          </label>
        </div>
      </div>

      <div class="st-cg-card">
        <div class="st-cg-card-head">
          <label class="st-cg-check-inline">
            <input type="checkbox" data-mg="enabled" ${mg.enabled ? 'checked' : ''} />
            <strong>🧩 前端代码与预设标签完整性守护（0 新增模型调用）</strong>
          </label>
          <div class="st-cg-row">
            <span class="st-cg-badge ${mg.enabled ? 'is-ok' : 'is-warn'}">${mg.enabled ? '已开启' : '已关闭'}</span>
            <button type="button" class="st-cg-btn" data-run-markup ${this.busyRevise ? 'disabled' : ''}>
              ${this.busyRevise ? '修复中…' : '🧩 检查/修复本楼代码'}
            </button>
          </div>
        </div>
        <div class="st-cg-muted">
          自动学习当前聊天使用的预设标签与前端卡片骨架（不绑定特定预设）：漏闭合的 <code>&lt;now_plot&gt;</code> / <code>&lt;scene_time&gt;</code> / <code>&lt;summary&gt;</code> / <code>&lt;div&gt;</code> / <code>\`\`\`html</code> 先由本地 <strong>0 费用秒修</strong>；复杂残缺自动并入现有第 2 次「审修合一」顺手补齐，<strong>总调用次数依然封顶 2 次</strong>。
        </div>
        <div class="st-cg-line"><span class="st-cg-badge">当前聊天识别骨架</span> ${esc(learnedTagsDesc)}</div>
        <div class="st-cg-grid-2">
          <label class="st-cg-check-inline">
            <input type="checkbox" data-mg="localAutoRepair" ${mg.localAutoRepair ? 'checked' : ''} />
            <span>本地 0 费用秒修确定性残缺（漏闭合标签、缺时间 T、漏正文容器、漏代码块结尾）</span>
          </label>
          <label class="st-cg-check-inline">
            <input type="checkbox" data-mg="escalateToAiReview" ${mg.escalateToAiReview ? 'checked' : ''} />
            <span>复杂前端代码残缺并入现有第 2 次审修顺手补全（不增加额外调用）</span>
          </label>
          <label class="st-cg-check-inline">
            <input type="checkbox" data-mg="aiRepairWhenAutoReviewOff" ${mg.aiRepairWhenAutoReviewOff ? 'checked' : ''} />
            <span>当关闭 AI 剧情审校时，遇到本地修不了的残缺代码自动补 1 次 AI 修复</span>
          </label>
        </div>
      </div>

      <div class="st-cg-card">
        <div class="st-cg-card-head">
          <label class="st-cg-check-inline">
            <input type="checkbox" data-rr="enabled" ${rr.enabled ? 'checked' : ''} />
            <strong>🛡️ 拒答检测与审校模型直接重写（并入第 2 次调用，主+副封顶 2 次）</strong>
          </label>
          <div class="st-cg-row">
            <span class="st-cg-badge ${rr.enabled ? 'is-ok' : 'is-warn'}">${rr.enabled ? '已开启' : '已关闭'}</span>
            <button type="button" class="st-cg-btn" data-run-refusal-rewrite ${this.busyRevise ? 'disabled' : ''}>
              ${this.busyRevise ? '重写中…' : '✍️ 手动重写本楼'}
            </button>
          </div>
        </div>
        <div class="st-cg-muted">
          当主模型（第 1 次调用）返回拒答模板时，跳过无意义的连续性审校，直接把<strong>原本用于审校的第 2 次 <code>generateRaw</code> 调用切换为拒答重写任务</strong>，携带前文正史、排版骨架与 <code>st-purge</code> 破甲规则原地生成完整正文（<strong>主 1 + 副 1 = 严格封顶 2 次</strong>，并自动通知 <code>st-purge</code> 暂停重复重试避免并发打架）。
        </div>
        <div class="st-cg-grid-2">
          <label class="st-cg-check-inline">
            <input type="checkbox" data-rr="syncPurgeRules" ${rr.syncPurgeRules ? 'checked' : ''} />
            <span>联动 st-purge：自动合并其拒答词库与破甲/叙事规则</span>
          </label>
          <label class="st-cg-check-inline">
            <input type="checkbox" data-rr="rewriteOnEmptyOrShort" ${rr.rewriteOnEmptyOrShort ? 'checked' : ''} />
            <span>主模型空回复 / 极短回复（&lt;${rr.minReplyChars}字）时也改用第 2 次调用重写</span>
          </label>
        </div>
        <div class="st-cg-grid-2">
          <label class="st-cg-field">
            <span class="st-cg-field-label">重写最大输出 Tokens (512–16384)</span>
            <input type="number" min="512" max="16384" step="256" class="st-cg-input" data-rr="maxTokens" value="${rr.maxTokens}" />
          </label>
          <label class="st-cg-field">
            <span class="st-cg-field-label">极短回复阈值（字数，仅勾选上方选项时生效）</span>
            <input type="number" min="0" max="500" class="st-cg-input" data-rr="minReplyChars" value="${rr.minReplyChars}" />
          </label>
        </div>
        <label class="st-cg-field">
          <span class="st-cg-field-label">拒答检测关键词（每行一个，大小写不敏感；开启联动后会自动叠加 st-purge 词库）</span>
          <textarea class="st-cg-textarea" rows="3" data-rr="patterns">${esc(rrPatternsText)}</textarea>
        </label>
        <label class="st-cg-field">
          <span class="st-cg-field-label">重写附加指令（可选）</span>
          <textarea class="st-cg-textarea" rows="2" data-rr="customPrompt" placeholder="例如：保持原场景张力与感官细节，完整输出所有状态栏标签…">${esc(rr.customPrompt || '')}</textarea>
        </label>
      </div>

      ${
        lastRev
          ? `
        <div class="st-cg-card">
          <div class="st-cg-card-head">
            <strong>✨ 最近一次自动定稿记录 · 第 #${lastRev.floorIndex} 楼（Swipe ${lastRev.swipeId + 1}/${lastRev.swipeCount}）</strong>
            <button type="button" class="st-cg-btn" data-undo-rev>↩ 还原为修订前初稿</button>
          </div>
          <div class="st-cg-banner is-ok">
            已自动处理 <strong>${lastRev.hallucinations?.length || 0}</strong> 处无中生有、<strong>${lastRev.contradictions?.length || 0}</strong> 处前后矛盾、<strong>${lastRev.infoLeaks?.length || 0}</strong> 处上帝视角泄密、<strong>${lastRev.timelineErrors?.length || 0}</strong> 处时间错误、<strong>${lastRev.markupFixes?.length || 0}</strong> 处前端代码残缺。${esc(lastRev.summary || '')}
          </div>
          ${
            lastRev.markupFixes?.length
              ? `<div class="st-cg-muted"><strong>🧩 前端代码/标签修复明细：</strong>${esc(lastRev.markupFixes.join('；'))}</div>`
              : ''
          }
          <details class="st-cg-details">
            <summary>查看修订前初稿 vs 自动定稿对比</summary>
            <div class="st-cg-diff-grid">
              <div>
                <div class="st-cg-field-label">修订前初稿（含幻觉/矛盾或残缺代码）</div>
                <pre class="st-cg-pre">${esc(lastRev.originalText)}</pre>
              </div>
              <div>
                <div class="st-cg-field-label">自动修正定稿（当前已呈现）</div>
                <pre class="st-cg-pre">${esc(lastRev.revisedText)}</pre>
              </div>
            </div>
          </details>
        </div>
      `
          : ''
      }

      <div class="st-cg-card">
        <div class="st-cg-card-head">
          <strong>🔍 最新一次连续性审查报告</strong>
          <div class="st-cg-row">
            <button type="button" class="st-cg-btn is-primary" data-run-audit ${this.busyAudit ? 'disabled' : ''}>
              ${this.busyAudit ? '正在对照前文审查…' : '🔍 手动重检最新楼'}
            </button>
            ${
              audit?.verdict === 'issues'
                ? `<button type="button" class="st-cg-btn is-primary" data-run-revise ${this.busyRevise ? 'disabled' : ''}>
                    ${this.busyRevise ? '正在定点修订…' : '🛠️ 一键定点修订本楼'}
                  </button>`
                : ''
            }
          </div>
        </div>
        ${
          !audit
            ? `<div class="st-cg-muted" style="margin-top:4px;">发送下一条对话后会自动生成首份审校报告，或点击右侧按钮立即手动体检当前最新回复。</div>`
            : `
          <div class="st-cg-banner ${audit.verdict === 'clean' ? 'is-ok' : 'is-warn'}">
            <strong>${audit.verdict === 'clean' ? '✅ 连续性与排版良好' : '⚠️ 检测到疑似无中生有 / 前后矛盾 / 代码残缺'}</strong>
            · 目标：第 #${audit.targetFloorIndex} 楼（Swipe ${audit.targetSwipeId + 1}/${audit.targetSwipeCount}）
            <div style="margin-top:4px;">${esc(audit.summary)}</div>
          </div>
          ${
            audit.hallucinations?.length
              ? `<div class="st-cg-subhead">疑似无中生有（${audit.hallucinations.length} 处）</div>` +
                audit.hallucinations
                  .map(
                    (h) =>
                      `<div class="st-cg-audit-row"><div><strong>原文：</strong>「${esc(h.quote)}」</div><div class="st-cg-muted"><strong>原因：</strong>${esc(h.reason)}</div></div>`,
                  )
                  .join('')
              : ''
          }
          ${
            audit.contradictions?.length
              ? `<div class="st-cg-subhead">前后矛盾（${audit.contradictions.length} 处）</div>` +
                audit.contradictions
                  .map(
                    (c) =>
                      `<div class="st-cg-audit-row"><div><strong>原文：</strong>「${esc(c.quote)}」</div><div class="st-cg-muted"><strong>冲突：</strong>${esc(c.conflictsWith)}</div></div>`,
                  )
                  .join('')
              : ''
          }
          ${
            audit.infoLeaks?.length
              ? `<div class="st-cg-subhead">🔒 上帝视角泄密 / 越权知情（${audit.infoLeaks.length} 处）</div>` +
                audit.infoLeaks
                  .map(
                    (l) =>
                      `<div class="st-cg-audit-row">${l.quote ? `<div><strong>原文：</strong>「${esc(l.quote)}」</div>` : ''}<div class="st-cg-muted"><strong>泄密点：</strong>${esc(l.detail)}</div></div>`,
                  )
                  .join('')
              : ''
          }
          ${
            audit.timelineErrors?.length
              ? `<div class="st-cg-subhead">⏱️ 时间细节错误（${audit.timelineErrors.length} 处）</div>` +
                audit.timelineErrors
                  .map(
                    (t) =>
                      `<div class="st-cg-audit-row">${t.quote ? `<div><strong>原文：</strong>「${esc(t.quote)}」</div>` : ''}<div class="st-cg-muted"><strong>时间冲突：</strong>${esc(t.detail)}</div></div>`,
                  )
                  .join('')
              : ''
          }
          ${
            audit.markupIssues?.length
              ? `<div class="st-cg-subhead">🧩 前端代码/排版标签问题（${audit.markupIssues.length} 处）</div>` +
                audit.markupIssues
                  .map(
                    (m) =>
                      `<div class="st-cg-audit-row">${m.quote ? `<div><strong>片段：</strong>「${esc(m.quote)}」</div>` : ''}<div class="st-cg-muted"><strong>问题：</strong>${esc(m.detail)}</div></div>`,
                  )
                  .join('')
              : ''
          }
          ${
            audit.suggestedFix
              ? `
            <div class="st-cg-subhead">建议纠偏指令</div>
            <div class="st-cg-audit-row">${esc(audit.suggestedFix)}</div>
            <div class="st-cg-row">
              <button type="button" class="st-cg-btn" data-fill-fix>填入底部输入框</button>
              <button type="button" class="st-cg-btn" data-copy-fix>复制纠偏指令</button>
            </div>
          `
              : ''
          }
        `
        }
      </div>
    `;

    // Bind auto-review settings controls
    const bindAr = (key, fn) => {
      const el = this.bodyEl.querySelector(`[data-ar="${key}"]`);
      if (!el) return;
      const evt = el.type === 'number' ? 'input' : 'change';
      el.addEventListener(evt, () => {
        fn(el);
        this.saveSettings();
        this.updateHeaderSummary();
        if (key === 'enabled') this.renderBody();
      });
    };
    bindAr('enabled', (el) => { s.autoReview.enabled = el.checked; });
    bindAr('mode', (el) => { s.autoReview.mode = el.value; });
    bindAr('maxPasses', (el) => { s.autoReview.maxPasses = Math.max(1, Math.min(2, Number(el.value) || 1)); });
    bindAr('mask', (el) => { s.autoReview.maskDraftWhileReviewing = el.checked; });
    bindAr('minChars', (el) => {
      s.autoReview.minCharsToAudit = Math.max(10, Math.min(500, Number(el.value) || 60));
    });

    // Bind frontend markup guard settings controls
    const bindMg = (key, fn) => {
      const el = this.bodyEl.querySelector(`[data-mg="${key}"]`);
      if (!el) return;
      el.addEventListener('change', () => {
        fn(el);
        this.saveSettings();
        if (key === 'enabled') this.renderBody();
      });
    };
    bindMg('enabled', (el) => { s.markupGuard.enabled = el.checked; });
    bindMg('localAutoRepair', (el) => { s.markupGuard.localAutoRepair = el.checked; });
    bindMg('escalateToAiReview', (el) => { s.markupGuard.escalateToAiReview = el.checked; });
    bindMg('aiRepairWhenAutoReviewOff', (el) => { s.markupGuard.aiRepairWhenAutoReviewOff = el.checked; });

    // Bind refusal rewrite controls (piggybacked onto the exact same 2nd LLM call)
    const bindRr = (key, fn) => {
      const el = this.bodyEl.querySelector(`[data-rr="${key}"]`);
      if (!el) return;
      const evt = el.tagName === 'TEXTAREA' || el.type === 'number' ? 'input' : 'change';
      el.addEventListener(evt, () => {
        fn(el);
        this.saveSettings();
        this.publishRefusalCoordinationFlag();
        if (key === 'enabled') this.renderBody();
      });
    };
    bindRr('enabled', (el) => { s.refusalRewrite.enabled = el.checked; });
    bindRr('syncPurgeRules', (el) => { s.refusalRewrite.syncPurgeRules = el.checked; });
    bindRr('rewriteOnEmptyOrShort', (el) => { s.refusalRewrite.rewriteOnEmptyOrShort = el.checked; });
    bindRr('maxTokens', (el) => {
      s.refusalRewrite.maxTokens = Math.max(512, Math.min(16384, Number(el.value) || 4096));
    });
    bindRr('minReplyChars', (el) => {
      s.refusalRewrite.minReplyChars = Math.max(0, Math.min(500, Number(el.value) || 12));
    });
    bindRr('patterns', (el) => {
      s.refusalRewrite.patterns = el.value.split(/\r?\n/).map((x) => x.trim()).filter(Boolean);
    });
    bindRr('customPrompt', (el) => { s.refusalRewrite.customPrompt = el.value; });

    this.bodyEl.querySelector('[data-run-refusal-rewrite]')?.addEventListener('click', () => {
      void this.handleManualRefusalRewrite();
    });

    this.bodyEl.querySelector('[data-run-markup]')?.addEventListener('click', () => {
      void this.handleManualMarkupRepair();
    });
    this.bodyEl.querySelector('[data-undo-rev]')?.addEventListener('click', () => {
      void this.handleUndoLastAutoRevision();
    });
    this.bodyEl.querySelector('[data-run-audit]')?.addEventListener('click', () => {
      void this.handleAuditLatest();
    });
    this.bodyEl.querySelector('[data-run-revise]')?.addEventListener('click', () => {
      void this.handleManualSurgicalRevise();
    });
    this.bodyEl.querySelector('[data-fill-fix]')?.addEventListener('click', () => {
      if (audit?.suggestedFix && fillComposerInput(audit.suggestedFix)) {
        notify('success', '已将纠偏提示填入底部输入框。');
      }
    });
    this.bodyEl.querySelector('[data-copy-fix]')?.addEventListener('click', () => {
      if (audit?.suggestedFix) {
        navigator.clipboard?.writeText?.(audit.suggestedFix);
        notify('success', '已复制纠偏提示。');
      }
    });
  }

  renderBranchesTab(s, r) {
    const b = r.branchState;
    const rec = r.reconciled;
    const multi = b?.multiSwipeFloors || [];
    const ledger = r.chatId ? this.getOrCreateChatLedger(r.chatId) : createEmptyChatLedger();
    const archiveCount = Object.keys(ledger.branchArchive || {}).length;

    this.bodyEl.innerHTML = `
      <div class="st-cg-card">
        <div class="st-cg-card-head">
          <strong>🔀 多 Swipe 分支严格锁定追踪</strong>
          <span class="st-cg-badge is-ok">指纹 ${esc(b?.branchFingerprint || '-')}</span>
        </div>
        <div class="st-cg-muted">
          无论某楼重新生成过多少次（例如 10 次），插件都<strong>只记忆并注入你当前停留在画面上的那一页</strong>；若你用 <code>&lt; / &gt;</code> 切换了版本，旧版本的 AI 提炼事实会被立刻隔离存进分支缓存，绝不污染后续对话；切回原页时又会自动恢复。
        </div>
        <div class="st-cg-row">
          <span class="st-cg-badge">可见楼层：${b?.visibleFloors?.length ?? 0}</span>
          <span class="st-cg-badge">多版本楼层：${multi.length}</span>
          <span class="st-cg-badge">分支缓存槽：${archiveCount}</span>
          <span class="st-cg-badge ${rec.quarantinedAi.length > 0 ? 'is-warn' : 'is-ok'}">已隔离旧版事实：${rec.quarantinedAi.length}</span>
        </div>
      </div>

      <div class="st-cg-card">
        <strong>存在多条 Swipe 的楼层（当前唯一生效页）</strong>
        ${
          multi.length === 0
            ? `<div class="st-cg-muted">当前聊天暂无多 Swipe 楼层（每楼均仅 1 个版本）。</div>`
            : multi
                .map(
                  (f) => `
                <div class="st-cg-fact-item">
                  <div class="st-cg-fact-main">
                    <span class="st-cg-badge is-ok">第 #${f.index} 楼</span>
                    <span class="st-cg-badge">当前使用：${f.swipeId + 1} / ${f.swipeCount}</span>
                    <span class="st-cg-muted">忽略其余 ${f.swipeCount - 1} 版 · 指纹 ${esc(f.hash)}</span>
                  </div>
                </div>
              `,
                )
                .join('')
        }
      </div>

      ${
        rec.quarantinedAi.length > 0
          ? `
        <div class="st-cg-card">
          <strong>🛡️ 已自动隔离的非当前分支 AI 事实（绝不发给 AI）</strong>
          ${rec.quarantinedAi
            .map(
              (q) => `
              <div class="st-cg-fact-item is-quarantined">
                <div class="st-cg-fact-main">
                  <span class="st-cg-badge is-warn">已屏蔽</span>
                  <span>${esc(q.fact.text)}</span>
                  <span class="st-cg-muted">（${esc(q.reason)}）</span>
                </div>
              </div>
            `,
            )
            .join('')}
        </div>
      `
          : ''
      }
    `;
  }

  renderDiagnosticsTab(s, r) {
    const isExcluded = Boolean(r.chatId && s.excludedChatIds.includes(r.chatId));
    const diagHtml = !this.lastDiag
      ? `<div class="st-cg-muted">点击右侧「立即体检」可扫描当前宿主、多 Swipe 分支锁定情况以及预设中会隐藏前文的失忆正则陷阱（如「隐藏用户发言」「10楼外只发送摘要」）。</div>`
      : this.lastDiag.checks
          .map(
            (c) => `
            <div class="st-cg-diag-row is-${esc(c.status)}">
              <div><strong>${c.status === 'ok' ? '✅' : c.status === 'fail' ? '❌' : c.status === 'warn' ? '⚠️' : 'ℹ️'} ${esc(c.name)}</strong></div>
              <div class="st-cg-muted">${esc(c.detail)}</div>
            </div>
          `,
          )
          .join('');

    this.bodyEl.innerHTML = `
      <div class="st-cg-card">
        <div class="st-cg-card-head">
          <strong>🩺 失忆陷阱与运行自检</strong>
          <button type="button" class="st-cg-btn is-primary" data-run-diag>立即体检</button>
        </div>
        <div class="st-cg-fact-list">${diagHtml}</div>
      </div>

      <div class="st-cg-card">
        <strong>会话开关与配置备份</strong>
        ${
          r.chatId
            ? `
          <label class="st-cg-check-inline">
            <input type="checkbox" data-toggle-exclude ${isExcluded ? 'checked' : ''} />
            <span>在当前聊天中暂停 Continuity Guard 注入</span>
          </label>
        `
            : ''
        }
        <div class="st-cg-row">
          <button type="button" class="st-cg-btn" data-export-json>导出配置与全部账本 JSON</button>
          <button type="button" class="st-cg-btn" data-import-json>导入配置备份 JSON</button>
          <input type="file" accept=".json" data-import-file style="display:none;" />
        </div>
      </div>
    `;

    this.bodyEl.querySelector('[data-run-diag]')?.addEventListener('click', () => {
      void this.handleRunDiagnostics();
    });

    this.bodyEl.querySelector('[data-toggle-exclude]')?.addEventListener('change', (ev) => {
      if (!r.chatId) return;
      if (ev.target.checked) {
        if (!s.excludedChatIds.includes(r.chatId)) s.excludedChatIds.push(r.chatId);
      } else {
        s.excludedChatIds = s.excludedChatIds.filter((id) => id !== r.chatId);
      }
      this.saveSettings();
      this.syncInjection();
      this.renderBody();
    });

    this.bodyEl.querySelector('[data-export-json]')?.addEventListener('click', () => {
      const blob = new Blob([JSON.stringify(this.getSettings(), null, 2)], {
        type: 'application/json',
      });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `st-continuity-guard-backup-${new Date().toISOString().slice(0, 10)}.json`;
      a.click();
      URL.revokeObjectURL(url);
      notify('success', '已导出配置与全部事实账本备份。');
    });

    const fileInput = this.bodyEl.querySelector('[data-import-file]');
    this.bodyEl.querySelector('[data-import-json]')?.addEventListener('click', () => {
      fileInput?.click();
    });
    fileInput?.addEventListener('change', async () => {
      const file = fileInput.files?.[0];
      fileInput.value = '';
      if (!file) return;
      try {
        const parsed = JSON.parse(await file.text());
        const normalized = normalizeSettings(parsed);
        Object.assign(this.getSettings(), normalized);
        this.saveSettings();
        this.syncInjection();
        this.renderBody();
        notify('success', '已成功导入 Continuity Guard 配置与事实账本。');
      } catch (err) {
        notify('error', `导入失败：${err?.message || String(err)}`);
      }
    });
  }
}

const app = new ContinuityGuardApp();

function boot() {
  try {
    app.init();
  } catch (err) {
    console.error('[st-continuity-guard] init failed:', err);
  }
}

if (typeof document !== 'undefined') {
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot, { once: true });
  } else {
    boot();
  }
}

export default app;
