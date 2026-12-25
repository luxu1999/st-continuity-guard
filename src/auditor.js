/**
 * AI Fact Distiller & Continuity/Hallucination Auditor (`auditor.js`)
 *
 * Strictly operates on `branchState.visibleFloors` (active swipes ONLY — never rejected swipes!)
 * and calls `ctx.generateRaw(...)` so API credentials stay 100% isolated inside the host backend.
 */

import { FACT_CATEGORIES, estimateTokens } from './defaults.js';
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

/**
 * Cleans and structurally validates an AI-revised chapter against the original chapter so
 * revision can NEVER silently truncate a story or break `<scene_time>/<now_plot>/<summary>` tags.
 */
export function validateRevisedChapter(originalText, rawRevisedText) {
  const orig = String(originalText ?? '');
  let rev = String(rawRevisedText ?? '').trim();
  if (!rev) {
    return { ok: false, reason: '修订模型返回为空', text: '' };
  }

  // Strip stray reasoning blocks emitted before the revised chapter
  rev = rev.replace(/^\s*<(think|thinking)\b[^>]*>[\s\S]*?<\/\1>\s*/gi, '').trim();

  // Unwrap accidental outer markdown code fence ONLY if the original wasn't fenced at root
  if (!orig.trim().startsWith('```') && /^```[a-zA-Z0-9_-]*\s*\n[\s\S]*\n```$/.test(rev)) {
    rev = rev.replace(/^```[a-zA-Z0-9_-]*\s*\n/, '').replace(/\n```$/, '').trim();
  }

  const origNarrative = stripNonNarrativeMarkup(orig);
  const revNarrative = stripNonNarrativeMarkup(rev);
  if (origNarrative.length >= 80 && revNarrative.length < Math.floor(origNarrative.length * 0.35)) {
    return {
      ok: false,
      reason: `修订结果过短（原文约 ${origNarrative.length} 字，修订稿仅 ${revNarrative.length} 字），疑似被截断，已保留原文。`,
      text: '',
    };
  }

  // Structural tag preservation: if original carried `<scene_time>...</scene_time>` or `<now_plot>...</now_plot>`
  // and the reviser accidentally omitted the outer tag, restore it cleanly so display regexes keep working!
  const origSceneTime = orig.match(/<scene_time>[\s\S]*?<\/scene_time>/i)?.[0] || '';
  if (origSceneTime && !/<scene_time>/i.test(rev)) {
    rev = `${origSceneTime}\n${rev}`;
  }

  const origHadNowPlot = /<now_plot>/i.test(orig) && /<\/now_plot>/i.test(orig);
  if (origHadNowPlot && !/<now_plot>/i.test(rev)) {
    // Wrap narrative portion (between optional <scene_time> and optional <summary>) in <now_plot>
    const sceneMatch = rev.match(/^(<scene_time>[\s\S]*?<\/scene_time>\s*)/i);
    const prefix = sceneMatch ? sceneMatch[1] : '';
    let rest = sceneMatch ? rev.slice(prefix.length) : rev;
    const sumIdx = rest.search(/<summary\b/i);
    if (sumIdx >= 0) {
      const body = rest.slice(0, sumIdx).trim();
      const tail = rest.slice(sumIdx).trim();
      rev = `${prefix}<now_plot>\n${body}\n</now_plot>\n${tail}`;
    } else {
      rev = `${prefix}<now_plot>\n${rest.trim()}\n</now_plot>`;
    }
  }

  const origSummary = orig.match(/<summary\b[^>]*>[\s\S]*?<\/summary>/i)?.[0] || '';
  if (origSummary && !/<summary\b/i.test(rev)) {
    rev = `${rev}\n${origSummary}`;
  }

  return { ok: true, reason: '', text: rev };
}

/**
 * Surgically revises a newly generated chapter in-place to eliminate ONLY the detected
 * hallucinations & continuity contradictions while preserving the chapter's prose, tone,
 * pacing, and formatting tags (`<scene_time>`, `<now_plot>`, `<summary>`, etc.).
 */
