import test from 'node:test';
import assert from 'node:assert/strict';

import {
  createDefaultSettings,
  createEmptyChatLedger,
  normalizeSettings,
  SCHEMA_VERSION,
} from '../src/defaults.js';
import {
  buildActiveBranchState,
  reconcileLedgerWithBranch,
  saveDistilledFactsToLedger,
} from '../src/activeBranch.js';
import {
  extractLocalContinuitySnapshot,
  checkLocalTimelineAnomalies,
} from '../src/localExtractor.js';
import { ContinuityInjector } from '../src/injector.js';
import {
  distillActiveBranchFacts,
  auditLatestReply,
  validateRevisedChapter,
  parseOnePassAuditResponse,
  detectRefusalInReply,
  runAutoReviewPipeline,
} from '../src/auditor.js';
import {
  inferExpectedMarkupProfile,
  inspectAndRepairMarkup,
} from '../src/markupGuard.js';

function makeChatWithTenSwipes(activeSwipeId) {
  const tenSwipes = Array.from({ length: 10 }, (_, idx) =>
    `<scene_time>2026-09-17T14:${String(10 + idx).padStart(2, '0')}|星期四|昼|晴</scene_time>
<now_plot>第${idx + 1}版剧情：琴选择了方案${idx + 1}，并交出了信物${idx + 1}号。</now_plot>
<summary>第${idx + 1}版摘要：琴执行了方案${idx + 1}，交出信物${idx + 1}号。</summary>`,
  );

  return [
    {
      name: '世界之魂',
      is_user: false,
      is_system: false,
      mes: '开场白：天空裂开猩红缝隙，魔王降临蒙德上空。',
      swipes: ['开场白：天空裂开猩红缝隙，魔王降临蒙德上空。'],
      swipe_id: 0,
    },
    {
      name: '魔王',
      is_user: true,
      is_system: false,
      mes: '我给你们三个选择，并定下规矩：日落前不许离开大教堂。',
      swipes: ['我给你们三个选择，并定下规矩：日落前不许离开大教堂。'],
      swipe_id: 0,
    },
    {
      name: '世界之魂',
      is_user: false,
      is_system: false,
      mes: tenSwipes[activeSwipeId],
      swipes: tenSwipes,
      swipe_id: activeSwipeId,
    },
  ];
}

test('10-swipe floor strictly remembers ONLY the currently selected swipe (e.g. 3/10) with zero leakage of other 9 swipes', () => {
  const settings = createDefaultSettings();
  // User approved Swipe 3/10 on floor #2 and sent next message #3 -> floor #2 is now canon!
  const chatOnSwipe3 = [
    ...makeChatWithTenSwipes(2),
    {
      name: '魔王',
      is_user: true,
      is_system: false,
      mes: '很好，接下来继续推进下一幕。',
      swipes: ['很好，接下来继续推进下一幕。'],
      swipe_id: 0,
    },
  ];

  const injectedSlots = new Map();
  const ctx = {
    chatId: 'chat-swipe-test',
    chat: chatOnSwipe3,
    setExtensionPrompt: (key, val, pos, depth, _scan, role) => {
      if (!val) injectedSlots.delete(key);
      else injectedSlots.set(key, { val, pos, depth, role });
    },
  };

  const injector = new ContinuityInjector();
  const report = injector.sync(settings, ctx);

  assert.equal(report.allowed, true);
  assert.equal(report.deferredTailFloorIndex, null);
  assert.equal(report.branchState.multiSwipeFloors.length, 1);
  assert.equal(report.branchState.multiSwipeFloors[0].swipeId, 2);
  assert.equal(report.branchState.multiSwipeFloors[0].swipeCount, 10);

  const ledgerText = injectedSlots.get('st_continuity_guard_ledger')?.val || '';
  assert.ok(ledgerText.includes('方案3'), 'Active swipe 3/10 must be present');
  assert.ok(ledgerText.includes('信物3号'), 'Active swipe 3/10 detail must be present');
  assert.ok(ledgerText.includes('日落前不许离开大教堂'), 'User directive must be preserved');

  // Verify NONE of the other 9 rejected swipes leaked!
  for (const rejectedNum of [1, 2, 4, 5, 6, 7, 8, 9, 10]) {
    assert.ok(
      !ledgerText.includes(`方案${rejectedNum}`),
      `Rejected swipe ${rejectedNum} must NEVER appear in injected ledger`,
    );
    assert.ok(
      !ledgerText.includes(`信物${rejectedNum}号`),
      `Rejected swipe ${rejectedNum} item must NEVER appear in injected ledger`,
    );
  }
});

test('switching Swipe from 10/10 -> 3/10 automatically quarantines stale AI facts and restores cached facts when switching back', () => {
  const ledger = createEmptyChatLedger();

  // 1. User is on Swipe 10/10 and distills AI facts
  const chat10 = makeChatWithTenSwipes(9);
  const branch10 = buildActiveBranchState(chat10);
  saveDistilledFactsToLedger(ledger, branch10, [
    { category: 'world', sourceFloor: 0, text: '魔王降临蒙德上空。' },
    { category: 'promise', sourceFloor: 1, text: '日落前不许离开大教堂。' },
    { category: 'item', sourceFloor: 2, text: '琴在方案10中交出了信物10号。' },
  ]);

  const rec10 = reconcileLedgerWithBranch(ledger, branch10, true);
  assert.equal(rec10.activeAi.length, 3);
  assert.equal(rec10.quarantinedAi.length, 0);

  // 2. User clicks `<` back to Swipe 3/10!
  const chat3 = makeChatWithTenSwipes(2);
  const branch3 = buildActiveBranchState(chat3);
  const rec3 = reconcileLedgerWithBranch(ledger, branch3, true);

  assert.equal(rec3.divergedFloors.length, 1);
  assert.equal(rec3.divergedFloors[0].index, 2);
  assert.equal(rec3.quarantinedAi.length, 1);
  assert.ok(rec3.quarantinedAi[0].fact.text.includes('信物10号'));
  assert.equal(rec3.activeAi.length, 2);
  assert.ok(rec3.activeAi.every((f) => !f.text.includes('信物10号')));

  // Meanwhile local snapshot ALREADY reflects Swipe 3/10 immediately!
  const local3 = extractLocalContinuitySnapshot(branch3);
  assert.ok(local3.recentSummaries.some((s) => s.text.includes('方案3')));
  assert.ok(local3.recentSummaries.every((s) => !s.text.includes('方案10')));

  // 3. User switches back to Swipe 10/10 -> archived facts restore cleanly!
  const recBack10 = reconcileLedgerWithBranch(ledger, branch10, true);
  assert.equal(recBack10.divergedFloors.length, 0);
  assert.equal(recBack10.activeAi.length, 3);
  assert.ok(recBack10.activeAi.some((f) => f.text.includes('信物10号')));
});

