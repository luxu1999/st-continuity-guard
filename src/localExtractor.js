/**
 * Zero-Cost Local Continuity, Timeline & Presence Extractor (`localExtractor.js`)
 *
 * Operates strictly on `branchState.visibleFloors` (which ALWAYS contains ONLY the currently
 * selected swipe for every floor). Recomputes in <2ms on every swipe/message event with zero API calls.
 *
 * Extracts:
 *   1. Latest Scene State / Status Tracking block (`<scene_time>`, `——状态追踪——`, `<summary>`)
 *   2. Exact floor-by-floor Timeline & Scene Presence (`[时间 | 地点 | 在场人物] + 事件摘要`)
 *      so historical timestamps & who-was-present survive even `10楼外只发送摘要` regexes!
 *   3. Local 0-cost Timeline Anomaly Detection (backward time jump / day-night vs clock mismatch)
 *   4. Recent player (user) directives & established statements — protecting them even when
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

/**
 * Structurally parses a `<scene_time>` string (e.g. `2026-09-17T14:20|星期四|昼|晴`)
 * for compact timeline formatting and 0-cost local time regression / day-night sanity checks.
 */
export function parseSceneTime(rawSceneTime) {
  const raw = String(rawSceneTime ?? '').trim();
  if (!raw) return null;

  const parts = raw.split(/[|｜]/).map((p) => p.trim());
  const dtStr = parts[0] || '';
  const dtMatch = dtStr.match(/^(\d{3,4})[-/](\d{1,2})[-/](\d{1,2})[T\s]+(\d{1,2}):(\d{2})(?::(\d{2}))?/);
  if (!dtMatch) {
    return {
      raw,
      compact: raw.slice(0, 48),
      timestampMinutes: null,
      hour: null,
      minute: null,
      weekday: parts[1] || '',
      period: parts[2] || '',
      weather: parts[3] || '',
    };
  }

  const year = Number(dtMatch[1]);
  const month = Number(dtMatch[2]);
  const day = Number(dtMatch[3]);
  const hour = Number(dtMatch[4]);
  const minute = Number(dtMatch[5]);
  const utcMs = Date.UTC(year, month - 1, day, hour, minute);
  const timestampMinutes = Number.isFinite(utcMs) ? Math.floor(utcMs / 60000) : null;

  const pad2 = (n) => String(n).padStart(2, '0');
  const dateClock = `${year}-${pad2(month)}-${pad2(day)} ${pad2(hour)}:${pad2(minute)}`;
  const weekday = parts[1] || '';
  const period = parts[2] || '';
  const weather = parts[3] || '';
  const tailMeta = [period, weather].filter(Boolean).join('/');
  const compact = tailMeta ? `${dateClock} ${tailMeta}` : dateClock;

  return {
    raw,
    compact,
    year,
    month,
    day,
    hour,
    minute,
    timestampMinutes,
    weekday,
    period,
    weather,
  };
}

/**
 * Extracts explicit scene location & present characters from status blocks or summary headers
 * (supports patterns like `地点：蒙德大教堂`, `在场：魔王、琴`, `[时间 | 地点 | 在场人物]`).
 */
export function extractSceneLocationAndPresence(rawText, summaryBody = '', statusText = '') {
  const combined = [statusText, summaryBody, String(rawText ?? '').slice(0, 500)]
    .filter(Boolean)
    .join('\n');

  let location = '';
  let presentChars = '';

  const locMatch = combined.match(
    /(?:当前地点|所在地点|地点|场景位置|位置|场所)\s*[：:]\s*([^\r\n|｜；;。]{2,32})/,
  );
  if (locMatch) {
    location = locMatch[1].replace(/[【】\[\]]/g, '').trim();
  }

  const presMatch = combined.match(
    /(?:在场人物|在场人员|在场角色|当前在场|在场|出场人物|同场人物)\s*[：:]\s*([^\r\n|｜；;。]{2,64})/,
  );
  if (presMatch) {
    presentChars = presMatch[1].replace(/[【】\[\]]/g, '').trim();
  }

  return { location, presentChars };
}

/**
 * Zero-cost local timeline anomaly checker comparing the latest assistant floor's `<scene_time>`
 * against the most recent earlier floor's `<scene_time>` (0 LLM calls!).
 */
