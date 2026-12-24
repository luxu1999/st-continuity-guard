/**
 * Amnesia-Trap & Runtime Diagnostics (`diagnostics.js`)
 *
 * Inspects host APIs, active branch swipe coverage, AND detects context-wiping prompt regexes
 * (such as `隐藏用户发言` or `10楼外只发送摘要`) that silently cause AI memory loss.
 */

function looksLikeContextWipingRegex(script) {
  if (!script || script.disabled) return null;
  if (!script.promptOnly) return null;

  const name = String(script.scriptName || script.name || '');
  const find = String(script.findRegex || '');
  const repl = String(script.replaceString ?? '');
  const placement = Array.isArray(script.placement) ? script.placement : [];
  const minD = script.minDepth;

  // 1. Wiping entire user input turns (e.g. `隐藏用户发言`, find=`^([\s\S]*)$`, repl=``, placement includes 1)
  const wipesWholeMessage =
    (/^\^?\(?\[\\s\\S\]\*\)?\$?$/.test(find.replace(/^\/|\/[a-z]*$/gi, '')) ||
      name.includes('隐藏用户发言')) &&
    repl.trim() === '';
  if (wipesWholeMessage && placement.includes(1)) {
    return {
      severity: 'warn',
      name: name || '隐藏用户发言类正则',
      detail: `该正则会在深度 ≥ ${minD ?? 0} 时把你之前发过的用户消息替换为空，导致 AI 看不见你几楼前说过的话。本插件的「玩家近期关键言行」已自动帮你兜底保护，若模型上下文充足也可在预设正则中关闭它。`,
    };
  }

  // 2. Stripping full AI prose to only `<summary>` after depth N (e.g. `10楼外只发送摘要`)
  if (
    placement.includes(2) &&
    (name.includes('只发送摘要') ||
      (/summary/i.test(find) && /<summary>/i.test(repl) && (minD ?? 0) > 0))
  ) {
    return {
      severity: 'info',
      name: name || '仅保留摘要类正则',
      detail: `该正则会在深度 ≥ ${minD ?? 10} 时裁掉 AI 正文、仅保留 <summary> 摘要。建议保持本插件「事实账本」开启，把未进摘要的关键设定锁定或整理进账本，防止超过 ${minD ?? 10} 楼后失忆。`,
    };
  }

  return null;
}

/** Best-effort read-only inspection of active global + preset regex scripts in Rust-ST or Official ST. */
export async function detectAmnesiaRegexTraps(ctx) {
  const traps = [];
  const seenNames = new Set();

  const inspectList = (list, sourceLabel) => {
    if (!Array.isArray(list)) return;
    for (const item of list) {
      const script = item?.script || item;
      const hit = looksLikeContextWipingRegex(script);
      if (hit && !seenNames.has(`${sourceLabel}:${hit.name}`)) {
        seenNames.add(`${sourceLabel}:${hit.name}`);
        traps.push({ ...hit, source: sourceLabel });
      }
    }
  };

  // Official ST global regex scripts
  inspectList(ctx?.extensionSettings?.regex, '全局正则');

  // Rust-SillyTavern read-only API check (same-origin cookie auth)
  if (typeof fetch === 'function' && typeof window !== 'undefined') {
    try {
      const [settingsRes, regexRes] = await Promise.all([
        fetch('/api/settings', { credentials: 'same-origin' }).catch(() => null),
        fetch('/api/regex', { credentials: 'same-origin' }).catch(() => null),
      ]);
      if (regexRes?.ok) {
        const globalList = await regexRes.json().catch(() => null);
        inspectList(globalList, '全局正则');
      }
      if (settingsRes?.ok) {
        const settingsObj = await settingsRes.json().catch(() => null);
        const activePresetId = settingsObj?.active_preset_id;
        if (typeof activePresetId === 'string' && activePresetId) {
          const presetRes = await fetch(`/api/presets/${encodeURIComponent(activePresetId)}`, {
            credentials: 'same-origin',
          }).catch(() => null);
          if (presetRes?.ok) {
            const presetData = await presetRes.json().catch(() => null);
            const presetRegex = presetData?.preset?.extensions?.regex_scripts;
            inspectList(presetRegex, `当前预设「${presetData?.name || 'Preset'}」`);
          }
        }
      }
    } catch {
      // ignore if offline or non-Rust host
    }
  }

  return traps;
}