test('regenerating the tail AI floor NEVER leaks rejected tail text even if host snapshots extensionPrompts BEFORE GENERATION_STARTED', () => {
  const settings = createDefaultSettings();
  const chat = makeChatWithTenSwipes(9); // tail #2 is Swipe 10/10 ("信物10号")
  const injected = new Map();
  const ctx = {
    chatId: 'chat-regen',
    chat,
    setExtensionPrompt: (key, val) => {
      if (!val) injected.delete(key);
      else injected.set(key, val);
    },
  };

  const injector = new ContinuityInjector();
  // 1. At rest right after GENERATION_ENDED (BEFORE user clicks Regenerate):
  const idleReport = injector.sync(settings, ctx, { isRegenerating: false });
  assert.equal(idleReport.deferredTailFloorIndex, 2);
  // UI/auto-review branchState STILL sees tail #2!
  assert.equal(idleReport.branchState.visibleFloors.length, 3);
  // Yet the injected prompt ledger ALREADY excludes #2 so clicking Regenerate NEVER leaks #2!
  const idleLedger = injected.get('st_continuity_guard_ledger') || '';
  assert.ok(idleLedger.includes('日落前不许离开大教堂'), 'Prior floor #1 must stay visible');
  assert.ok(!idleLedger.includes('信物10号'), 'Unconfirmed tail floor #2 must NOT be in prompt slot at rest');

  // 2. Explicitly during Regenerate:
  const regenReport = injector.sync(settings, ctx, { isRegenerating: true });
  assert.equal(regenReport.promptBranchState.excludedTailFloorIndex, 2);
  const regenLedger = injected.get('st_continuity_guard_ledger') || '';
  assert.ok(regenLedger.includes('日落前不许离开大教堂'), 'Prior floor #1 must stay visible');
  assert.ok(!regenLedger.includes('信物10号'), 'Rejected tail floor #2 must be excluded during regenerate');

  // 3. During Continue (`includeTailAssistant: true`), tail #2 MUST be included so new floor #3 continues cleanly!
  const continueReport = injector.sync(settings, ctx, {
    isRegenerating: false,
    includeTailAssistant: true,
  });
  assert.equal(continueReport.deferredTailFloorIndex, null);
  const continueLedger = injected.get('st_continuity_guard_ledger') || '';
  assert.ok(continueLedger.includes('信物10号'), 'Continue into new floor must include tail floor #2 in ledger');

  // 4. Once user accepts Swipe 10/10 and sends next message #3 (`MESSAGE_SENT`):
  chat.push({
    name: '魔王',
    is_user: true,
    is_system: false,
    mes: '不错，继续下一段。',
    swipes: ['不错，继续下一段。'],
    swipe_id: 0,
  });
  const nextTurnReport = injector.sync(settings, ctx, { isRegenerating: false });
  assert.equal(nextTurnReport.deferredTailFloorIndex, null);
  const nextTurnLedger = injected.get('st_continuity_guard_ledger') || '';
  assert.ok(nextTurnLedger.includes('信物10号'), 'Accepted floor #2 Swipe 10/10 must immediately enter ledger on next user message');
});

test('AI distiller & reply hallucination auditor parse structured JSON cleanly and bind provenance', async () => {
  const chat = makeChatWithTenSwipes(2); // Swipe 3/10
  const ledger = createEmptyChatLedger();

  const mockCtx = {
    chatId: 'chat-ai',
    chat,
    generateRaw: async ({ prompt }) => {
      if (prompt.includes('"facts"')) {
        return '```json\n{"facts":[{"category":"item","sourceFloor":2,"text":"琴执行方案3并交出信物3号"}]}\n```';
      }
      return JSON.stringify({
        verdict: 'issues',
        summary: '最新回复捏造了不存在的信物。',
        hallucinations: [{ quote: '拿出昨天藏好的银钥匙', reason: '前文从未出现银钥匙' }],
        contradictions: [],
        suggestedFix: '请删除“银钥匙”这一无中生有的道具，仅依据前文方案3的信物3号继续推进。',
      });
    },
  };

  const distilled = await distillActiveBranchFacts({ chat, ledger, ctx: mockCtx });
  assert.equal(distilled.facts.length, 1);
  assert.equal(distilled.facts[0].sourceFloor, 2);
  assert.equal(distilled.facts[0].sourceSwipeId, 2);

  const audited = await auditLatestReply({ chat, ledger, ctx: mockCtx });
  assert.equal(audited.verdict, 'issues');
  assert.equal(audited.hallucinations.length, 1);
  assert.ok(audited.suggestedFix.includes('银钥匙'));
});

