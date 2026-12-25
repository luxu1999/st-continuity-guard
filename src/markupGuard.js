/**
 * Universal Frontend Markup & Preset Tag Integrity Guard (`markupGuard.js`)
 *
 * Two-layer zero-extra-call protection against sloppy/broken chapter rendering caused by
 * incomplete preset tags (`<now_plot>`, `<scene_time>`, `<summary>`, `<action>`, custom XML blocks)
 * or truncated/unclosed inline HTML/CSS/fenced code blocks:
 *
 *   Layer 1 (Local deterministic repair — 0ms, 0 LLM calls):
 *     - Fixes fullwidth typo brackets, missing closing tags, missing `<scene_time>` `T` separator,
 *       missing `<now_plot>` wrapper around narrative when prior floors establish that skeleton,
 *       unclosed markdown code fences, and trailing unclosed HTML container tags (`</div>`, `</table>`, etc.).
 *   Layer 2 (Piggyback into existing `one_pass_revise` LLM call — 0 EXTRA LLM calls):
 *     - Reports unresolved complex defects (completely omitted required blocks, mid-tag truncated HTML,
 *       badly corrupted nesting, unclosed `<style>`) + compact skeleton example learned automatically
 *       from prior valid floors in THIS chat (100% preset-agnostic!).
 */

const INLINE_IGNORED_TAGS = new Set([
  'b', 'i', 'u', 's', 'em', 'strong', 'small', 'mark', 'sub', 'sup', 'span', 'a',
  'br', 'hr', 'p', 'q', 'code', 'kbd', 'cite', 'abbr', 'wbr', 'img', 'input',
  'think', 'thinking', 'reasoning', 'thought',
]);

const VOID_HTML_TAGS = new Set([
  'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link',
  'meta', 'param', 'source', 'track', 'wbr',
]);

const TRACKED_HTML_CONTAINERS = new Set([
  'div', 'section', 'article', 'main', 'header', 'footer', 'aside', 'nav',
  'table', 'thead', 'tbody', 'tfoot', 'tr', 'td', 'th',
  'ul', 'ol', 'li', 'dl', 'dt', 'dd',
  'details', 'summary', 'figure', 'figcaption', 'blockquote', 'pre', 'form', 'fieldset',
]);

const KNOWN_PRESET_TAGS = ['scene_time', 'now_plot', 'summary', 'action'];

/**
 * Extracts top-level semantic XML/preset wrapper tags present as paired tags in a floor.
 */
function detectPairedStructuralTags(text) {
  const s = String(text ?? '');
  const found = new Set();
  // Ignore fenced code blocks and <style>/<script> contents when scanning top-level preset tags
  const outsideFences = s
    .replace(/```[\s\S]*?```/g, '')
    .replace(/<(style|script|think|thinking)\b[^>]*>[\s\S]*?<\/\1>/gi, '');

  const re = /<([a-z][a-z0-9_-]{1,30})(?:\s[^<>]*)?>[\s\S]*?<\/\1\s*>/gi;
  let m;
  while ((m = re.exec(outsideFences)) !== null) {
    const tag = m[1].toLowerCase();
    if (INLINE_IGNORED_TAGS.has(tag)) continue;
    // Skip standard HTML structural tags unless they are preset-level semantic blocks like `summary`/`details`
    if (
      TRACKED_HTML_CONTAINERS.has(tag) &&
      tag !== 'summary' &&
      tag !== 'details'
    ) {
      continue;
    }
    found.add(tag);
  }
  return found;
}

function hasHtmlCodeFence(text) {
  return /```(?:html|htm|xml|svg)\b[\s\S]*?```/i.test(String(text ?? ''));
}

function hasSubstantialInlineHtml(text) {
  const s = String(text ?? '').replace(/```[\s\S]*?```/g, '');
  return /<style\b[^>]*>[\s\S]*?<\/style>/i.test(s) ||
    /(?:<(?:div|table|section)\b[^>]*>[\s\S]*?<\/(?:div|table|section)>)/i.test(s);
}

/**
 * Automatically learns what structural tags / frontend code blocks THIS chat's preset uses
 * by scanning recent prior assistant floors (zero preset hardcoding!).
 *
 * @param {Array<{index: number, role: string, text: string}>} priorFloors
 */
