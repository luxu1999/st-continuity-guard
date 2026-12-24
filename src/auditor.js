/**
 * AI Fact Distiller & Continuity/Hallucination Auditor (`auditor.js`)
 *
 * Strictly operates on `branchState.visibleFloors` (active swipes ONLY — never rejected swipes!)
 * and calls `ctx.generateRaw(...)` so API credentials stay 100% isolated inside the host backend.
 */

import { FACT_CATEGORIES } from './defaults.js';
import { buildActiveBranchState, saveDistilledFactsToLedger } from './activeBranch.js';
import { stripNonNarrativeMarkup, extractSummaryBlock, extractSceneTime } from './localExtractor.js';

const VALID_CATS = new Set(FACT_CATEGORIES.map((c) => c.id));

function parseJsonFromLlmOutput(raw) {
  const s = String(raw ?? '').trim();
  if (!s) return null;
  // Strip <think>/<thinking> blocks if the model emitted reasoning tags inline
  const cleaned = s.replace(/<(think|thinking)\b[^>]*>[\s\S]*?<\/\1>/gi, '').trim();
  const fenced = cleaned.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : cleaned;
  const start = candidate.indexOf('{');
  const end = candidate.lastIndexOf('}');
  if (start >= 0 && end > start) {
    try {
      return JSON.parse(candidate.slice(start, end + 1));
    } catch {
      // fall through
    }
  }
  const arrStart = candidate.indexOf('[');
  const arrEnd = candidate.lastIndexOf(']');
  if (arrStart >= 0 && arrEnd > arrStart) {
    try {
      return JSON.parse(candidate.slice(arrStart, arrEnd + 1));
    } catch {
      // fall through
    }
  }
  return null;
}

function buildCompactTranscript(visibleFloors, maxFloors = 24, maxCharsPerFloor = 700) {
  const slice = visibleFloors.slice(-maxFloors);
  return slice
    .map((f) => {
      const swipeNote = f.swipeCount > 1 ? ` · 当前选定Swipe ${f.swipeId + 1}/${f.swipeCount}` : '';
      const roleLabel = f.role === 'user' ? `玩家(${f.name})` : `角色/叙事(${f.name})`;
      const time = extractSceneTime(f.text);
      const summary = extractSummaryBlock(f.text);
      const narrative = stripNonNarrativeMarkup(f.text);
      let body = narrative;
      if (body.length > maxCharsPerFloor) {
        const head = body.slice(0, Math.floor(maxCharsPerFloor * 0.55));
        const tail = body.slice(-Math.floor(maxCharsPerFloor * 0.4));
        body = `${head}\n……(中间略)……\n${tail}`;
      }
      const extras = [];
      if (time) extras.push(`[时间:${time}]`);
      if (summary) extras.push(`[该楼摘要:${summary.slice(0, 260)}]`);
      return `=== 第 #${f.index} 楼 | ${roleLabel}${swipeNote} ${extras.join(' ')} ===\n${body}`;
    })
    .join('\n\n');
}

/**
 * Calls the host's `generateRaw` to distill canonical facts from the CURRENTLY ACTIVE swipes,
 * stamping each fact with its exact `(sourceFloor, sourceSwipeId, sourceHash)` provenance so
 * switching swipes later automatically isolates stale facts!
 */
export async function distillActiveBranchFacts({ chat, ledger, ctx, maxFloors = 24 }) {
  if (typeof ctx?.generateRaw !== 'function') {
    throw new Error('当前宿主未提供 generateRaw 接口，无法调用 AI 整理事实账本。');
  }
  const branchState = buildActiveBranchState(chat, { excludeTailAssistant: false });
  if (branchState.visibleFloors.length === 0) {
    throw new Error('当前聊天没有可供整理的可见楼层。');
  }

  const transcript = buildCompactTranscript(branchState.visibleFloors, maxFloors, 680);
  const existingPinned = (ledger?.pinnedFacts || [])
    .filter((f) => f.enabled !== false)
    .map((f) => `- ${f.text}`)
    .join('\n');

  const systemPrompt = `你是严谨的剧情档案员，只负责从给定的“当前选定分支对话记录”中提取**已经明确发生的客观事实**，用于防止后续回复遗忘前文或无中生有。
要求：
1. 绝对不要编造任何对话里没写出来的设定或推论。
2. 每条事实必须极度精炼（15~65 字），并且必须准确标注它来自哪一楼（整数 \`sourceFloor\`，对应标题里的 \`#数字\`）。
3. 分类 \`category\` 仅允许取以下 5 个值之一：\`state\`（时空与在场状态）、\`promise\`（约定/交易/规则）、\`character\`（人物关系与伤势状态）、\`item\`（关键物品与线索）、\`world\`（已确立的剧情事实）。
4. 最多输出 18 条最核心、最容易被遗忘的硬事实，严格按 JSON 返回，不要输出多余寒暄。`;

  const prompt = `${existingPinned ? `【玩家已手动锁定的事实（避免重复）】\n${existingPinned}\n\n` : ''}【当前选定分支对话记录（仅包含每楼当前选中版本）】\n${transcript}\n\n请严格返回如下 JSON 格式：
{
  "facts": [
    { "category": "state", "sourceFloor": 2, "text": "当前时间为第1天14:20，地点在蒙德城外，在场人物为魔王与琴。" }
  ]
}`;

  const rawResp = await ctx.generateRaw({
    systemPrompt,
    prompt,
    maxTokens: 1400,
  });

  const parsed = parseJsonFromLlmOutput(rawResp);
  const rawList = Array.isArray(parsed)
    ? parsed
    : Array.isArray(parsed?.facts)
      ? parsed.facts
      : [];

  const normalized = [];
  for (const item of rawList) {
    if (!item || typeof item.text !== 'string' || !item.text.trim()) continue;
    const cat = VALID_CATS.has(item.category) ? item.category : 'world';
    const sf =
      typeof item.sourceFloor === 'number' && Number.isInteger(item.sourceFloor)
        ? item.sourceFloor
        : typeof item.sourceFloor === 'string' && /^\d+$/.test(item.sourceFloor.trim())
          ? Number(item.sourceFloor.trim())
          : null;
    normalized.push({
      category: cat,
      sourceFloor: sf,
      text: item.text.trim(),
    });
  }

  if (normalized.length === 0) {
    throw new Error('AI 未返回可解析的事实 JSON，请重试或检查模型连接。');
  }

  const stamped = saveDistilledFactsToLedger(ledger, branchState, normalized);
  return {
    facts: stamped,
    branchState,
  };
}