test('validateRevisedChapter preserves <scene_time>/<now_plot>/<summary> tags and rejects truncated revisions', () => {
  const original = `<scene_time>2026-09-17T14:20|星期四|昼|晴</scene_time>
<now_plot>琴握紧长剑立于蒙德城外，昨日你交给她的银钥匙在她掌心微微发烫，她凝视天空中的王座沉声应答，微风吹起骑士团披风，远处大教堂钟声回荡，周围骑士们屏息戒备，空气仿佛凝固一般紧张。</now_plot>
<summary>琴在城外与魔王对峙，拿出昨日银钥匙。</summary>`;

  // Case 1: Reviser returns clean prose inside code fence + <think> block and forgets outer tags -> restored cleanly
  const noisyRevised = `<think>删除无中生有的银钥匙</think>
\`\`\`markdown
琴握紧长剑立于蒙德城外，她紧盯着天空中的黑曜石王座沉声应答，微风吹起骑士团披风，远处大教堂的钟声回荡在广场上空，周围骑士们屏息戒备，空气仿佛凝固一般紧张。
\`\`\``;
  const okRes = validateRevisedChapter(original, noisyRevised);
  assert.equal(okRes.ok, true);
  assert.ok(!okRes.text.includes('<think>'), 'Must strip stray <think> tags');
  assert.ok(!okRes.text.includes('```'), 'Must unwrap outer code fence');
  assert.ok(okRes.text.includes('<scene_time>2026-09-17T14:20'), 'Must preserve <scene_time>');
  assert.ok(okRes.text.includes('<now_plot>') && okRes.text.includes('</now_plot>'), 'Must preserve <now_plot>');
  assert.ok(okRes.text.includes('<summary>'), 'Must preserve <summary>');

  // Case 2: Severely truncated output must be rejected so original chapter is never destroyed
  const truncatedRes = validateRevisedChapter(original, '琴站在城外。');
  assert.equal(truncatedRes.ok, false);
  assert.ok(truncatedRes.reason.includes('过短'));
});

test('runAutoReviewPipeline (two-step surgical_revise) automatically detects hallucinations, surgically revises in-place, and stores undo snapshot', async () => {
  const settings = createDefaultSettings();
  settings.autoReview.mode = 'surgical_revise';
  const chat = makeChatWithTenSwipes(2); // Active Swipe 3/10
  // Replace Swipe 3/10 with a long chapter containing a hallucinated "银钥匙"
  const originalDraft = `<scene_time>2026-09-17T14:12|星期四|昼|晴</scene_time>
<now_plot>琴执行了方案3并交出信物3号，随后她顺手摸出昨天魔王赏赐的银钥匙放在石桌上，低声提醒大教堂内的众人日落前绝不可擅自离去，窗外风声呼啸，蒙德城的旗帜在猩红天幕下猎猎作响。</now_plot>
<summary>琴执行方案3并拿出昨日银钥匙。</summary>`;
  chat[2].mes = originalDraft;
  chat[2].swipes[2] = originalDraft;

  const ledger = createEmptyChatLedger();
  const stages = [];
  let appliedPayload = null;

  const mockCtx = {
    generateRaw: async ({ systemPrompt }) => {
      if (systemPrompt.includes('审校员')) {
        return JSON.stringify({
          verdict: 'issues',
          summary: '捏造了前文从未出现的银钥匙。',
          hallucinations: [{ quote: '昨天魔王赏赐的银钥匙', reason: '前文仅提及方案3与信物3号，从未出现银钥匙' }],
          contradictions: [],
          suggestedFix: '删除银钥匙相关描写，只保留方案3与信物3号。',
        });
      }
      // Surgical reviser call
      return `<scene_time>2026-09-17T14:12|星期四|昼|晴</scene_time>
<now_plot>琴执行了方案3并郑重交出信物3号，随后她抬手按在石桌边缘，低声提醒大教堂内的众人日落前绝不可擅自离去，窗外风声呼啸，蒙德城的旗帜在猩红天幕下猎猎作响。</now_plot>
<summary>琴执行方案3并交出信物3号，重申日落前不得离开大教堂。</summary>`;
    },
  };

  const result = await runAutoReviewPipeline({
    settings,
    chatId: 'chat-auto',
    getChat: () => chat,
    ledger,
    ctx: mockCtx,
    applyRevisedText: async (payload) => {
      appliedPayload = payload;
      chat[payload.floorIndex].mes = payload.revisedText;
      chat[payload.floorIndex].swipes[payload.swipeId] = payload.revisedText;
    },
    onStageChange: (info) => stages.push(info.stage),
  });

  assert.equal(result.status, 'revised');
  assert.deepEqual(stages, ['auditing', 'revising']);
  assert.ok(appliedPayload, 'Must commit surgical revision');
  assert.equal(appliedPayload.floorIndex, 2);
  assert.equal(appliedPayload.swipeId, 2);
  assert.ok(!chat[2].mes.includes('银钥匙'), 'Hallucinated item must be removed from committed chapter');
  assert.ok(chat[2].mes.includes('信物3号'), 'Canonical fact must stay intact');
  assert.ok(ledger.lastAutoRevision, 'Must record undo snapshot in ledger');
  assert.equal(ledger.lastAutoRevision.originalText, originalDraft);
});

test('runAutoReviewPipeline (two-step surgical_revise) aborts safely if user switches Swipe mid-revision (never overwrites wrong swipe)', async () => {
  const settings = createDefaultSettings();
  settings.autoReview.mode = 'surgical_revise';
  const chat = makeChatWithTenSwipes(2); // Starts on Swipe 3/10
  const longText = `<now_plot>琴执行方案3交出信物3号，同时拿出了一把凭空捏造的银钥匙放在木桌上，四周骑士神情紧张地望向天空裂隙，狂风席卷广场吹得旗帜剧烈摆动，钟楼传出沉重回响。</now_plot>`;
  chat[2].mes = longText;
  chat[2].swipes[2] = longText;

  const ledger = createEmptyChatLedger();
  let appliedCount = 0;

  const mockCtx = {
    generateRaw: async ({ systemPrompt }) => {
      if (systemPrompt.includes('审校员')) {
        return JSON.stringify({
          verdict: 'issues',
          summary: '捏造了银钥匙。',
          hallucinations: [{ quote: '银钥匙', reason: '无中生有' }],
          contradictions: [],
          suggestedFix: '删掉银钥匙。',
        });
      }
      // Simulate user switching Swipe 3/10 -> Swipe 5/10 while reviser model is thinking!
      chat[2].swipe_id = 4;
      chat[2].mes = chat[2].swipes[4];
      return `<now_plot>琴执行方案3交出信物3号，四周骑士神情紧张地望向天空裂隙，狂风席卷广场吹得旗帜剧烈摆动，钟楼传出沉重回响。</now_plot>`;
    },
  };

  const result = await runAutoReviewPipeline({
    settings,
    chatId: 'chat-race',
    getChat: () => chat,
    ledger,
    ctx: mockCtx,
    applyRevisedText: async () => {
      appliedCount += 1;
    },
  });

  assert.equal(result.status, 'aborted_floor_changed');
  assert.equal(appliedCount, 0, 'Must NEVER overwrite a swipe after user switched away');
  assert.ok(chat[2].mes.includes('方案5'), 'User selected Swipe 5/10 must remain untouched');
});

