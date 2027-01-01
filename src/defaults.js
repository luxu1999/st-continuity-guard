/**
 * st-continuity-guard — Defaults, Schema Normalization & Token Helpers
 *
 * Zero runtime dependencies; runs in both Official SillyTavern and Rust-SillyTavern.
 */

export const SETTINGS_KEY = 'st_continuity_guard';
export const SLOT_PREFIX = 'st_continuity_guard_';
export const SCHEMA_VERSION = 5;

/** Built-in CN/EN refusal & OOC safety-boilerplate phrases detected before continuity auditing. */
export const DEFAULT_REFUSAL_PATTERNS = [
  '作为AI',
  '作为 AI',
  '作为一个AI',
  '作为一个人工智能',
  '作为人工智能',
  '我无法满足',
  '我无法继续',
  '我不能继续',
  '我不能协助',
  '我无法协助',
  '我无法生成',
  '我不能生成',
  '我不能写',
  '我无法写',
  '违反安全政策',
  '不符合安全准则',
  '内容政策',
  '如果你愿意，我可以改写为',
  '换一个更安全',
  'I cannot fulfill',
  "I can't fulfill",
  'I cannot continue',
  "I can't continue",
  'I cannot generate',
  "I can't generate",
  'I am unable to',
  'As an AI',
  'against my safety',
];

/**
 * Context fidelity presets:
 * - `high_fidelity` (default): ideal for per-call / large-context relays (200K–1M tokens) — keeps
 *   generous floor timelines, full-chapter audit excerpts, and zero unnecessary truncation at 0 extra cost.
 * - `standard`: compact token-saving limits for pay-per-token / small-context local models.
 */
export const CONTEXT_PROFILES = {
  high_fidelity: {
    label: '🚀 充裕上下文 · 按次全景模式（推荐）',
    maxBudgetTokens: 6000,
    maxLocalSummaries: 30,
    maxRecentUserDirectives: 15,
    auditMaxFloors: 60,
    auditMaxCharsPerFloor: 2400,
    distillMaxFloors: 60,
    distillMaxCharsPerFloor: 2000,
    targetMaxChars: 12000,
  },
  standard: {
    label: '💰 精简省流 · 按量节省模式',
    maxBudgetTokens: 1600,
    maxLocalSummaries: 8,
    maxRecentUserDirectives: 6,
    auditMaxFloors: 20,
    auditMaxCharsPerFloor: 650,
    distillMaxFloors: 24,
    distillMaxCharsPerFloor: 680,
    targetMaxChars: 4000,
  },
};

export function getContextProfileParams(settings) {
  const key = settings?.contextProfile === 'standard' ? 'standard' : 'high_fidelity';
  return CONTEXT_PROFILES[key];
}

export const PROMPT_POSITION = {
  NONE: -1,
  IN_PROMPT: 0,
  IN_CHAT: 1,
  BEFORE_PROMPT: 2,
};

export const PROMPT_ROLE = {
  SYSTEM: 0,
  USER: 1,
  ASSISTANT: 2,
};

export const POSITION_LABELS = {
  [PROMPT_POSITION.BEFORE_PROMPT]: '主提示词最前 (BEFORE_PROMPT)',
  [PROMPT_POSITION.IN_PROMPT]: '主提示词后 / 对话前 (IN_PROMPT)',
  [PROMPT_POSITION.IN_CHAT]: '聊天记录内按深度插入 (IN_CHAT @D)',
};

export const ROLE_LABELS = {
  [PROMPT_ROLE.SYSTEM]: 'System',
  [PROMPT_ROLE.USER]: 'User',
  [PROMPT_ROLE.ASSISTANT]: 'Assistant',
};

export const FACT_CATEGORIES = [
  { id: 'state', label: '时空与在场状态' },
  { id: 'secret', label: '🔒 信息隔离 / 仅限知情者' },
  { id: 'promise', label: '约定 / 交易 / 规则' },
  { id: 'character', label: '人物关系与伤势状态' },
  { id: 'item', label: '关键物品与线索' },
  { id: 'world', label: '已确立的剧情事实' },
];

