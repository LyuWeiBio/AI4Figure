import type { FigureReport } from './types';

export const panelCodeReviewLabels = {
  matched: '识别到对应图型',
  mismatch: '图型可能不符',
  unverified: '待人工核对',
} as const;

type Language = 'python' | 'r';
type PanelCodeReview = {
  panelId: string;
  expected: string;
  status: keyof typeof panelCodeReviewLabels;
  detail: string;
};

// Only unambiguous chart names and drawing calls belong here. In particular,
// imshow() can display either a heatmap or a photograph, and base R plot() is generic.
const families = [
  { label: '散点图', name: /^(?:散点图|scatter(?:\s*plot|\s+chart)?)$/i, calls: ['mpl.scatter', 'sns.scatterplot', 'px.scatter', 'geom_point', 'geom_jitter', 'points'] },
  { label: '柱状图', name: /^(?:(?:分组|堆叠|水平)?(?:柱形图|柱状图|条形图)|(?:(?:grouped|stacked|horizontal)\s+)?bar(?:\s*plot|\s+chart|\s+graph)?)$/i, calls: ['mpl.bar', 'mpl.barh', 'sns.barplot', 'sns.countplot', 'px.bar', 'geom_col', 'geom_bar', 'barplot'] },
  { label: '折线图', name: /^(?:折线图|曲线图|line(?:\s*plot|\s+chart|\s+graph)?)$/i, calls: ['mpl.plot', 'sns.lineplot', 'px.line', 'geom_line', 'geom_path', 'lines'] },
  { label: '箱线图', name: /^(?:箱[线型形]图|盒须图|box(?:\s*plot|\s+and\s+whisker\s+plot))$/i, calls: ['mpl.boxplot', 'sns.boxplot', 'px.box', 'geom_boxplot', 'boxplot'] },
  { label: '小提琴图', name: /^(?:小提琴图|violin(?:\s*plot|\s+chart)?)$/i, calls: ['mpl.violinplot', 'sns.violinplot', 'px.violin', 'geom_violin'] },
  { label: '直方图', name: /^(?:直方图|histogram)$/i, calls: ['mpl.hist', 'sns.histplot', 'px.histogram', 'geom_histogram', 'hist'] },
  { label: '热图', name: /^(?:热(?:力)?图|heat\s*map)$/i, calls: ['sns.heatmap', 'heatmap', 'pheatmap', 'Heatmap'] },
];
const callFamily = new Map(families.flatMap(({ label, calls }) => calls.map((call) => [call, label] as const)));
const heatmapPackages = new Map([['heatmap', 'stats'], ['Heatmap', 'ComplexHeatmap'], ['pheatmap', 'pheatmap']]);

function expectedFamily(chartType: string) {
  // Bilingual labels are common. Both names must describe the same family.
  const names = chartType.normalize('NFKC').split(/[()/]/).map((part) => part.trim()).filter(Boolean);
  const matches = names.map((name) => families.find((family) => family.name.test(name)));
  return matches.every((family) => family === matches[0]) ? matches[0] : undefined;
}

function panelKey(id: string) {
  return id.trim().normalize('NFKC').replace(/^panel\s+/i, '').replace(/:$/, '').trim().toLowerCase();
}