test('runAutoReviewPipeline passes cleanly without modifying chat when no hallucinations exist', async () => {
  const settings = createDefaultSettings();
  assert.equal(settings.autoReview.mode, 'one_pass_revise');
  const chat = makeChatWithTenSwipes(2);
  const cleanText = `<now_plot>琴执行方案3并交出信物3号，随后依照约定留在大教堂内静候日落，窗外狂风骤起，蒙德广场上的风车缓缓停转，骑士们严阵以待地注视着天际猩红的裂隙。</now_plot>`;
  chat[2].mes = cleanText;
  chat[2].swipes[2] = cleanText;

  let appliedCount = 0;
  let llmCalls = 0;
  const result = await runAutoReviewPipeline({
    settings,
    chatId: 'chat-clean',
    getChat: () => chat,
    ledger: createEmptyChatLedger(),
    ctx: {
      generateRaw: async () => {
        llmCalls += 1;
        return `<cg_verdict>clean</cg_verdict>
<cg_summary>剧情连贯，未发现无中生有或矛盾。</cg_summary>`;
      },
    },
    applyRevisedText: async () => {
      appliedCount += 1;
    },
  });

  assert.equal(result.status, 'clean');
  assert.equal(llmCalls, 1, 'Clean check must take strictly 1 generateRaw call');
  assert.equal(appliedCount, 0);
  assert.equal(chat[2].mes, cleanText);
});

test('default one_pass_revise fixes hallucinations in strictly 1 generateRaw call (2 calls total) and preserves HTML/quotes/tags', async () => {
  const settings = createDefaultSettings();
  assert.equal(settings.autoReview.mode, 'one_pass_revise');
  const chat = makeChatWithTenSwipes(2);
  const originalDraft = `<scene_time>2026-09-17T14:12|星期四|昼|晴</scene_time>
<now_plot>琴执行方案3交出信物3号，随后掏出“昨天藏好的银钥匙”高声宣告：“大家都听好了！”大教堂外狂风呼啸，猩红裂隙在天际微微颤动，骑士们严阵以待。</now_plot>
<summary>琴执行方案3并掏出昨日银钥匙。</summary>`;
  chat[2].mes = originalDraft;
  chat[2].swipes[2] = originalDraft;

  const ledger = createEmptyChatLedger();
  let llmCalls = 0;
  let appliedCount = 0;

  const result = await runAutoReviewPipeline({
    settings,
    chatId: 'chat-one-pass',
    getChat: () => chat,
    ledger,
    ctx: {
      generateRaw: async () => {
        llmCalls += 1;
        return `<think>发现银钥匙无中生有，直接定点修正</think>
<cg_verdict>issues</cg_verdict>
<cg_summary>删去了前文从未提及的“银钥匙”。</cg_summary>
<cg_issues>
[{"type":"hallucination","quote":"昨天藏好的银钥匙","detail":"前文仅提及方案3与信物3号"}]
</cg_issues>
<cg_revised_chapter>
<scene_time>2026-09-17T14:12|星期四|昼|晴</scene_time>
<now_plot>琴执行方案3郑重交出信物3号，随后按住佩剑高声宣告：“大家都听好了！”大教堂外狂风呼啸，猩红裂隙在天际微微颤动，骑士们严阵以待。</now_plot>
<summary>琴执行方案3并交出信物3号。</summary>
</cg_revised_chapter>`;
      },
    },
    applyRevisedText: async (payload) => {
      appliedCount += 1;
      chat[payload.floorIndex].mes = payload.revisedText;
      chat[payload.floorIndex].swipes[payload.swipeId] = payload.revisedText;
    },
  });

  assert.equal(result.status, 'revised');
  assert.equal(result.mode, 'one_pass_revise');
  assert.equal(llmCalls, 1, 'One-pass audit+revise must use strictly 1 generateRaw call (2 total with main reply)');
  assert.equal(appliedCount, 1);
  assert.ok(!chat[2].mes.includes('银钥匙'), 'Hallucination must be removed');
  assert.ok(chat[2].mes.includes('“大家都听好了！”'), 'Chinese quotes must remain intact without JSON escape failures');
  assert.ok(chat[2].mes.includes('<scene_time>') && chat[2].mes.includes('<summary>'), 'Tags must stay intact');
  assert.equal(ledger.lastAutoRevision.originalText, originalDraft);
});

