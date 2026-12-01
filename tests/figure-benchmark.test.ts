import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parseImageDataUrl } from '@/lib/server/image-data';

const benchmark = fileURLToPath(new URL('../benchmarks/figure-reproduction/', import.meta.url));
const reference = readFileSync(join(benchmark, 'reference.svg'), 'utf8');
const python = ['python3', 'python'].find((runtime) => spawnSync(runtime, [
  '-c', 'import sys; sys.exit(sys.version_info < (3, 8))',
], { timeout: 5_000 }).status === 0);

function grade(svg: string, options: { data?: string; variation?: string } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'figure-benchmark-'));
  try {
    const candidate = join(dir, 'candidate.svg');
    writeFileSync(candidate, svg);
    const args = [join(benchmark, 'check.py'), candidate];
    if (options.data) args.push('--data', join(benchmark, options.data));
    if (options.variation) {
      const replay = join(dir, 'variation.svg');
      writeFileSync(replay, options.variation);
      args.push('--variation', replay);
    }
    const run = spawnSync(python!, args, { encoding: 'utf8', timeout: 10_000 });
    if (run.error) throw run.error;
    if (run.status === 2) return { status: run.status, error: JSON.parse(run.stderr).error, panels: [] };
    return { status: run.status, error: '', ...JSON.parse(run.stdout) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

it('ships a reference image accepted by the analysis upload validator', () => {
  const png = readFileSync(join(benchmark, 'reference.png')).toString('base64');
  expect(parseImageDataUrl(`data:image/png;base64,${png}`)).toMatchObject({
    mimeType: 'image/png', width: 1600, height: 800,
  });
});

describe.skipIf(!python)('offline SVG rendering benchmark (requires Python 3.8+)', () => {
  it('passes the two-panel reference with all five checks for each panel', () => {
    const result = grade(reference);
    expect(result.status).toBe(0);
    for (const panel of result.panels) {
      expect(panel.checks).toEqual({ layout: true, axes: true, marks: true, groups: true, data: true });
    }
    expect(result.panels.map((panel: { id: string }) => panel.id)).toEqual(['A', 'B']);
  });

  it('catches bars substituted for the points, even with correct text, colors and CSV', () => {
    const result = grade(readFileSync(join(benchmark, 'wrong-chart.svg'), 'utf8'));
    expect(result.status).toBe(1);
    expect(result.panels[0].checks).toMatchObject({ layout: true, axes: true, marks: false });
    expect(Object.values(result.panels[1].checks)).not.toContain(false);
  });

  it.each(['#4477aa', 'gray'])('catches a %s line laid over the correct scatter points', (stroke) => {
    const withLines = reference.replace('</svg>', `<path d="M130 262 L225 214 L320 190" stroke="${stroke}" fill="none"/></svg>`);
    const result = grade(withLines);
    expect(result.status).toBe(1);
    expect(result.panels[0].checks).toMatchObject({ marks: false, groups: true, data: true });
  });

  it.each([
    ['A', '<line x1="130" y1="190" x2="130" y2="262" stroke="#4477aa"/>'],
    ['B', '<path d="M555 222v-12" fill="none" stroke="gray"/>'],
    ['A', '<g transform="translate(130,262)"><polyline points="0,0 0,-5" stroke="black"/></g>'],
    ['B', '<path d="M695 142v-5z" stroke="#cc6677"/>'],
    ['A', '<polyline points="225,55 225,172 225,214" stroke="gray"/>'],
    ['A', '<path d="M225 55V100L230 105 M555 40v10" fill="none" stroke="gray"/>'],
    ['A', '<path d="M130 190v72 M12 10 Q14 13 16 15" fill="none" stroke="gray"/>'],
    ['B', '<path d="M670 120q10 -20 25 22v-5" fill="none" stroke="gray"/>'],
  ])('rejects the extra vertical stroke only in panel %s (%s)', (affectedPanel, stroke) => {
    const result = grade(reference.replace('</svg>', stroke + '</svg>'));
    expect(result.status).toBe(1);
    for (const panel of result.panels) {
      expect(panel.checks).toEqual({
        layout: true, axes: true, marks: panel.id !== affectedPanel, groups: true, data: true,
      });
    }
  });

  it('keeps vertical ticks, spines, full grid lines and invisible or external strokes out of the score', () => {
    const decorations = `
      <path d="M130 310v-8 M320 316v-12 M555 310v5" fill="none" stroke="black"/>
      <polyline points="225,70 225,190 225,310 362,310" fill="none" stroke="#ccc"/>
      <line x1="762" y1="70" x2="762" y2="310" stroke="black"/>
      <line x1="410" y1="100" x2="410" y2="210" stroke="#4477aa"/>
      <g stroke-width="0px" stroke="#cc6677"><path d="M130 190V262"/></g>
      <path d="M555 170V222" stroke="gray" stroke-opacity="0"/>
      <path d="M695 142v0" stroke="gray"/>
    `;
    expect(grade(reference.replace('</svg>', decorations + '</svg>')).status).toBe(0);
  });

  it('ignores plot grid lines and a colored legend outside the plotting area', () => {
    const withLegend = reference.replace('</svg>', `
      <path d="M88 190 H362 M225 70 V310" stroke="#cccccc" fill="none"/>
      <circle cx="166" cy="50" r="5" fill="#4477aa"/><text x="175" y="54">Control</text>
      <circle cx="261" cy="50" r="5" fill="#cc6677"/><text x="270" y="54">Treated</text>
    </svg>`);
    expect(grade(withLegend).status).toBe(0);
  });

  it.each([
    ['A', '<circle cx="180" cy="150" r="4" fill="gray"/>'],
    ['A', '<circle cx="180" cy="150" r="4" fill="none" stroke="black"/>'],
    ['B', '<rect x="610" y="180" width="32" height="130" fill="#888"/>'],
    ['A', '<path d="M100 250c40 -65 90 10 125 -30s70 -80 115 -130" fill="none" stroke="black"/>'],
    ['B', '<path d="M500 260q30 -50 60 -35t72 -15" fill="none" stroke="gray"/>'],
    ['A', '<path d="M120 210a60 40 20 0 1 100 -30" fill="none" stroke="gray"/>'],
    ['B', '<path d="M510 50Q625 160 740 50" fill="none" stroke="gray"/>'],
    ['A', '<path d="M180 150q2 3 4 0" fill="none" stroke="gray"/>'],
    ['A', '<path d="M180 150a2 2 0 0 1 4 0" fill="none" stroke="gray"/>'],
  ])('scores extra visible data geometry only in %s (%s)', (panel, mark) => {
    const result = grade(reference.replace('</svg>', mark + '</svg>'));
    expect(result.status).toBe(1);
    for (const item of result.panels) {
      expect(item.checks).toEqual({ layout: true, axes: true, marks: item.id !== panel, groups: true, data: true });
    }
  });

  it('treats equivalent RGB fills identically and ignores transparent marks and panel backgrounds', () => {
    const svg = reference.replaceAll('#4477aa', 'rgb(68, 119, 170)').replaceAll('#cc6677', 'rgb(80% 40% 46.6667% / 100%)')
      .replace('<g fill="rgb(68, 119, 170)">', `<rect x="88" y="70" width="274" height="240" fill="gray"/>
        <circle cx="160" cy="120" r="4" fill="transparent"/>
        <circle cx="175" cy="150" r="4" fill="rgba(0,0,0,0)"/>
        <path d="M510 40Q625 60 740 40" fill="none" stroke="black"/>
        <g fill="rgb(68, 119, 170)">`);
    expect(grade(svg).status).toBe(0);
  });

  it('requires the same script to follow the changed CSV for both panels, regardless of row order', () => {
    const referenceWithNewPoints = reference
      .replace('cx="130" cy="262"', 'cx="153.75" cy="94"')
      .replace('cx="225" cy="214"', 'cx="225" cy="166"')
      .replace('cx="320" cy="190"', 'cx="296.25" cy="262"')
      .replace('cx="130" cy="190"', 'cx="153.75" cy="262"')
      .replace('cx="225" cy="142"', 'cx="225" cy="238"')
      .replace('cx="320" cy="94"', 'cx="296.25" cy="214"');
    const variation = referenceWithNewPoints
      .replace('y="222" width="62" height="88"', 'y="174" width="62" height="136"')
      .replace('y="142" width="62" height="168"', 'y="238" width="62" height="72"');
    expect(grade(variation, { data: 'data-variation.csv' }).status).toBe(0);
    expect(grade(reference, { variation }).status).toBe(0);
    const staleBars = grade(reference, { variation: referenceWithNewPoints });
    expect(staleBars.status).toBe(1);
    expect(staleBars.datasets.reference.passed).toBe(true);
    expect(staleBars.datasets.variation.passed).toBe(false);
    expect(staleBars.panels[0].checks).toEqual({ layout: true, axes: true, marks: true, groups: true, data: true });
    expect(staleBars.panels[1].checks).toEqual({ layout: true, axes: true, marks: true, groups: true, data: false });
  });

  it('uses actual tick positions and tests the plotted bar values in data units', () => {
    const wideAxis = reference
      .replace('>5</text><text x="477" y="74">10<', '>50</text><text x="477" y="74">100<')
      .replace('x="477" y="194"', 'x="477" y="196"')
      .replace('</svg>', '<path d="M488 70 h-5 M488 190 h-5 M488 310 h-5" stroke="gray" fill="none"/></svg>');
    const wrong = wideAxis.replace('y="222" width="62" height="88"', 'y="307.6" width="62" height="2.4"')
      .replace('y="142" width="62" height="168"', 'y="298" width="62" height="12"');
    const right = wideAxis.replace('y="222" width="62" height="88"', 'y="301.2" width="62" height="8.8"')
      .replace('y="142" width="62" height="168"', 'y="293.2" width="62" height="16.8"');
    const failing = grade(wrong);
    expect(failing.status).toBe(1);
    expect(failing.panels[1].checks).toMatchObject({ axes: true, marks: true, groups: true, data: false });
    expect(grade(right).status).toBe(0);
  });

  it('catches swapped axes, group labels, panel labels and a wrong mean separately', () => {
    const wrongAxes = reference.replace('>Time (h)<', '>TEMP<')
      .replace('>Response (AU)<', '>Time (h)<').replace('>TEMP<', '>Response (AU)<');
    expect(grade(wrongAxes).panels[0].checks.axes).toBe(false);
    const wrongGroups = reference.replace('>Control<', '>TEMP<').replace('>Treated<', '>Control<')
      .replace('>TEMP<', '>Treated<');
    expect(grade(wrongGroups).panels[1].checks.groups).toBe(false);
    expect(grade(reference.replace('>A<', '>B<')).panels[0].checks.layout).toBe(false);
    const wrongMean = reference.replace('y="222" width="62" height="88"', 'y="175" width="62" height="135"');
    expect(grade(wrongMean).panels[1].checks).toMatchObject({ marks: true, axes: true, groups: true, data: false });
    const wrongUnit = reference.replace('Time (h)', 'Time (min)');
    expect(grade(wrongUnit).panels[0].checks.axes).toBe(false);
  });

  it('requires visible data marks and a text-preserving export', () => {
    const hidden = reference.replace('<g fill="#4477aa">', '<g fill="#4477aa" opacity="0">');
    expect(grade(hidden).panels[0].checks.marks).toBe(false);
    const result = grade('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><path d="M0 0L2 2"/></svg>');
    expect(result.status).toBe(2);
    expect(result.error).toContain('text');
  });
});