export function inferExpectedMarkupProfile(priorFloors) {
  const assistantFloors = (Array.isArray(priorFloors) ? priorFloors : []).filter(
    (f) => f && f.role === 'assistant' && typeof f.text === 'string' && f.text.trim().length > 0,
  );
  // Prefer non-greeting floors (`index > 0`) since `#0` greetings often omit runtime preset tags
  const nonGreeting = assistantFloors.filter((f) => f.index > 0);
  const samplePool = (nonGreeting.length > 0 ? nonGreeting : assistantFloors).slice(-6);

  if (samplePool.length === 0) {
    return {
      sampleCount: 0,
      expectedTags: [],
      expectsHtmlFence: false,
      expectsInlineHtml: false,
      skeletonHints: [],
    };
  }

  const tagCounts = new Map();
  let htmlFenceCount = 0;
  let inlineHtmlCount = 0;
  let sceneTimeSample = '';

  for (const f of samplePool) {
    const tags = detectPairedStructuralTags(f.text);
    for (const t of tags) {
      tagCounts.set(t, (tagCounts.get(t) || 0) + 1);
    }
    if (hasHtmlCodeFence(f.text)) htmlFenceCount += 1;
    if (hasSubstantialInlineHtml(f.text)) inlineHtmlCount += 1;
    if (!sceneTimeSample) {
      const stm = f.text.match(/<scene_time>([\s\S]*?)<\/scene_time>/i);
      if (stm && stm[1].trim()) {
        sceneTimeSample = stm[1].trim().slice(0, 80);
      }
    }
  }

  const threshold = Math.max(1, Math.ceil(samplePool.length * 0.5));
  const expectedTags = Array.from(tagCounts.entries())
    .filter(([, count]) => count >= threshold)
    .map(([tag]) => tag);

  // Order nicely: scene_time -> now_plot -> summary -> action -> others
  expectedTags.sort((a, b) => {
    const ia = KNOWN_PRESET_TAGS.indexOf(a);
    const ib = KNOWN_PRESET_TAGS.indexOf(b);
    if (ia >= 0 && ib >= 0) return ia - ib;
    if (ia >= 0) return -1;
    if (ib >= 0) return 1;
    return a.localeCompare(b);
  });

  const expectsHtmlFence = htmlFenceCount >= threshold;
  const expectsInlineHtml = !expectsHtmlFence && inlineHtmlCount >= threshold;

  const skeletonHints = [];
  if (expectedTags.length > 0) {
    skeletonHints.push(
      `本聊天前文每章使用的外层排版标签：${expectedTags.map((t) => `<${t}>...</${t}>`).join('、')}`,
    );
  }
  if (sceneTimeSample && expectedTags.includes('scene_time')) {
    skeletonHints.push(`时间头参考格式：<scene_time>${sceneTimeSample}</scene_time>`);
  }
  if (expectsHtmlFence) {
    skeletonHints.push('本聊天前文包含完整的 ```html ... ``` 前端渲染代码块（必须成对闭合且 HTML 标签完整）。');
  } else if (expectsInlineHtml) {
    skeletonHints.push('本聊天前文包含内嵌 HTML/CSS 前端卡片（所有 <style>/<div>/<table> 标签必须成对闭合）。');
  }

  return {
    sampleCount: samplePool.length,
    expectedTags,
    expectsHtmlFence,
    expectsInlineHtml,
    skeletonHints,
  };
}

/**
 * Inspects an HTML snippet for unclosed `<style>`/`<script>`, mid-tag truncation,
 * or unbalanced container tags. Returns local closing suffix if trivially safe (1~2 trailing tags),
 * or marks complex corruption as unresolved for LLM repair.
 */
