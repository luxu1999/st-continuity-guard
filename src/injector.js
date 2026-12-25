/**
 * Continuity Prompt Injector (`injector.js`)
 *
 * Combines:
 *   1. Grounded Continuity & Anti-Hallucination Protocol
 *   2. Active-Branch Canon Fact Ledger (Pinned + Reconciled AI Facts + Local Swipe-Exact Snapshot)
 *
 * Pushes cleanly via `ctx.setExtensionPrompt(...)`, removes stale slots automatically,
 * and returns a full inspection report.
 */

import {
  SLOT_PREFIX,
  PROMPT_POSITION,
  FACT_CATEGORIES,
  createEmptyChatLedger,
  estimateTokens,
} from './defaults.js';
import { buildActiveBranchState, reconcileLedgerWithBranch } from './activeBranch.js';
import { extractLocalContinuitySnapshot } from './localExtractor.js';

const CATEGORY_LABEL_MAP = new Map(FACT_CATEGORIES.map((c) => [c.id, c.label]));

function formatFloorTag(floorIndex, swipeId, swipeCount) {
  if (typeof floorIndex !== 'number') return '全局';
  if (typeof swipeCount === 'number' && swipeCount > 1 && typeof swipeId === 'number') {
    return `#${floorIndex}·页${swipeId + 1}/${swipeCount}`;
  }
  return `#${floorIndex}`;
}

/**
 * Formats the active-branch canon fact ledger into a tight, high-signal system block
 * respecting `maxBudgetTokens`.
 */