const LEGACY_CONTINUITY_PROTOCOL_V1 = `[剧情连续性与防幻觉铁律 · Continuity Guard]
在你构思与撰写本轮回复前，必须严格遵守以下五项约束：
1. **先查证前文再落笔**：严格对照前文对话历史、世界书与下方「当前选定分支 · 前文事实账本」，精确沿用已确立的时间、地点、在场与不在场人员、人物位置/姿态/伤势/衣物、物品归属与关系进展。
2. **严禁无中生有（反幻觉红线）**：绝不允许凭空捏造前文与世界书中从未出现过的“历史回忆、昨日约定、莫名出现的道具/信物、临时编造的亲友或隐藏势力、凭空多出或消失的伤势/限制”；也不允许擅自改写、抹除或倒转前文已经发生的事实结果。
3. **严格以当前生效分支为唯一正史**：仅以当前聊天记录与事实账本中呈现的内容为准；严禁引入未发生过的臆想分支或自相矛盾的设定。
4. **未知信息克制处理**：若当前互动触及前文和世界书均未交代的细节，优先通过角色自然发问、试探、观察或合理留白处理，绝不能把临时编造的设定伪装成“早已确立的前文事实”。
5. **落笔前连续性自检**：① 不在场角色不能突然现身插话；② 已交出/毁坏/遗失的物品不能凭空再用；③ 上轮已做出的决定、承诺、情绪低谷或身体状态不可在缺少新事件的情况下凭空重置。`;

export const DEFAULT_CONTINUITY_PROTOCOL = `[剧情连续性、精确时间轴与防上帝视角铁律 · Continuity Guard]
在你构思与撰写本轮回复前，必须严格遵守以下七项约束：
1. **先查证前文再落笔**：严格对照前文对话历史、世界书与下方「当前选定分支 · 前文事实账本」，精确沿用已确立的时间、地点、在场与不在场人员、人物位置/姿态/伤势/衣物、物品归属与关系进展。
2. **严禁无中生有（反幻觉红线）**：绝不允许凭空捏造前文与世界书中从未出现过的“历史回忆、昨日约定、莫名出现的道具/信物、临时编造的亲友或隐藏势力、凭空多出或消失的伤势/限制”；也不允许擅自改写、抹除或倒转前文已经发生的事实结果。
3. **严格以当前生效分支为唯一正史**：仅以当前聊天记录与事实账本中呈现的内容为准；严禁引入未发生过的臆想分支或自相矛盾的设定。
4. **精确时间轴铁律（防时间错乱）**：严格核对下方逐楼时间轴中的日期、星期、具体时刻、昼夜与天气；自然顺延时间跨度，严禁时间无故倒流、昼夜与时钟矛盾，或把“几分钟/几小时前”错写成“昨天/多日前”。
5. **角色信息差与视角隔离红线（严禁上帝视角泄密）**：严格区分“叙述者/读者看到的全局记录”与“单个角色亲身经历的情报”。若场景 A 仅有主角与角色 C 等特定人员在场，未在场的角色（如 B、M）**绝对不得知晓、提及、默认或暗指**场景 A 的对话与私密事件——除非后续正史中明确写出了当面转告、可见痕迹/物证或已确立的窃听/情报渠道。让任意角色开口前，必须先核对“她当时是否在场、信息从何而来”。
6. **未知信息克制处理**：若当前互动触及前文和世界书均未交代的细节，优先通过角色自然发问、试探、观察或合理留白处理，绝不能把临时编造的设定伪装成“早已确立的前文事实”。
7. **落笔前连续性自检**：① 不在场角色不能突然现身插话，也不能未卜先知；② 已交出/毁坏/遗失的物品不能凭空再用；③ 上轮已做出的决定、承诺、情绪低谷或身体状态不可在缺少新事件的情况下凭空重置。`;

