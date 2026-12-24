import test from 'node:test';
import assert from 'node:assert/strict';

import {
  createDefaultSettings,
  createEmptyChatLedger,
} from '../src/defaults.js';
import {
  buildActiveBranchState,
  reconcileLedgerWithBranch,
  saveDistilledFactsToLedger,
} from '../src/activeBranch.js';
import { extractLocalContinuitySnapshot } from '../src/localExtractor.js';
import { ContinuityInjector } from '../src/injector.js';
import { distillActiveBranchFacts, auditLatestReply } from '../src/auditor.js';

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
  const chatOnSwipe3 = makeChatWithTenSwipes(2); // 0-based index 2 => Swipe 3/10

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

test('regenerating the tail AI floor excludes that tail floor from Continuity Ledger during generation', () => {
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
  const regenReport = injector.sync(settings, ctx, { isRegenerating: true });
  assert.equal(regenReport.branchState.excludedTailFloorIndex, 2);

  const ledgerText = injected.get('st_continuity_guard_ledger') || '';
  assert.ok(ledgerText.includes('日落前不许离开大教堂'), 'Prior floor #1 must stay visible');
  assert.ok(!ledgerText.includes('信物10号'), 'Rejected tail floor #2 must be excluded during regenerate');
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