// Mask literals before looking at comments or calls. A panel-like line inside a
// docstring, multi-line R string or quoted identifier cannot change ownership.
function panelSections(code: string, language: Language) {
  const sections = new Map<string, string[] | null>();
  let current: string[] | null = null;
  let delimiter = '';
  let rawR = false;
  for (const line of code.split(/\r\n?|\n/)) {
    const marker = !delimiter && /^\s*#\s*panel\b(.*)$/i.exec(line);
    if (marker) {
      const key = panelKey(marker[1]);
      current = sections.has(key) ? null : [];
      sections.set(key, current);
      continue;
    }
    let masked = '';
    for (let i = 0; i < line.length;) {
      const ch = line[i];
      if (delimiter) {
        if (line.startsWith(delimiter, i)) {
          i += delimiter.length;
          delimiter = '';
          rawR = false;
        } else {
          i += !rawR && ch === '\\' ? 2 : 1;
        }
        continue;
      }
      if (ch === '#') break;
      if (language === 'r' && (ch === 'r' || ch === 'R') && /['"]/.test(line[i + 1] || ' ')) {
        const opening = /^[rR](['"])(-*)([([{])/.exec(line.slice(i));
        if (opening) {
          const closing = { '(': ')', '[': ']', '{': '}' }[opening[3]];
          delimiter = closing + opening[2] + opening[1];
          rawR = true;
          masked += '§';
          i += opening[0].length;
          continue;
        }
      }
      if (ch === "'" || ch === '"' || (language === 'r' && ch === '`')) {
        delimiter = language === 'python' && line.startsWith(ch.repeat(3), i) ? ch.repeat(3) : ch;
        masked += '§';
        i += delimiter.length;
        continue;
      }
      masked += ch;
      i++;
    }
    current?.push(masked);
  }
  return sections;
}

// A recognized layer plus another possible drawing layer is inconclusive.
const unknownLayer = '?';
function drawingFamilies(section: string, language: Language) {
  const result = new Set<string>();
  if (language === 'python') {
    const calls = /(?<![\w.])(plt|pyplot|matplotlib\.pyplot|ax\d*|axes|axs|sns|seaborn|px|plotly\.express)(?:\[[\w,: \t]+\])?\s*\.\s*([\w]+)\s*\(/g;
    for (const match of section.matchAll(calls)) {
      const owner = /^(?:sns|seaborn)$/.test(match[1]) ? 'sns' : /^(?:px|plotly\.express)$/.test(match[1]) ? 'px' : 'mpl';
      const method = match[2];
      const call = owner + '.' + method;
      // Positional format strings and linestyle options can turn plot() into
      // a scatter plot. Only the simple line-plot overload gives evidence here.
      if (call === 'mpl.plot' && !/^\s*[\w.]+(?:\s*,\s*[\w.]+)?\s*\)/.test(section.slice(match.index! + match[0].length))) {
        result.add(unknownLayer);
      } else if (callFamily.has(call)) {
        result.add(callFamily.get(call)!);
      } else if (!/^(?:set(?:_\w+)?|get_\w+|subplots?|figure|tight_layout|subplots_adjust|savefig|show|close|legend|grid|tick_params|xticks|yticks|xlabel|ylabel|xlim|ylim|title|text|annotate|despine|color_palette)$/.test(method)) {
        result.add(unknownLayer);
      }
    }
  } else {
    const calls = /(?<![\w.:$@])(?:([\w.]+)::)?([\w.]+)\s*\(/g;
    for (const match of section.matchAll(calls)) {
      const [, namespace, fn] = match;
      const pkg = fn.startsWith('geom_') ? 'ggplot2' : heatmapPackages.get(fn) ?? 'graphics';
      if (namespace && namespace !== pkg) {
        if (fn.startsWith('geom_') || callFamily.has(fn)) result.add(unknownLayer);
        continue;
      }
      if (!fn.includes('.') && callFamily.has(fn)) result.add(callFamily.get(fn)!);
      else if (/^geom_|^(?:plot|image|pie|contour|persp|polygon)$/.test(fn)) result.add(unknownLayer);
    }
  }
  return result;
}

export function reviewPanelCode(panels: FigureReport['panels'], code: string, language: Language): PanelCodeReview[] {
  // The report contract caps each script at 60,000 characters. A truncated
  // scan could miss a later duplicate anchor or conflicting layer.
  const sections = code.length <= 60_000 ? panelSections(code, language) : new Map<string, string[] | null>();
  const keys = panels.map((panel) => panelKey(panel.id));
  return panels.map((panel, i) => {
    const key = keys[i];
    const base = { panelId: panel.id, expected: panel.chart_type };
    const section = sections.get(key);
    if (!key || !/^[\p{L}\p{N}_.]+$/u.test(key) || keys.indexOf(key) !== keys.lastIndexOf(key) || !section) {
      return { ...base, status: 'unverified', detail: '无法将面板唯一对应到代码段。请核对面板 ID 和单独一行的 # Panel 标记。' };
    }
    const expected = expectedFamily(panel.chart_type);
    if (!expected) return { ...base, status: 'unverified', detail: '此图型需要人工核对其绘制方式。' };
    const observed = drawingFamilies(section.join('\n'), language);
    if (observed.size !== 1 || observed.has(unknownLayer)) {
      return { ...base, status: 'unverified', detail: '代码段中的绘图调用不足以判定单一图型。' };
    }
    const [drawn] = observed;
    return { ...base, status: drawn === expected.label ? 'matched' : 'mismatch', detail: `在此代码段识别到${drawn}的绘图调用。` };
  });
}
