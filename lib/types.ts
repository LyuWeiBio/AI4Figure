export type ProviderId = 'openai' | 'anthropic' | 'gemini' | 'kimi' | 'compatible';
export type ReasoningEffort = 'default' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';
export type Confidence = '高' | '中' | '低';
export type EvidenceSource = '截图可见' | 'Legend 明示' | '模型推断' | '待确认';

export type PublicCredential = {
  id: string;
  label: string;
  provider: ProviderId;
  model: string;
  endpoint: string | null;
  apiKey: string;
  reasoningEffort: ReasoningEffort;
  contextTokens: number;
  maxOutputTokens: number;
  keyHint: string;
  verifiedAt?: string;
  verifiedLatencyMs?: number;
  createdAt: string;
  updatedAt: string;
};

export type FigurePanel = {
  id: string;
  chart_type: string;
  purpose: string;
  visible_elements: string[];
  encodings: string[];
  finding: string;
  interpretation: string;
  input_data: string[];
  methods: string[];
  source_tags: EvidenceSource[];
  confidence: Confidence;
};

export type FigureReport = {
  meta: { provider: ProviderId; model: string; generated_at: string };
  review?: {
    mode: 'multi-model';
    models: Array<{ provider: ProviderId; model: string; confidence: Confidence; core_message: string }>;
    synthesis_note: string;
  };
  overview: {
    title: string;
    figure_type: string;
    panels_detected: number;
    overall_confidence: Confidence;
    input_quality: string;
    summary: string;
    core_message: string;
  };
  evidence_chain: {
    question: string;
    comparison: string;
    observations: string[];
    supported_conclusions: string[];
    unsupported_conclusions: string[];
    confounders: string[];
  };
  panels: FigurePanel[];
  visual_grammar: {
    layout: string;
    typography: string;
    palette: string[];
    axes: string;
    legends: string;
    annotations: string;
  };
  data_requirements: {
    modality: string;
    files: string[];
    metadata_fields: string[];
    preprocessing: string[];
    qc: string[];
    statistical_unit: string;
  };
  reproduction: {
    toolchain: string[];
    workflow_steps: Array<{ title: string; detail: string; output: string }>;
    parameters: Array<{
      name: string;
      recommended: string;
      range: string;
      impact: string;
      source: EvidenceSource;
      confidence: Confidence;
    }>;
    python_code: string;
    r_code: string;
    export_spec: string;
    recommended_prompt: {
      title: string;
      target: string;
      prompt: string;
      required_inputs: string[];
      expected_outputs: string[];
      usage_notes: string[];
    };
  };
  validation: {
    numeric_checks: string[];
    visual_checks: string[];
    sensitivity_tests: string[];
    common_failures: string[];
  };
  uncertainties: Array<{ item: string; reason: string; resolution: string; importance: Confidence }>;
  follow_up_questions: string[];
  minimum_checklist: string[];
};

export type ComparisonReport = {
  overall_score: number;
  summary: string;
  dimensions: Array<{
    name: string;
    score: number;
    reference: string;
    candidate: string;
    fix: string;
    priority: '高' | '中' | '低';
  }>;
  blocking_issues: string[];
  next_iteration: string[];
  limitations: string[];
};
