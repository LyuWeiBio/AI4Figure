import type { FigureModelOutput } from '@/lib/server/report-schemas';

export const tinyPngBase64 = 'iVBORw0KGgoAAAANSUhEUgAAADAAAAAwCAYAAABXAvmHAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAAhElEQVRoge2TMQ0DQBDDDo7hGGz5tRy6WC9l8J5YyeHn+zJXB2AF7C2yCdmbZCf2Ta4OwArYW2QTsjfJTuybXB2AFbC3yCZkb5Kd2De5OgArYG+RTcjeJDuxb3J1AFbA3iKbkL1JdmLf5OoArIC9RTYhe5PsxL7J1QFYAXuLbEL2Jv/lBwO+hB4uV9t/AAAAAElFTkSuQmCC';
export const secondTinyPngBase64 = 'iVBORw0KGgoAAAANSUhEUgAAADAAAAAwCAYAAABXAvmHAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAAhElEQVRoge2TMQ0DQBDDjlAJGbYJtRy6WC9l8J5Yycnn+zJXB3AF6C26CdGbdCfmTa4O4ArQW3QTojfpTsybXB3AFaC36CZEb9KdmDe5OoArQG/RTYjepDsxb3J1AFeA3qKbEL1Jd2Le5OoArgC9RTchepPuxLzJ1QFcAXqLbkL0Jv/lBy1hGTx8a5bWAAAAAElFTkSuQmCC';

export const rawFigureReport = {
  overview: {
    title: '测试 Figure',
    figure_type: '多面板图',
    panels_detected: 1,
    overall_confidence: '中',
    input_quality: '清晰',
    summary: '用于自动化测试的报告。',
    core_message: '测试核心结论。',
  },
  evidence_chain: {
    question: '测试问题',
    comparison: '测试比较',
    observations: ['观察'],
    supported_conclusions: ['支持'],
    unsupported_conclusions: ['不支持'],
    confounders: ['混杂'],
  },
  panels: [{
    id: 'A',
    source_panel_ids: ['A'],
    chart_type: '散点图',
    purpose: '测试',
    visible_elements: ['点'],
    encodings: ['颜色'],
    finding: '发现',
    interpretation: '解释',
    input_data: ['表格'],
    methods: ['绘图'],
    source_tags: ['截图可见'],
    confidence: '中',
  }],
  visual_grammar: {
    layout: '单面板',
    typography: '无衬线',
    palette: ['#336699 — 数据'],
    axes: '线性',
    legends: '右侧',
    annotations: '无',
  },
  data_requirements: {
    modality: '表格',
    files: ['data.csv'],
    metadata_fields: ['group'],
    preprocessing: ['清理'],
    qc: ['缺失值'],
    statistical_unit: '样本',
  },
  reproduction: {
    toolchain: ['Python'],
    workflow_steps: [{ title: '读取', detail: '读取数据', output: '数据框' }],
    parameters: [{ name: 'dpi', recommended: '300', range: '300–600', impact: '清晰度', source: '模型推断', confidence: '中' }],
    python_code: 'print("test")',
    r_code: 'print("test")',
    export_spec: 'SVG',
    recommended_prompt: {
      title: '复现任务',
      target: '多模态模型',
      prompt: '请根据真实数据与参考图完成可审计的 Figure 复现任务，并明确所有待确认字段、统计单位、逐面板工作流、代码、导出参数和视觉验收标准。不得伪造缺失数据。先核对样本、分组、重复、统计方法与多重检验，再逐面板给出数据转换、绘图实现、拼版和导出步骤；任何从截图无法确认的数值都必须使用待填写占位符并向用户提问。',
      required_inputs: ['参考图'],
      expected_outputs: ['代码'],
      usage_notes: ['核对字段'],
    },
  },
  validation: {
    numeric_checks: ['数值'],
    visual_checks: ['视觉'],
    sensitivity_tests: ['敏感性'],
    common_failures: ['失败'],
  },
  uncertainties: [{ item: '参数', reason: '不可见', resolution: '查方法', importance: '中' }],
  follow_up_questions: ['样本量？'],
  minimum_checklist: ['真实数据'],
} satisfies FigureModelOutput;