function analyzeHtmlFragment(htmlSnippet) {
  const raw = String(htmlSnippet ?? '');
  const trimmed = raw.trim();
  if (!trimmed) return { ok: true, missingClosing: [], midTagTruncated: false, unclosedStyle: false };

  // Check unclosed <style> or <script> first
  const styleOpens = (trimmed.match(/<style\b[^>]*>/gi) || []).length;
  const styleCloses = (trimmed.match(/<\/style\s*>/gi) || []).length;
  const scriptOpens = (trimmed.match(/<script\b[^>]*>/gi) || []).length;
  const scriptCloses = (trimmed.match(/<\/script\s*>/gi) || []).length;
  if (styleOpens > styleCloses) {
    return {
      ok: false,
      missingClosing: ['style'],
      midTagTruncated: false,
      unclosedStyle: true,
      unclosedScript: false,
    };
  }
  if (scriptOpens > scriptCloses) {
    return {
      ok: false,
      missingClosing: ['script'],
      midTagTruncated: false,
      unclosedStyle: false,
      unclosedScript: true,
    };
  }

  // Strip comments and matched <style>/<script> bodies so CSS `>` or JS `<` never cause false positives
  const cleaned = trimmed
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style\s*>/gi, '')
    .replace(/<script\b[^>]*>[\s\S]*?<\/script\s*>/gi, '');

  // Detect mid-tag truncation at the end of snippet (e.g. `<div class="card` with no closing `>`)
  const lastLt = cleaned.lastIndexOf('<');
  const lastGt = cleaned.lastIndexOf('>');
  const midTagTruncated = lastLt > lastGt && /^<\/?[a-zA-Z!]/.test(cleaned.slice(lastLt));

  const stack = [];
  const tagRe = /<(\/)?([a-z][a-z0-9-]*)\b([^<>]*)>/gi;
  let m;
  while ((m = tagRe.exec(cleaned)) !== null) {
    const isClose = Boolean(m[1]);
    const tag = m[2].toLowerCase();
    const attrs = m[3] || '';
    if (!TRACKED_HTML_CONTAINERS.has(tag)) continue;
    if (VOID_HTML_TAGS.has(tag)) continue;
    if (!isClose && /\/\s*$/.test(attrs)) continue; // self-closing

    if (!isClose) {
      stack.push(tag);
    } else {
      const idx = stack.lastIndexOf(tag);
      if (idx >= 0) {
        stack.splice(idx, 1);
      }
    }
  }

  return {
    ok: !midTagTruncated && stack.length === 0,
    missingClosing: stack.reverse(), // LIFO order needed to close cleanly
    midTagTruncated,
    unclosedStyle: false,
    unclosedScript: false,
  };
}

/**
 * Helper to find earliest index of any sibling tag from `candidates` AFTER `fromIdx`.
 */
function findEarliestTagIndex(text, candidateTags, fromIdx) {
  let best = -1;
  for (const tag of candidateTags) {
    const re = new RegExp(`<${tag}(?:\\s|>|\\/)`, 'i');
    const slice = text.slice(fromIdx);
    const m = re.exec(slice);
    if (m) {
      const absIdx = fromIdx + m.index;
      if (best < 0 || absIdx < best) best = absIdx;
    }
  }
  return best;
}

/**
 * Layer 1 + Diagnostic Engine:
 * Runs locally in <5ms with ZERO LLM calls. Repairs deterministic tag/code typos cleanly
 * and returns any complex unresolved issues to piggyback onto the existing AI review pass.
 */
