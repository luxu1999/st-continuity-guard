/**
 * st-continuity-guard — SillyTavern Extension Entrypoint
 *
 * Keeps AI grounded in prior story facts, prevents confabulation (无中生有),
 * and strictly tracks ONLY the user's currently selected Swipe on every floor —
 * even if a message was regenerated 10+ times and switched back and forth.
 *
 * Zero external runtime dependencies — compatible with both Official SillyTavern
 * and Rust-SillyTavern (Windows .exe & Android .apk).
 */

import {
  SETTINGS_KEY,
  SCHEMA_VERSION,
  PROMPT_POSITION,
  PROMPT_ROLE,
  POSITION_LABELS,
  ROLE_LABELS,
  FACT_CATEGORIES,
  DEFAULT_CONTINUITY_PROTOCOL,
  createEmptyChatLedger,
  normalizeChatLedger,
  normalizeSettings,
} from './src/defaults.js';
import { ContinuityInjector } from './src/injector.js';
import { distillActiveBranchFacts, auditLatestReply } from './src/auditor.js';
import { runContinuityDiagnostics } from './src/diagnostics.js';
import { openContinuityInspectorModal } from './src/inspector.js';

const ROOT_ID = 'st_continuity_guard_settings';
const MENU_INSPECT_ID = 'st_cg_menu_inspect';
const MENU_DISTILL_ID = 'st_cg_menu_distill';
const MENU_AUDIT_ID = 'st_cg_menu_audit';