export async function reviseReplyWithFindings({
  chat,
  ledger,
  ctx,
  auditReport,
  maxHistoryFloors = 16,
}) {
  if (typeof ctx?.generateRaw !== 'function') {
    throw new Error('当前宿主未提供 generateRaw 接口，无法执行自动修订。');
  }
  const branchState = buildActiveBranchState(chat, { excludeTailAssistant: false });
  const targetFloor = branchState.floorMap.get(auditReport.targetFloorIndex);
  if (!targetFloor) {
    throw new Error(`未找到待修订的第 #${auditReport.targetFloorIndex} 楼。`);
  }

  const priorFloors = branchState.visibleFloors.filter((f) => f.index < targetFloor.index);
  const priorTranscript = buildCompactTranscript(priorFloors, maxHistoryFloors, 580);
  const pinnedText = (ledger?.pinnedFacts || [])
    .filter((f) => f.enabled !== false)
    .map((f) => `- ${f.text}`)
    .join('\n');

  const issueLines = [];
  for (const h of auditReport.hallucinations || []) {
    issueLines.push(`- 【无中生有】原文「${h.quote || ''}」→ 问题：${h.reason || ''}`);
  }
  for (const c of auditReport.contradictions || []) {
    issueLines.push(`- 【前后矛盾】原文「${c.quote || ''}」→ 冲突：${c.conflictsWith || ''}`);
  }
  if (auditReport.suggestedFix) {
    issueLines.push(`- 【纠偏方向】${auditReport.suggestedFix}`);
  }

  const systemPrompt = `你是专业的小说定稿审校编辑。你的任务是对「待修订的本章初稿」做**定点精准修订**，彻底消除审校指出的“无中生有”与“前后矛盾”，然后直接交付最终成品章节。
严格遵守以下铁律：
1. **只改有问题的部分**：保留原稿优秀的文笔、叙事节奏、人物口吻、对话风格以及所有正常的剧情推进，不要大幅缩水或改写成提纲。
2. **完整保留所有结构标签**：如果原稿包含 \`<scene_time>...</scene_time>\`、\`<now_plot>...</now_plot>\`、\`<summary>...</summary>\`、\`<action>...</action>\` 或 \`——状态追踪——\`，必须在定稿中完整保留相同标签格式，并同步修正 \`<summary>\` 与状态追踪里受影响的条目。
3. **绝不再造新幻觉**：修改时严格依据「前文正史记录」与「已锁定事实」，不可为了圆场而再编造新的未出现设定。
4. **纯净直出**：直接输出修订后的完整章节正文，严禁输出任何“好的，我已修改如下”“修改说明”等元话语，也不要用 \`\`\` 代码块包裹整章。`;

  const prompt = `${pinnedText ? `【玩家锁定的既定事实（绝对不可违背）】\n${pinnedText}\n\n` : ''}【前文正史记录（截至第 #${priorFloors[priorFloors.length - 1]?.index ?? 0} 楼，仅当前选定版本）】
${priorTranscript}

【本章初稿查出的问题清单（必须全部修正）】
${issueLines.join('\n')}

【待修订的本章初稿（第 #${targetFloor.index} 楼）】
${targetFloor.text}

请直接输出修正后的完整章节定稿：`;

  const maxTokens = Math.min(
    8192,
    Math.max(2400, Math.ceil(estimateTokens(targetFloor.text) * 1.45) + 600),
  );
  const rawRevised = await ctx.generateRaw({
    systemPrompt,
    prompt,
    maxTokens,
  });

  const validated = validateRevisedChapter(targetFloor.text, rawRevised);
  if (!validated.ok) {
    throw new Error(validated.reason);
  }

  return {
    originalText: targetFloor.text,
    revisedText: validated.text,
    floorIndex: targetFloor.index,
    swipeId: targetFloor.swipeId,
    swipeCount: targetFloor.swipeCount,
    originalHash: targetFloor.hash,
  };
}

/**
 * Parses the single-pass `<cg_verdict> / <cg_summary> / <cg_issues> / <cg_revised_chapter>`
 * XML-tagged output (immune to JSON quote/newline escaping issues in long novel chapters!).
 * Also supports graceful JSON fallback if a model answered in JSON.
 */
