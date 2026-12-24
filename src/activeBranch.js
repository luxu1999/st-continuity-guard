/**
 * Swipe-Aware Active Branch Engine (`activeBranch.js`)
 *
 * Guarantees that when ANY message floor has been regenerated multiple times (e.g. 10 swipes),
 * Continuity Guard reads, extracts, caches, and injects ONLY the currently selected active swipe —
 * NEVER rejected/non-selected swipes, and NEVER stale AI facts from a previous swipe after the user
 * clicks `<` / `>`, edits, or deletes a floor.
 */

import { fnv1aHash } from './defaults.js';

/**
 * Resolves the exact currently-active text & swipe metadata for a single SillyTavern chat message.
 * Strictly ignores all non-selected entries in `msg.swipes`.
 */
export function getActiveSwipeInfo(msg) {
  const hasSwipes = Array.isArray(msg?.swipes) && msg.swipes.length > 0;
  const swipeCount = hasSwipes ? msg.swipes.length : 1;
  let swipeId = 0;
  if (hasSwipes && typeof msg?.swipe_id === 'number' && Number.isInteger(msg.swipe_id)) {
    swipeId = Math.max(0, Math.min(msg.swipes.length - 1, msg.swipe_id));
  }

  // Both Rust-SillyTavern and Official SillyTavern keep `msg.mes` synchronized with `swipes[swipe_id]`.
  // Prefer `msg.mes` when present as a string so in-place edits are immediately reflected;
  // fall back to `swipes[swipeId]` if `mes` is absent.
  let text = '';
  if (typeof msg?.mes === 'string' && msg.mes.length > 0) {
    text = msg.mes;
  } else if (hasSwipes && typeof msg.swipes[swipeId] === 'string') {
    text = msg.swipes[swipeId];
  } else {
    text = String(msg?.mes ?? '');
  }

  return {
    swipeId,
    swipeCount,
    text,
    hash: fnv1aHash(text),
  };
}

export function makeFloorSwipeKey(floorIndex, swipeId, hash) {
  return `${floorIndex}:${swipeId}:${hash}`;
}

/**
 * Builds the canonical active-branch snapshot for the entire chat.
 *
 * @param {Array} chat - `ctx.chat` message array
 * @param {{ excludeTailAssistant?: boolean }} [opts]
 */
export function buildActiveBranchState(chat, opts = {}) {
  const list = Array.isArray(chat) ? chat : [];
  const excludeTailAssistant = Boolean(opts.excludeTailAssistant);

  const lastIdx = list.length - 1;
  const lastMsg = lastIdx >= 0 ? list[lastIdx] : null;
  const shouldDropTail =
    excludeTailAssistant &&
    lastMsg &&
    !lastMsg.is_user &&
    !lastMsg.is_system;

  const floors = [];
  const floorMap = new Map();
  const multiSwipeFloors = [];

  for (let i = 0; i < list.length; i += 1) {
    if (shouldDropTail && i === lastIdx) continue;
    const msg = list[i];
    if (!msg) continue;
    const isHidden = Boolean(msg.is_system);
    const role = isHidden ? 'system' : msg.is_user ? 'user' : 'assistant';
    const active = getActiveSwipeInfo(msg);

    const floor = {
      index: i,
      role,
      name: String(msg.name || (role === 'user' ? 'User' : 'Assistant')),
      isHidden,
      swipeId: active.swipeId,
      swipeCount: active.swipeCount,
      text: active.text,
      hash: active.hash,
      swipeKey: makeFloorSwipeKey(i, active.swipeId, active.hash),
    };
    floors.push(floor);
    floorMap.set(i, floor);
    if (!isHidden && role === 'assistant' && active.swipeCount > 1) {
      multiSwipeFloors.push(floor);
    }
  }

  const visibleFloors = floors.filter((f) => !f.isHidden);
  const fingerprintRaw = visibleFloors.map((f) => f.swipeKey).join('|');
  const branchFingerprint = fnv1aHash(fingerprintRaw);

  return {
    totalRawFloors: list.length,
    excludedTailFloorIndex: shouldDropTail ? lastIdx : null,
    floors,
    visibleFloors,
    floorMap,
    multiSwipeFloors,
    branchFingerprint,
  };
}

/**
 * Checks whether a single provenance-tagged fact matches the current active branch.
 * If the fact came from floor `F` (or depends on floor `F`), and floor `F` now has a different
 * `swipeId` or `hash` (or was deleted / hidden / excluded during regeneration), returns `{ valid: false, reason }`.
 */