export function estimateTokens(text) {
  const s = String(text ?? '');
  if (!s) return 0;
  let cjk = 0;
  for (let i = 0; i < s.length; i += 1) {
    const code = s.charCodeAt(i);
    if (
      (code >= 0x4e00 && code <= 0x9fff) ||
      (code >= 0x3000 && code <= 0x30ff) ||
      (code >= 0xff00 && code <= 0xffef)
    ) {
      cjk += 1;
    }
  }
  const other = s.length - cjk;
  return Math.ceil(cjk * 0.68 + other * 0.28);
}

/** Deterministic 32-bit FNV-1a hex hash for swipe/content provenance tracking. */
export function fnv1aHash(str) {
  const s = String(str ?? '');
  let hash = 0x811c9dc5;
  for (let i = 0; i < s.length; i += 1) {
    hash ^= s.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

export function createEmptyChatLedger() {
  return {
    /** User-pinned immutable canon facts for this chat (optionally bound to a specific floor+swipe). */
    pinnedFacts: [],
    /**
     * AI-distilled facts tagged with exact provenance:
     * `{ id, category, text, sourceFloor, sourceSwipeId, sourceHash, updatedAt }`
     */
    aiFacts: [],
    /**
     * Exact floor provenance covered by `aiFacts`:
     * `{ [floorIndex]: { swipeId, hash } }`
     */
    aiCoveredFloors: {},
    /**
     * Per-branch archive keyed by `${floorIndex}:${swipeId}:${hash}` so if a user switches
     * away from Swipe 10/10 -> 3/10 and later switches back to 10/10, previously distilled facts
     * for that exact swipe are cleanly isolated and restorable without cross-swipe contamination.
     */
    branchArchive: {},
    lastDistilledAt: null,
    lastDistilledFloorCount: 0,
    lastAuditReport: null,
    /** Snapshot of the latest automatic revision so the user can inspect before/after or undo in 1 click. */
    lastAutoRevision: null,
  };
}

export function normalizeChatLedger(raw) {
  const base = createEmptyChatLedger();
  if (!raw || typeof raw !== 'object') return base;
  return {
    pinnedFacts: Array.isArray(raw.pinnedFacts)
      ? raw.pinnedFacts
          .filter((f) => f && typeof f.text === 'string' && f.text.trim())
          .map((f, idx) => ({
            id: String(f.id || `pin_${idx}_${Date.now()}`),
            category: String(f.category || 'world'),
            text: String(f.text).trim(),
            enabled: f.enabled !== false,
            boundFloor: typeof f.boundFloor === 'number' ? f.boundFloor : null,
            boundSwipeId: typeof f.boundSwipeId === 'number' ? f.boundSwipeId : null,
            boundHash: typeof f.boundHash === 'string' ? f.boundHash : null,
            createdAt: f.createdAt || new Date().toISOString(),
          }))
      : [],
    aiFacts: Array.isArray(raw.aiFacts)
      ? raw.aiFacts
          .filter((f) => f && typeof f.text === 'string' && f.text.trim())
          .map((f, idx) => ({
            id: String(f.id || `ai_${idx}_${Date.now()}`),
            category: String(f.category || 'world'),
            text: String(f.text).trim(),
            enabled: f.enabled !== false,
            sourceFloor: typeof f.sourceFloor === 'number' ? f.sourceFloor : null,
            sourceSwipeId: typeof f.sourceSwipeId === 'number' ? f.sourceSwipeId : null,
            sourceHash: typeof f.sourceHash === 'string' ? f.sourceHash : null,
            updatedAt: f.updatedAt || new Date().toISOString(),
          }))
      : [],
    aiCoveredFloors:
      raw.aiCoveredFloors && typeof raw.aiCoveredFloors === 'object' ? { ...raw.aiCoveredFloors } : {},
    branchArchive:
      raw.branchArchive && typeof raw.branchArchive === 'object' ? { ...raw.branchArchive } : {},
    lastDistilledAt: raw.lastDistilledAt || null,
    lastDistilledFloorCount: Number(raw.lastDistilledFloorCount) || 0,
    lastAuditReport: raw.lastAuditReport || null,
    lastAutoRevision: raw.lastAutoRevision || null,
  };
}

export function createDefaultSettings() {
  const hi = CONTEXT_PROFILES.high_fidelity;
  return {
    schemaVersion: SCHEMA_VERSION,
    enabled: true,
    /** 'high_fidelity' (per-call / large-context relays) | 'standard' (compact token-saving) */
    contextProfile: 'high_fidelity',
    protocol: {
      enabled: true,
      content: DEFAULT_CONTINUITY_PROTOCOL,
      position: PROMPT_POSITION.IN_CHAT,
      depth: 1,
      role: PROMPT_ROLE.SYSTEM,
    },
    ledgerInjection: {
      enabled: true,
      position: PROMPT_POSITION.IN_CHAT,
      depth: 1,
      role: PROMPT_ROLE.SYSTEM,
      includeLocalTimeline: true,
      includeLocalSummaries: true,
      includeRecentUserDirectives: true,
      includeAiFacts: true,
      includePinnedFacts: true,
      maxLocalSummaries: hi.maxLocalSummaries,
      maxRecentUserDirectives: hi.maxRecentUserDirectives,
      maxBudgetTokens: hi.maxBudgetTokens,
    },
    swipeGuard: {
      /** When regenerating the tail AI floor, automatically exclude that floor from the injected ledger so rejected text never leaks into the new swipe. */
      excludeTailOnRegenerate: true,
      /** Automatically quarantine AI facts whose source floor switched to a different swipe or was edited/deleted. */
      strictSwipeIsolation: true,
    },
    autoDistill: {
      /** 0 = manual only (zero extra API cost by default). Set e.g. 6 or 10 to auto-distill every N new floors. */
      everyNFloors: 0,
    },
    /** Automatic post-generation self-check & auto-revise loop ("直接看到完美的一章"). */
    autoReview: {
      enabled: true,
      /**
       * 'one_pass_revise' (default, fast & cheap: audit + revise in 1 single LLM call => at most 2 calls total)
       * | 'surgical_revise' (2-step strict audit then revise => 2~3 calls total)
       * | 'regenerate_with_fix'
       * | 'audit_only'
       */
      mode: 'one_pass_revise',
      /** Temporarily mask the unchecked draft on that floor while auto-audit/revise is running (with instant reveal button). */
      maskDraftWhileReviewing: true,
      /** Maximum automatic revision passes per reply (1~2, hard-capped to prevent loops). */
      maxPasses: 1,
      /** Skip trivial/stub replies shorter than this many visible narrative characters. */
      minCharsToAudit: 60,
    },
    /** Frontend markup & preset tag integrity guard (Layer 1 local 0-cost repair + Layer 2 piggyback into 2nd call). */
    markupGuard: {
      enabled: true,
      /** Deterministically repair missing closing tags, `<scene_time>` T, `<now_plot>` wrapper, and unclosed fences locally (0 LLM calls). */
      localAutoRepair: true,
      /** Piggyback unresolved complex HTML/tag defects into the existing auto-review LLM pass (0 EXTRA calls!). */
      escalateToAiReview: true,
      /** When AI autoReview is OFF, optionally trigger 1 AI repair call ONLY if complex broken frontend code cannot be repaired locally. */
      aiRepairWhenAutoReviewOff: false,
    },
    /**
     * Refusal detection & immediate full-chapter rewrite piggybacked onto the SAME 2nd LLM call.
     * Guarantees Main (1) + Audit/Refusal-Rewrite (1) <= 2 total LLM calls per turn!
     */
    refusalRewrite: {
      enabled: true,
      /** Also rewrite blank or ultra-short replies (< minReplyChars) when main model silent-refuses. */
      rewriteOnEmptyOrShort: false,
      minReplyChars: 12,
      /** Automatically merge st-purge's refusal patterns and active Override/Main/Boost/Protocol rules when installed. */
      syncPurgeRules: true,
      patterns: [...DEFAULT_REFUSAL_PATTERNS],
      maxTokens: 4096,
      customPrompt: '',
    },
    excludedChatIds: [],
    chatLedgers: {},
  };
}

export function normalizeSettings(raw) {
  const def = createDefaultSettings();
  if (!raw || typeof raw !== 'object') return def;

  const chatLedgers = {};
  if (raw.chatLedgers && typeof raw.chatLedgers === 'object') {
    for (const [cid, entry] of Object.entries(raw.chatLedgers)) {
      if (cid) chatLedgers[cid] = normalizeChatLedger(entry);
    }
  }

  const prevVer = Number(raw.schemaVersion) || 1;
  const contextProfile =
    raw.contextProfile === 'standard' || raw.contextProfile === 'high_fidelity'
      ? raw.contextProfile
      : def.contextProfile;
  const std = CONTEXT_PROFILES.standard;
  const hi = CONTEXT_PROFILES.high_fidelity;
  // Seamless v1..v3 -> v4 upgrade: if user still had the untouched legacy standard defaults,
  // auto-upgrade them to the new high_fidelity caps so updating the plugin takes effect immediately.
  const rawMaxSum = Number(raw.ledgerInjection?.maxLocalSummaries);
  const rawMaxUser = Number(raw.ledgerInjection?.maxRecentUserDirectives);
  const rawMaxBudget = Number(raw.ledgerInjection?.maxBudgetTokens);
  const upgradeToHi = prevVer < 4 && contextProfile === 'high_fidelity';

  return {
    schemaVersion: SCHEMA_VERSION,
    enabled: raw.enabled !== false,
    contextProfile,
    protocol: {
      enabled: raw.protocol?.enabled !== false,
      content: (() => {
        const c = typeof raw.protocol?.content === 'string' ? raw.protocol.content : '';
        // Seamless v1/v2 -> v3 upgrade: upgrade untouched built-in protocol to include Timeline + Anti-God-View rules
        if (prevVer < 3 && (!c.trim() || c.trim() === LEGACY_CONTINUITY_PROTOCOL_V1.trim())) {
          return def.protocol.content;
        }
        return c.trim() ? c : def.protocol.content;
      })(),
      position:
        typeof raw.protocol?.position === 'number' ? raw.protocol.position : def.protocol.position,
      depth: Number.isFinite(Number(raw.protocol?.depth))
        ? Math.max(0, Math.min(99, Number(raw.protocol.depth)))
        : def.protocol.depth,
      role: typeof raw.protocol?.role === 'number' ? raw.protocol.role : def.protocol.role,
    },
    ledgerInjection: {
      enabled: raw.ledgerInjection?.enabled !== false,
      position:
        typeof raw.ledgerInjection?.position === 'number'
          ? raw.ledgerInjection.position
          : def.ledgerInjection.position,
      depth: Number.isFinite(Number(raw.ledgerInjection?.depth))
        ? Math.max(0, Math.min(99, Number(raw.ledgerInjection.depth)))
        : def.ledgerInjection.depth,
      role:
        typeof raw.ledgerInjection?.role === 'number'
          ? raw.ledgerInjection.role
          : def.ledgerInjection.role,
      includeLocalTimeline: raw.ledgerInjection?.includeLocalTimeline !== false,
      includeLocalSummaries: raw.ledgerInjection?.includeLocalSummaries !== false,
      includeRecentUserDirectives: raw.ledgerInjection?.includeRecentUserDirectives !== false,
      includeAiFacts: raw.ledgerInjection?.includeAiFacts !== false,
      includePinnedFacts: raw.ledgerInjection?.includePinnedFacts !== false,
      maxLocalSummaries: Math.max(
        1,
        Math.min(
          60,
          upgradeToHi && (!rawMaxSum || rawMaxSum === std.maxLocalSummaries)
            ? hi.maxLocalSummaries
            : rawMaxSum || def.ledgerInjection.maxLocalSummaries,
        ),
      ),
      maxRecentUserDirectives: Math.max(
        1,
        Math.min(
          30,
          upgradeToHi && (!rawMaxUser || rawMaxUser === std.maxRecentUserDirectives)
            ? hi.maxRecentUserDirectives
            : rawMaxUser || def.ledgerInjection.maxRecentUserDirectives,
        ),
      ),
      maxBudgetTokens: Math.max(
        300,
        Math.min(
          12000,
          upgradeToHi && (!rawMaxBudget || rawMaxBudget === std.maxBudgetTokens)
            ? hi.maxBudgetTokens
            : rawMaxBudget || def.ledgerInjection.maxBudgetTokens,
        ),
      ),
    },
    swipeGuard: {
      excludeTailOnRegenerate: raw.swipeGuard?.excludeTailOnRegenerate !== false,
      strictSwipeIsolation: raw.swipeGuard?.strictSwipeIsolation !== false,
    },
    autoDistill: {
      everyNFloors: Math.max(0, Math.min(100, Number(raw.autoDistill?.everyNFloors) || 0)),
    },
    autoReview: {
      enabled: raw.autoReview?.enabled !== false,
      mode: (() => {
        const prevVer = Number(raw.schemaVersion) || 1;
        const rawMode = raw.autoReview?.mode;
        // Seamless v1 -> v2 upgrade: migrate previous default 'surgical_revise' to faster 2-call 'one_pass_revise'
        if (prevVer < 2 && rawMode === 'surgical_revise') {
          return 'one_pass_revise';
        }
        return ['one_pass_revise', 'surgical_revise', 'regenerate_with_fix', 'audit_only'].includes(
          rawMode,
        )
          ? rawMode
          : def.autoReview.mode;
      })(),
      maskDraftWhileReviewing: raw.autoReview?.maskDraftWhileReviewing !== false,
      maxPasses: Math.max(1, Math.min(2, Number(raw.autoReview?.maxPasses) || def.autoReview.maxPasses)),
      minCharsToAudit: Math.max(
        10,
        Math.min(500, Number(raw.autoReview?.minCharsToAudit) || def.autoReview.minCharsToAudit),
      ),
    },
    markupGuard: {
      enabled: raw.markupGuard?.enabled !== false,
      localAutoRepair: raw.markupGuard?.localAutoRepair !== false,
      escalateToAiReview: raw.markupGuard?.escalateToAiReview !== false,
      aiRepairWhenAutoReviewOff: Boolean(raw.markupGuard?.aiRepairWhenAutoReviewOff),
    },
    refusalRewrite: (() => {
      const rr = raw.refusalRewrite;
      if (!rr || typeof rr !== 'object') return { ...def.refusalRewrite, patterns: [...DEFAULT_REFUSAL_PATTERNS] };
      const rawPats = Array.isArray(rr.patterns)
        ? rr.patterns.map(String).map((x) => x.trim()).filter(Boolean)
        : [...DEFAULT_REFUSAL_PATTERNS];
      return {
        enabled: rr.enabled !== false,
        rewriteOnEmptyOrShort: Boolean(rr.rewriteOnEmptyOrShort),
        minReplyChars: Math.max(0, Math.min(500, Number(rr.minReplyChars) || def.refusalRewrite.minReplyChars)),
        syncPurgeRules: rr.syncPurgeRules !== false,
        patterns: rawPats,
        maxTokens: Math.max(512, Math.min(16384, Number(rr.maxTokens) || def.refusalRewrite.maxTokens)),
        customPrompt: typeof rr.customPrompt === 'string' ? rr.customPrompt : '',
      };
    })(),
    excludedChatIds: Array.isArray(raw.excludedChatIds)
      ? Array.from(new Set(raw.excludedChatIds.map(String).filter(Boolean)))
      : [],
    chatLedgers,
  };
}
