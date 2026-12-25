/**
 * Live Prompt Injection Inspector Modal (`inspector.js`)
 * Shows exact expanded text injected by Continuity Guard + active Swipe branch map.
 */

import { POSITION_LABELS, ROLE_LABELS } from './defaults.js';

function esc(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export function buildInspectorPlainText(report) {
  const lines = [
    `=== Continuity Guard 注入检查报告 ===`,
    `时间：${report.timestamp}`,
    `当前聊天：${report.chatId || '(未打开)'}`,
    `分支指纹：${report.branchState?.branchFingerprint || '-'}（可见 ${report.branchState?.visibleFloors?.length ?? 0} 楼，含 ${report.branchState?.multiSwipeFloors?.length ?? 0} 处多 Swipe）`,
    `生效状态：${report.allowed ? `生效中（${report.activeCount} 项，约 ${report.totalTokens} tokens）` : `未注入（${report.scopeReason}）`}`,
    ...(typeof report.deferredTailFloorIndex === 'number'
      ? [`重生成防串稿保护：当前最新 AI 楼层（#${report.deferredTailFloorIndex}）暂未写入注入账本，待发送下条消息后自动入账。`]
      : []),
    '',
  ];
  for (const e of report.entries || []) {
    lines.push(
      `--- [${e.active ? '已注入' : '未注入'}] ${e.title} | ${POSITION_LABELS[e.position] || e.position} @D${e.depth} | ${ROLE_LABELS[e.role] || 'System'} | ~${e.tokens} tokens ---`,
    );
    if (!e.active && e.skipReason) {
      lines.push(`跳过原因：${e.skipReason}`);
    }
    if (e.expandedText) {
      lines.push(e.expandedText);
    }
    lines.push('');
  }
  return lines.join('\n');
}

export async function openContinuityInspectorModal(report) {
  const existing = document.getElementById('st_cg_inspector_dialog');
  if (existing) existing.remove();

  const branch = report.branchState;
  const swipeBadges = (branch?.multiSwipeFloors || [])
    .map((f) => `<span class="st-cg-badge">#${f.index} → 页 ${f.swipeId + 1}/${f.swipeCount}</span>`)
    .join('');

  const cardsHtml = (report.entries || [])
    .map((e) => {
      const posLabel = POSITION_LABELS[e.position] || String(e.position);
      const roleLabel = ROLE_LABELS[e.role] || 'System';
      return `
        <div class="st-cg-inspect-card ${e.active ? 'is-active' : 'is-skipped'}">
          <div class="st-cg-inspect-head">
            <strong>${esc(e.title)}</strong>
            <div class="st-cg-row">
              <span class="st-cg-badge ${e.active ? 'is-ok' : ''}">${e.active ? '已注入' : '未注入'}</span>
              <span class="st-cg-badge">${esc(roleLabel)} · ${esc(posLabel)} · @D${e.depth}</span>
              <span class="st-cg-badge">~${e.tokens} tok</span>
            </div>
          </div>
          ${!e.active && e.skipReason ? `<div class="st-cg-muted">跳过原因：${esc(e.skipReason)}</div>` : ''}
          <pre class="st-cg-pre">${esc(e.expandedText || '(空)')}</pre>
        </div>
      `;
    })
    .join('');

  const dialog = document.createElement('dialog');
  dialog.id = 'st_cg_inspector_dialog';
  dialog.className = 'popup st-cg-modal';
  dialog.innerHTML = `
    <div class="st-cg-modal-inner">
      <div class="st-cg-modal-header">
        <div>
          <h3 style="margin:0;font-size:15px;">👁 Continuity Guard · 实际注入提示词检查器</h3>
          <div class="st-cg-muted" style="margin-top:3px;">
            分支指纹 <code>${esc(branch?.branchFingerprint || '-')}</code> ·
            ${report.allowed ? `已注入 ${report.activeCount} 项（约 ${report.totalTokens} tokens）` : esc(report.scopeReason)}
          </div>
        </div>
        <div class="st-cg-row">
          <button type="button" class="st-cg-btn" data-act="copy">复制完整注入文本</button>
          <button type="button" class="st-cg-btn is-primary" data-act="close">关闭</button>
        </div>
      </div>
      ${
        swipeBadges || typeof report.deferredTailFloorIndex === 'number'
          ? `<div class="st-cg-modal-subbar">
              ${swipeBadges ? `<span class="st-cg-muted">已锁定当前选定 Swipe：</span>${swipeBadges}` : ''}
              ${
                typeof report.deferredTailFloorIndex === 'number'
                  ? `<span class="st-cg-badge is-ok">🛡️ 已暂缓注入最新AI楼 #${report.deferredTailFloorIndex}（防重生成串稿，发下条消息自动入账）</span>`
                  : ''
              }
            </div>`
          : ''
      }
      <div class="st-cg-modal-body">${cardsHtml}</div>
    </div>
  `;

  dialog.addEventListener('click', (ev) => {
    if (ev.target === dialog) {
      dialog.close();
      dialog.remove();
      return;
    }
    const btn = ev.target.closest('button[data-act]');
    if (!btn) return;
    if (btn.dataset.act === 'close') {
      dialog.close();
      dialog.remove();
    } else if (btn.dataset.act === 'copy') {
      const plain = buildInspectorPlainText(report);
      navigator.clipboard?.writeText?.(plain).then(
        () => {
          btn.textContent = '已复制 ✓';
          setTimeout(() => {
            btn.textContent = '复制完整注入文本';
          }, 1500);
        },
        () => {},
      );
    }
  });

  document.body.appendChild(dialog);
  if (typeof dialog.showModal === 'function') {
    dialog.showModal();
  } else {
    dialog.setAttribute('open', 'open');
  }
}