export function evaluateFactProvenance(fact, branchState, strictSwipeIsolation = true) {
  if (!fact || fact.enabled === false) {
    return { valid: false, reason: '已手动关闭' };
  }
  const floorIdx =
    typeof fact.sourceFloor === 'number'
      ? fact.sourceFloor
      : typeof fact.boundFloor === 'number'
        ? fact.boundFloor
        : null;

  if (floorIdx === null) {
    return { valid: true, reason: '' };
  }

  const curFloor = branchState.floorMap.get(floorIdx);
  if (!curFloor) {
    if (branchState.excludedTailFloorIndex === floorIdx) {
      return { valid: false, reason: `第 #${floorIdx} 楼正在重新生成，已自动隔离旧版事实` };
    }
    return { valid: false, reason: `来源楼层 #${floorIdx} 已被删除` };
  }
  if (curFloor.isHidden) {
    return { valid: false, reason: `来源楼层 #${floorIdx} 已被隐藏` };
  }
  if (!strictSwipeIsolation) {
    return { valid: true, reason: '' };
  }

  const expectedSwipeId =
    typeof fact.sourceSwipeId === 'number'
      ? fact.sourceSwipeId
      : typeof fact.boundSwipeId === 'number'
        ? fact.boundSwipeId
        : null;
  const expectedHash = fact.sourceHash || fact.boundHash || null;

  if (expectedSwipeId !== null && curFloor.swipeId !== expectedSwipeId) {
    return {
      valid: false,
      reason: `第 #${floorIdx} 楼已从 Swipe ${expectedSwipeId + 1} 切换至 ${curFloor.swipeId + 1}/${curFloor.swipeCount}，已自动屏蔽旧版本事实`,
    };
  }
  if (expectedHash && curFloor.hash !== expectedHash) {
    return {
      valid: false,
      reason: `第 #${floorIdx} 楼正文已变更，已自动屏蔽过期事实`,
    };
  }
  return { valid: true, reason: '' };
}

/**
 * Reconciles a chat's stored ledger (`aiFacts`, `pinnedFacts`, `branchArchive`) against the live
 * `branchState`:
 *   - Detects any previously covered floor whose active `swipeId` or `hash` changed (or was deleted).
 *   - Quarantines AI facts originating from (or after) a diverged floor so rejected swipes NEVER leak.
 *   - Restores archived AI facts if the user switches BACK to a previously distilled swipe!
 *
 * Pure function (does not mutate `ledger` unless `commitToLedger` is called).
 */
export function reconcileLedgerWithBranch(ledger, branchState, strictSwipeIsolation = true) {
  const activePinned = [];
  const quarantinedPinned = [];

  for (const pf of ledger?.pinnedFacts || []) {
    const check = evaluateFactProvenance(pf, branchState, strictSwipeIsolation);
    if (check.valid) activePinned.push(pf);
    else quarantinedPinned.push({ fact: pf, reason: check.reason });
  }

  // Detect earliest floor where the active swipe diverged from the AI ledger's covered snapshot
  const divergedFloors = [];
  let earliestDivergence = Infinity;
  const covered = ledger?.aiCoveredFloors || {};
  for (const [idxStr, snap] of Object.entries(covered)) {
    const idx = Number(idxStr);
    if (!Number.isInteger(idx)) continue;
    const cur = branchState.floorMap.get(idx);
    if (!cur || cur.isHidden) {
      divergedFloors.push({
        index: idx,
        expectedSwipeId: snap?.swipeId ?? 0,
        actualSwipeId: null,
        actualSwipeCount: 0,
        reason:
          branchState.excludedTailFloorIndex === idx
            ? '正在重新生成该楼层'
            : '楼层已删除或隐藏',
      });
      if (idx < earliestDivergence) earliestDivergence = idx;
    } else if (
      strictSwipeIsolation &&
      ((typeof snap?.swipeId === 'number' && cur.swipeId !== snap.swipeId) ||
        (snap?.hash && cur.hash !== snap.hash))
    ) {
      divergedFloors.push({
        index: idx,
        expectedSwipeId: snap?.swipeId ?? 0,
        actualSwipeId: cur.swipeId,
        actualSwipeCount: cur.swipeCount,
        reason: `Swipe 已切换（${(snap?.swipeId ?? 0) + 1} → ${cur.swipeId + 1}/${cur.swipeCount}）`,
      });
      if (idx < earliestDivergence) earliestDivergence = idx;
    }
  }

  // Collect active AI facts: keep live aiFacts that remain valid on current branch,
  // AND check `branchArchive` to restore facts for any floor whose current swipeKey was previously archived!
  const activeAi = [];
  const quarantinedAi = [];
  const seenText = new Set();

  for (const af of ledger?.aiFacts || []) {
    const check = evaluateFactProvenance(af, branchState, strictSwipeIsolation);
    if (!check.valid) {
      quarantinedAi.push({ fact: af, reason: check.reason });
      continue;
    }
    // If an earlier floor diverged (e.g. user changed floor #6's swipe), any AI fact whose
    // sourceFloor is unknown (null) might depend on the old branch — quarantine it safely!
    if (strictSwipeIsolation && earliestDivergence < Infinity && af.sourceFloor === null) {
      quarantinedAi.push({
        fact: af,
        reason: `第 #${earliestDivergence} 楼已切换分支，未标明来源楼层的旧 AI 摘要已自动屏蔽`,
      });
      continue;
    }
    if (
      strictSwipeIsolation &&
      earliestDivergence < Infinity &&
      typeof af.sourceFloor === 'number' &&
      af.sourceFloor > earliestDivergence
    ) {
      // Later floors still exist in chat (only the earlier floor changed swipe); keep their own facts
      // only if their own hash still matches, which already passed `check.valid`.
    }
    const normKey = `${af.category}::${af.text}`;
    if (!seenText.has(normKey)) {
      seenText.add(normKey);
      activeAi.push(af);
    }
  }

  // Restore any archived facts matching currently active `floor.swipeKey`
  const archive = ledger?.branchArchive || {};
  let restoredFromArchive = 0;
  for (const floor of branchState.visibleFloors) {
    const archivedList = archive[floor.swipeKey];
    if (!Array.isArray(archivedList) || archivedList.length === 0) continue;
    for (const af of archivedList) {
      if (!af || af.enabled === false || !af.text) continue;
      const normKey = `${af.category}::${af.text}`;
      if (!seenText.has(normKey)) {
        seenText.add(normKey);
        activeAi.push(af);
        restoredFromArchive += 1;
      }
    }
  }

  return {
    activePinned,
    quarantinedPinned,
    activeAi,
    quarantinedAi,
    divergedFloors,
    restoredFromArchive,
  };
}