function esc(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function getContextSafe() {
  try {
    return window.SillyTavern?.getContext?.() || null;
  } catch {
    return null;
  }
}

function notify(level, msg) {
  const t = window.toastr;
  if (t && typeof t[level] === 'function') {
    t[level](msg, 'Continuity Guard');
  } else {
    console.info(`[st-continuity-guard][${level}] ${msg}`);
  }
}

function fillComposerInput(text) {
  const ta = document.getElementById('send_textarea');
  if (!ta) return false;
  const nativeSetter = Object.getOwnPropertyDescriptor(
    window.HTMLTextAreaElement.prototype,
    'value',
  )?.set;
  if (nativeSetter) {
    nativeSetter.call(ta, text);
  } else {
    ta.value = text;
  }
  ta.dispatchEvent(new Event('input', { bubbles: true }));
  ta.focus();
  return true;
}

class ContinuityGuardApp {
  constructor() {
    this.injector = new ContinuityInjector();
    this.activeTab = 'ledger';
    this.settings = null;
    this.rootEl = null;
    this.bodyEl = null;
    this.busyDistill = false;
    this.busyAudit = false;
    this.lastDiag = null;
    this.initialized = false;
  }

  getSettings() {
    const ctx = getContextSafe();
    const bag = ctx?.extensionSettings || window.__RST_ST_SHIM__?.extension_settings;
    if (bag && typeof bag === 'object') {
      if (!bag[SETTINGS_KEY]) {
        bag[SETTINGS_KEY] = normalizeSettings(null);
        this._needsInitialPersist = true;
      } else if (!this.settings) {
        const prevSchema = Number(bag[SETTINGS_KEY]?.schemaVersion) || 0;
        bag[SETTINGS_KEY] = normalizeSettings(bag[SETTINGS_KEY]);
        if (prevSchema < SCHEMA_VERSION) this._needsInitialPersist = true;
      }
      this.settings = bag[SETTINGS_KEY];
      return this.settings;
    }
    if (!this.settings) this.settings = normalizeSettings(null);
    return this.settings;
  }

  saveSettings() {
    const ctx = getContextSafe();
    const bag = ctx?.extensionSettings || window.__RST_ST_SHIM__?.extension_settings;
    if (bag && this.settings) {
      bag[SETTINGS_KEY] = this.settings;
    }
    try {
      ctx?.saveSettingsDebounced?.();
    } catch {
      // ignore
    }
  }

  getOrCreateChatLedger(chatId) {
    const s = this.getSettings();
    if (!chatId) return createEmptyChatLedger();
    if (!s.chatLedgers[chatId]) {
      s.chatLedgers[chatId] = createEmptyChatLedger();
    } else {
      s.chatLedgers[chatId] = normalizeChatLedger(s.chatLedgers[chatId]);
    }
    return s.chatLedgers[chatId];
  }

  syncInjection(opts = {}) {
    const ctx = getContextSafe();
    const s = this.getSettings();
    const report = this.injector.sync(s, ctx, opts);
    this.updateHeaderSummary();
    return report;
  }

  async openInspector() {
    const report = this.syncInjection();
    await openContinuityInspectorModal(report);
  }

  async handleDistillActiveBranch({ silent = false } = {}) {
    if (this.busyDistill) return null;
    const ctx = getContextSafe();
    const chatId = ctx?.chatId ? String(ctx.chatId) : '';
    const chat = Array.isArray(ctx?.chat) ? ctx.chat : [];
    if (!chatId || chat.length === 0) {
      if (!silent) notify('warning', '请先打开一个包含对话内容的聊天记录。');
      return null;
    }
    this.busyDistill = true;
    this.renderBody();
    try {
      const ledger = this.getOrCreateChatLedger(chatId);
      const { facts, branchState } = await distillActiveBranchFacts({ chat, ledger, ctx });
      this.saveSettings();
      this.syncInjection();
      if (!silent) {
        notify(
          'success',
          `已按当前选定分支（${branchState.visibleFloors.length} 楼）提炼 ${facts.length} 条硬事实并绑定 Swipe 指纹。`,
        );
      }
      return facts;
    } catch (err) {
      if (!silent) notify('error', `AI 整理账本失败：${err?.message || String(err)}`);
      return null;
    } finally {
      this.busyDistill = false;
      this.renderBody();
    }
  }

  async handleAuditLatest() {
    if (this.busyAudit) return null;
    const ctx = getContextSafe();
    const chatId = ctx?.chatId ? String(ctx.chatId) : '';
    const chat = Array.isArray(ctx?.chat) ? ctx.chat : [];
    if (!chatId || chat.length === 0) {
      notify('warning', '请先打开一个包含 AI 回复的聊天记录。');
      return null;
    }
    this.busyAudit = true;
    this.activeTab = 'audit';
    this.renderTabs();
    this.renderBody();
    try {
      const ledger = this.getOrCreateChatLedger(chatId);
      const result = await auditLatestReply({ chat, ledger, ctx });
      this.saveSettings();
      if (result.verdict === 'clean') {
        notify('success', `第 #${result.targetFloorIndex} 楼核查通过：${result.summary}`);
      } else {
        notify('warning', `第 #${result.targetFloorIndex} 楼发现疑似幻觉或矛盾，请查看核查面板。`);
      }
      return result;
    } catch (err) {
      notify('error', `连续性核查失败：${err?.message || String(err)}`);
      return null;
    } finally {
      this.busyAudit = false;
      this.renderBody();
    }
  }

  async handleRunDiagnostics() {
    const ctx = getContextSafe();
    const report = this.syncInjection();
    this.lastDiag = await runContinuityDiagnostics({
      settings: this.getSettings(),
      report,
      ctx,
    });
    this.activeTab = 'diagnostics';
    this.renderTabs();
    this.renderBody();
    return this.lastDiag;
  }

  init() {
    if (this.initialized) return;
    this.initialized = true;

    this.getSettings();
    if (this._needsInitialPersist) {
      this._needsInitialPersist = false;
      this.saveSettings();
    }

    this.mountSettingsDrawer();
    this.mountExtensionsMenuShortcuts();
    this.bindHostEvents();
    this.registerSlashCommands();
    this.syncInjection();
  }

  bindHostEvents() {
    const ctx = getContextSafe();
    const es = ctx?.eventSource;
    const ev = ctx?.eventTypes || {};
    if (!es || typeof es.on !== 'function') return;

    const refresh = () => {
      this.syncInjection({ isRegenerating: false });
      if (this.bodyEl) this.renderBody();
    };

    for (const evtName of [
      ev.APP_READY || 'app_ready',
      ev.SETTINGS_LOADED || 'settings_loaded',
      ev.CHAT_LOADED || 'chatLoaded',
      ev.CHAT_CHANGED || 'chat_id_changed',
      ev.MESSAGE_SENT || 'message_sent',
      ev.MESSAGE_EDITED || 'message_edited',
      ev.MESSAGE_DELETED || 'message_deleted',
      ev.MESSAGE_SWIPED || 'message_swiped',
      ev.MESSAGE_RECEIVED || 'message_received',
    ]) {
      es.on(evtName, refresh);
    }

    // Critical Swipe Hygiene: when regenerating the tail AI floor, exclude that tail floor
    // from the Continuity Ledger during THIS generation so the rejected swipe never leaks back!
    es.on(ev.GENERATION_STARTED || 'generation_started', (mode) => {
      const isRegen = mode === 'regenerate' || mode === 'swipe';
      this.syncInjection({ isRegenerating: isRegen });
    });

    es.on(ev.GENERATION_STOPPED || 'generation_stopped', () => {
      refresh();
    });

    es.on(ev.GENERATION_ENDED || 'generation_ended', () => {
      const report = this.syncInjection({ isRegenerating: false });
      if (this.bodyEl) this.renderBody();

      // Optional auto-distill every N new floors (off by default: everyNFloors === 0)
      const s = this.getSettings();
      const interval = Number(s.autoDistill?.everyNFloors) || 0;
      if (
        interval > 0 &&
        report.allowed &&
        report.chatId &&
        !this.busyDistill
      ) {
        const ledger = this.getOrCreateChatLedger(report.chatId);
        const curCount = report.branchState?.visibleFloors?.length ?? 0;
        const prevCount = Number(ledger.lastDistilledFloorCount) || 0;
        if (curCount >= interval && curCount - prevCount >= interval) {
          void this.handleDistillActiveBranch({ silent: true });
        }
      }
    });
  }

  registerSlashCommands() {
    const ctx = getContextSafe();
    const reg = ctx?.registerSlashCommand;
    if (typeof reg !== 'function') return;

    reg('cg-inspect', async () => {
      await this.openInspector();
      return '已打开 Continuity Guard 注入检查器';
    });

    reg('cg-distill', async () => {
      const facts = await this.handleDistillActiveBranch();
      return facts ? `已整理 ${facts.length} 条前文事实` : '未完成整理';
    });

    reg('cg-audit', async () => {
      const res = await this.handleAuditLatest();
      return res ? res.summary : '未完成核查';
    });

    reg('cg-pin', (_args, value) => {
      const text = String(value ?? '').trim();
      const liveCtx = getContextSafe();
      const chatId = liveCtx?.chatId ? String(liveCtx.chatId) : '';
      if (!chatId) {
        notify('warning', '请先打开一个聊天后再锁定事实。');
        return '未打开聊天';
      }
      if (!text) {
        notify('info', '用法：/cg-pin 琴左手昨日被魔物划伤，目前绑着绷带');
        return '请输入要锁定的事实内容';
      }
      const ledger = this.getOrCreateChatLedger(chatId);
      ledger.pinnedFacts.unshift({
        id: `pin_${Date.now()}`,
        category: 'world',
        text,
        enabled: true,
        boundFloor: null,
        boundSwipeId: null,
        boundHash: null,
        createdAt: new Date().toISOString(),
      });
      this.saveSettings();
      this.syncInjection();
      this.renderBody();
      notify('success', `已锁定既定事实：${text}`);
      return `已锁定：${text}`;
    });
  }

  mountExtensionsMenuShortcuts() {
    const menu = document.getElementById('extensionsMenu');
    if (!menu) return;

    const addItem = (id, icon, label, handler) => {
      if (document.getElementById(id)) return;
      const item = document.createElement('div');
      item.id = id;
      item.className = 'list-group-item';
      item.innerHTML = `<i class="${icon} extensionsMenuExtensionButton"></i><span>${esc(label)}</span>`;
      item.addEventListener('click', handler);
      menu.appendChild(item);
    };

    addItem(MENU_INSPECT_ID, 'fa-solid fa-eye', '连续性守护 · 查看注入事实', () => {
      void this.openInspector();
    });
    addItem(MENU_DISTILL_ID, 'fa-solid fa-wand-magic-sparkles', '连续性守护 · AI 整理当前分支账本', () => {
      void this.handleDistillActiveBranch();
    });
    addItem(MENU_AUDIT_ID, 'fa-solid fa-magnifying-glass-chart', '连续性守护 · 核查最新楼是否无中生有', () => {
      void this.handleAuditLatest();
    });
  }

  mountSettingsDrawer() {
    const host =
      document.getElementById('extensions_settings2') ||
      document.getElementById('extensions_settings');
    if (!host) return;

    const existing = document.getElementById(ROOT_ID);
    if (existing) existing.remove();

    const wrapper = document.createElement('div');
    wrapper.id = ROOT_ID;
    wrapper.className = 'inline-drawer';
    wrapper.innerHTML = `
      <div class="inline-drawer-toggle inline-drawer-header">
        <b>🧭 Continuity Guard · 剧情连续性与防幻觉守护</b>
        <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
      </div>
      <div class="inline-drawer-content">
        <div class="st-cg-root">
          <div class="st-cg-topbar">
            <div class="st-cg-status-line">
              <label class="st-cg-switch-label">
                <input type="checkbox" data-cg-master />
                <span>启用守护</span>
              </label>
              <span class="st-cg-badge" data-cg-status-badge>初始化中…</span>
              <span class="st-cg-badge" data-cg-token-badge>~0 tok</span>
            </div>
            <div class="st-cg-actions">
              <button type="button" class="st-cg-btn" data-cg-act="inspect">👁 查看注入</button>
              <button type="button" class="st-cg-btn" data-cg-act="distill">✨ AI 整理账本</button>
              <button type="button" class="st-cg-btn is-primary" data-cg-act="audit">🔍 核查最新回复</button>
            </div>
          </div>
          <div class="st-cg-tabs" data-cg-tabs></div>
          <div class="st-cg-body" data-cg-body></div>
        </div>
      </div>
    `;

    host.appendChild(wrapper);
    this.rootEl = wrapper;
    this.bodyEl = wrapper.querySelector('[data-cg-body]');

    // Drawer toggle click
    const toggleBtn = wrapper.querySelector('.inline-drawer-toggle');
    const contentEl = wrapper.querySelector('.inline-drawer-content');
    const iconEl = wrapper.querySelector('.inline-drawer-icon');
    toggleBtn?.addEventListener('click', () => {
      const open = contentEl.style.display !== 'none' && contentEl.style.display !== '';
      contentEl.style.display = open ? 'none' : 'block';
      iconEl?.classList.toggle('down', open);
      iconEl?.classList.toggle('up', !open);
      if (!open) {
        this.syncInjection();
        this.renderBody();
      }
    });

    // Master switch
    const masterCb = wrapper.querySelector('[data-cg-master]');
    masterCb.checked = Boolean(this.getSettings().enabled);
    masterCb.addEventListener('change', () => {
      const s = this.getSettings();
      s.enabled = masterCb.checked;
      this.saveSettings();
      this.syncInjection();
      this.renderBody();
    });

    // Topbar buttons
    wrapper.querySelector('[data-cg-act="inspect"]')?.addEventListener('click', () => {
      void this.openInspector();
    });
    wrapper.querySelector('[data-cg-act="distill"]')?.addEventListener('click', () => {
      void this.handleDistillActiveBranch();
    });
    wrapper.querySelector('[data-cg-act="audit"]')?.addEventListener('click', () => {
      void this.handleAuditLatest();
    });

    this.renderTabs();
    this.renderBody();
    this.updateHeaderSummary();
  }

  updateHeaderSummary() {
    if (!this.rootEl) return;
    const s = this.getSettings();
    const r = this.injector.lastReport;
    const masterCb = this.rootEl.querySelector('[data-cg-master]');
    if (masterCb) masterCb.checked = Boolean(s.enabled);

    const statusBadge = this.rootEl.querySelector('[data-cg-status-badge]');
    const tokenBadge = this.rootEl.querySelector('[data-cg-token-badge]');
    if (statusBadge) {
      if (!r || !r.allowed) {
        statusBadge.textContent = r?.scopeReason || '未激活';
        statusBadge.className = 'st-cg-badge is-warn';
      } else {
        const swipeCount = r.branchState?.multiSwipeFloors?.length ?? 0;
        const divCount = r.reconciled?.divergedFloors?.length ?? 0;
        statusBadge.textContent =
          divCount > 0
            ? `已切分支 · 隔离 ${r.reconciled.quarantinedAi.length} 条旧页AI事实`
            : swipeCount > 0
              ? `生效中 · 已锁 ${swipeCount} 处当前Swipe`
              : `生效中 · ${r.branchState?.visibleFloors?.length ?? 0} 楼`;
        statusBadge.className = divCount > 0 ? 'st-cg-badge is-warn' : 'st-cg-badge is-ok';
      }
    }
    if (tokenBadge) {
      tokenBadge.textContent = `~${r?.totalTokens ?? 0} tok`;
    }
  }

  renderTabs() {
    if (!this.rootEl) return;
    const tabsEl = this.rootEl.querySelector('[data-cg-tabs]');
    if (!tabsEl) return;
    const tabs = [
      { id: 'ledger', label: '📌 事实账本' },
      { id: 'protocol', label: '🛡️ 防幻觉规则' },
      { id: 'audit', label: '🔍 幻觉核查' },
      { id: 'branches', label: '🔀 分支/Swipe追踪' },
      { id: 'diagnostics', label: '🩺 失忆自检' },
    ];
    tabsEl.innerHTML = tabs
      .map(
        (t) =>
          `<button type="button" class="st-cg-tab-btn ${this.activeTab === t.id ? 'is-active' : ''}" data-tab="${t.id}">${t.label}</button>`,
      )
      .join('');
    tabsEl.querySelectorAll('button[data-tab]').forEach((btn) => {
      btn.addEventListener('click', () => {
        this.activeTab = btn.dataset.tab;
        this.renderTabs();
        this.renderBody();
      });
    });
  }

  renderBody() {
    if (!this.bodyEl) return;
    const s = this.getSettings();
    const r = this.injector.lastReport || this.syncInjection();

    if (this.activeTab === 'ledger') {
      this.renderLedgerTab(s, r);
    } else if (this.activeTab === 'protocol') {
      this.renderProtocolTab(s);
    } else if (this.activeTab === 'audit') {
      this.renderAuditTab(s, r);
    } else if (this.activeTab === 'branches') {
      this.renderBranchesTab(s, r);
    } else {
      this.renderDiagnosticsTab(s, r);
    }
  }

  renderLedgerTab(s, r) {
    const chatId = r.chatId;
    const ledger = chatId ? this.getOrCreateChatLedger(chatId) : createEmptyChatLedger();
    const rec = r.reconciled;
    const local = r.localSnapshot;
    const catMap = new Map(FACT_CATEGORIES.map((c) => [c.id, c.label]));
    const catOptions = FACT_CATEGORIES.map(
      (c) => `<option value="${esc(c.id)}">${esc(c.label)}</option>`,
    ).join('');

    const pinnedHtml =
      ledger.pinnedFacts.length === 0
        ? `<div class="st-cg-muted">暂无手动锁定的事实。可随时添加关键约定、人物伤势、物品归属或你定下的世界规则，AI 永远优先遵守。</div>`
        : ledger.pinnedFacts
            .map((pf) => {
              const isQuarantined = rec.quarantinedPinned.some((q) => q.fact.id === pf.id);
              return `
                <div class="st-cg-fact-item ${isQuarantined ? 'is-quarantined' : ''}">
                  <label class="st-cg-fact-main">
                    <input type="checkbox" data-pin-toggle="${esc(pf.id)}" ${pf.enabled !== false ? 'checked' : ''} />
                    <span class="st-cg-badge">${esc(catMap.get(pf.category) || pf.category)}</span>
                    ${typeof pf.boundFloor === 'number' ? `<span class="st-cg-badge">#${pf.boundFloor}·页${(pf.boundSwipeId ?? 0) + 1}</span>` : ''}
                    <span>${esc(pf.text)}</span>
                  </label>
                  <button type="button" class="st-cg-icon-btn" data-pin-del="${esc(pf.id)}" title="删除">✕</button>
                </div>
              `;
            })
            .join('');

    const aiActiveHtml =
      rec.activeAi.length === 0
        ? `<div class="st-cg-muted">${
            rec.quarantinedAi.length > 0
              ? `原 AI 账本中的 ${rec.quarantinedAi.length} 条事实因切换 Swipe 已自动隔离（绝不串戏）。本地实时抽取已自动接管当前选中页；如需更深提炼请点右上角「✨ AI 整理账本」。`
              : '尚未运行 AI 深度整理（平时默认零额外 API 费用，依靠下方本地实时抽取；长对话建议每隔十几楼点一次「✨ AI 整理账本」）。'
          }</div>`
        : rec.activeAi
            .map((af) => {
              const floorTag =
                typeof af.sourceFloor === 'number'
                  ? `#${af.sourceFloor}${typeof af.sourceSwipeId === 'number' ? `·页${af.sourceSwipeId + 1}` : ''}`
                  : '全局';
              return `
                <div class="st-cg-fact-item">
                  <div class="st-cg-fact-main">
                    <span class="st-cg-badge">${esc(catMap.get(af.category) || af.category)}</span>
                    <span class="st-cg-badge is-ok">${esc(floorTag)}</span>
                    <span>${esc(af.text)}</span>
                  </div>
                  <div class="st-cg-row">
                    <button type="button" class="st-cg-icon-btn" data-ai-pin="${esc(af.id)}" title="转为永久锁定事实">📌</button>
                    <button type="button" class="st-cg-icon-btn" data-ai-del="${esc(af.id)}" title="删除">✕</button>
                  </div>
                </div>
              `;
            })
            .join('');

    const localSummaryHtml =
      local.recentSummaries.length === 0 && local.recentUserDirectives.length === 0
        ? `<div class="st-cg-muted">当前聊天暂无可抽取内容。</div>`
        : `
          ${
            local.latestSceneTime
              ? `<div class="st-cg-line"><strong>最新时间：</strong>${esc(local.latestSceneTime.value)} <span class="st-cg-badge">#${local.latestSceneTime.floorIndex}${local.latestSceneTime.swipeCount > 1 ? `·页${local.latestSceneTime.swipeId + 1}/${local.latestSceneTime.swipeCount}` : ''}</span></div>`
              : ''
          }
          ${
            local.recentUserDirectives.length > 0
              ? `<div class="st-cg-subhead">玩家近期言行保护（防预设正则隐藏用户发言，共 ${local.recentUserDirectives.length} 条）</div>` +
                local.recentUserDirectives
                  .map(
                    (u) =>
                      `<div class="st-cg-mini-line"><span class="st-cg-badge">#${u.floorIndex}</span> ${esc(u.text)}</div>`,
                  )
                  .join('')
              : ''
          }
          ${
            local.recentSummaries.length > 0
              ? `<div class="st-cg-subhead">近期剧情脉络（严格按每楼当前选中 Swipe 实时抽取，共 ${local.recentSummaries.length} 条）</div>` +
                local.recentSummaries
                  .map(
                    (item) =>
                      `<div class="st-cg-mini-line"><span class="st-cg-badge">#${item.floorIndex}${item.swipeCount > 1 ? `·页${item.swipeId + 1}/${item.swipeCount}` : ''}</span> ${esc(item.text)}</div>`,
                  )
                  .join('')
              : ''
          }
        `;

    this.bodyEl.innerHTML = `
      <div class="st-cg-card">
        <div class="st-cg-card-head">
          <strong>📌 手动锁定事实（当前聊天专属 · 最高优先级）</strong>
          <span class="st-cg-muted">${chatId ? `生效 ${rec.activePinned.length} 条` : '请先打开一个聊天'}</span>
        </div>
        ${
          chatId
            ? `
          <div class="st-cg-row">
            <select class="st-cg-select" data-pin-cat style="flex:0 0 135px;">${catOptions}</select>
            <input type="text" class="st-cg-input" data-pin-input placeholder="输入不可篡改的事实（如：琴左肩有伤 / 魔王约定三日后回蒙德）…" />
            <button type="button" class="st-cg-btn is-primary" data-pin-add>+ 锁定</button>
          </div>
          <label class="st-cg-check-inline">
            <input type="checkbox" data-pin-bind-tail />
            <span>绑定到当前最新楼层及所选 Swipe（若以后切走该楼 Swipe 则自动失效）</span>
          </label>
        `
            : ''
        }
        <div class="st-cg-fact-list">${pinnedHtml}</div>
      </div>

      <div class="st-cg-card">
        <div class="st-cg-card-head">
          <strong>✨ AI 深度提炼账本（自动绑定来源楼层与 Swipe 指纹）</strong>
          <div class="st-cg-row">
            <button type="button" class="st-cg-btn is-primary" data-act-distill ${this.busyDistill ? 'disabled' : ''}>
              ${this.busyDistill ? '整理中…' : '✨ AI 整理当前分支'}
            </button>
            ${
              ledger.aiFacts.length > 0
                ? `<button type="button" class="st-cg-btn" data-act-clear-ai>清空</button>`
                : ''
            }
          </div>
        </div>
        ${
          rec.restoredFromArchive > 0
            ? `<div class="st-cg-banner is-ok">已从分支缓存自动恢复当前选定 Swipe 对应的 ${rec.restoredFromArchive} 条历史提炼事实。</div>`
            : ''
        }
        ${
          rec.quarantinedAi.length > 0
            ? `<div class="st-cg-banner is-warn">检测到楼层切换了 Swipe 或被修改，已自动屏蔽 ${rec.quarantinedAi.length} 条旧版本 AI 事实，防止串戏。</div>`
            : ''
        }
        <div class="st-cg-fact-list">${aiActiveHtml}</div>
      </div>

      <div class="st-cg-card">
        <div class="st-cg-card-head">
          <strong>⚡ 本地零费用实时抽取（切 Swipe 毫秒级同步）</strong>
          <span class="st-cg-badge is-ok">0 API 消耗</span>
        </div>
        <div class="st-cg-local-preview">${localSummaryHtml}</div>
      </div>
    `;

    // Wire events
    this.bodyEl.querySelector('[data-pin-add]')?.addEventListener('click', () => {
      const inp = this.bodyEl.querySelector('[data-pin-input]');
      const cat = this.bodyEl.querySelector('[data-pin-cat]')?.value || 'world';
      const bindTail = Boolean(this.bodyEl.querySelector('[data-pin-bind-tail]')?.checked);
      const text = (inp?.value || '').trim();
      if (!text || !chatId) return;

      const tail = r.branchState.visibleFloors[r.branchState.visibleFloors.length - 1];
      ledger.pinnedFacts.unshift({
        id: `pin_${Date.now()}`,
        category: cat,
        text,
        enabled: true,
        boundFloor: bindTail && tail ? tail.index : null,
        boundSwipeId: bindTail && tail ? tail.swipeId : null,
        boundHash: bindTail && tail ? tail.hash : null,
        createdAt: new Date().toISOString(),
      });
      this.saveSettings();
      this.syncInjection();
      this.renderBody();
    });

    this.bodyEl.querySelectorAll('[data-pin-toggle]').forEach((cb) => {
      cb.addEventListener('change', () => {
        const pf = ledger.pinnedFacts.find((x) => x.id === cb.dataset.pinToggle);
        if (pf) {
          pf.enabled = cb.checked;
          this.saveSettings();
          this.syncInjection();
          this.updateHeaderSummary();
        }
      });
    });

    this.bodyEl.querySelectorAll('[data-pin-del]').forEach((btn) => {
      btn.addEventListener('click', () => {
        ledger.pinnedFacts = ledger.pinnedFacts.filter((x) => x.id !== btn.dataset.pinDel);
        this.saveSettings();
        this.syncInjection();
        this.renderBody();
      });
    });

    this.bodyEl.querySelectorAll('[data-ai-pin]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const af = rec.activeAi.find((x) => x.id === btn.dataset.aiPin);
        if (!af) return;
        ledger.pinnedFacts.unshift({
          id: `pin_${Date.now()}`,
          category: af.category,
          text: af.text,
          enabled: true,
          boundFloor: null,
          boundSwipeId: null,
          boundHash: null,
          createdAt: new Date().toISOString(),
        });
        this.saveSettings();
        this.syncInjection();
        this.renderBody();
        notify('success', '已转为永久锁定事实。');
      });
    });

    this.bodyEl.querySelectorAll('[data-ai-del]').forEach((btn) => {
      btn.addEventListener('click', () => {
        ledger.aiFacts = ledger.aiFacts.filter((x) => x.id !== btn.dataset.aiDel);
        this.saveSettings();
        this.syncInjection();
        this.renderBody();
      });
    });

    this.bodyEl.querySelector('[data-act-distill]')?.addEventListener('click', () => {
      void this.handleDistillActiveBranch();
    });

    this.bodyEl.querySelector('[data-act-clear-ai]')?.addEventListener('click', () => {
      ledger.aiFacts = [];
      ledger.aiCoveredFloors = {};
      this.saveSettings();
      this.syncInjection();
      this.renderBody();
    });
  }

  renderProtocolTab(s) {
    const posOpts = (sel) =>
      Object.entries(POSITION_LABELS)
        .map(
          ([k, label]) =>
            `<option value="${k}" ${Number(k) === Number(sel) ? 'selected' : ''}>${esc(label)}</option>`,
        )
        .join('');
    const roleOpts = (sel) =>
      Object.entries(ROLE_LABELS)
        .map(
          ([k, label]) =>
            `<option value="${k}" ${Number(k) === Number(sel) ? 'selected' : ''}>${esc(label)}</option>`,
        )
        .join('');

    this.bodyEl.innerHTML = `
      <div class="st-cg-card">
        <div class="st-cg-card-head">
          <label class="st-cg-check-inline">
            <input type="checkbox" data-cfg="proto_enabled" ${s.protocol.enabled ? 'checked' : ''} />
            <strong>🛡️ 核心协议：先查前文 & 严禁无中生有</strong>
          </label>
          <button type="button" class="st-cg-btn" data-act="reset-proto">恢复默认规则</button>
        </div>
        <div class="st-cg-grid-3">
          <label class="st-cg-field">
            <span class="st-cg-field-label">注入位置</span>
            <select class="st-cg-select" data-cfg="proto_pos">${posOpts(s.protocol.position)}</select>
          </label>
          <label class="st-cg-field">
            <span class="st-cg-field-label">插入深度 (@D)</span>
            <input type="number" min="0" max="99" class="st-cg-input" data-cfg="proto_depth" value="${s.protocol.depth}" />
          </label>
          <label class="st-cg-field">
            <span class="st-cg-field-label">消息角色</span>
            <select class="st-cg-select" data-cfg="proto_role">${roleOpts(s.protocol.role)}</select>
          </label>
        </div>
        <textarea class="st-cg-textarea" rows="8" data-cfg="proto_text">${esc(s.protocol.content)}</textarea>
      </div>

      <div class="st-cg-card">
        <div class="st-cg-card-head">
          <label class="st-cg-check-inline">
            <input type="checkbox" data-cfg="ledger_enabled" ${s.ledgerInjection.enabled ? 'checked' : ''} />
            <strong>📋 前文事实账本注入配置</strong>
          </label>
        </div>
        <div class="st-cg-grid-3">
          <label class="st-cg-field">
            <span class="st-cg-field-label">注入位置</span>
            <select class="st-cg-select" data-cfg="ledger_pos">${posOpts(s.ledgerInjection.position)}</select>
          </label>
          <label class="st-cg-field">
            <span class="st-cg-field-label">插入深度 (@D)</span>
            <input type="number" min="0" max="99" class="st-cg-input" data-cfg="ledger_depth" value="${s.ledgerInjection.depth}" />
          </label>
          <label class="st-cg-field">
            <span class="st-cg-field-label">账本 Token 预算上限</span>
            <input type="number" min="300" max="8000" step="100" class="st-cg-input" data-cfg="ledger_budget" value="${s.ledgerInjection.maxBudgetTokens}" />
          </label>
        </div>
        <div class="st-cg-grid-2">
          <label class="st-cg-check-inline"><input type="checkbox" data-cfg="inc_pinned" ${s.ledgerInjection.includePinnedFacts ? 'checked' : ''} /><span>包含手动锁定事实</span></label>
          <label class="st-cg-check-inline"><input type="checkbox" data-cfg="inc_ai" ${s.ledgerInjection.includeAiFacts ? 'checked' : ''} /><span>包含 AI 整理事实</span></label>
          <label class="st-cg-check-inline"><input type="checkbox" data-cfg="inc_time" ${s.ledgerInjection.includeLocalTimeline ? 'checked' : ''} /><span>包含最新时空与状态追踪</span></label>
          <label class="st-cg-check-inline"><input type="checkbox" data-cfg="inc_user" ${s.ledgerInjection.includeRecentUserDirectives ? 'checked' : ''} /><span>保护近期玩家言行（防隐藏用户正则）</span></label>
          <label class="st-cg-check-inline"><input type="checkbox" data-cfg="inc_sum" ${s.ledgerInjection.includeLocalSummaries ? 'checked' : ''} /><span>包含近期剧情脉络摘要</span></label>
          <label class="st-cg-check-inline"><input type="checkbox" data-cfg="exclude_tail_regen" ${s.swipeGuard.excludeTailOnRegenerate ? 'checked' : ''} /><span>重生成时自动排除被重抽的那一楼</span></label>
          <label class="st-cg-check-inline"><input type="checkbox" data-cfg="strict_swipe" ${s.swipeGuard.strictSwipeIsolation ? 'checked' : ''} /><span>严格 Swipe 隔离（切页立刻屏蔽旧页AI事实）</span></label>
        </div>
        <div class="st-cg-grid-3">
          <label class="st-cg-field">
            <span class="st-cg-field-label">本地抽取最近摘要楼数</span>
            <input type="number" min="1" max="30" class="st-cg-input" data-cfg="max_sum" value="${s.ledgerInjection.maxLocalSummaries}" />
          </label>
          <label class="st-cg-field">
            <span class="st-cg-field-label">保护最近玩家消息数</span>
            <input type="number" min="1" max="20" class="st-cg-input" data-cfg="max_user" value="${s.ledgerInjection.maxRecentUserDirectives}" />
          </label>
          <label class="st-cg-field">
            <span class="st-cg-field-label">每 N 楼自动 AI 整理（0=仅手动）</span>
            <input type="number" min="0" max="100" class="st-cg-input" data-cfg="auto_distill_n" value="${s.autoDistill.everyNFloors}" />
          </label>
        </div>
      </div>
    `;

    const bind = (key, fn) => {
      const el = this.bodyEl.querySelector(`[data-cfg="${key}"]`);
      if (!el) return;
      const evt = el.tagName === 'TEXTAREA' || el.type === 'number' ? 'input' : 'change';
      el.addEventListener(evt, () => {
        fn(el);
        this.saveSettings();
        this.syncInjection();
      });
    };

    bind('proto_enabled', (el) => { s.protocol.enabled = el.checked; });
    bind('proto_pos', (el) => { s.protocol.position = Number(el.value); });
    bind('proto_depth', (el) => { s.protocol.depth = Math.max(0, Number(el.value) || 0); });
    bind('proto_role', (el) => { s.protocol.role = Number(el.value); });
    bind('proto_text', (el) => { s.protocol.content = el.value; });

    bind('ledger_enabled', (el) => { s.ledgerInjection.enabled = el.checked; });
    bind('ledger_pos', (el) => { s.ledgerInjection.position = Number(el.value); });
    bind('ledger_depth', (el) => { s.ledgerInjection.depth = Math.max(0, Number(el.value) || 0); });
    bind('ledger_budget', (el) => {
      s.ledgerInjection.maxBudgetTokens = Math.max(300, Math.min(8000, Number(el.value) || 1600));
    });
    bind('inc_pinned', (el) => { s.ledgerInjection.includePinnedFacts = el.checked; });
    bind('inc_ai', (el) => { s.ledgerInjection.includeAiFacts = el.checked; });
    bind('inc_time', (el) => { s.ledgerInjection.includeLocalTimeline = el.checked; });
    bind('inc_user', (el) => { s.ledgerInjection.includeRecentUserDirectives = el.checked; });
    bind('inc_sum', (el) => { s.ledgerInjection.includeLocalSummaries = el.checked; });
    bind('exclude_tail_regen', (el) => { s.swipeGuard.excludeTailOnRegenerate = el.checked; });
    bind('strict_swipe', (el) => { s.swipeGuard.strictSwipeIsolation = el.checked; });
    bind('max_sum', (el) => {
      s.ledgerInjection.maxLocalSummaries = Math.max(1, Math.min(30, Number(el.value) || 8));
    });
    bind('max_user', (el) => {
      s.ledgerInjection.maxRecentUserDirectives = Math.max(1, Math.min(20, Number(el.value) || 6));
    });
    bind('auto_distill_n', (el) => {
      s.autoDistill.everyNFloors = Math.max(0, Math.min(100, Number(el.value) || 0));
    });

    this.bodyEl.querySelector('[data-act="reset-proto"]')?.addEventListener('click', () => {
      s.protocol.content = DEFAULT_CONTINUITY_PROTOCOL;
      this.saveSettings();
      this.syncInjection();
      this.renderBody();
      notify('info', '已恢复默认防幻觉与前文核对协议。');
    });
  }

  renderAuditTab(s, r) {
    const ledger = r.chatId ? this.getOrCreateChatLedger(r.chatId) : createEmptyChatLedger();
    const audit = ledger.lastAuditReport;

    this.bodyEl.innerHTML = `
      <div class="st-cg-card">
        <div class="st-cg-card-head">
          <strong>🔍 最新 AI 回复 · 反幻觉与连续性复检</strong>
          <button type="button" class="st-cg-btn is-primary" data-run-audit ${this.busyAudit ? 'disabled' : ''}>
            ${this.busyAudit ? '正在对照前文审查…' : '🔍 立即核查最新回复'}
          </button>
        </div>
        <div class="st-cg-muted">
          将最新 AI 回复的当前选定 Swipe 逐句对照前文正史与已锁定事实，自动揪出凭空编造的回忆/设定/道具以及时间地点或人物状态矛盾。
        </div>
        ${
          !audit
            ? `<div class="st-cg-muted" style="margin-top:6px;">尚未运行核查，点击上方按钮即可对当前最新回复进行体检。</div>`
            : `
          <div class="st-cg-banner ${audit.verdict === 'clean' ? 'is-ok' : 'is-warn'}">
            <strong>${audit.verdict === 'clean' ? '✅ 连续性良好' : '⚠️ 发现疑似无中生有 / 前后矛盾'}</strong>
            · 目标：第 #${audit.targetFloorIndex} 楼（Swipe ${audit.targetSwipeId + 1}/${audit.targetSwipeCount}）
            <div style="margin-top:4px;">${esc(audit.summary)}</div>
          </div>
          ${
            audit.hallucinations?.length
              ? `<div class="st-cg-subhead">疑似无中生有（${audit.hallucinations.length} 处）</div>` +
                audit.hallucinations
                  .map(
                    (h) =>
                      `<div class="st-cg-audit-row"><div><strong>原文：</strong>「${esc(h.quote)}」</div><div class="st-cg-muted"><strong>原因：</strong>${esc(h.reason)}</div></div>`,
                  )
                  .join('')
              : ''
          }
          ${
            audit.contradictions?.length
              ? `<div class="st-cg-subhead">前后矛盾（${audit.contradictions.length} 处）</div>` +
                audit.contradictions
                  .map(
                    (c) =>
                      `<div class="st-cg-audit-row"><div><strong>原文：</strong>「${esc(c.quote)}」</div><div class="st-cg-muted"><strong>冲突：</strong>${esc(c.conflictsWith)}</div></div>`,
                  )
                  .join('')
              : ''
          }
          ${
            audit.suggestedFix
              ? `
            <div class="st-cg-subhead">建议纠偏指令</div>
            <div class="st-cg-audit-row">${esc(audit.suggestedFix)}</div>
            <div class="st-cg-row">
              <button type="button" class="st-cg-btn is-primary" data-fill-fix>填入底部输入框</button>
              <button type="button" class="st-cg-btn" data-copy-fix>复制纠偏指令</button>
            </div>
          `
              : ''
          }
        `
        }
      </div>
    `;

    this.bodyEl.querySelector('[data-run-audit]')?.addEventListener('click', () => {
      void this.handleAuditLatest();
    });
    this.bodyEl.querySelector('[data-fill-fix]')?.addEventListener('click', () => {
      if (audit?.suggestedFix && fillComposerInput(audit.suggestedFix)) {
        notify('success', '已将纠偏提示填入底部输入框。');
      }
    });
    this.bodyEl.querySelector('[data-copy-fix]')?.addEventListener('click', () => {
      if (audit?.suggestedFix) {
        navigator.clipboard?.writeText?.(audit.suggestedFix);
        notify('success', '已复制纠偏提示。');
      }
    });
  }

  renderBranchesTab(s, r) {
    const b = r.branchState;
    const rec = r.reconciled;
    const multi = b?.multiSwipeFloors || [];
    const ledger = r.chatId ? this.getOrCreateChatLedger(r.chatId) : createEmptyChatLedger();
    const archiveCount = Object.keys(ledger.branchArchive || {}).length;

    this.bodyEl.innerHTML = `
      <div class="st-cg-card">
        <div class="st-cg-card-head">
          <strong>🔀 多 Swipe 分支严格锁定追踪</strong>
          <span class="st-cg-badge is-ok">指纹 ${esc(b?.branchFingerprint || '-')}</span>
        </div>
        <div class="st-cg-muted">
          无论某楼重新生成过多少次（例如 10 次），插件都<strong>只记忆并注入你当前停留在画面上的那一页</strong>；若你用 <code>&lt; / &gt;</code> 切换了版本，旧版本的 AI 提炼事实会被立刻隔离存进分支缓存，绝不污染后续对话；切回原页时又会自动恢复。
        </div>
        <div class="st-cg-row">
          <span class="st-cg-badge">可见楼层：${b?.visibleFloors?.length ?? 0}</span>
          <span class="st-cg-badge">多版本楼层：${multi.length}</span>
          <span class="st-cg-badge">分支缓存槽：${archiveCount}</span>
          <span class="st-cg-badge ${rec.quarantinedAi.length > 0 ? 'is-warn' : 'is-ok'}">已隔离旧版事实：${rec.quarantinedAi.length}</span>
        </div>
      </div>

      <div class="st-cg-card">
        <strong>存在多条 Swipe 的楼层（当前唯一生效页）</strong>
        ${
          multi.length === 0
            ? `<div class="st-cg-muted">当前聊天暂无多 Swipe 楼层（每楼均仅 1 个版本）。</div>`
            : multi
                .map(
                  (f) => `
                <div class="st-cg-fact-item">
                  <div class="st-cg-fact-main">
                    <span class="st-cg-badge is-ok">第 #${f.index} 楼</span>
                    <span class="st-cg-badge">当前使用：${f.swipeId + 1} / ${f.swipeCount}</span>
                    <span class="st-cg-muted">忽略其余 ${f.swipeCount - 1} 版 · 指纹 ${esc(f.hash)}</span>
                  </div>
                </div>
              `,
                )
                .join('')
        }
      </div>

      ${
        rec.quarantinedAi.length > 0
          ? `
        <div class="st-cg-card">
          <strong>🛡️ 已自动隔离的非当前分支 AI 事实（绝不发给 AI）</strong>
          ${rec.quarantinedAi
            .map(
              (q) => `
              <div class="st-cg-fact-item is-quarantined">
                <div class="st-cg-fact-main">
                  <span class="st-cg-badge is-warn">已屏蔽</span>
                  <span>${esc(q.fact.text)}</span>
                  <span class="st-cg-muted">（${esc(q.reason)}）</span>
                </div>
              </div>
            `,
            )
            .join('')}
        </div>
      `
          : ''
      }
    `;
  }

  renderDiagnosticsTab(s, r) {
    const isExcluded = Boolean(r.chatId && s.excludedChatIds.includes(r.chatId));
    const diagHtml = !this.lastDiag
      ? `<div class="st-cg-muted">点击右侧「立即体检」可扫描当前宿主、多 Swipe 分支锁定情况以及预设中会隐藏前文的失忆正则陷阱（如「隐藏用户发言」「10楼外只发送摘要」）。</div>`
      : this.lastDiag.checks
          .map(
            (c) => `
            <div class="st-cg-diag-row is-${esc(c.status)}">
              <div><strong>${c.status === 'ok' ? '✅' : c.status === 'fail' ? '❌' : c.status === 'warn' ? '⚠️' : 'ℹ️'} ${esc(c.name)}</strong></div>
              <div class="st-cg-muted">${esc(c.detail)}</div>
            </div>
          `,
          )
          .join('');

    this.bodyEl.innerHTML = `
      <div class="st-cg-card">
        <div class="st-cg-card-head">
          <strong>🩺 失忆陷阱与运行自检</strong>
          <button type="button" class="st-cg-btn is-primary" data-run-diag>立即体检</button>
        </div>
        <div class="st-cg-fact-list">${diagHtml}</div>
      </div>

      <div class="st-cg-card">
        <strong>会话开关与配置备份</strong>
        ${
          r.chatId
            ? `
          <label class="st-cg-check-inline">
            <input type="checkbox" data-toggle-exclude ${isExcluded ? 'checked' : ''} />
            <span>在当前聊天中暂停 Continuity Guard 注入</span>
          </label>
        `
            : ''
        }
        <div class="st-cg-row">
          <button type="button" class="st-cg-btn" data-export-json>导出配置与全部账本 JSON</button>
          <button type="button" class="st-cg-btn" data-import-json>导入配置备份 JSON</button>
          <input type="file" accept=".json" data-import-file style="display:none;" />
        </div>
      </div>
    `;

    this.bodyEl.querySelector('[data-run-diag]')?.addEventListener('click', () => {
      void this.handleRunDiagnostics();
    });

    this.bodyEl.querySelector('[data-toggle-exclude]')?.addEventListener('change', (ev) => {
      if (!r.chatId) return;
      if (ev.target.checked) {
        if (!s.excludedChatIds.includes(r.chatId)) s.excludedChatIds.push(r.chatId);
      } else {
        s.excludedChatIds = s.excludedChatIds.filter((id) => id !== r.chatId);
      }
      this.saveSettings();
      this.syncInjection();
      this.renderBody();
    });

    this.bodyEl.querySelector('[data-export-json]')?.addEventListener('click', () => {
      const blob = new Blob([JSON.stringify(this.getSettings(), null, 2)], {
        type: 'application/json',
      });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `st-continuity-guard-backup-${new Date().toISOString().slice(0, 10)}.json`;
      a.click();
      URL.revokeObjectURL(url);
      notify('success', '已导出配置与全部事实账本备份。');
    });

    const fileInput = this.bodyEl.querySelector('[data-import-file]');
    this.bodyEl.querySelector('[data-import-json]')?.addEventListener('click', () => {
      fileInput?.click();
    });
    fileInput?.addEventListener('change', async () => {
      const file = fileInput.files?.[0];
      fileInput.value = '';
      if (!file) return;
      try {
        const parsed = JSON.parse(await file.text());
        const normalized = normalizeSettings(parsed);
        Object.assign(this.getSettings(), normalized);
        this.saveSettings();
        this.syncInjection();
        this.renderBody();
        notify('success', '已成功导入 Continuity Guard 配置与事实账本。');
      } catch (err) {
        notify('error', `导入失败：${err?.message || String(err)}`);
      }
    });
  }
}

const app = new ContinuityGuardApp();

function boot() {
  try {
    app.init();
  } catch (err) {
    console.error('[st-continuity-guard] init failed:', err);
  }
}

if (typeof document !== 'undefined') {
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot, { once: true });
  } else {
    boot();
  }
}

export default app;