export async function runContinuityDiagnostics({ settings, report, ctx }) {
  const checks = [];

  checks.push({
    name: '宿主 setExtensionPrompt 注入能力',
    status: typeof ctx?.setExtensionPrompt === 'function' ? 'ok' : 'fail',
    detail:
      typeof ctx?.setExtensionPrompt === 'function'
        ? '已就绪，核心协议与当前分支事实账本可精准注入至目标深度。'
        : '未检测到 setExtensionPrompt，插件无法注入提示词。',
  });

  checks.push({
    name: 'AI 整理 / 幻觉核查接口 (generateRaw)',
    status: typeof ctx?.generateRaw === 'function' ? 'ok' : 'warn',
    detail:
      typeof ctx?.generateRaw === 'function'
        ? '已就绪，可按需使用「AI 深度整理账本」与「一键核查最新回复幻觉」（密钥全程不暴露给前端）。'
        : '当前宿主未暴露 generateRaw，仅支持本地零费用抽取与规则注入。',
  });

  const branch = report?.branchState;
  const rec = report?.reconciled;
  checks.push({
    name: '多 Swipe 分支锁定状态',
    status: rec?.divergedFloors?.length > 0 ? 'warn' : 'ok',
    detail: !branch
      ? '尚未打开对话。'
      : rec?.divergedFloors?.length > 0
        ? `当前分支共 ${branch.visibleFloors.length} 楼（含 ${branch.multiSwipeFloors.length} 处多 Swipe，指纹 ${branch.branchFingerprint}）。检测到 ${rec.divergedFloors.length} 个楼层切换了 Swipe，已自动隔离 ${rec.quarantinedAi.length} 条旧版本 AI 事实并使用当前选定页实时抽取。`
        : `当前分支共 ${branch.visibleFloors.length} 楼（含 ${branch.multiSwipeFloors.length} 处多 Swipe，指纹 ${branch.branchFingerprint}），所有事实均与当前选定 Swipe 严格一致。`,
  });

  const traps = await detectAmnesiaRegexTraps(ctx);
  if (traps.length === 0) {
    checks.push({
      name: '预设/全局删文正则扫描',
      status: 'ok',
      detail: '未检测到会裁切用户历史或正文的 Prompt-Only 正则。',
    });
  } else {
    for (const trap of traps) {
      checks.push({
        name: `失忆风险提醒 · ${trap.source}「${trap.name}」`,
        status: trap.severity,
        detail: trap.detail,
      });
    }
  }

  if (report?.localSnapshot?.assistantFloorsWithoutSummary > 0) {
    checks.push({
      name: '无 <summary> 摘要楼层覆盖',
      status: 'info',
      detail: `当前聊天有 ${report.localSnapshot.assistantFloorsWithoutSummary} 个 AI 楼层未包含 <summary> 标签，已自动启用首尾关键句本地抽取兜底（也可随时点「✨ AI 整理账本」提炼更精细事实）。`,
    });
  }

  checks.push({
    name: '当前实际注入开销',
    status: report?.allowed ? 'ok' : 'warn',
    detail: report?.allowed
      ? `已激活 ${report.activeCount} 项注入，合计约 ${report.totalTokens} tokens（账本预算上限 ${settings.ledgerInjection.maxBudgetTokens} tokens）。`
      : `当前未注入：${report?.scopeReason || '总开关未开启'}`,
  });

  return {
    timestamp: new Date().toISOString(),
    checks,
    traps,
  };
}