/**
 * Audits the latest AI reply against preceding active-branch history + pinned/AI facts
 * to catch confabulations (无中生有) and continuity contradictions (前后矛盾).
 */
export async function auditLatestReply({ chat, ledger, ctx, maxHistoryFloors = 16 }) {
  if (typeof ctx?.generateRaw !== 'function') {
    throw new Error('当前宿主未提供 generateRaw 接口，无法执行 AI 连续性核查。');
  }
  const branchState = buildActiveBranchState(chat, { excludeTailAssistant: false });
  const visible = branchState.visibleFloors;
  const lastAssistantIdx = [...visible].reverse().findIndex((f) => f.role === 'assistant');
  if (lastAssistantIdx < 0) {
    throw new Error('当前聊天中没有可供核查的 AI 回复楼层。');
  }
  const targetPos = visible.length - 1 - lastAssistantIdx;
  const targetFloor = visible[targetPos];
  const priorFloors = visible.slice(0, targetPos);

  if (priorFloors.length === 0) {
    return {
      checkedAt: new Date().toISOString(),
      targetFloorIndex: targetFloor.index,
      targetSwipeId: targetFloor.swipeId,
      targetSwipeCount: targetFloor.swipeCount,
      verdict: 'clean',
      summary: '该楼层为开场白（尚无更早楼层可供比对）。',
      hallucinations: [],
      contradictions: [],
      suggestedFix: '',
    };
  }

  const priorTranscript = buildCompactTranscript(priorFloors, maxHistoryFloors, 620);
  const targetClean = stripNonNarrativeMarkup(targetFloor.text);
  const pinnedText = (ledger?.pinnedFacts || [])
    .filter((f) => f.enabled !== false)
    .map((f) => `- ${f.text}`)
    .join('\n');

  const systemPrompt = `你是严苛的文本连续性与反幻觉审校员。请将「待核查的最新回复」逐句对照「前文正史记录」与「已锁定事实」，专门揪出两类问题：
1. **无中生有（hallucinations）**：最新回复里把前文从未提及的新事件、假回忆、凭空出现的道具/约定/伤势/人物关系伪装成“早已发生的事实”。（正常的当下动作推进、自然环境细节不算无中生有。）
2. **前后矛盾（contradictions）**：时间/地点错乱、不在场人物突然插话、违背前文已确立的人物状态/约定/物品归属、无理由重置情绪或立场。
严格返回 JSON，不要输出多余解释。`;

  const prompt = `${pinnedText ? `【已锁定事实】\n${pinnedText}\n\n` : ''}【前文正史记录（截至第 #${priorFloors[priorFloors.length - 1].index} 楼，仅当前选定版本）】
${priorTranscript}

【待核查的最新回复（第 #${targetFloor.index} 楼 · Swipe ${targetFloor.swipeId + 1}/${targetFloor.swipeCount}）】
${targetClean.slice(0, 3200)}

请严格返回如下 JSON：
{
  "verdict": "clean 或 issues",
  "summary": "一句话总结本次审查结论",
  "hallucinations": [
    { "quote": "疑似无中生有的原文片段", "reason": "为何属于无中生有" }
  ],
  "contradictions": [
    { "quote": "矛盾的原文片段", "conflictsWith": "与前文第#X楼哪条事实冲突" }
  ],
  "suggestedFix": "若存在问题，给出一句可直接发给AI或用于重生成的精简纠偏提示；若无问题则留空字符串"
}`;

  const rawResp = await ctx.generateRaw({
    systemPrompt,
    prompt,
    maxTokens: 1200,
  });

  const parsed = parseJsonFromLlmOutput(rawResp);
  const hallucinations = Array.isArray(parsed?.hallucinations)
    ? parsed.hallucinations.filter((x) => x && (x.quote || x.reason))
    : [];
  const contradictions = Array.isArray(parsed?.contradictions)
    ? parsed.contradictions.filter((x) => x && (x.quote || x.conflictsWith))
    : [];
  const hasIssues =
    hallucinations.length > 0 ||
    contradictions.length > 0 ||
    String(parsed?.verdict || '').toLowerCase() === 'issues';

  const report = {
    checkedAt: new Date().toISOString(),
    targetFloorIndex: targetFloor.index,
    targetSwipeId: targetFloor.swipeId,
    targetSwipeCount: targetFloor.swipeCount,
    verdict: hasIssues ? 'issues' : 'clean',
    summary:
      typeof parsed?.summary === 'string' && parsed.summary.trim()
        ? parsed.summary.trim()
        : hasIssues
          ? `共发现 ${hallucinations.length} 处疑似无中生有、${contradictions.length} 处前后矛盾。`
          : '未发现明显无中生有或与前文矛盾之处，连续性良好。',
    hallucinations,
    contradictions,
    suggestedFix: typeof parsed?.suggestedFix === 'string' ? parsed.suggestedFix.trim() : '',
  };

  if (ledger) {
    ledger.lastAuditReport = report;
  }
  return report;
}