/**
 * Persists a freshly AI-distilled set of facts onto `ledger`, stamping each floor's active
 * `(swipeId, hash)` provenance and indexing into `branchArchive` so switching swipes back-and-forth
 * remembers each swipe's exact facts cleanly with zero leakage.
 */
export function saveDistilledFactsToLedger(ledger, branchState, distilledFacts) {
  const nowIso = new Date().toISOString();
  const nextCovered = {};
  for (const floor of branchState.visibleFloors) {
    nextCovered[String(floor.index)] = {
      swipeId: floor.swipeId,
      hash: floor.hash,
    };
  }

  const stampedFacts = [];
  const nextArchive = { ...(ledger.branchArchive || {}) };

  // Group newly distilled facts by their floor's active swipeKey
  const bySwipeKey = new Map();

  for (let i = 0; i < (distilledFacts || []).length; i += 1) {
    const item = distilledFacts[i];
    if (!item || typeof item.text !== 'string' || !item.text.trim()) continue;

    let floorIdx = typeof item.sourceFloor === 'number' && Number.isInteger(item.sourceFloor)
      ? item.sourceFloor
      : null;
    if (floorIdx !== null && !branchState.floorMap.has(floorIdx)) {
      floorIdx = null;
    }
    // If LLM omitted floor index, anchor to the latest visible floor so swipe invalidation still works cleanly
    if (floorIdx === null && branchState.visibleFloors.length > 0) {
      floorIdx = branchState.visibleFloors[branchState.visibleFloors.length - 1].index;
    }

    const floor = floorIdx !== null ? branchState.floorMap.get(floorIdx) : null;
    const stamped = {
      id: item.id || `ai_${floorIdx ?? 'g'}_${i}_${Date.now()}`,
      category: String(item.category || 'world'),
      text: item.text.trim(),
      enabled: true,
      sourceFloor: floor ? floor.index : null,
      sourceSwipeId: floor ? floor.swipeId : null,
      sourceHash: floor ? floor.hash : null,
      updatedAt: nowIso,
    };
    stampedFacts.push(stamped);

    if (floor) {
      if (!bySwipeKey.has(floor.swipeKey)) bySwipeKey.set(floor.swipeKey, []);
      bySwipeKey.get(floor.swipeKey).push(stamped);
    }
  }

  for (const [swipeKey, items] of bySwipeKey.entries()) {
    nextArchive[swipeKey] = items;
  }

  // Cap archive size per chat at 60 swipe snapshots (FIFO eviction) to keep extensionSettings lean
  const archiveKeys = Object.keys(nextArchive);
  if (archiveKeys.length > 60) {
    for (const oldKey of archiveKeys.slice(0, archiveKeys.length - 60)) {
      delete nextArchive[oldKey];
    }
  }

  ledger.aiFacts = stampedFacts;
  ledger.aiCoveredFloors = nextCovered;
  ledger.branchArchive = nextArchive;
  ledger.lastDistilledAt = nowIso;
  ledger.lastDistilledFloorCount = branchState.visibleFloors.length;
  return stampedFacts;
}
