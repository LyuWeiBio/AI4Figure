export type ProviderId = 'openai' | 'anthropic' | 'gemini' | 'kimi' | 'compatible';
export type ReasoningEffort = 'default' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';
export type Confidence = '高' | '中' | '低';
export type EvidenceSource = '截图可见' | 'Legend 明示' | '模型推断' | '待确认';
export type StructuredOutputMode = 'native-schema' | 'json-object';

export type CredentialProfile = {
  id: string;
  label: string;
  provider: ProviderId;
  model: string;
  endpoint: string | null;
  reasoningEffort: ReasoningEffort;
  contextTokens: number;
  maxOutputTokens: number;
  keyHint: string;
  secretPersistence: 'session' | 'remembered';
  verifiedAt?: string;
  verifiedLatencyMs?: number;
  structuredMode?: StructuredOutputMode;
  createdAt: string;
  updatedAt: string;
};

export type CredentialSecret = {
  credentialId: string;
  apiKey: string;
};

export type ModelCredential = CredentialProfile & { apiKey: string };

export type FigurePanel = {
  id: string;
  source_panel_ids?: string[];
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

// Optional so reports saved before provenance was recorded stay readable.
export type FigureReportProvenance = {
  stage: 'independent' | 'synthesis';
  prompt_version: string;
  reasoning_effort: ReasoningEffort;
  context_tokens: number;
  max_output_tokens: number;
  structured_mode: 'native-schema' | 'json-object';
  image_sha256: string;
  legend_sha256: string;
  legend_characters: number;
  legend_characters_sent: number;
};

export type ScriptCandidate = {
  language: 'python' | 'r';
  provider: ProviderId;
  model: string;
  code: string;
};

export const MAX_ANALYSIS_STREAM_BYTES = 2_000_000;

export type FigureReport = {
  meta: { provider: ProviderId; model: string; generated_at: string; notices?: string[] } & Partial<FigureReportProvenance>;
  review?: {
    mode: 'multi-model';
    models: Array<{ provider: ProviderId; model: string; confidence: Confidence; core_message: string }>;
    synthesis_note: string;
    script_candidates?: ScriptCandidate[];
    warnings?: string[];
    requested?: number;
    succeeded?: number;
    failed?: number;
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
  meta?: {
    provider: ProviderId;
    model: string;
    generated_at: string;
    prompt_version: string;
    reference_sha256: string;
    candidate_sha256: string;
  };
  overall_score: number | null;
  summary: string;
  dimensions: Array<{
    name: string;
    score: number | null;
    reference: string;
    candidate: string;
    fix: string;
    priority: '高' | '中' | '低';
  }>;
  blocking_issues: string[];
  next_iteration: string[];
  limitations: string[];
};

export type ConnectionCapabilities = {
  transport: true;
  vision: true;
  structuredOutput: true;
  structuredMode: StructuredOutputMode;
};

export type ConnectionResult = {
  ok: true;
  provider: ProviderId;
  model: string;
  endpoint: string;
  latencyMs: number;
  checkedAt: string;
  note: string;
  capabilities: ConnectionCapabilities;
};

export type ApiProblem = {
  code: string;
  message: string;
  requestId?: string;
  phase?: string;
  retryable?: boolean;
};

export type AnalysisPhase = 'queued' | 'preparing' | 'analyzing' | 'synthesizing' | 'finalizing';

export type AnalysisStreamEvent =
  | { type: 'progress'; requestId: string; phase: AnalysisPhase; message: string; completed?: number; total?: number }
  | { type: 'complete'; requestId: string; report?: FigureReport; comparison?: ComparisonReport; warnings?: string[]; credentialId?: string }
  | ({ type: 'error' } & ApiProblem);

export type ReportTab = 'overview' | 'panels' | 'methods' | 'reproduce' | 'prompt' | 'validate' | 'compare';

export type ComparisonWorkspace = {
  candidateImage: string;
  candidateName: string;
  comparison: ComparisonReport | null;
};

export type WorkspaceRecord = {
  version: 1;
  report: FigureReport;
  referenceImage: string;
  credentialId: string;
  activeTab: ReportTab;
  checkedItems: string[];
  comparison: ComparisonWorkspace;
  updatedAt: string;
};