export function buildLedgerPromptText({
  settings,
  branchState,
  reconciled,
  localSnapshot,
}) {
  const cfg = settings.ledgerInjection;
  const maxTokens = Math.max(300, Number(cfg.maxBudgetTokens) || 1600);
  const sections = [];

  const headerLines = [
    '[当前选定分支 · 前文事实账本（唯一正史参考，严禁违背或凭空捏造）]',
  ];
  if (branchState.multiSwipeFloors.length > 0) {
    const swipeSummary = branchState.multiSwipeFloors
      .slice(-6)
      .map((f) => `#${f.index}(${f.swipeId + 1}/${f.swipeCount})`)
      .join('、');
    headerLines.push(
      `※ 多版本分支锁定：以下事实严格提取自当前选定页（${swipeSummary}），不包含任何未选中的旧重生成版本。`,
    );
  }
  sections.push({ priority: 0, text: headerLines.join('\n') });

  // Priority 1: User-pinned immutable facts (highest priority), with Privacy/Information-Isolation highlighted!
  if (cfg.includePinnedFacts && reconciled.activePinned.length > 0) {
    const secretPins = reconciled.activePinned.filter((pf) => pf.category === 'secret');
    const normalPins = reconciled.activePinned.filter((pf) => pf.category !== 'secret');

    if (secretPins.length > 0) {
      const sLines = ['【🔒 信息隔离 · 仅限特定知情者知晓（未在场/未获告知的角色严禁提前知道！）】'];
      for (const pf of secretPins) {
        const floorHint = typeof pf.boundFloor === 'number' ? `[#${pf.boundFloor}] ` : '';
        sLines.push(`- ${floorHint}${pf.text}`);
      }
      sections.push({ priority: 1, text: sLines.join('\n') });
    }

    if (normalPins.length > 0) {
      const lines = ['【玩家锁定 · 绝对不可违背的既定事实】'];
      for (const pf of normalPins) {
        const cat = CATEGORY_LABEL_MAP.get(pf.category) || pf.category;
        const floorHint = typeof pf.boundFloor === 'number' ? `[#${pf.boundFloor}] ` : '';
        lines.push(`- (${cat}) ${floorHint}${pf.text}`);
      }
      sections.push({ priority: 1, text: lines.join('\n') });
    }
  }

  // Priority 2: Latest scene time & structured status tracking from active branch
  if (cfg.includeLocalTimeline && (localSnapshot.latestSceneTime || localSnapshot.latestStatusBlock)) {
    const lines = ['【最新场景时空与人物现状】'];
    if (localSnapshot.latestSceneTime) {
      const t = localSnapshot.latestSceneTime;
      lines.push(`- 最新时间/天气（${formatFloorTag(t.floorIndex, t.swipeId, t.swipeCount)}）：${t.value}`);
    }
    if (localSnapshot.latestStatusBlock) {
      const st = localSnapshot.latestStatusBlock;
      lines.push(`- 状态快照（${formatFloorTag(st.floorIndex, st.swipeId, st.swipeCount)}）：\n${st.text}`);
    }
    sections.push({ priority: 2, text: lines.join('\n') });
  }

  // Priority 3: Recent user directives (protects against presets that hide user turns >= depth 2!)
  if (cfg.includeRecentUserDirectives && localSnapshot.recentUserDirectives.length > 0) {
    const lines = ['【玩家近期关键言行与既定指令（必须牢记）】'];
    for (const u of localSnapshot.recentUserDirectives) {
      lines.push(`- [#${u.floorIndex} ${u.name}] ${u.text}`);
    }
    sections.push({ priority: 3, text: lines.join('\n') });
  }

  // Priority 4: AI-distilled verified facts (already swipe-reconciled — zero stale swipe leakage!)
  if (cfg.includeAiFacts && reconciled.activeAi.length > 0) {
    const lines = ['【AI 整理 · 已验证的前文事实】'];
    for (const af of reconciled.activeAi) {
      const cat = CATEGORY_LABEL_MAP.get(af.category) || af.category;
      const fObj =
        typeof af.sourceFloor === 'number' ? branchState.floorMap.get(af.sourceFloor) : null;
      const tag = formatFloorTag(af.sourceFloor, af.sourceSwipeId, fObj?.swipeCount);
      lines.push(`- (${cat} · ${tag}) ${af.text}`);
    }
    sections.push({ priority: 4, text: lines.join('\n') });
  }

  // Priority 5: Exact floor-by-floor timeline + scene presence (prevents time drift & god-view leaks!)
  if (cfg.includeLocalSummaries && localSnapshot.recentSummaries.length > 0) {
    const lines = ['【近期逐楼精确时间轴与在场记录（防时间错乱 · 仅当时在场者知晓对应事件）】'];
    for (const s of localSnapshot.recentSummaries) {
      const tag = formatFloorTag(s.floorIndex, s.swipeId, s.swipeCount);
      const metaParts = [tag];
      if (s.sceneTime) metaParts.push(s.sceneTime);
      if (s.location) metaParts.push(`地点:${s.location}`);
      if (s.presentChars) metaParts.push(`在场:${s.presentChars}`);
      lines.push(`- [${metaParts.join(' | ')}] ${s.text}`);
    }
    sections.push({ priority: 5, text: lines.join('\n') });
  }

  // If only the header exists (empty chat or all toggles off), skip injecting an empty ledger!
  if (sections.length <= 1) {
    return { text: '', tokens: 0, truncatedSections: 0 };
  }

  let accText = '';
  let accTokens = 0;
  let truncatedSections = 0;

  for (const sec of sections) {
    const piece = accText ? `\n\n${sec.text}` : sec.text;
    const tok = estimateTokens(piece);
    if (accText && accTokens + tok > maxTokens) {
      // Try line-level truncation for lower-priority list sections so we still pack useful context
      const lines = sec.text.split('\n');
      const partial = [lines[0]];
      let partialTok = estimateTokens(`\n\n${lines[0]}`);
      for (let i = lines.length - 1; i >= 1; i -= 1) {
        const lineTok = estimateTokens(`\n${lines[i]}`);
        if (accTokens + partialTok + lineTok <= maxTokens) {
          partial.splice(1, 0, lines[i]);
          partialTok += lineTok;
        }
      }
      if (partial.length > 1) {
        accText += `\n\n${partial.join('\n')}`;
        accTokens += partialTok;
      }
      truncatedSections += 1;
      continue;
    }
    accText += piece;
    accTokens += tok;
  }

  return { text: accText, tokens: accTokens, truncatedSections };
}

export class ContinuityInjector {
  constructor() {
    this.activeSlotKeys = new Set();
    this.lastReport = null;
  }