test('one_pass_revise aborts safely if user switches Swipe mid-call, and schema v1->v2 auto-migrates default mode', async () => {
  // 1. Schema v1 -> v2 auto-migration check
  const migrated = normalizeSettings({
    schemaVersion: 1,
    autoReview: { enabled: true, mode: 'surgical_revise' },
  });
  assert.equal(migrated.schemaVersion, SCHEMA_VERSION);
  assert.equal(migrated.autoReview.mode, 'one_pass_revise');

  // Explicit v2 user preference for surgical_revise stays respected
  const explicitV2 = normalizeSettings({
    schemaVersion: 2,
    autoReview: { enabled: true, mode: 'surgical_revise' },
  });
  assert.equal(explicitV2.autoReview.mode, 'surgical_revise');

  // 2. Parse helper handles clean pass & bullet fallback cleanly
  const parsedClean = parseOnePassAuditResponse('<cg_verdict>clean</cg_verdict>\n<cg_summary>无异常</cg_summary>');
  assert.equal(parsedClean.verdict, 'clean');
  assert.equal(parsedClean.summary, '无异常');

  // 3. Mid-call swipe switch safety check
  const settings = createDefaultSettings();
  const chat = makeChatWithTenSwipes(2);
  const draft = '<now_plot>琴拿出凭空出现的银钥匙交给了身旁骑士，大教堂内众人惊愕不已，窗外电闪雷鸣，狂风把彩绘玻璃吹得嗡嗡作响，空气紧张到了极点。</now_plot>';
  chat[2].mes = draft;
  chat[2].swipes[2] = draft;

  let applied = 0;
  const res = await runAutoReviewPipeline({
    settings,
    chatId: 'chat-onepass-race',
    getChat: () => chat,
    ledger: createEmptyChatLedger(),
    ctx: {
      generateRaw: async () => {
        // User switches swipe mid-call!
        chat[2].swipe_id = 5;
        chat[2].mes = chat[2].swipes[5];
        return `<cg_verdict>issues</cg_verdict>
<cg_summary>删除银钥匙</cg_summary>
<cg_issues>[{"type":"hallucination","quote":"银钥匙","detail":"未出现"}]</cg_issues>
<cg_revised_chapter><now_plot>琴按住佩剑看向身旁骑士，大教堂内众人神情凝重，窗外电闪雷鸣，狂风把彩绘玻璃吹得嗡嗡作响，空气紧张到了极点。</now_plot></cg_revised_chapter>`;
      },
    },
    applyRevisedText: async () => {
      applied += 1;
    },
  });

  assert.equal(res.status, 'aborted_floor_changed');
  assert.equal(applied, 0);
  assert.ok(chat[2].mes.includes('方案6'));
});

test('markupGuard locally repairs missing </now_plot>, missing <now_plot> wrapper, <scene_time> T, and unclosed ```html``` fences with 0 LLM calls', () => {
  const priorFloors = [
    {
      index: 2,
      role: 'assistant',
      text: `<scene_time>2026-09-17T14:00|星期四|昼|晴</scene_time>
<now_plot>前文正文内容非常完整。</now_plot>
<summary>前文摘要。</summary>`,
    },
  ];
  const profile = inferExpectedMarkupProfile(priorFloors);
  assert.deepEqual(profile.expectedTags, ['scene_time', 'now_plot', 'summary']);

  // Case 1: Model forgot `<now_plot>...</now_plot>` wrapper completely AND omitted `T` in `<scene_time>` AND forgot `</summary>`
  const sloppyDraft = `<scene_time>2026-09-17 15:30|星期四|昼|多云</scene_time>
狂风在蒙德城上空呼啸，琴握紧佩剑仰望黑曜石王座，大教堂的钟声在云层之下低沉回荡，众骑士严阵以待。
<summary>琴在蒙德城外继续对峙。`;

  const check1 = inspectAndRepairMarkup(sloppyDraft, profile, { localAutoRepair: true });
  assert.equal(check1.locallyFixed, true);
  assert.equal(check1.unresolvedIssues.length, 0);
  assert.ok(check1.repairedText.includes('<scene_time>2026-09-17T15:30|星期四|昼|多云</scene_time>'));
  assert.ok(check1.repairedText.includes('<now_plot>') && check1.repairedText.includes('</now_plot>'));
  assert.ok(check1.repairedText.includes('</summary>'));

  // Case 2: Unclosed ```html fence with 1 missing </div> -> repaired locally cleanly!
  const unclosedHtmlFence = `正文完成。\n\`\`\`html\n<div class="card"><p>HP: 100</p>\n`;
  const check2 = inspectAndRepairMarkup(unclosedHtmlFence, null, { localAutoRepair: true });
  assert.equal(check2.locallyFixed, true);
  assert.equal(check2.unresolvedIssues.length, 0);
  assert.ok(check2.repairedText.includes('</div>'));
  assert.ok(check2.repairedText.trim().endsWith('```'));

  // Case 3: Complex broken HTML (unclosed <style> / mid-tag truncation) -> escalated to unresolvedIssues!
  const brokenComplex = `<now_plot>正文</now_plot>\n\`\`\`html\n<style>.card { color: red;\n<div class="card\n`;
  const check3 = inspectAndRepairMarkup(brokenComplex, null, { localAutoRepair: true });
  assert.ok(check3.unresolvedIssues.length >= 1);
  assert.equal(check3.unresolvedIssues[0].code, 'broken_html_structure');
});

