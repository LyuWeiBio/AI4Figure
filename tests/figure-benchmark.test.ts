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

function grade(svg: string) {
  const dir = mkdtempSync(join(tmpdir(), 'figure-benchmark-'));
  try {
    const candidate = join(dir, 'candidate.svg');
    writeFileSync(candidate, svg);
    const run = spawnSync(python!, [join(benchmark, 'check.py'), candidate], { encoding: 'utf8', timeout: 10_000 });
    if (run.error) throw run.error;
    if (run.status === 2) return { status: run.status, error: JSON.parse(run.stderr).error, panels: [] };
    return { status: run.status, error: '', panels: JSON.parse(run.stdout).panels };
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

  it('catches a line laid over the correct scatter points', () => {
    const withLines = reference.replace('</svg>', '<path d="M130 262 L225 214 L320 190" stroke="#4477aa" fill="none"/></svg>');
    const result = grade(withLines);
    expect(result.status).toBe(1);
    expect(result.panels[0].checks).toMatchObject({ marks: false, groups: true, data: true });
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