export function parseOnePassAuditResponse(raw) {
  const s = String(raw ?? '').trim();
  if (!s) {
    return {
      verdict: 'clean',
      summary: '审校模型返回为空，默认保留原稿。',
      hallucinations: [],
      contradictions: [],
      revisedRaw: '',
    };
  }
  const cleaned = s.replace(/<(think|thinking)\b[^>]*>[\s\S]*?<\/\1>/gi, '').trim();

  const verdictMatch = cleaned.match(/<cg_verdict>\s*(clean|issues)\s*<\/cg_verdict>/i);
  const summaryMatch = cleaned.match(/<cg_summary>([\s\S]*?)<\/cg_summary>/i);
  const issuesMatch = cleaned.match(/<cg_issues>([\s\S]*?)<\/cg_issues>/i);
  // Match closed <cg_revised_chapter>...</cg_revised_chapter>, or unclosed tail if EOF hit after opening tag
  const revisedMatch =
    cleaned.match(/<cg_revised_chapter>([\s\S]*?)<\/cg_revised_chapter>/i) ||
    cleaned.match(/<cg_revised_chapter>([\s\S]+)$/i);

  if (verdictMatch || revisedMatch || summaryMatch) {
    const hallucinations = [];
    const contradictions = [];
    if (issuesMatch && issuesMatch[1].trim()) {
      const parsedIssues = parseJsonFromLlmOutput(issuesMatch[1]);
      const arr = Array.isArray(parsedIssues)
        ? parsedIssues
        : Array.isArray(parsedIssues?.issues)
          ? parsedIssues.issues
          : [];
      for (const item of arr) {
        if (!item || typeof item !== 'object') continue;
        const type = String(item.type || '').toLowerCase();
        const quote = String(item.quote || '').trim();
        const detail = String(item.detail || item.reason || item.conflictsWith || '').trim();
        if (!quote && !detail) continue;
        if (type.includes('contradict') || item.conflictsWith) {
          contradictions.push({ quote, conflictsWith: detail || '与前文正史冲突' });
        } else {
          hallucinations.push({ quote, reason: detail || '前文与设定未提及' });
        }
      }
      // Graceful bullet-line fallback if the model listed issues as plain text inside <cg_issues>
      if (hallucinations.length === 0 && contradictions.length === 0) {
        const lines = issuesMatch[1]
          .split(/\r?\n/)
          .map((l) => l.replace(/^[\s\-*•\d.、]+/, '').trim())
          .filter((l) => l.length >= 4 && !/^[\[\]{}]+$/.test(l));
        for (const line of lines.slice(0, 8)) {
          if (/矛盾|冲突|违背/.test(line)) {
            contradictions.push({ quote: '', conflictsWith: line });
          } else {
            hallucinations.push({ quote: '', reason: line });
          }
        }
      }
    }

    const revisedRaw = revisedMatch ? revisedMatch[1].trim() : '';
    const verdictRaw = verdictMatch ? verdictMatch[1].toLowerCase() : '';
    const hasIssues =
      verdictRaw === 'issues' ||
      hallucinations.length > 0 ||
      contradictions.length > 0 ||
      (verdictRaw !== 'clean' && revisedRaw.length > 0);

    return {
      verdict: hasIssues ? 'issues' : 'clean',
      summary: summaryMatch?.[1]?.trim()
        ? summaryMatch[1].trim()
        : hasIssues
          ? `共发现 ${hallucinations.length} 处疑似无中生有、${contradictions.length} 处前后矛盾并已生成定稿。`
          : '未发现明显无中生有或与前文矛盾之处，连续性良好。',
      hallucinations,
      contradictions,
      revisedRaw,
    };
  }

  // Fallback: JSON response
  const jsonParsed = parseJsonFromLlmOutput(cleaned);
  if (jsonParsed && typeof jsonParsed === 'object') {
    const hallucinations = Array.isArray(jsonParsed.hallucinations)
      ? jsonParsed.hallucinations.filter((x) => x && (x.quote || x.reason))
      : [];
    const contradictions = Array.isArray(jsonParsed.contradictions)
      ? jsonParsed.contradictions.filter((x) => x && (x.quote || x.conflictsWith))
      : [];
    const revisedRaw =
      typeof jsonParsed.revisedChapter === 'string'
        ? jsonParsed.revisedChapter.trim()
        : typeof jsonParsed.revisedText === 'string'
          ? jsonParsed.revisedText.trim()
          : '';
    const hasIssues =
      String(jsonParsed.verdict || '').toLowerCase() === 'issues' ||
      hallucinations.length > 0 ||
      contradictions.length > 0;
    return {
      verdict: hasIssues ? 'issues' : 'clean',
      summary:
        typeof jsonParsed.summary === 'string' && jsonParsed.summary.trim()
          ? jsonParsed.summary.trim()
          : hasIssues
            ? '检测到疑似幻觉或矛盾。'
            : '连续性良好。',
      hallucinations,
      contradictions,
      revisedRaw,
    };
  }

  return {
    verdict: 'clean',
    summary: '未解析到明确的幻觉/矛盾标记，已保持原稿不变。',
    hallucinations: [],
    contradictions: [],
    revisedRaw: '',
  };
}

