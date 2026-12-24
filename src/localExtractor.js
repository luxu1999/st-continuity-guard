/**
 * Zero-Cost Local Continuity Extractor (`localExtractor.js`)
 *
 * Operates strictly on `branchState.visibleFloors` (which ALWAYS contains ONLY the currently
 * selected swipe for every floor). Recomputes in <2ms on every swipe/message event with zero API calls.
 *
 * Extracts:
 *   1. Latest Scene State / Status Tracking block (`<scene_time>`, `——状态追踪——`, `<summary>`)
 *   2. Recent floor-by-floor `<summary>` timeline (tagged with exact floor & active swipe!)
 *   3. Recent player (user) directives & established statements — protecting them even when
 *      presets enable prompt-hiding regexes such as `隐藏用户发言` (`minDepth = 2`)!
 */

/** Strips hidden reasoning, comments, UI HTML blocks, and action menus before reading narrative text. */
export function stripNonNarrativeMarkup(raw) {
  let text = String(raw ?? '');
  text = text.replace(/<(thinking|think|dice_calculation|review)\b[^>]*>[\s\S]*?<\/\1>/gi, '');
  text = text.replace(/<!--[\s\S]*?-->/g, '');
  text = text.replace(/<action\b[^>]*>[\s\S]*?<\/action>/gi, '');
  text = text.replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, '');
  text = text.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '');
  text = text.replace(/```html[\s\S]*?```/gi, '');
  text = text.replace(/<details\b[^>]*>\s*<summary>\s*摘要\s*<\/summary>([\s\S]*?)<\/details>/gi, '');
  text = text.replace(/<summary\b[^>]*>[\s\S]*?<\/summary>/gi, '');
  text = text.replace(/<\/?(now_plot|scene_time|thought|audit_check)[^>]*>/gi, '');
  text = text.replace(/\n{3,}/g, '\n\n').trim();
  return text;
}

/** Extracts `<summary>...</summary>` or `<details><summary>摘要</summary>...</details>` body if present. */
export function extractSummaryBlock(raw) {
  const text = String(raw ?? '');
  const m1 = text.match(/<summary\b[^>]*>([\s\S]*?)<\/summary>/i);
  if (m1 && m1[1] && m1[1].trim() && m1[1].trim() !== '摘要') {
    return m1[1].trim();
  }
  const m2 = text.match(/<details\b[^>]*>\s*<summary>\s*摘要\s*<\/summary>([\s\S]*?)<\/details>/i);
  if (m2 && m2[1] && m2[1].trim()) {
    return m2[1].trim();
  }
  return '';
}

/** Splits a summary block into event overview and structured `——状态追踪——` section if present. */
function splitSummaryAndStatus(summaryBody) {
  const s = String(summaryBody ?? '').trim();
  if (!s) return { eventText: '', statusText: '' };
  const sepIdx = s.search(/——\s*状态追踪\s*——|\[第\d+轮\]\s*状态追踪/);
  if (sepIdx >= 0) {
    return {
      eventText: s.slice(0, sepIdx).trim(),
      statusText: s.slice(sepIdx).trim(),
    };
  }
  return { eventText: s, statusText: '' };
}

/** Extracts `<scene_time>YYYY-MM-DDTHH:mm|星期X|昼|晴</scene_time>` if present. */
export function extractSceneTime(raw) {
  const m = String(raw ?? '').match(/<scene_time>([^<\r\n]+)<\/scene_time>/i);
  return m ? m[1].trim() : '';
}

function compactLine(text, maxChars = 180) {
  const cleaned = String(text ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  if (cleaned.length <= maxChars) return cleaned;
  return `${cleaned.slice(0, maxChars - 1)}…`;
}

/**
 * Extracts a structured, swipe-exact local continuity snapshot from the active branch.
 */
export function extractLocalContinuitySnapshot(branchState, options = {}) {
  const maxLocalSummaries = Math.max(1, Number(options.maxLocalSummaries) || 8);
  const maxRecentUserDirectives = Math.max(1, Number(options.maxRecentUserDirectives) || 6);

  let latestSceneTime = null;
  let latestStatusBlock = null;
  const summaries = [];
  const userDirectives = [];
  let assistantFloorsWithoutSummary = 0;

  for (const floor of branchState.visibleFloors) {
    if (floor.role === 'user') {
      const cleaned = stripNonNarrativeMarkup(floor.text);
      if (cleaned) {
        userDirectives.push({
          floorIndex: floor.index,
          name: floor.name,
          text: compactLine(cleaned, 190),
        });
      }
      continue;
    }

    if (floor.role === 'assistant') {
      const sceneTime = extractSceneTime(floor.text);
      if (sceneTime) {
        latestSceneTime = {
          floorIndex: floor.index,
          swipeId: floor.swipeId,
          swipeCount: floor.swipeCount,
          value: sceneTime,
        };
      }

      const rawSummary = extractSummaryBlock(floor.text);
      if (rawSummary) {
        const { eventText, statusText } = splitSummaryAndStatus(rawSummary);
        if (statusText) {
          latestStatusBlock = {
            floorIndex: floor.index,
            swipeId: floor.swipeId,
            swipeCount: floor.swipeCount,
            text: statusText,
          };
        }
        const concise = compactLine(eventText || statusText, 210);
        if (concise) {
          summaries.push({
            floorIndex: floor.index,
            swipeId: floor.swipeId,
            swipeCount: floor.swipeCount,
            text: concise,
            fromSummaryTag: true,
          });
        }
      } else {
        assistantFloorsWithoutSummary += 1;
        // Fallback: distill first + last key sentence from active swipe prose so chats without
        // `<summary>` tags STILL get accurate, swipe-exact continuity indexing!
        const plain = stripNonNarrativeMarkup(floor.text);
        if (plain) {
          const lines = plain
            .split(/\n+/)
            .map((l) => l.trim())
            .filter(Boolean);
          const snippet =
            lines.length <= 2
              ? lines.join(' ')
              : `${lines[0]} … ${lines[lines.length - 1]}`;
          summaries.push({
            floorIndex: floor.index,
            swipeId: floor.swipeId,
            swipeCount: floor.swipeCount,
            text: compactLine(snippet, 180),
            fromSummaryTag: false,
          });
        }
      }
    }
  }

  return {
    latestSceneTime,
    latestStatusBlock,
    recentSummaries: summaries.slice(-maxLocalSummaries),
    totalSummaryCount: summaries.length,
    recentUserDirectives: userDirectives.slice(-maxRecentUserDirectives),
    totalUserDirectiveCount: userDirectives.length,
    assistantFloorsWithoutSummary,
  };
}