export function checkLocalTimelineAnomalies(priorFloors, targetFloor) {
  const anomalies = [];
  if (!targetFloor || !targetFloor.text) return anomalies;

  const curRaw = extractSceneTime(targetFloor.text);
  const curParsed = parseSceneTime(curRaw);
  if (!curParsed) return anomalies;

  // 1. Check clock hour vs day/night period mismatch (e.g. `22:00|昼` or `12:00|夜`)
  if (typeof curParsed.hour === 'number' && curParsed.period) {
    const h = curParsed.hour;
    const p = curParsed.period;
    const saysDay = /^(?:昼|白昼|白天|正午|中午|上午|下午)$/.test(p);
    const saysNight = /^(?:夜|黑夜|夜晚|深夜|午夜|半夜)$/.test(p);
    if (saysDay && (h >= 21 || h <= 4)) {
      anomalies.push({
        code: 'timeline_period_mismatch',
        summary: `时间昼夜矛盾（${curParsed.compact}）`,
        detail: `时刻为 ${String(h).padStart(2, '0')}:${String(curParsed.minute).padStart(2, '0')}，但昼夜标记写成了「${p}」。`,
      });
    } else if (saysNight && h >= 8 && h <= 16) {
      anomalies.push({
        code: 'timeline_period_mismatch',
        summary: `时间昼夜矛盾（${curParsed.compact}）`,
        detail: `时刻为 ${String(h).padStart(2, '0')}:${String(curParsed.minute).padStart(2, '0')}，但昼夜标记写成了「${p}」。`,
      });
    }
  }

  // 2. Check backward time regression relative to the most recent prior floor with a valid `<scene_time>`
  let prevFloor = null;
  let prevParsed = null;
  for (let i = (priorFloors?.length || 0) - 1; i >= 0; i -= 1) {
    const f = priorFloors[i];
    if (!f || f.role !== 'assistant') continue;
    const r = extractSceneTime(f.text);
    const p = parseSceneTime(r);
    if (p && typeof p.timestampMinutes === 'number') {
      prevFloor = f;
      prevParsed = p;
      break;
    }
  }

  if (
    prevParsed &&
    typeof prevParsed.timestampMinutes === 'number' &&
    typeof curParsed.timestampMinutes === 'number' &&
    curParsed.timestampMinutes < prevParsed.timestampMinutes
  ) {
    // Allow intentional explicit flashbacks if clearly framed as a memory/flashback
    const plain = stripNonNarrativeMarkup(targetFloor.text).slice(0, 350);
    const isFlashback = /(?:回忆|倒叙|记忆深处|数日前的记忆|往事浮现)/.test(plain);
    if (!isFlashback) {
      const diffMins = prevParsed.timestampMinutes - curParsed.timestampMinutes;
      anomalies.push({
        code: 'timeline_regression',
        summary: `时间倒流（#${prevFloor.index} 为 ${prevParsed.compact} → 本楼变成 ${curParsed.compact}）`,
        detail: `本楼 <scene_time> 比前文第 #${prevFloor.index} 楼倒退了约 ${diffMins} 分钟，且并非回忆片段，需顺延时间并同步修正正文中错乱的时间表述。`,
      });
    }
  }

  return anomalies;
}

function compactLine(text, maxChars = 180) {
  const cleaned = String(text ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  if (cleaned.length <= maxChars) return cleaned;
  return `${cleaned.slice(0, maxChars - 1)}…`;
}

/**
 * Extracts a structured, swipe-exact local continuity, timeline, and scene-presence snapshot
 * from the active branch.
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
      const parsedTime = parseSceneTime(sceneTime);
      if (sceneTime) {
        latestSceneTime = {
          floorIndex: floor.index,
          swipeId: floor.swipeId,
          swipeCount: floor.swipeCount,
          value: sceneTime,
          compact: parsedTime?.compact || sceneTime,
        };
      }

      const rawSummary = extractSummaryBlock(floor.text);
      if (rawSummary) {
        const { eventText, statusText } = splitSummaryAndStatus(rawSummary);
        const { location, presentChars } = extractSceneLocationAndPresence(
          floor.text,
          eventText,
          statusText,
        );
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
            sceneTime: parsedTime?.compact || sceneTime || '',
            location,
            presentChars,
            text: concise,
            fromSummaryTag: true,
          });
        }
      } else {
        assistantFloorsWithoutSummary += 1;
        // Fallback: distill first + last key sentence from active swipe prose so chats without
        // `<summary>` tags STILL get accurate, swipe-exact continuity & timeline indexing!
        const plain = stripNonNarrativeMarkup(floor.text);
        const { location, presentChars } = extractSceneLocationAndPresence(floor.text, '', '');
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
            sceneTime: parsedTime?.compact || sceneTime || '',
            location,
            presentChars,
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
