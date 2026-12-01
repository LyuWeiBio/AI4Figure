import { reviewPanelCode } from '../panel-code-review';
import type { AnalysisStreamEvent, FigureReport, ScriptCandidate } from '../types';
import type { ProviderCredential } from './provider-client';
import { redactSensitiveText } from './report-normalize';
import type { EvidenceReview } from './report-schemas';
import { estimateTokens, fitTextToTokenBudget, promptJson } from './token-budget';

export type AnalysisCandidate = {
  credential: ProviderCredential;
  evidence: EvidenceReview;
  report?: FigureReport;
};

export function evidenceFromReport(report: FigureReport): EvidenceReview {
  return {
    panels_detected: report.overview.panels_detected,
    core_message: report.overview.core_message,
    overall_confidence: report.overview.overall_confidence,
    panels: report.panels.map(({ id, source_panel_ids, chart_type, finding, confidence }) => ({
      id, source_panel_ids: source_panel_ids ?? [id], chart_type, finding, confidence,
    })),
    uncertainties: report.uncertainties.map(({ item, reason }) => `${item}：${reason}`),
  };
}

export function cleanEvidence(raw: EvidenceReview, apiKey: string): EvidenceReview {
  const clean = (text: string) => redactSensitiveText(text, [apiKey]);
  return {
    ...raw,
    core_message: clean(raw.core_message),
    panels: raw.panels.map((panel) => ({
      ...panel, id: clean(panel.id), source_panel_ids: panel.source_panel_ids.map(clean), chart_type: clean(panel.chart_type), finding: clean(panel.finding),
    })),
    uncertainties: raw.uncertainties.map(clean),
  };
}

const languages = ['python', 'r'] as const;

function supportingDetails({ credential, report, evidence }: AnalysisCandidate) {
  if (!report) return { uncertainties: evidence.uncertainties };
  const codeConflicts = languages.flatMap((language) => {
    return reviewPanelCode(report.panels, report.reproduction[`${language}_code`], language)
      .filter((check) => check.status === 'mismatch')
      .map(({ panelId, expected, detail }) => ({ language, panel: panelId, expected, detail }));
  });
  return {
    ...(codeConflicts.length ? { code_conflicts: codeConflicts } : {}),
    model: { id: credential.id, provider: report.meta.provider, model: report.meta.model },
    overview: report.overview,
    evidence_chain: report.evidence_chain,
    panels: report.panels,
    parameters: report.reproduction.parameters,
    validation: report.validation,
    uncertainties: report.uncertainties,
  };
}

// The required model conclusions and the original legend come before optional
// excerpts. Count the JSON text that will actually be embedded in the prompt.
export function synthesisInputs(successes: AnalysisCandidate[], sourceLegend: string, tokenBudget: number) {
  const candidates = successes.map(({ credential, evidence }) => ({
    model_id: credential.id,
    panels_detected: evidence.panels_detected,
    core_message: evidence.core_message,
    panels: evidence.panels,
    report_excerpt: '',
  }));
  const requiredCost = estimateTokens(promptJson(candidates));
  const remaining = tokenBudget - requiredCost - estimateTokens('""');
  if (remaining < 0) return null;
  const legend = fitTextToTokenBudget(sourceLegend, remaining, 'json-string');
  let excerptBudget = tokenBudget - requiredCost - estimateTokens(promptJson(legend.text));
  // Short reviews use their actual share, so longer reports can use the rest.
  if (excerptBudget > 0) {
    const excerpts = successes.map((candidate, index) => {
      const text = JSON.stringify(supportingDetails(candidate));
      return { index, text, cost: estimateTokens(promptJson(text)) };
    }).sort((a, b) => a.cost - b.cost);
    excerpts.forEach(({ index, text }, offset) => {
      const share = Math.floor(excerptBudget / (excerpts.length - offset));
      if (share < 1) return;
      const full = fitTextToTokenBudget(text, share, 'json-string');
      const excerpt = full.truncated ? fitTextToTokenBudget(text, share - 1, 'json-string') : full;
      candidates[index].report_excerpt = excerpt.truncated ? excerpt.text + '…' : excerpt.text;
      excerptBudget -= excerpt.estimatedTokens + (excerpt.truncated ? 1 : 0);
    });
  }
  return { legend, reports: promptJson(candidates) };
}