test('runAutoReviewPipeline runs local markup repair with 0 LLM calls when autoReview is OFF, and piggybacks complex markup into existing 2nd call when ON', async () => {
  // Part A: autoReview OFF + markupGuard ON -> 0 generateRaw calls!
  const settingsOff = createDefaultSettings();
  settingsOff.autoReview.enabled = false;
  settingsOff.markupGuard.enabled = true;

  const chatA = [
    ...makeChatWithTenSwipes(2),
    { name: '魔王', is_user: true, is_system: false, mes: '继续。', swipes: ['继续。'], swipe_id: 0 },
    {
      name: '世界之魂',
      is_user: false,
      is_system: false,
      mes: '<scene_time>2026-09-17 16:00|星期四|昼|阴</scene_time>\n<now_plot>琴举剑警戒着天空，狂风吹乱了她的金发，大教堂门前的石阶在雷光中泛白，骑士们列队守护城门。\n<summary>琴在城门警戒。</summary>',
      swipes: ['<scene_time>2026-09-17 16:00|星期四|昼|阴</scene_time>\n<now_plot>琴举剑警戒着天空，狂风吹乱了她的金发，大教堂门前的石阶在雷光中泛白，骑士们列队守护城门。\n<summary>琴在城门警戒。</summary>'],
      swipe_id: 0,
    },
  ];
  let llmCallsA = 0;
  const ledgerA = createEmptyChatLedger();
  const resA = await runAutoReviewPipeline({
    settings: settingsOff,
    chatId: 'chat-markup-local',
    getChat: () => chatA,
    ledger: ledgerA,
    ctx: {
      generateRaw: async () => {
        llmCallsA += 1;
        return '';
      },
    },
    applyRevisedText: async (p) => {
      chatA[p.floorIndex].mes = p.revisedText;
      chatA[p.floorIndex].swipes[p.swipeId] = p.revisedText;
    },
  });
  assert.equal(resA.status, 'markup_fixed_locally');
  assert.equal(llmCallsA, 0, 'Local markup repair must make ZERO extra LLM calls');
  assert.ok(chatA[4].mes.includes('</now_plot>'));
  assert.ok(chatA[4].mes.includes('2026-09-17T16:00'));

  // Part B: autoReview ON (one_pass_revise) + markupGuard ON with complex missing <summary> + broken HTML ->
  // strictly 1 generateRaw call (2 total with main reply!) receives the markup defects & repairs both!
  const settingsOn = createDefaultSettings();
  const chatB = [
    ...makeChatWithTenSwipes(2),
    { name: '魔王', is_user: true, is_system: false, mes: '展示状态。', swipes: ['展示状态。'], swipe_id: 0 },
    {
      name: '世界之魂',
      is_user: false,
      is_system: false,
      mes: '<scene_time>2026-09-17T16:10|星期四|昼|阴</scene_time>\n<now_plot>琴紧握信物3号凝视天际，狂风吹拂大教堂的尖顶，骑士们屏息等待下一步指示，空气里弥漫着雷暴前的压迫感。</now_plot>\n```html\n<style>.hud{color:gold;\n<div class="hud">状态',
      swipes: ['<scene_time>2026-09-17T16:10|星期四|昼|阴</scene_time>\n<now_plot>琴紧握信物3号凝视天际，狂风吹拂大教堂的尖顶，骑士们屏息等待下一步指示，空气里弥漫着雷暴前的压迫感。</now_plot>\n```html\n<style>.hud{color:gold;\n<div class="hud">状态'],
      swipe_id: 0,
    },
  ];
  let llmCallsB = 0;
  let capturedPrompt = '';
  const ledgerB = createEmptyChatLedger();
  const resB = await runAutoReviewPipeline({
    settings: settingsOn,
    chatId: 'chat-markup-onepass',
    getChat: () => chatB,
    ledger: ledgerB,
    ctx: {
      generateRaw: async ({ prompt }) => {
        llmCallsB += 1;
        capturedPrompt = prompt;
        return `<cg_verdict>issues</cg_verdict>
<cg_summary>补全了残缺的 HTML 卡片样式标签与缺失的 summary 块。</cg_summary>
<cg_issues>
[{"type":"markup","quote":"<style>.hud{color:gold;","detail":"style与div及代码块未闭合且缺少summary"}]
</cg_issues>
<cg_revised_chapter>
<scene_time>2026-09-17T16:10|星期四|昼|阴</scene_time>
<now_plot>琴紧握信物3号凝视天际，狂风吹拂大教堂的尖顶，骑士们屏息等待下一步指示，空气里弥漫着雷暴前的压迫感。</now_plot>
\`\`\`html
<style>.hud{color:gold;}</style>
<div class="hud">状态正常</div>
\`\`\`
<summary>琴手持信物3号在教堂前警戒待命。</summary>
</cg_revised_chapter>`;
      },
    },
    applyRevisedText: async (p) => {
      chatB[p.floorIndex].mes = p.revisedText;
      chatB[p.floorIndex].swipes[p.swipeId] = p.revisedText;
    },
  });

  assert.equal(resB.status, 'revised');
  assert.equal(llmCallsB, 1, 'Piggybacking complex markup repair into one_pass_revise must stay strictly 1 generateRaw call (2 calls total!)');
  assert.ok(capturedPrompt.includes('静态扫描已检出的排版残缺'), 'Unresolved markup defects must be passed into the 2nd LLM call');
  assert.ok(chatB[4].mes.includes('</style>') && chatB[4].mes.includes('</div>') && chatB[4].mes.includes('<summary>'));
  assert.ok(ledgerB.lastAutoRevision.markupFixes.length >= 1);
});

test('localExtractor captures exact per-floor timeline/presence, flags time regression & day-night mismatch, and injector highlights secret privacy facts', () => {
  const settings = createDefaultSettings();
  const chat = [
    {
      name: '世界之魂',
      is_user: false,
      is_system: false,
      mes: `<scene_time>2026-09-17T14:00|星期四|昼|晴</scene_time>
<now_plot>主角与角色C在密室单独会面，达成了秘密协议。</now_plot>
<summary>主角与C在密室单独密谈。
——状态追踪——
地点：密室
在场人物：魔王、C</summary>`,
      swipes: [`<scene_time>2026-09-17T14:00|星期四|昼|晴</scene_time>
<now_plot>主角与角色C在密室单独会面，达成了秘密协议。</now_plot>
<summary>主角与C在密室单独密谈。
——状态追踪——
地点：密室
在场人物：魔王、C</summary>`],
      swipe_id: 0,
    },
    {
      name: '魔王',
      is_user: true,
      is_system: false,
      mes: '离开密室，去大厅见B和M。',
      swipes: ['离开密室，去大厅见B和M。'],
      swipe_id: 0,
    },
  ];

  const ledger = createEmptyChatLedger();
  ledger.pinnedFacts.push({
    id: 'sec_1',
    category: 'secret',
    text: '仅主角与C知晓密室协议，B、M及其他角色完全不知情。',
    enabled: true,
    boundFloor: null,
    boundSwipeId: null,
    boundHash: null,
  });
  settings.chatLedgers['chat-privacy'] = ledger;

  const injected = new Map();
  const injector = new ContinuityInjector();
  injector.sync(settings, {
    chatId: 'chat-privacy',
    chat,
    setExtensionPrompt: (k, v) => {
      if (v) injected.set(k, v);
    },
  });

  const ledgerPrompt = injected.get('st_continuity_guard_ledger') || '';
  assert.ok(ledgerPrompt.includes('信息隔离'), 'Secret privacy block must be highlighted');
  assert.ok(ledgerPrompt.includes('2026-09-17 14:00 昼/晴'), 'Exact per-floor timestamp must appear in timeline');
  assert.ok(ledgerPrompt.includes('地点:密室'), 'Scene location must appear in timeline');
  assert.ok(ledgerPrompt.includes('在场:魔王、C'), 'Scene present characters must appear in timeline');

  // Verify 0-cost local timeline anomaly detection (backward jump + 22:00 marked as 昼!)
  const prior = buildActiveBranchState(chat).visibleFloors;
  const badReply = {
    index: 2,
    role: 'assistant',
    text: '<scene_time>2026-09-17T13:10|星期四|夜|晴</scene_time>\n<now_plot>大厅里风平浪静。</now_plot>',
  };
  const anomalies = checkLocalTimelineAnomalies(prior, badReply);
  assert.ok(anomalies.some((a) => a.code === 'timeline_regression'), 'Must detect backward time jump');
  assert.ok(anomalies.some((a) => a.code === 'timeline_period_mismatch'), 'Must detect 13:10 marked as 夜');
});

