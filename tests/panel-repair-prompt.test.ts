import { expect, it } from 'vitest';
import { panelRepairPrompt } from '@/lib/client/panel-repair-prompt';
import { reviewPanelCode } from '@/lib/panel-code-review';
import type { FigureReport } from '@/lib/types';
import { rawFigureReport } from './fixtures';

it('copies the selected script, actual panel requirements and review findings into a repair request', () => {
  const report: FigureReport = {
    ...rawFigureReport,
    reproduction: { ...rawFigureReport.reproduction, python_code: '# Panel A\nax.bar(x, y)', r_code: 'unrelated-r-script' },
    meta: { provider: 'openai', model: 'test', generated_at: new Date().toISOString() },
  };
  const prompt = panelRepairPrompt(report, 'python', reviewPanelCode(report.panels, report.reproduction.python_code, 'python'));
  const data = JSON.parse(prompt.slice(prompt.indexOf('\n{') + 1));
  expect(data).toMatchObject({
    code: report.reproduction.python_code,
    panels: [{ id: 'A', chart_type: '散点图', encodings: ['颜色'] }],
    review: [{ panel: 'A', result: '图型或绘图区可能不符' }],
    visual_grammar: report.visual_grammar, data_requirements: report.data_requirements,
  });
  expect(prompt).not.toContain('unrelated-r-script');
});
