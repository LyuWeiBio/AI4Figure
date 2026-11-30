'use client';

import { useMemo, useState } from 'react';
import { panelRepairPrompt } from '@/lib/client/panel-repair-prompt';
import { panelCodeReviewLabels, reviewPanelCode } from '@/lib/panel-code-review';
import type { FigureReport } from '@/lib/types';

export function PanelCodeCheck({ report, language }: { report: FigureReport; language: 'python' | 'r' }) {
  const code = language === 'python' ? report.reproduction.python_code : report.reproduction.r_code;
  const checks = useMemo(() => reviewPanelCode(report.panels, code, language), [report.panels, code, language]);
  const [copyLabel, setCopyLabel] = useState('复制修正要求');
  const needsReview = checks.some((check) => check.status !== 'matched');

  async function copyRepairPrompt() {
    try {
      await navigator.clipboard.writeText(panelRepairPrompt(report, language, checks));
      setCopyLabel('已复制修正要求');
    } catch {
      setCopyLabel('复制失败，点击重试');
    }
  }

  return (
    <section className="panel-code-check" aria-label="逐面板代码检查">
      <h3>逐面板代码检查</h3>
      <p>按面板标记检查绘图调用。坐标轴、单位、分组和布局仍需用出图结果核对。</p>
      <ul>{checks.map((check, index) => (
        <li key={index}>
          <strong>Panel {check.panelId} · {check.expected}</strong>
          <span data-status={check.status}>{panelCodeReviewLabels[check.status]}</span>
          <p>{check.detail}</p>
        </li>
      ))}</ul>
      {needsReview && <button type="button" onClick={copyRepairPrompt} aria-live="polite">{copyLabel}</button>}
    </section>
  );
}
