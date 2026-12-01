import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { reviewPanelCode } from '../lib/panel-code-review';
import { rawFigureReport } from './fixtures';

function panel(id: string, chart_type: string) {
  return { ...rawFigureReport.panels[0], id, chart_type };
}

const panels = [panel('A', '散点图'), panel('B', '柱状图')];

describe('panel code review', () => {
  it.each([
    ['python', 'ax.scatter(x, y)', 'axes[1].bar(group, count)'],
    ['r', 'ggplot(df) + ggplot2::geom_point(aes(x, y))', 'ggplot(df) + geom_col(aes(group, count))'],
  ] as const)('matches both labeled %s panels and catches swapped calls', (language, scatter, bar) => {
    const run = (a: string, b: string) => reviewPanelCode(panels, `# Panel A\n${a}\n   # panel b: \n${b}`, language);
    expect(run(scatter, bar).map((r) => r.status)).toEqual(['matched', 'matched']);
    const swapped = run(bar, scatter);
    expect(swapped.map((r) => [r.panelId, r.expected, r.status])).toEqual([['A', '散点图', 'mismatch'], ['B', '柱状图', 'mismatch']]);
    expect(swapped[0].detail).toContain('柱状图');
  });

  it.each([
    ['python', `"""\n# Panel B\nax.bar(x,y)\n"""\nmessage = "ax.bar(x,y)"\nax.scatter(x,y) # ax.bar(x,y)`],
    ['r', `xx <- r"---(\n# Panel B\n"geom_col()"\n)---"\n\`geom_col()\` <- 'x'\ngeom_point() # geom_col()`],
  ] as const)('ignores %s comments, strings and quoted panel markers', (language, code) => {
    const report = reviewPanelCode(panels, `# Panel A\n${code}`, language);
    expect(report.map((r) => r.status)).toEqual(['matched', 'unverified']);
  });

  it('keeps legacy scripts, ambiguous markers and merged panel IDs unverified', () => {
    expect(reviewPanelCode(panels, 'plt.bar(x,y)', 'python').map((r) => r.status)).toEqual(['unverified', 'unverified']);
    const group = [panel('A', '柱状图'), panel('B–D', '散点图')];
    const code = '# Panel A\nplt.bar(x,y)\n# Panel A\nplt.bar(x,y)\n# Panel B–D\nplt.scatter(x,y)';
    expect(reviewPanelCode(group, code, 'python').every((r) => r.status === 'unverified')).toBe(true);
    expect(reviewPanelCode([panel('a', '散点图'), panel('A', '散点图')], '# Panel A\nplt.scatter(x,y)', 'python')
      .every((r) => r.status === 'unverified')).toBe(true);
  });

  it('ends the current section at a marker for an unreported panel', () => {
    const code = '# Panel A\nprint(1)\n# Panel Z\nax.scatter(x,y)';
    expect(reviewPanelCode(panels, code, 'python')[0].status).toBe('unverified');
  });

  it.each([['python', 'py'], ['r', 'R']] as const)('recognizes both panels in the trusted %s renderer', (language, extension) => {
    const source = readFileSync(new URL(`../benchmarks/figure-reproduction/render-reference.${extension}`, import.meta.url), 'utf8');
    expect(reviewPanelCode(panels, source, language).map((result) => result.status)).toEqual(['matched', 'matched']);
  });

  it('recognizes a pyplot-derived alias and rejects an unrelated or reassigned receiver', () => {
    const setup = 'from matplotlib import pyplot as plotting\nfig, panels = plotting.subplots(1, 2)\nleft = panels[0]\n';
    const code = '# Panel A\nleft.scatter(x, y)';
    const grade = (script: string) => reviewPanelCode(panels, script, 'python')[0].status;
    expect(grade(setup + code)).toBe('matched');
    expect(grade(code)).toBe('unverified');
    expect(grade(setup + 'left = other_object\n' + code)).toBe('unverified');
    expect(grade('ax = other_object\n# Panel A\nax.scatter(x, y)')).toBe('unverified');
  });

  it('flags two panels drawn on the same explicit axes, including indexed aliases', () => {
    const setup = 'import matplotlib.pyplot as plt\nfig, axes = plt.subplots(1, 2)\nleft = axes[0]\n';
    const code = setup + '# Panel A\nleft.scatter(x, y)\n# Panel B\naxes[0].bar(x, y)';
    const checks = reviewPanelCode(panels, code, 'python');
    expect(checks.map((c) => c.status)).toEqual(['mismatch', 'mismatch']);
    expect(checks[1].detail).toContain('共用绘图区 axes[0]');
    expect(reviewPanelCode(panels, code.replace('axes[0].bar', 'axes[1].bar'), 'python')
      .map((c) => c.status)).toEqual(['matched', 'matched']);
    expect(reviewPanelCode(panels, code.replace('axes[0].bar', 'axes[i].bar'), 'python')[1].detail).not.toContain('共用绘图区');
  });

  it('detects swapped axes when their titles explicitly identify the intended panels', () => {
    const source = readFileSync(new URL('../benchmarks/figure-reproduction/render-reference.py', import.meta.url), 'utf8');
    const swapped = source.replace('left.scatter(', 'right.scatter(').replace('right.bar(', 'left.bar(');
    const checks = reviewPanelCode(panels, swapped, 'python');
    expect(checks.map((c) => c.status)).toEqual(['mismatch', 'mismatch']);
    expect(checks[0].detail).toContain('标题位于 left');
  });

  it('does not treat a Python helper definition as drawing evidence without a direct invocation', () => {
    const code = 'def render():\n    # Panel A\n    ax.scatter(x, y)\n';
    expect(reviewPanelCode(panels, code, 'python')[0].status).toBe('unverified');
    expect(reviewPanelCode(panels, code + 'render()', 'python')[0].status).toBe('matched');
  });

  it.each([
    ['python', '热图（heatmap）', 'sns.heatmap(matrix)'],
    ['python', '折线图', 'plt.plot(time, value)\nplt.show()'],
    ['python', '直方图', 'plt.hist(values)'],
    ['r', '小提琴图', 'ggplot2::geom_violin()'],
    ['r', '箱线图', 'graphics::boxplot(measurement ~ group)'],
    ['r', '热图', 'stats::heatmap(mat)'],
  ] as const)('recognizes %s calls for a single %s family', (language, expected, code) => {
    expect(reviewPanelCode([panel('1A', expected)], `# Panel 1A\n${code}`, language)[0].status).toBe('matched');
  });

  it.each([
    ['python', '散点图', 'print("plt.scatter(x,y)")'],
    ['python', '散点图', 'ax.imshow(image)\nax.scatter(x,y)'],
    ['python', '散点图', 'ax.add_collection(paths)\nax.scatter(x,y)'],
    ['python', '散点图', 'helper.scatter(x,y)'],
    ['python', '折线图', 'plt.plot(x,y, "o")'],
    ['python', '折线图', 'plt.plot(x,y, linestyle="none")'],
    ['python', '箱线图+散点图', 'sns.boxplot(data)'],
    ['python', '荧光图像和热图', 'sns.heatmap(data)'],
    ['r', '散点图', 'ggplot(df) + geom_boxplot() + geom_point()'],
    ['r', '散点图', 'plot(x, y, type="l")'],
    ['r', '散点图', 'plot(x, y, pch=16, type="l")'],
    ['r', '热图', 'custom::heatmap(df)'],
    ['r', '热图', 'ggplot2::heatmap(df)'],
    ['r', '散点图', 'mpl.scatter(x,y)'],
  ] as const)('leaves unsupported or composite %s code for manual review (%s, %s)', (language, expected, code) => {
    expect(reviewPanelCode([panel('A', expected)], `# Panel A\n${code}`, language)[0].status).toBe('unverified');
  });

  it('leaves scripts beyond the contract limit unverified instead of trusting a partial scan', () => {
    const code = '# Panel A\nplt.scatter(x,y)\n' + ' '.repeat(60_000);
    expect(reviewPanelCode(panels, code, 'python')[0].status).toBe('unverified');
  });
});