export function inspectAndRepairMarkup(rawText, profile = null, opts = {}) {
  const originalText = String(rawText ?? '');
  const applyLocalFixes = opts.localAutoRepair !== false;
  const prof = profile || {
    sampleCount: 0,
    expectedTags: [],
    expectsHtmlFence: false,
    expectsInlineHtml: false,
    skeletonHints: [],
  };

  let text = originalText;
  const localFixes = [];
  const unresolvedIssues = [];

  if (!text.trim()) {
    return {
      originalText,
      repairedText: originalText,
      locallyFixed: false,
      localFixes,
      unresolvedIssues,
      profile: prof,
    };
  }

  const knownTags = Array.from(new Set([...KNOWN_PRESET_TAGS, ...(prof.expectedTags || [])]));

  // 1. Clean broken wrapper leftovers & fullwidth angle-bracket typos on structural tags
  if (applyLocalFixes) {
    // Stray Python/preset wrapper head without matching tail (e.g. `import sys\ncontent = """<|begin|>`)
    const strayWrapperHead = /^(?:import[ \t]+sys[ \t]*\r?\n[ \t]*content[ \t]*=[ \t]*"""<[|｜]begin[|｜]>)/i;
    if (strayWrapperHead.test(text) && !/<[|｜]over[|｜]>"{3,4}/.test(text)) {
      text = text.replace(strayWrapperHead, '').trimStart();
      localFixes.push('清理了未闭合的预设开头包装残留（import sys / <|begin|>）');
    }
    // Stray closing </think> or </thinking> without opening tag
    if (/<\/think(?:ing)?\s*>/i.test(text) && !/<think(?:ing)?\b[^>]*>/i.test(text)) {
      text = text.replace(/<\/think(?:ing)?\s*>/gi, '').trimStart();
      localFixes.push('清理了孤立的 </think> 残留标签');
    }

    // Normalize fullwidth brackets around structural tags: ＜now_plot＞ -> <now_plot>
    for (const tag of knownTags) {
      const fwRe = new RegExp(`[＜<]\\s*(/?)\\s*${tag}\\s*[＞>]`, 'gi');
      const before = text;
      text = text.replace(fwRe, (match, slash) => {
        const canonical = `<${slash}${tag}>`;
        return match === canonical ? match : canonical;
      });
      if (text !== before) {
        localFixes.push(`规范化了 <${tag}> 标签的全角尖括号或多余空格`);
      }
    }

    // Fix common missing-underscore typos when profile uses underscored tag (`<nowplot>` -> `<now_plot>`, `<scenetime>` -> `<scene_time>`)
    for (const tag of knownTags) {
      if (!tag.includes('_')) continue;
      const collapsed = tag.replace(/_/g, '');
      const typoRe = new RegExp(`<(\\/?)${collapsed}\\s*>`, 'gi');
      if (typoRe.test(text)) {
        text = text.replace(typoRe, `<$1${tag}>`);
        localFixes.push(`修正了拼写笔误 <${collapsed}> → <${tag}>`);
      }
    }
  }

  // 2. `<scene_time>` normalization & validation
  const hasSceneTimeOpen = /<scene_time>/i.test(text);
  const hasSceneTimeClose = /<\/scene_time>/i.test(text);
  if (hasSceneTimeOpen && !hasSceneTimeClose) {
    if (applyLocalFixes) {
      text = text.replace(/(<scene_time>[^\r\n<]+)/i, '$1</scene_time>');
      localFixes.push('补全了缺失的 </scene_time> 闭合标签');
    } else {
      unresolvedIssues.push({
        code: 'unclosed_tag',
        severity: 'high',
        summary: '<scene_time> 标签未闭合',
        detail: '缺少 </scene_time>，会导致时间头美化正则失效。',
      });
    }
  }

  const sceneTimeMatch = text.match(/<scene_time>([\s\S]*?)<\/scene_time>/i);
  if (sceneTimeMatch) {
    const inner = sceneTimeMatch[1].trim();
    // Fix space or `/` separator between date and time (e.g., `2026-09-17 14:00|...` -> `2026-09-17T14:00|...`)
    const spaceDateRe = /^(\d{3,4})[-/](\d{2})[-/](\d{2})[ \t]+(\d{2}:\d{2}(?::\d{2})?)/;
    let normalizedInner = inner;
    if (applyLocalFixes && spaceDateRe.test(normalizedInner)) {
      normalizedInner = normalizedInner.replace(spaceDateRe, '$1-$2-$3T$4');
      text = text.replace(sceneTimeMatch[0], `<scene_time>${normalizedInner}</scene_time>`);
      localFixes.push('修正了 <scene_time> 日期与时间格式（补齐标准 T 分隔符）');
    }
    // Validate 4-field pipe format if typical preset format is used
    const validPipeFormat = /^\d{3,4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?\s*[|｜]\s*[^|｜<>]+\s*[|｜]\s*[^|｜<>]+\s*[|｜]\s*[^<>]+$/;
    if (!validPipeFormat.test(normalizedInner) && (prof.expectedTags.includes('scene_time') || /[|｜]/.test(normalizedInner))) {
      unresolvedIssues.push({
        code: 'malformed_scene_time',
        severity: 'medium',
        summary: '<scene_time> 字段格式不完整',
        detail: `当前内容为「${normalizedInner.slice(0, 60)}」，需符合「YYYY-MM-DDTHH:MM|星期|昼夜|天气」格式以便时间头卡片正常渲染。`,
      });
    }
  }

  // 3. Check paired structural preset tags (`<now_plot>`, `<summary>`, `<action>`, and learned custom tags)
  for (const tag of knownTags) {
    if (tag === 'scene_time') continue;
    const openRe = new RegExp(`<${tag}(?:\\s[^<>]*)?>`, 'i');
    const closeRe = new RegExp(`<\\/${tag}\\s*>`, 'i');
    const openMatch = openRe.exec(text);
    const hasOpen = Boolean(openMatch);
    const hasClose = closeRe.test(text);

    if (hasOpen && !hasClose) {
      if (applyLocalFixes) {
        const afterOpenIdx = openMatch.index + openMatch[0].length;
        const siblingCandidates = knownTags.filter((t) => t !== tag && t !== 'scene_time');
        const nextSiblingIdx = findEarliestTagIndex(text, siblingCandidates, afterOpenIdx);
        if (nextSiblingIdx >= 0) {
          const head = text.slice(0, nextSiblingIdx).replace(/\s+$/, '');
          const tail = text.slice(nextSiblingIdx);
          text = `${head}\n</${tag}>\n${tail}`;
        } else {
          text = `${text.trimEnd()}\n</${tag}>`;
        }
        localFixes.push(`补全了缺失的 </${tag}> 闭合标签`);
      } else {
        unresolvedIssues.push({
          code: 'unclosed_tag',
          severity: 'high',
          summary: `<${tag}> 标签未闭合`,
          detail: `检测到 <${tag}> 但缺少闭合标签 </${tag}>，会导致对应预设排版正则失效。`,
        });
      }
    } else if (!hasOpen && hasClose) {
      if (applyLocalFixes && tag === 'now_plot') {
        // Insert `<now_plot>` right after `</scene_time>` (or `</think>` / start)
        const afterHeader = text.match(/^(?:[\s\S]*?<\/(?:scene_time|think|thinking)>\s*)/i);
        if (afterHeader) {
          const prefix = afterHeader[0];
          text = `${prefix}<now_plot>\n${text.slice(prefix.length)}`;
        } else {
          text = `<now_plot>\n${text}`;
        }
        localFixes.push('补全了缺失的 <now_plot> 起始标签');
      } else {
        unresolvedIssues.push({
          code: 'orphan_closing_tag',
          severity: 'high',
          summary: `存在孤立的 </${tag}> 闭合标签`,
          detail: `缺少对应的起始标签 <${tag}>，导致预设排版错乱。`,
        });
      }
    }
  }

  // 4. Special high-impact deterministic repair:
  // If prior chapters consistently use `<now_plot>...</now_plot>` for prose styling, and this chapter
  // completely dropped `<now_plot>` despite having substantial narrative text, wrap the narrative body!
  if (
    prof.expectedTags.includes('now_plot') &&
    !/<now_plot\b/i.test(text) &&
    !/<\/now_plot>/i.test(text)
  ) {
    // Separate optional leading `<scene_time>` / `<think>` and trailing `<summary>` / `<action>`
    const leadingRe = /^(?:\s*(?:<think(?:ing)?\b[^>]*>[\s\S]*?<\/think(?:ing)?>|<scene_time>[\s\S]*?<\/scene_time>)\s*)*/i;
    const leadMatch = text.match(leadingRe);
    const prefix = leadMatch ? leadMatch[0] : '';
    const rest = text.slice(prefix.length);
    const tailIdx = findEarliestTagIndex(rest, ['summary', 'action'], 0);
    const middle = (tailIdx >= 0 ? rest.slice(0, tailIdx) : rest).trim();
    const suffix = tailIdx >= 0 ? rest.slice(tailIdx).trimStart() : '';

    if (applyLocalFixes && middle.length >= 30) {
      text = `${prefix}${prefix && !prefix.endsWith('\n') ? '\n' : ''}<now_plot>\n${middle}\n</now_plot>${suffix ? `\n${suffix}` : ''}`;
      localFixes.push('检测到本章漏写了 <now_plot>...</now_plot> 正文美化容器，已本地自动包裹恢复排版');
    } else if (!applyLocalFixes) {
      unresolvedIssues.push({
        code: 'missing_expected_tag',
        severity: 'high',
        summary: '缺少正文排版标签 <now_plot>...</now_plot>',
        detail: '前文每章均使用 <now_plot> 触发预设正文排版，本章缺失会导致排版潦草。',
      });
    }
  }

  // 5. Check other missing expected structural tags learned from prior chapters (cannot be invented locally!)
  for (const expectedTag of prof.expectedTags || []) {
    if (expectedTag === 'now_plot') continue;
    const tagRe = new RegExp(`<${expectedTag}(?:\\s[^<>]*)?>[\\s\\S]*?<\\/${expectedTag}\\s*>`, 'i');
    if (!tagRe.test(text)) {
      unresolvedIssues.push({
        code: 'missing_expected_tag',
        severity: expectedTag === 'scene_time' ? 'high' : 'medium',
        summary: `缺少前文常用的 <${expectedTag}>...</${expectedTag}> 结构块`,
        detail: `前文正常章节均包含 <${expectedTag}>，本章漏写会导致对应排版/摘要/组件缺失。`,
      });
    }
  }

  // 6. Inspect Markdown fenced code blocks (especially ```html / ```css / ```svg)
  const fenceLines = text.match(/^[ \t]*```/gm) || [];
  if (fenceLines.length % 2 === 1) {
    // Find the last unclosed fence opener
    const lastFenceIdx = text.lastIndexOf('```');
    const afterFence = text.slice(lastFenceIdx);
    const fenceLangMatch = afterFence.match(/^```([a-zA-Z0-9_-]*)\s*\r?\n([\s\S]*)$/);
    const lang = (fenceLangMatch?.[1] || '').toLowerCase();
    const body = fenceLangMatch?.[2] || '';

    if (lang === 'html' || lang === 'htm' || lang === 'svg' || /<(?:div|table|style|section)\b/i.test(body)) {
      const htmlAnalysis = analyzeHtmlFragment(body);
      if (
        applyLocalFixes &&
        !htmlAnalysis.midTagTruncated &&
        !htmlAnalysis.unclosedStyle &&
        !htmlAnalysis.unclosedScript &&
        htmlAnalysis.missingClosing.length <= 2
      ) {
        const closingTags = htmlAnalysis.missingClosing.map((t) => `</${t}>`).join('');
        text = `${text.trimEnd()}${closingTags ? `\n${closingTags}` : ''}\n\`\`\``;
        localFixes.push(
          closingTags
            ? `补全了未闭合的 \`\`\`${lang || 'html'} 代码块及尾部 ${closingTags}`
            : `补全了未闭合的 \`\`\`${lang || 'html'} 代码块结尾`,
        );
      } else {
        unresolvedIssues.push({
          code: 'broken_html_structure',
          severity: 'high',
          summary: `\`\`\`${lang || 'html'} 前端代码块未写完整`,
          detail: htmlAnalysis.midTagTruncated
            ? 'HTML 代码在标签中途被截断且缺少结束围栏 ```，无法正常渲染。'
            : htmlAnalysis.unclosedStyle
              ? '代码块内 <style> 样式标签未闭合且缺少结束围栏 ```。'
              : `代码块内缺少多个闭合标签（${htmlAnalysis.missingClosing.map((t) => `</${t}>`).join('、')}）且缺少结束围栏 \`\`\`。`,
        });
      }
    } else if (applyLocalFixes) {
      text = `${text.trimEnd()}\n\`\`\``;
      localFixes.push(`补全了未闭合的 \`\`\`${lang} 代码块结尾`);
    } else {
      unresolvedIssues.push({
        code: 'unclosed_fence',
        severity: 'high',
        summary: 'Markdown 代码块未闭合（缺少结尾 ```）',
        detail: '缺少闭合围栏 ```，会导致后续正文被错误吞入代码块中。',
      });
    }
  }

  // 7. Inspect closed ```html``` fences for internal HTML corruption/missing closing tags
  const closedHtmlFenceRe = /```(html|htm|svg)\s*\r?\n([\s\S]*?)```/gi;
  text = text.replace(closedHtmlFenceRe, (fullMatch, lang, innerHtml) => {
    const analysis = analyzeHtmlFragment(innerHtml);
    if (analysis.ok) return fullMatch;
    if (
      applyLocalFixes &&
      !analysis.midTagTruncated &&
      !analysis.unclosedStyle &&
      !analysis.unclosedScript &&
      analysis.missingClosing.length > 0 &&
      analysis.missingClosing.length <= 2
    ) {
      const closing = analysis.missingClosing.map((t) => `</${t}>`).join('');
      localFixes.push(`补全了 \`\`\`${lang} 前端代码块中缺失的 ${closing}`);
      return `\`\`\`${lang}\n${innerHtml.trimEnd()}\n${closing}\n\`\`\``;
    }
    unresolvedIssues.push({
      code: 'broken_html_structure',
      severity: 'high',
      summary: `\`\`\`${lang} 前端代码块内部 HTML 标签残缺`,
      detail: analysis.midTagTruncated
        ? 'HTML 代码存在未闭合的半截标签（如 <div ... 缺少 >）。'
        : analysis.unclosedStyle
          ? '代码块内 <style> 样式未闭合，导致卡片样式失效。'
          : `缺少闭合标签：${analysis.missingClosing.map((t) => `</${t}>`).join('、')}。`,
    });
    return fullMatch;
  });

  // 8. Inspect raw inline HTML outside fenced code blocks (only when `<style>` or `<div>`/`<table>` is used)
  const textWithoutFences = text.replace(/```[\s\S]*?```/g, '');
  if (/<(?:style|div|table|section)\b/i.test(textWithoutFences)) {
    const rawHtmlAnalysis = analyzeHtmlFragment(textWithoutFences);
    if (!rawHtmlAnalysis.ok) {
      if (
        applyLocalFixes &&
        !rawHtmlAnalysis.midTagTruncated &&
        !rawHtmlAnalysis.unclosedStyle &&
        !rawHtmlAnalysis.unclosedScript &&
        rawHtmlAnalysis.missingClosing.length > 0 &&
        rawHtmlAnalysis.missingClosing.length <= 2 &&
        !/```/.test(text)
      ) {
        const closing = rawHtmlAnalysis.missingClosing.map((t) => `</${t}>`).join('');
        // Place closing tags before trailing `<summary>`/`<action>` if any, else at EOF
        const tailIdx = findEarliestTagIndex(text, ['summary', 'action'], 0);
        if (tailIdx >= 0 && tailIdx > text.search(/<(?:div|table|section)\b/i)) {
          text = `${text.slice(0, tailIdx).trimEnd()}\n${closing}\n${text.slice(tailIdx)}`;
        } else {
          text = `${text.trimEnd()}\n${closing}`;
        }
        localFixes.push(`补全了内嵌前端 HTML 中缺失的 ${closing}`);
      } else {
        unresolvedIssues.push({
          code: 'broken_html_structure',
          severity: 'high',
          summary: '正文内嵌 HTML/CSS 前端代码结构不完整',
          detail: rawHtmlAnalysis.midTagTruncated
            ? '存在未写完的半截 HTML 标签（缺少 >）。'
            : rawHtmlAnalysis.unclosedStyle
              ? '<style> 样式标签未闭合，会导致整楼样式错乱或隐藏正文。'
              : `缺少闭合标签：${rawHtmlAnalysis.missingClosing.map((t) => `</${t}>`).join('、')}。`,
        });
      }
    }
  }

  // 9. Check if prior chapters consistently included a ```html``` frontend card that is completely missing now
  if (prof.expectsHtmlFence && !/```(?:html|htm|svg)\b/i.test(text)) {
    unresolvedIssues.push({
      code: 'missing_expected_html_card',
      severity: 'medium',
      summary: '缺少前文常用的 ```html``` 前端渲染卡片',
      detail: '前文正常章节均附带 ```html ... ``` 前端状态栏/排版卡片，本章缺失。',
    });
  }

  return {
    originalText,
    repairedText: text,
    locallyFixed: text !== originalText,
    localFixes,
    unresolvedIssues,
    profile: prof,
  };
}

/**
 * Formats unresolved markup issues + learned preset skeleton into a compact prompt snippet
 * to piggyback inside the existing 2nd `one_pass_revise` LLM call (0 extra calls!).
 */
export function buildMarkupPromptNote(markupCheck) {
  if (!markupCheck) return '';
  const issues = markupCheck.unresolvedIssues || [];
  const hints = markupCheck.profile?.skeletonHints || [];
  if (issues.length === 0 && hints.length === 0) return '';

  const lines = [];
  if (issues.length > 0) {
    lines.push('【本地前端代码/预设标签静态扫描已检出的排版残缺（必须一并补全修正！）】');
    for (const it of issues) {
      lines.push(`- [${it.summary}] ${it.detail}`);
    }
  }
  if (hints.length > 0) {
    lines.push('【本聊天标准前端标签骨架参考】');
    for (const h of hints) {
      lines.push(`- ${h}`);
    }
  }
  return lines.join('\n');
}