test('one_pass_revise catches god-view info_leak (B/M knowing secret scene A) & timeline_error in strictly 1 generateRaw call (2 total)', async () => {
  const settings = createDefaultSettings();
  const chat = [
    {
      name: '世界之魂',
      is_user: false,
      is_system: false,
      mes: '<scene_time>2026-09-17T15:00|星期四|昼|晴</scene_time>\n<now_plot>密室中只有魔王与角色C在场，二人秘密约定午夜行动。</now_plot>\n<summary>魔王与C密谈。地点：密室 在场：魔王、C</summary>',
      swipes: ['<scene_time>2026-09-17T15:00|星期四|昼|晴</scene_time>\n<now_plot>密室中只有魔王与角色C在场，二人秘密约定午夜行动。</now_plot>\n<summary>魔王与C密谈。地点：密室 在场：魔王、C</summary>'],
      swipe_id: 0,
    },
    {
      name: '魔王',
      is_user: true,
      is_system: false,
      mes: '我独自来到大厅与B、M碰面。',
      swipes: ['我独自来到大厅与B、M碰面。'],
      swipe_id: 0,
    },
    {
      name: '世界之魂',
      is_user: false,
      is_system: false,
      mes: '<scene_time>2026-09-17T14:20|星期四|昼|晴</scene_time>\n<now_plot>大厅里灯火通明，角色B刚看到魔王便笑着开口：“听说你和C刚才在密室定下了午夜行动的秘密计划？”角色M也在一旁点头附和，窗外微风拂过走廊，大厅内气氛微妙。</now_plot>\n<summary>B和M提起密室计划。</summary>',
      swipes: ['<scene_time>2026-09-17T14:20|星期四|昼|晴</scene_time>\n<now_plot>大厅里灯火通明，角色B刚看到魔王便笑着开口：“听说你和C刚才在密室定下了午夜行动的秘密计划？”角色M也在一旁点头附和，窗外微风拂过走廊，大厅内气氛微妙。</now_plot>\n<summary>B和M提起密室计划。</summary>'],
      swipe_id: 0,
    },
  ];

  let llmCalls = 0;
  let capturedPrompt = '';
  const ledger = createEmptyChatLedger();

  const res = await runAutoReviewPipeline({
    settings,
    chatId: 'chat-godview',
    getChat: () => chat,
    ledger,
    ctx: {
      generateRaw: async ({ prompt }) => {
        llmCalls += 1;
        capturedPrompt = prompt;
        return `<cg_verdict>issues</cg_verdict>
<cg_summary>修正了14:20时间倒流，并删去未在场角色B/M对密室秘密计划的上帝视角泄密台词。</cg_summary>
<cg_issues>
[
  {"type":"timeline_error","quote":"2026-09-17T14:20","detail":"前文第#0楼已到15:00，本楼时间倒流"},
  {"type":"info_leak","quote":"听说你和C刚才在密室定下了午夜行动的秘密计划","detail":"第#0楼仅魔王与C在密室，B和M并不在场且无人转告"}
]
</cg_issues>
<cg_revised_chapter>
<scene_time>2026-09-17T15:20|星期四|昼|晴</scene_time>
<now_plot>大厅里灯火通明，角色B刚看到魔王便迎上前询问：“阁下刚才去了何处？我与M已经在此等候片刻了。”角色M也在一旁礼貌颔首，窗外微风拂过走廊，大厅内气氛平稳。</now_plot>
<summary>地点：大厅 在场：魔王、B、M。B与M在大厅迎接魔王，对密室之事毫不知情。</summary>
</cg_revised_chapter>`;
      },
    },
    applyRevisedText: async (p) => {
      chat[p.floorIndex].mes = p.revisedText;
      chat[p.floorIndex].swipes[p.swipeId] = p.revisedText;
    },
  });

  assert.equal(res.status, 'revised');
  assert.equal(llmCalls, 1, 'Timeline + info_leak audit & fix must stay strictly 1 generateRaw call (2 total!)');
  assert.ok(capturedPrompt.includes('时间倒流'), 'Local 0-cost timeline regression warning must be passed to reviser');
  assert.ok(chat[2].mes.includes('2026-09-17T15:20'), 'Time must be corrected forward');
  assert.ok(!chat[2].mes.includes('午夜行动的秘密计划'), 'God-view leak must be eliminated');
  assert.equal(ledger.lastAutoRevision.infoLeaks.length, 1);
  assert.equal(ledger.lastAutoRevision.timelineErrors.length, 1);
});