  sync(settings, ctx, opts = {}) {
    const chatId = ctx?.chatId ? String(ctx.chatId) : '';
    const chat = Array.isArray(ctx?.chat) ? ctx.chat : [];
    const isChatExcluded = Boolean(chatId && (settings.excludedChatIds || []).includes(chatId));
    const allowed = Boolean(settings.enabled && !isChatExcluded && chat.length > 0);
    const scopeReason = !settings.enabled
      ? '插件总开关已关闭'
      : isChatExcluded
        ? '当前聊天已加入排除列表'
        : chat.length === 0
          ? '当前暂无对话消息'
          : '生效中';

    const strictSwipe = settings.swipeGuard?.strictSwipeIsolation !== false;
    // Full active branch (including tail AI floor) for UI panels, branch tracker, and auto-review.
    const branchState = buildActiveBranchState(chat, { excludeTailAssistant: false });
    const ledger = (chatId && settings.chatLedgers?.[chatId]) || createEmptyChatLedger();
    const reconciled = reconcileLedgerWithBranch(ledger, branchState, strictSwipe);
    const localSnapshot = extractLocalContinuitySnapshot(branchState, settings.ledgerInjection);

    // Critical Regenerate Protection (works even on hosts that snapshot extensionPrompts BEFORE
    // emitting GENERATION_STARTED!):
    // Whenever the physical tail of chat is a regenerable assistant floor (`chat.length >= 2`),
    // defer adding that tail floor into the injected prompt ledger until the user sends their next
    // message (at which point `MESSAGE_SENT` fires and promotes the chosen swipe into canon).
    // That way clicking "Regenerate" NEVER leaks the rejected reply into the new generation!
    const rawTail = chat.length >= 2 ? chat[chat.length - 1] : null;
    const tailIsRegenerableAssistant = Boolean(
      rawTail && !rawTail.is_user && !rawTail.is_system,
    );
    const deferTailForPrompt = Boolean(
      settings.swipeGuard?.excludeTailOnRegenerate !== false &&
        (opts.isRegenerating || (tailIsRegenerableAssistant && !opts.includeTailAssistant)),
    );
    const promptBranchState = deferTailForPrompt
      ? buildActiveBranchState(chat, { excludeTailAssistant: true })
      : branchState;
    const promptReconciled = deferTailForPrompt
      ? reconcileLedgerWithBranch(ledger, promptBranchState, strictSwipe)
      : reconciled;
    const promptLocalSnapshot = deferTailForPrompt
      ? extractLocalContinuitySnapshot(promptBranchState, settings.ledgerInjection)
      : localSnapshot;

    const substitute =
      typeof ctx?.substituteParams === 'function'
        ? (t) => String(ctx.substituteParams(t) ?? t)
        : (t) => t;

    const desiredSlots = new Map();
    const entries = [];

    // Optional Slot 0: One-Shot Auto-Correction Slot (used only in `regenerate_with_fix` mode)
    const fixText = String(opts.oneShotCorrection || '').trim();
    if (allowed && fixText) {
      const fixSlotKey = `${SLOT_PREFIX}oneshot_fix`;
      const fixExpanded = substitute(
        `[Continuity Guard · 本轮纠偏指令（最高优先级）]\n上一次生成的草稿被检测到以下无中生有或前后矛盾，请在本次重新生成中严格修正，绝不再犯：\n${fixText}`,
      );
      const fixEntry = {
        id: 'oneshot_fix',
        slotKey: fixSlotKey,
        title: '单次自动纠偏指令 (One-Shot Correction)',
        active: true,
        skipReason: '',
        role: 0,
        position: PROMPT_POSITION.IN_CHAT,
        depth: 0,
        expandedText: fixExpanded,
        chars: fixExpanded.length,
        tokens: estimateTokens(fixExpanded),
      };
      entries.push(fixEntry);
      desiredSlots.set(fixSlotKey, fixEntry);
    }

    // Slot 1: Grounded Continuity & Anti-Hallucination Core Protocol
    const protoSlotKey = `${SLOT_PREFIX}protocol`;
    const protoRaw = (settings.protocol?.content || '').trim();
    const protoActive = Boolean(allowed && settings.protocol?.enabled && protoRaw.length > 0);
    const protoExpanded = protoRaw ? substitute(protoRaw) : '';
    const protoEntry = {
      id: 'protocol',
      slotKey: protoSlotKey,
      title: '前文核对与防无中生有核心协议',
      active: protoActive,
      skipReason: !allowed
        ? scopeReason
        : !settings.protocol?.enabled
          ? '核心协议开关未启用'
          : !protoRaw
            ? '规则正文为空'
            : '',
      role: settings.protocol?.role ?? 0,
      position: settings.protocol?.position ?? PROMPT_POSITION.IN_CHAT,
      depth: settings.protocol?.depth ?? 1,
      expandedText: protoExpanded,
      chars: protoExpanded.length,
      tokens: estimateTokens(protoExpanded),
    };
    entries.push(protoEntry);
    if (protoActive) desiredSlots.set(protoSlotKey, protoEntry);

    // Slot 2: Swipe-Exact Active Branch Canon Ledger (strictly uses `promptBranchState` so
    // an unconfirmed tail AI floor never leaks back into a Regenerate turn!)
    const ledgerSlotKey = `${SLOT_PREFIX}ledger`;
    const builtLedger = buildLedgerPromptText({
      settings,
      branchState: promptBranchState,
      reconciled: promptReconciled,
      localSnapshot: promptLocalSnapshot,
    });
    const ledgerActive = Boolean(
      allowed && settings.ledgerInjection?.enabled && builtLedger.text.trim().length > 0,
    );
    const ledgerExpanded = builtLedger.text ? substitute(builtLedger.text) : '';
    const ledgerEntry = {
      id: 'ledger',
      slotKey: ledgerSlotKey,
      title: '当前选定分支 · 前文事实账本',
      active: ledgerActive,
      skipReason: !allowed
        ? scopeReason
        : !settings.ledgerInjection?.enabled
          ? '事实账本注入开关未启用'
          : !builtLedger.text.trim()
            ? '尚无已提取或锁定的事实'
            : '',
      role: settings.ledgerInjection?.role ?? 0,
      position: settings.ledgerInjection?.position ?? PROMPT_POSITION.IN_CHAT,
      depth: settings.ledgerInjection?.depth ?? 1,
      expandedText: ledgerExpanded,
      chars: ledgerExpanded.length,
      tokens: estimateTokens(ledgerExpanded),
      truncatedSections: builtLedger.truncatedSections,
    };
    entries.push(ledgerEntry);
    if (ledgerActive) desiredSlots.set(ledgerSlotKey, ledgerEntry);

    // Push active slots & clear stale slots cleanly via official `setExtensionPrompt`
    const setter = typeof ctx?.setExtensionPrompt === 'function' ? ctx.setExtensionPrompt : null;
    if (setter) {
      for (const oldKey of Array.from(this.activeSlotKeys)) {
        if (!desiredSlots.has(oldKey)) {
          try {
            setter(oldKey, '', PROMPT_POSITION.NONE, 0, false, 0);
          } catch {
            // ignore
          }
          this.activeSlotKeys.delete(oldKey);
        }
      }
      for (const [slotKey, entry] of desiredSlots.entries()) {
        try {
          setter(slotKey, entry.expandedText, entry.position, entry.depth, false, entry.role);
          this.activeSlotKeys.add(slotKey);
        } catch {
          // ignore
        }
      }
    }

    const activeEntries = entries.filter((e) => e.active);
    const totalTokens = activeEntries.reduce((sum, e) => sum + e.tokens, 0);

    const report = {
      timestamp: new Date().toISOString(),
      chatId,
      allowed,
      scopeReason,
      hostSupportsInjection: Boolean(setter),
      branchState,
      promptBranchState,
      deferredTailFloorIndex: promptBranchState.excludedTailFloorIndex,
      reconciled,
      localSnapshot,
      entries,
      activeCount: activeEntries.length,
      totalTokens,
    };
    this.lastReport = report;
    return report;
  }

  clearAll(ctx) {
    const setter = typeof ctx?.setExtensionPrompt === 'function' ? ctx.setExtensionPrompt : null;
    if (!setter) return;
    for (const key of Array.from(this.activeSlotKeys)) {
      try {
        setter(key, '', PROMPT_POSITION.NONE, 0, false, 0);
      } catch {
        // ignore
      }
      this.activeSlotKeys.delete(key);
    }
  }
}