/**
 * Single-Pass Fast & Cost-Saving Audit-and-Revise ("审修合一 · 省钱提速版"):
 * Performs continuity/hallucination audit AND (only if issues exist!) surgical chapter revision
 * inside ONE single `ctx.generateRaw(...)` call — keeping total model calls per turn to AT MOST 2!
 *
 * - Clean chapter: model outputs ~40 tokens (`<cg_verdict>clean</cg_verdict>` + `<cg_summary>`) and stops immediately!
 * - Issues found: model lists issues in `<cg_issues>` and immediately outputs the polished chapter in `<cg_revised_chapter>`.
 */
export async function auditAndReviseOnePass({ chat, ledger, ctx, maxHistoryFloors = 16 }) {
  if (typeof ctx?.generateRaw !== 'function') {
    throw new Error('当前宿主未提供 generateRaw 接口，无法执行审修合一复检。');
  }
  const branchState = buildActiveBranchState(chat, { excludeTailAssistant: false });
  const visible = branchState.visibleFloors;
  const lastAssistantIdx = [...visible].reverse().findIndex((f) => f.role === 'assistant');
  if (lastAssistantIdx < 0) {
    throw new Error('当前聊天中没有可供审校的 AI 回复楼层。');
  }
  const targetPos = visible.length - 1 - lastAssistantIdx;
  const targetFloor = visible[targetPos];
  const priorFloors = visible.slice(0, targetPos);

  if (priorFloors.length === 0) {
    const cleanReport = {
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
    return { auditReport: cleanReport, revision: null, revisionError: '' };
  }

  const priorTranscript = buildCompactTranscript(priorFloors, maxHistoryFloors, 600);
  const pinnedText = (ledger?.pinnedFacts || [])
    .filter((f) => f.enabled !== false)
    .map((f) => `- ${f.text}`)
    .join('\n');

  const systemPrompt = `你是专业的小说连续性总审校兼定稿编辑。你需要在**一次输出内**同时完成“反幻觉审查”与“必要时的原地定点修订”。

【审查标准（仅揪出真正的问题，绝不吹毛求疵）】
1. **无中生有（hallucination）**：把前文从未提及的新事件、假回忆、凭空出现的道具/信物/约定/伤势/人物关系伪装成“早已发生的事实”。（正常的当下动作推进、合理的氛围与细节描写不算无中生有。）
2. **前后矛盾（contradiction）**：时间/地点错乱、不在场人物突然现身插话、违背前文已确立的人物状态/约定/物品归属、无理由重置情绪或立场。

【输出格式铁律（严格遵守标签）】
- **情况 A：本章无明显无中生有或前后矛盾** —— 立刻输出以下两行后直接结束，不要复述正文，节省时间与额度：
<cg_verdict>clean</cg_verdict>
<cg_summary>一句话总结连续性良好</cg_summary>

- **情况 B：确实存在无中生有或前后矛盾** —— 按以下 4 个标签顺序一次性输出问题清单与修正后的完整定稿：
<cg_verdict>issues</cg_verdict>
<cg_summary>一句话总结修正了什么问题</cg_summary>
<cg_issues>
[{"type":"hallucination","quote":"疑似无中生有原文片段","detail":"为何无中生有"},{"type":"contradiction","quote":"矛盾原文片段","detail":"与第#X楼哪条事实冲突"}]
</cg_issues>
<cg_revised_chapter>
在此直接输出修正后的完整章节定稿
</cg_revised_chapter>

【定稿修订铁律（仅情况 B 适用）】
1. **只改有问题之处**：保留原稿优秀的文笔、节奏、人物口吻与全部正常推进，不可大幅缩水或改写成提纲。
2. **完整保留全部渲染标签**：若原稿包含 \`<scene_time>...</scene_time>\`、\`<now_plot>...</now_plot>\`、\`<summary>...</summary>\`、\`<action>...</action>\` 或 \`——状态追踪——\`，必须在 \`<cg_revised_chapter>\` 内原样保留相同标签格式，并同步修正 \`<summary>\` 与状态追踪。
3. **纯净直出**：\`<cg_revised_chapter>\` 内严禁出现“好的我已修改”等元话语，不要用 \`\`\` 包裹整章。`;

  const prompt = `${pinnedText ? `【玩家锁定的既定事实（绝对不可违背）】\n${pinnedText}\n\n` : ''}【前文正史记录（截至第 #${priorFloors[priorFloors.length - 1].index} 楼，仅当前选定版本）】
${priorTranscript}

【待审校的本章全文（第 #${targetFloor.index} 楼 · Swipe ${targetFloor.swipeId + 1}/${targetFloor.swipeCount}）】
${targetFloor.text}

请严格按 <cg_verdict> 格式输出审校结果（无问题仅输出 clean + summary 两行即可；有问题则附上 issues 与完整定稿）：`;

  const maxTokens = Math.min(
    8192,
    Math.max(2600, Math.ceil(estimateTokens(targetFloor.text) * 1.55) + 800),
  );
  const rawResp = await ctx.generateRaw({
    systemPrompt,
    prompt,
    maxTokens,
  });

  const parsed = parseOnePassAuditResponse(rawResp);
  const auditReport = {
    checkedAt: new Date().toISOString(),
    targetFloorIndex: targetFloor.index,
    targetSwipeId: targetFloor.swipeId,
    targetSwipeCount: targetFloor.swipeCount,
    verdict: parsed.verdict,
    summary: parsed.summary,
    hallucinations: parsed.hallucinations,
    contradictions: parsed.contradictions,
    suggestedFix:
      parsed.verdict === 'issues'
        ? parsed.summary
        : '',
  };

  if (ledger) {
    ledger.lastAuditReport = auditReport;
  }

  if (parsed.verdict !== 'issues') {
    return { auditReport, revision: null, revisionError: '' };
  }

  if (!parsed.revisedRaw) {
    return {
      auditReport,
      revision: null,
      revisionError: '模型标记存在问题但未输出 <cg_revised_chapter> 定稿，已保留原文（可在面板手动点「一键定点修订」）。',
    };
  }

  const validated = validateRevisedChapter(targetFloor.text, parsed.revisedRaw);
  if (!validated.ok) {
    return {
      auditReport,
      revision: null,
      revisionError: validated.reason,
    };
  }

  // If the model produced text identical to the original, treat cleanly without unnecessary write
  if (validated.text.trim() === targetFloor.text.trim()) {
    auditReport.verdict = 'clean';
    return { auditReport, revision: null, revisionError: '' };
  }

  return {
    auditReport,
    revision: {
      originalText: targetFloor.text,
      revisedText: validated.text,
      floorIndex: targetFloor.index,
      swipeId: targetFloor.swipeId,
      swipeCount: targetFloor.swipeCount,
      originalHash: targetFloor.hash,
    },
    revisionError: '',
  };
}

/**
 * End-to-end Automatic Self-Check & Auto-Revise Pipeline ("自动审校 + 有问题自动修正后呈现完美一章").
 *
 * Designed to be invoked automatically on `GENERATION_ENDED`:
 *   1. Checks whether the newly generated chapter qualifies (assistant reply, has prior history,
 *      long enough, not already reviewed, not aborted/impersonate).
 *   2. Runs `auditLatestReply` against the active branch.
 *   3. If `verdict === 'issues'` and `mode === 'surgical_revise'`, runs `reviseReplyWithFindings`
 *      and commits the polished chapter via `applyRevisedText(...)` (only if the floor was not
 *      modified/swiped by the user while revising!).
 *   4. Optionally double-checks up to `maxPasses` (hard-capped at 2).
 */
export async function runAutoReviewPipeline({
  settings,
  chatId,
  getChat,
  ledger,
  ctx,
  applyRevisedText,
  onStageChange,
  isCancelled,
}) {
  const cfg = settings?.autoReview;
  if (!cfg?.enabled) {
    return { status: 'disabled' };
  }
  if (typeof ctx?.generateRaw !== 'function') {
    return { status: 'no_generate_raw' };
  }

  const initialChat = getChat();
  const initialBranch = buildActiveBranchState(initialChat, { excludeTailAssistant: false });
  const visible = initialBranch.visibleFloors;
  if (visible.length < 2) {
    return { status: 'skipped_no_history' };
  }
  const tail = visible[visible.length - 1];
  if (!tail || tail.role !== 'assistant') {
    return { status: 'skipped_not_assistant' };
  }
  const plainLen = stripNonNarrativeMarkup(tail.text).length;
  if (plainLen < (cfg.minCharsToAudit || 60)) {
    return { status: 'skipped_too_short' };
  }

  const maxPasses = Math.max(1, Math.min(2, Number(cfg.maxPasses) || 1));
  const originalFirstDraft = tail.text;
  let totalRevisions = 0;
  let lastAudit = null;
  let lastRevisionMeta = null;

  for (let pass = 1; pass <= maxPasses; pass += 1) {
    if (isCancelled?.()) return { status: 'cancelled', lastAudit };

    const isOnePass = cfg.mode === 'one_pass_revise';
    onStageChange?.({
      stage: 'auditing',
      pass,
      maxPasses,
      floorIndex: tail.index,
      message: isOnePass
        ? pass === 1
          ? '正在自动审校本章（无问题秒放行，有问题同一次直接出定稿）…'
          : `正在进行第 ${pass} 轮审修合一复核…`
        : pass === 1
          ? '正在自动复检本章连续性与幻觉…'
          : `正在进行第 ${pass} 轮定稿复核…`,
    });

    const curChat = getChat();
    const curBranch = buildActiveBranchState(curChat, { excludeTailAssistant: false });
    const curTail = curBranch.floorMap.get(tail.index);
    if (!curTail || curTail.swipeId !== tail.swipeId) {
      return { status: 'aborted_floor_changed', lastAudit };
    }

    // Fast & Cost-Saving Single-Pass Mode (at most 2 total LLM calls per turn!)
    if (isOnePass) {
      const onePass = await auditAndReviseOnePass({ chat: curChat, ledger, ctx });
      lastAudit = onePass.auditReport;
      if (isCancelled?.()) return { status: 'cancelled', lastAudit };

      if (lastAudit.verdict === 'clean') {
        return {
          status: totalRevisions > 0 ? 'revised_clean' : 'clean',
          passes: pass,
          revisions: totalRevisions,
          mode: 'one_pass_revise',
          lastAudit,
          lastRevisionMeta,
        };
      }

      if (!onePass.revision) {
        return {
          status: 'issues_reported_revision_skipped',
          passes: pass,
          revisions: totalRevisions,
          mode: 'one_pass_revise',
          reason: onePass.revisionError,
          lastAudit,
          lastRevisionMeta,
        };
      }

      const rev = onePass.revision;
      // Final safety check before mutating chat: ensure user didn't edit or swipe away during call!
      const latestChat = getChat();
      const latestBranch = buildActiveBranchState(latestChat, { excludeTailAssistant: false });
      const latestTail = latestBranch.floorMap.get(tail.index);
      if (!latestTail || latestTail.swipeId !== rev.swipeId || latestTail.hash !== rev.originalHash) {
        return { status: 'aborted_floor_changed', lastAudit };
      }

      await applyRevisedText({
        chatId,
        floorIndex: rev.floorIndex,
        swipeId: rev.swipeId,
        revisedText: rev.revisedText,
      });

      totalRevisions += 1;
      lastRevisionMeta = {
        revisedAt: new Date().toISOString(),
        floorIndex: rev.floorIndex,
        swipeId: rev.swipeId,
        swipeCount: rev.swipeCount,
        originalText: originalFirstDraft,
        revisedText: rev.revisedText,
        hallucinations: lastAudit.hallucinations || [],
        contradictions: lastAudit.contradictions || [],
        summary: lastAudit.summary,
      };
      if (ledger) {
        ledger.lastAutoRevision = lastRevisionMeta;
      }

      if (pass >= maxPasses) {
        return {
          status: 'revised',
          passes: pass,
          revisions: totalRevisions,
          mode: 'one_pass_revise',
          lastAudit,
          lastRevisionMeta,
        };
      }
      continue;
    }

    lastAudit = await auditLatestReply({ chat: curChat, ledger, ctx });
    if (isCancelled?.()) return { status: 'cancelled', lastAudit };

    if (lastAudit.verdict === 'clean') {
      return {
        status: totalRevisions > 0 ? 'revised_clean' : 'clean',
        passes: pass,
        revisions: totalRevisions,
        lastAudit,
        lastRevisionMeta,
      };
    }

    if (cfg.mode === 'audit_only') {
      return {
        status: 'issues_reported',
        passes: pass,
        revisions: 0,
        lastAudit,
      };
    }

    if (cfg.mode === 'regenerate_with_fix') {
      return {
        status: 'request_regenerate_with_fix',
        passes: pass,
        revisions: 0,
        lastAudit,
        suggestedFix: lastAudit.suggestedFix || lastAudit.summary,
      };
    }

    // Two-step strict mode: 'surgical_revise' (audit call + revise call => up to 3 total calls)
    const issueCount =
      (lastAudit.hallucinations?.length || 0) + (lastAudit.contradictions?.length || 0);
    onStageChange?.({
      stage: 'revising',
      pass,
      maxPasses,
      floorIndex: tail.index,
      issueCount,
      message: `发现 ${issueCount || 1} 处疑似无中生有/矛盾，正在自动修订本章…`,
    });

    const rev = await reviseReplyWithFindings({
      chat: curChat,
      ledger,
      ctx,
      auditReport: lastAudit,
    });
    if (isCancelled?.()) return { status: 'cancelled', lastAudit };

    // Final safety check before mutating chat: ensure user didn't edit or swipe away during revision!
    const latestChat = getChat();
    const latestBranch = buildActiveBranchState(latestChat, { excludeTailAssistant: false });
    const latestTail = latestBranch.floorMap.get(tail.index);
    if (!latestTail || latestTail.swipeId !== rev.swipeId || latestTail.hash !== rev.originalHash) {
      return { status: 'aborted_floor_changed', lastAudit };
    }

    await applyRevisedText({
      chatId,
      floorIndex: rev.floorIndex,
      swipeId: rev.swipeId,
      revisedText: rev.revisedText,
    });

    totalRevisions += 1;
    lastRevisionMeta = {
      revisedAt: new Date().toISOString(),
      floorIndex: rev.floorIndex,
      swipeId: rev.swipeId,
      swipeCount: rev.swipeCount,
      originalText: originalFirstDraft,
      revisedText: rev.revisedText,
      hallucinations: lastAudit.hallucinations || [],
      contradictions: lastAudit.contradictions || [],
      summary: lastAudit.summary,
    };
    if (ledger) {
      ledger.lastAutoRevision = lastRevisionMeta;
    }

    // If maxPasses == 1, finish right after committing the clean surgical revision
    if (pass >= maxPasses) {
      return {
        status: 'revised',
        passes: pass,
        revisions: totalRevisions,
        lastAudit,
        lastRevisionMeta,
      };
    }
  }

  return {
    status: totalRevisions > 0 ? 'revised' : 'clean',
    passes: maxPasses,
    revisions: totalRevisions,
    lastAudit,
    lastRevisionMeta,
  };
}