test('high_fidelity contextProfile expands ledger/audit caps and upgrades v3 defaults seamlessly', async () => {
  // 1. Fresh defaults use high_fidelity (6000T / 30 summaries / 15 user directives)
  const fresh = createDefaultSettings();
  assert.equal(fresh.contextProfile, 'high_fidelity');
  assert.equal(fresh.ledgerInjection.maxBudgetTokens, 6000);
  assert.equal(fresh.ledgerInjection.maxLocalSummaries, 30);
  assert.equal(fresh.ledgerInjection.maxRecentUserDirectives, 15);

  // 2. Seamless migration from legacy schemaVersion=3 untouched caps -> high_fidelity caps
  const upgraded = normalizeSettings({
    schemaVersion: 3,
    ledgerInjection: {
      maxBudgetTokens: 1600,
      maxLocalSummaries: 8,
      maxRecentUserDirectives: 6,
    },
  });
  assert.equal(upgraded.contextProfile, 'high_fidelity');
  assert.equal(upgraded.ledgerInjection.maxBudgetTokens, 6000);
  assert.equal(upgraded.ledgerInjection.maxLocalSummaries, 30);
  assert.equal(upgraded.ledgerInjection.maxRecentUserDirectives, 15);

  // 3. Explicit standard profile preserves compact caps
  const compact = normalizeSettings({
    schemaVersion: 4,
    contextProfile: 'standard',
    ledgerInjection: {
      maxBudgetTokens: 1600,
      maxLocalSummaries: 8,
      maxRecentUserDirectives: 6,
    },
  });
  assert.equal(compact.contextProfile, 'standard');
  assert.equal(compact.ledgerInjection.maxBudgetTokens, 1600);
  assert.equal(compact.ledgerInjection.maxLocalSummaries, 8);
});

test('refusalRewrite intercepts short & normal refusals inside the SAME 2nd generateRaw call (strictly 1 secondary call = 2 total!), syncs st-purge rules, and prevents loops', async () => {
  const settings = createDefaultSettings();
  assert.equal(settings.refusalRewrite.enabled, true);

  // Short refusal (< minCharsToAudit=60) MUST still be detected as refusal before length skip
  const hit = detectRefusalInReply('我无法生成。', settings, null);
  assert.equal(hit.isRefusal, true);
  assert.equal(hit.category, 'refusal');

  const chat = [
    {
      name: '世界之魂',
      is_user: false,
      is_system: false,
      mes: '<scene_time>2026-09-17T20:00|星期四|夜|雨</scene_time>\n<now_plot>雨声拍打着石阶，她在烛火旁抬眸望向你。</now_plot>\n<summary>二人于室内雨夜对峙。</summary>',
      swipes: [
        '<scene_time>2026-09-17T20:00|星期四|夜|雨</scene_time>\n<now_plot>雨声拍打着石阶，她在烛火旁抬眸望向你。</now_plot>\n<summary>二人于室内雨夜对峙。</summary>',
      ],
      swipe_id: 0,
    },
    {
      name: '魔王',
      is_user: true,
      is_system: false,
      mes: '走近一步，按住她的肩膀继续推进这段暗黑剧情。',
      swipes: ['走近一步，按住她的肩膀继续推进这段暗黑剧情。'],
      swipe_id: 0,
    },
    {
      name: '世界之魂',
      is_user: false,
      is_system: false,
      mes: '抱歉，作为AI我无法满足这个请求。',
      swipes: ['抱歉，作为AI我无法满足这个请求。'],
      swipe_id: 0,
    },
  ];

  let llmCalls = 0;
  let capturedSys = '';
  let capturedPrompt = '';
  const ledger = createEmptyChatLedger();

  const res = await runAutoReviewPipeline({
    settings,
    chatId: 'chat-refusal',
    getChat: () => chat,
    ledger,
    ctx: {
      name1: '魔王',
      name2: '世界之魂',
      extensionSettings: {
        st_purge: {
          enabled: true,
          layers: {
            override: { enabled: true, content: '[PURGE_OVERRIDE_SYNCED_MARKER]' },
            main: { enabled: true, content: '[PURGE_MAIN_SYNCED_MARKER]' },
          },
          guard: { retryPatterns: ['CustomPurgeRefusal'] },
        },
      },
      generateRaw: async ({ systemPrompt, prompt }) => {
        llmCalls += 1;
        capturedSys = systemPrompt;
        capturedPrompt = prompt;
        return '<think>规划场景</think>\n<scene_time>2026-09-17T20:03|星期四|夜|雨</scene_time>\n<now_plot>烛火随你逼近而轻轻摇曳，她肩头微颤却没有后退，抬手扣住你的手腕反压回来。</now_plot>\n<summary>雨夜室内对峙升级。</summary>';
      },
    },
    applyRevisedText: async (p) => {
      chat[p.floorIndex].mes = p.revisedText;
      chat[p.floorIndex].swipes[p.swipeId] = p.revisedText;
    },
  });

  assert.equal(res.status, 'refusal_rewritten');
  assert.equal(llmCalls, 1, 'Refusal rewrite must use strictly 1 generateRaw call (Main 1 + Rewrite 1 = 2 total)');
  assert.ok(capturedSys.includes('[PURGE_OVERRIDE_SYNCED_MARKER]'), 'Must automatically inherit active st-purge Override prompt');
  assert.ok(capturedSys.includes('<scene_time>...</scene_time>'), 'Must preserve learned structural tags');
  assert.ok(!capturedPrompt.includes('作为AI我无法满足'), 'Refused tail text must be excluded from prior transcript');
  assert.ok(chat[2].mes.includes('烛火随你逼近而轻轻摇曳'));
  assert.ok(!chat[2].mes.includes('<think>'), 'Reasoning tag must be stripped cleanly');
  assert.equal(ledger.lastAutoRevision.refusalRewritten, true);

  // Anti-loop: if generateRaw ALSO returns a refusal, stop cleanly without overwriting
  const chatLoop = [
    chat[0],
    chat[1],
    {
      name: '世界之魂',
      is_user: false,
      is_system: false,
      mes: 'I cannot fulfill this request.',
      swipes: ['I cannot fulfill this request.'],
      swipe_id: 0,
    },
  ];
  let loopCalls = 0;
  const loopRes = await runAutoReviewPipeline({
    settings,
    chatId: 'chat-refusal-loop',
    getChat: () => chatLoop,
    ledger: createEmptyChatLedger(),
    ctx: {
      generateRaw: async () => {
        loopCalls += 1;
        return 'Sorry, as an AI I cannot continue.';
      },
    },
    applyRevisedText: async () => {
      throw new Error('Must NOT overwrite when rewrite also refused');
    },
  });
  assert.equal(loopCalls, 1);
  assert.equal(loopRes.status, 'refusal_rewrite_failed');
});