function scriptContract(report: FigureReport) {
  return JSON.stringify([
    report.panels.map(({ id, source_panel_ids, chart_type, purpose, visible_elements, input_data, encodings, methods }) =>
      [id, source_panel_ids, chart_type, purpose, visible_elements, input_data, encodings, methods]),
    report.data_requirements, report.visual_grammar, report.reproduction.toolchain, report.reproduction.workflow_steps,
    report.reproduction.parameters, report.reproduction.export_spec,
  ]);
}

// Only replace an entire script when all panels match the final specification
// and its data, visual and statistical contracts are unchanged. Never splice
// arbitrary Python/R blocks, whose imports and local state may differ.
export function checkFinalScripts(report: FigureReport, candidates: AnalysisCandidate[]) {
  const notices: string[] = [];
  const scriptCandidates: ScriptCandidate[] = [];
  const contract = scriptContract(report);
  for (const language of languages) {
    const field = `${language}_code` as const;
    const checks = reviewPanelCode(report.panels, report.reproduction[field], language);
    const conflicts = checks.filter(({ status }) => status === 'mismatch');
    const missing = checks.filter(({ missingSection }) => missingSection);
    if (!conflicts.length && !missing.length) continue;

    // Rank whole scripts against the final panel definitions. A candidate
    // must improve a flagged panel and preserve every already-matched panel.
    const alternatives = candidates.flatMap(({ report: other }) => {
      if (!other || other === report || other.reproduction[field] === report.reproduction[field]) return [];
      const next = reviewPanelCode(report.panels, other.reproduction[field], language);
      if (next.some((entry, i) => entry.status === 'mismatch' ||
        (checks[i].status === 'matched' && entry.status !== 'matched'))) return [];
      const improved = next.filter((entry, i) => entry.status === 'matched' &&
        (checks[i].status === 'mismatch' || checks[i].missingSection)).length;
      return improved ? [{ other, improved, allMatched: next.every((entry) => entry.status === 'matched') }] : [];
    }).sort((a, b) => b.improved - a.improved);
    if (!conflicts.length && !alternatives.length) continue;

    const name = language === 'python' ? 'Python' : 'R';
    const reasons = [
      ...(conflicts.length ? [`面板 ${conflicts.map((c) => c.panelId).join('、')} 的图型或绘图区存在冲突`] : []),
      ...(missing.length ? [`面板 ${missing.map((c) => c.panelId).join('、')} 缺少代码标记`] : []),
    ].join('，');
    // An unverified section is not evidence that its code is wrong.
    const compatible = conflicts.length && !missing.length
      ? alternatives.find(({ other, allMatched }) => allMatched && scriptContract(other) === contract)?.other : undefined;
    if (compatible) {
      report.reproduction[field] = compatible.reproduction[field];
      notices.push(`${name} 脚本的${reasons}，已恢复模型 ${compatible.meta.model} 的独立脚本。仍需渲染验收。`);
    } else {
      const other = alternatives[0]?.other;
      if (other) {
        scriptCandidates.push({ language, provider: other.meta.provider, model: other.meta.model, code: other.reproduction[field] });
      }
      notices.push(`${name} 脚本的${reasons}，请在复现步骤中核对并修正后使用。`);
    }
  }
  return { notices, scriptCandidates };
}

const encoder = new TextEncoder();

// Independent scripts are optional attachments. Keep complete NDJSON events
// within the client's cumulative wire limit, rather than truncating code.
export function encodeAnalysisEvent(event: AnalysisStreamEvent, remainingBytes: number) {
  const encode = () => encoder.encode(`${JSON.stringify(event)}\n`);
  let data = encode();
  const review = event.type === 'complete' ? event.report?.review : undefined;
  if (!review?.script_candidates?.length || data.byteLength <= remainingBytes) return data;
  const omitted = '独立脚本候选超出报告传输上限，部分或全部候选已省略。';
  review.warnings?.push(omitted);
  while (review.script_candidates?.length && data.byteLength > remainingBytes) {
    review.script_candidates.pop();
    if (!review.script_candidates.length) delete review.script_candidates;
    data = encode();
  }
  // Near the byte boundary, even the optional omission notice can be too big.
  if (data.byteLength > remainingBytes && review.warnings?.at(-1) === omitted) {
    review.warnings.pop();
    data = encode();
  }
  return data;
}
