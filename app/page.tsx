'use client';
/* eslint-disable @next/next/no-img-element -- previews are user-supplied blob/data URLs */

import { ChangeEvent, DragEvent, FormEvent, type CSSProperties, useCallback, useEffect, useRef, useState } from 'react';
import { PROVIDERS, resolveProviderEndpoint } from '@/lib/provider-config';
import type { ComparisonReport, Confidence, EvidenceSource, FigurePanel, FigureReport, ProviderId, PublicCredential, ReasoningEffort } from '@/lib/types';

const ANALYSIS_PHASES = [
  '正在读取图像与图注',
  '正在识别面板结构',
  '正在解析实验与数据类型',
  '正在核对统计与视觉编码',
  '正在生成复现方案',
];

const REPORT_TABS = [
  { id: 'overview', label: '证据总览', index: '01' },
  { id: 'panels', label: 'Panel 拆解', index: '02' },
  { id: 'methods', label: '数据与方法', index: '03' },
  { id: 'reproduce', label: '复现蓝图', index: '04' },
  { id: 'prompt', label: '复现 Prompt', index: '05' },
  { id: 'validate', label: '核查与风险', index: '06' },
  { id: 'compare', label: '复现验收', index: '07' },
] as const;

const MODEL_VAULT_STORAGE_KEY = 'figure-review-model-vault-v1';
const MODEL_SELECTION_STORAGE_KEY = 'figure-review-selected-model-v1';
const REASONING_OPTIONS: Array<{ value: ReasoningEffort; label: string }> = [
  { value: 'default', label: '提供商默认' },
  { value: 'minimal', label: 'Minimal' },
  { value: 'low', label: 'Low' },
  { value: 'medium', label: 'Medium' },
  { value: 'high', label: 'High' },
  { value: 'xhigh', label: 'XHigh' },
  { value: 'max', label: 'Max' },
];

type ReportTab = (typeof REPORT_TABS)[number]['id'];

type CredentialDraft = Pick<PublicCredential, 'provider' | 'model' | 'endpoint' | 'apiKey' | 'reasoningEffort' | 'contextTokens' | 'maxOutputTokens'>;

type ConnectionResult = {
  ok: true;
  provider: ProviderId;
  model: string;
  endpoint: string;
  latencyMs: number;
  checkedAt: string;
  note: string;
};

function fileToDataUrl(file: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(new Error('无法读取图片文件。'));
    reader.readAsDataURL(file);
  });
}

async function prepareFigure(file: File) {
  const bitmap = await createImageBitmap(file);
  const original = { width: bitmap.width, height: bitmap.height };
  const maxSide = Math.max(bitmap.width, bitmap.height);

  if (file.size <= 7_500_000 && maxSide <= 5_000 && ['image/png', 'image/jpeg', 'image/webp'].includes(file.type)) {
    bitmap.close();
    return { dataUrl: await fileToDataUrl(file), ...original, optimized: false };
  }

  const scale = Math.min(1, 3_600 / maxSide);
  const width = Math.max(1, Math.round(bitmap.width * scale));
  const height = Math.max(1, Math.round(bitmap.height * scale));
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext('2d');
  if (!context) throw new Error('浏览器无法处理这张图片。');
  context.fillStyle = '#ffffff';
  context.fillRect(0, 0, width, height);
  context.drawImage(bitmap, 0, 0, width, height);
  bitmap.close();

  const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.95));
  if (!blob) throw new Error('图片压缩失败。');
  return { dataUrl: await fileToDataUrl(blob), width, height, optimized: true };
}

function confidenceClass(value: Confidence) {
  return value === '高' ? 'confidence-high' : value === '低' ? 'confidence-low' : 'confidence-mid';
}

function ConfidenceBadge({ value }: { value: Confidence }) {
  return <span className={`confidence-badge ${confidenceClass(value)}`}>{value}置信度</span>;
}

function SourceChip({ value }: { value: EvidenceSource }) {
  const style = value === '截图可见' ? 'source-visible' : value === 'Legend 明示' ? 'source-explicit' : value === '待确认' ? 'source-pending' : 'source-inferred';
  return <span className={`source-chip ${style}`}>{value}</span>;
}

function credentialHostname(endpoint: string | null) {
  if (!endpoint) return '';
  try {
    return new URL(endpoint).hostname;
  } catch {
    return '无效地址';
  }
}

function BulletList({ items, tone = 'plain' }: { items: string[]; tone?: 'plain' | 'positive' | 'caution' }) {
  if (!items.length) return <p className="empty-copy">暂无可靠信息</p>;
  return (
    <ul className={`bullet-list ${tone}`}>
      {items.map((item, index) => <li key={`${item}-${index}`}>{item}</li>)}
    </ul>
  );
}

function markdownCodeBlock(value: string, language: string) {
  const longestBacktickRun = Math.max(0, ...(value.match(/`+/g) || []).map((run) => run.length));
  const longestTildeRun = Math.max(0, ...(value.match(/~+/g) || []).map((run) => run.length));
  const marker = longestBacktickRun <= longestTildeRun ? '`' : '~';
  const markerLength = Math.max(3, Math.min(longestBacktickRun, longestTildeRun) + 1);
  const fence = marker.repeat(markerLength);
  return `${fence}${language}\n${value}\n${fence}`;
}

function reportToMarkdown(report: FigureReport) {
  const panels = report.panels.map((panel) => `### Panel ${panel.id} · ${panel.chart_type}\n\n${panel.purpose}\n\n- 可见元素：${panel.visible_elements.join('；')}\n- 视觉编码：${panel.encodings.join('；')}\n- 主要发现：${panel.finding}\n- 科学解读：${panel.interpretation}\n- 方法：${panel.methods.join('；')}\n- 证据：${panel.source_tags.join(' / ')}；置信度：${panel.confidence}`).join('\n\n');
  const steps = report.reproduction.workflow_steps.map((step, index) => `${index + 1}. **${step.title}** — ${step.detail}\n   - 输出：${step.output}`).join('\n');
  const parameters = report.reproduction.parameters.map((parameter) => `| ${parameter.name} | ${parameter.recommended} | ${parameter.range} | ${parameter.impact} | ${parameter.source} / ${parameter.confidence} |`).join('\n');
  const recommendedPrompt = report.reproduction.recommended_prompt;
  const promptBlock = markdownCodeBlock(recommendedPrompt.prompt, 'text');
  const pythonBlock = markdownCodeBlock(report.reproduction.python_code, 'python');
  const rBlock = markdownCodeBlock(report.reproduction.r_code, 'r');
  return `# ${report.overview.title}\n\n> ${report.overview.summary}\n\n## Figure 概览\n\n- 类型：${report.overview.figure_type}\n- 面板：${report.overview.panels_detected}\n- 置信度：${report.overview.overall_confidence}\n- 输入质量：${report.overview.input_quality}\n- 核心信息：${report.overview.core_message}\n\n## 科学问题与证据链\n\n**研究问题：** ${report.evidence_chain.question}\n\n**比较：** ${report.evidence_chain.comparison}\n\n### 观察\n${report.evidence_chain.observations.map((item) => `- ${item}`).join('\n')}\n\n### 支持的结论\n${report.evidence_chain.supported_conclusions.map((item) => `- ${item}`).join('\n')}\n\n### 不支持直接推出的结论\n${report.evidence_chain.unsupported_conclusions.map((item) => `- ${item}`).join('\n')}\n\n## Panel 逐图解析\n\n${panels}\n\n## 数据需求\n\n- 数据模态：${report.data_requirements.modality}\n- 必需文件：${report.data_requirements.files.join('；')}\n- 元数据字段：${report.data_requirements.metadata_fields.join('；')}\n- 统计单位：${report.data_requirements.statistical_unit}\n\n## 复现流程\n\n${steps}\n\n## 关键参数\n\n| 参数 | 推荐值 | 合理范围 | 对图形的影响 | 依据 |\n|---|---|---|---|---|\n${parameters}\n\n## 推荐复现 Prompt\n\n**${recommendedPrompt.title}**\n\n适用对象：${recommendedPrompt.target}\n\n### 使用前准备\n${recommendedPrompt.required_inputs.map((item) => `- ${item}`).join('\n')}\n\n### 预期交付\n${recommendedPrompt.expected_outputs.map((item) => `- ${item}`).join('\n')}\n\n${promptBlock}\n\n### 使用说明\n${recommendedPrompt.usage_notes.map((item) => `- ${item}`).join('\n')}\n\n## Python 框架\n\n${pythonBlock}\n\n## R 框架\n\n${rBlock}\n\n## 最小可复现清单\n${report.minimum_checklist.map((item) => `- [ ] ${item}`).join('\n')}\n`;
}

function Topbar({ onSettings, compact = false }: { onSettings: () => void; compact?: boolean }) {
  return (
    <header className={`topbar ${compact ? 'compact' : ''}`}>
      <button className="brand brand-button" type="button" onClick={() => window.location.reload()} aria-label="图析首页">
        <span className="brand-mark">析</span>
        <span><strong>图析</strong><small>FIGURE REVIEW</small></span>
      </button>
      <div className="topbar-center">生命科学 Figure 复现工作台</div>
      <div className="topbar-actions">
        <div className="security-note"><span /> 公开站点 · Key 仅在本机持久化</div>
        <button className="settings-button" type="button" onClick={onSettings}><span>⚙</span> 模型后台</button>
      </div>
    </header>
  );
}

function CredentialSettings({
  open,
  credentials,
  onClose,
  onChanged,
}: {
  open: boolean;
  credentials: PublicCredential[];
  onClose: () => void;
  onChanged: (credentials: PublicCredential[]) => boolean;
}) {
  const [provider, setProvider] = useState<ProviderId>('openai');
  const [label, setLabel] = useState(PROVIDERS.openai.label);
  const [model, setModel] = useState(PROVIDERS.openai.defaultModel);
  const [endpoint, setEndpoint] = useState('');
  const [apiKey, setApiKey] = useState('');
  const [reasoningEffort, setReasoningEffort] = useState<ReasoningEffort>('high');
  const [contextTokens, setContextTokens] = useState('128000');
  const [maxOutputTokens, setMaxOutputTokens] = useState('16000');
  const [showKey, setShowKey] = useState(false);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [validatedSignature, setValidatedSignature] = useState('');
  const [lastVerification, setLastVerification] = useState<ConnectionResult | null>(null);
  const [message, setMessage] = useState<{ type: 'error' | 'success'; text: string } | null>(null);

  if (!open) return null;

  const changeProvider = (next: ProviderId) => {
    setProvider(next);
    setLabel(PROVIDERS[next].label);
    setModel(PROVIDERS[next].defaultModel);
    setReasoningEffort(next === 'kimi' ? 'max' : 'high');
    setContextTokens(next === 'kimi' ? '1048576' : '128000');
    setEndpoint('');
    setValidatedSignature('');
    setLastVerification(null);
    setMessage(null);
  };

  const invalidateVerification = () => {
    setValidatedSignature('');
    setLastVerification(null);
    setMessage(null);
  };

  const buildDraft = (): CredentialDraft => {
      const trimmedKey = apiKey.trim();
      const trimmedModel = model.trim();
      const parsedContextTokens = Number(contextTokens);
      const parsedMaxOutputTokens = Number(maxOutputTokens);
      if (trimmedKey.length < 8) throw new Error('API Key 格式过短，请检查后重试。');
      if (!trimmedModel) throw new Error('请填写模型 ID。');
      if (!Number.isInteger(parsedContextTokens) || parsedContextTokens < 8_192 || parsedContextTokens > 2_000_000) throw new Error('上下文预算需为 8,192–2,000,000 tokens。');
      if (!Number.isInteger(parsedMaxOutputTokens) || parsedMaxOutputTokens < 2_048 || parsedMaxOutputTokens > 131_072) throw new Error('最大输出需为 2,048–131,072 tokens。');
      if (parsedMaxOutputTokens >= parsedContextTokens) throw new Error('最大输出 tokens 必须小于上下文预算。');
      const normalizedEndpoint = resolveProviderEndpoint(provider, endpoint);
      return {
        provider,
        model: trimmedModel,
        endpoint: normalizedEndpoint,
        apiKey: trimmedKey,
        reasoningEffort,
        contextTokens: parsedContextTokens,
        maxOutputTokens: parsedMaxOutputTokens,
      };
  };

  const draftSignature = (draft: CredentialDraft) => JSON.stringify(draft);

  const requestConnectionTest = async (draft: CredentialDraft): Promise<ConnectionResult> => {
    const response = await fetch('/api/validate-connection', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(draft),
    });
    const payload = await response.json().catch(() => ({})) as Partial<ConnectionResult> & { error?: string };
    if (!response.ok || payload.ok !== true || typeof payload.latencyMs !== 'number' || typeof payload.checkedAt !== 'string') {
      throw new Error(payload.error || '连通性验证失败，请检查提供商状态后重试。');
    }
    return payload as ConnectionResult;
  };

  const testConnection = async () => {
    setTesting(true);
    setMessage(null);
    try {
      const draft = buildDraft();
      const result = await requestConnectionTest(draft);
      setValidatedSignature(draftSignature(draft));
      setLastVerification(result);
      setMessage({ type: 'success', text: `连接成功 · ${result.latencyMs.toLocaleString()} ms。${result.note}` });
    } catch (error) {
      setValidatedSignature('');
      setLastVerification(null);
      setMessage({ type: 'error', text: error instanceof Error ? error.message : '连通性验证失败。' });
    } finally {
      setTesting(false);
    }
  };

  const save = async (event: FormEvent) => {
    event.preventDefault();
    setSaving(true);
    setMessage(null);
    try {
      const trimmedLabel = label.trim();
      if (!trimmedLabel) throw new Error('请填写配置名称。');
      const draft = buildDraft();
      const signature = draftSignature(draft);
      const verification = signature === validatedSignature && lastVerification
        ? lastVerification
        : await requestConnectionTest(draft);
      const now = new Date().toISOString();
      const existing = editingId ? credentials.find((item) => item.id === editingId) : undefined;
      const credential: PublicCredential = {
        id: existing?.id || crypto.randomUUID(),
        label: trimmedLabel,
        ...draft,
        keyHint: `•••• ${draft.apiKey.slice(-4)}`,
        verifiedAt: verification.checkedAt,
        verifiedLatencyMs: verification.latencyMs,
        createdAt: existing?.createdAt || now,
        updatedAt: now,
      };
      const nextCredentials = existing
        ? credentials.map((item) => item.id === existing.id ? credential : item)
        : [credential, ...credentials].slice(0, 20);
      if (!onChanged(nextCredentials)) {
        throw new Error('浏览器拒绝保存配置，请检查隐私设置或本机存储空间。');
      }
      setApiKey('');
      setEditingId(null);
      setValidatedSignature('');
      setLastVerification(null);
      setMessage({ type: 'success', text: `连接已验证（${verification.latencyMs.toLocaleString()} ms）并保存在当前浏览器，可立即用于 Figure 解析。` });
    } catch (error) {
      setMessage({ type: 'error', text: error instanceof Error ? error.message : '保存失败。' });
    } finally {
      setSaving(false);
    }
  };

  const edit = (credential: PublicCredential) => {
    setEditingId(credential.id);
    setProvider(credential.provider);
    setLabel(credential.label);
    setModel(credential.model);
    setEndpoint(credential.endpoint || '');
    setApiKey(credential.apiKey);
    setReasoningEffort(credential.reasoningEffort);
    setContextTokens(String(credential.contextTokens));
    setMaxOutputTokens(String(credential.maxOutputTokens));
    setShowKey(false);
    setValidatedSignature('');
    setLastVerification(null);
    setMessage(credential.endpoint ? null : { type: 'error', text: '请补充你自己的 API Base URL，然后验证并更新。' });
  };

  const cancelEdit = () => {
    setEditingId(null);
    setProvider('openai');
    setLabel(PROVIDERS.openai.label);
    setModel(PROVIDERS.openai.defaultModel);
    setEndpoint('');
    setApiKey('');
    setReasoningEffort('high');
    setContextTokens('128000');
    setMaxOutputTokens('16000');
    setValidatedSignature('');
    setLastVerification(null);
    setMessage(null);
  };

  const remove = (credential: PublicCredential) => {
    if (!window.confirm(`删除“${credential.label}”？报告正文会保留，但使用该模型的复现验收需要重新添加配置。`)) return;
    setMessage(null);
    if (!onChanged(credentials.filter((item) => item.id !== credential.id))) {
      setMessage({ type: 'error', text: '浏览器拒绝更新配置，请检查隐私设置。' });
    }
    if (editingId === credential.id) cancelEdit();
  };

  return (
    <div className="modal-backdrop" role="presentation">
      <section className="settings-modal" role="dialog" aria-modal="true" aria-labelledby="settings-title">
        <header className="settings-header">
          <div><span className="vault-kicker">DEVICE MODEL VAULT</span><h2 id="settings-title">模型后台</h2><p>API Key 保存在当前浏览器，直到你主动删除。换电脑后需要重新设置。</p></div>
          <button type="button" onClick={onClose} aria-label="关闭模型后台">×</button>
        </header>

        <div className="settings-grid">
          <div className="credential-library">
            <div className="section-label"><span>已保存配置</span><b>{credentials.length}</b></div>
            {credentials.length ? credentials.map((credential) => (
              <article className="credential-card" key={credential.id}>
                <div className={`provider-monogram provider-${credential.provider}`}>{credential.provider === 'compatible' ? 'API' : PROVIDERS[credential.provider].label.slice(0, 2)}</div>
                <div><strong>{credential.label}</strong><span>{credential.model}</span><small>{credential.keyHint}{credential.endpoint ? ` · ${credentialHostname(credential.endpoint)}` : ''}</small><small>{credential.reasoningEffort} effort · {credential.contextTokens.toLocaleString()} ctx · {credential.maxOutputTokens.toLocaleString()} out</small>{credential.endpoint ? credential.verifiedAt && <small className="verified-mark">✓ 保存时已验证{credential.verifiedLatencyMs ? ` · ${credential.verifiedLatencyMs.toLocaleString()} ms` : ''}</small> : <small className="endpoint-missing">需补充 Base URL</small>}</div>
                <div className="credential-card-actions"><button type="button" onClick={() => edit(credential)} aria-label={`编辑 ${credential.label}`}>编辑</button><button type="button" onClick={() => remove(credential)} aria-label={`删除 ${credential.label}`}>删除</button></div>
              </article>
            )) : (
              <div className="credential-empty"><span>◇</span><strong>还没有模型配置</strong><p>在右侧添加第一个多模态模型。保存后，之后的分析无需再次输入 Key。</p></div>
            )}
            <div className="vault-note"><span>●</span><p><strong>密钥策略</strong>配置存放在此站点的浏览器本机存储中，不同步到 ChatGPT，也不写入站点数据库。分析时才随请求发送。</p></div>
          </div>

          <form className="credential-form" onSubmit={save}>
            <div className="section-label"><span>{editingId ? '编辑模型配置' : '添加模型配置'}</span>{editingId ? <button type="button" onClick={cancelEdit}>取消编辑</button> : <b>NEW</b>}</div>
            <fieldset>
              <legend>API 提供商</legend>
              <div className="provider-options">
                {(Object.keys(PROVIDERS) as ProviderId[]).map((id) => (
                  <button className={provider === id ? 'active' : ''} type="button" key={id} onClick={() => changeProvider(id)}>{PROVIDERS[id].label}</button>
                ))}
              </div>
            </fieldset>
            <div className="form-row two">
              <label><span>提供商 / 配置名称</span><input value={label} onChange={(event) => setLabel(event.target.value)} placeholder="例如 Kimi" maxLength={60} required /></label>
              <label><span>模型名称（API model ID）</span><input value={model} list={provider === 'kimi' ? 'kimi-coding-models' : undefined} onChange={(event) => { setModel(event.target.value); invalidateVerification(); }} placeholder={provider === 'kimi' ? '例如 k3' : '例如 gpt-5.4'} required /><datalist id="kimi-coding-models"><option value="k3" /><option value="k3-256k" /><option value="kimi-for-coding" /><option value="kimi-for-coding-highspeed" /></datalist><small>请求会原样使用此模型 ID，不锁定为默认模型。</small></label>
            </div>
            <label><span>API Base URL</span><input type="url" value={endpoint} onChange={(event) => { setEndpoint(event.target.value); invalidateVerification(); }} placeholder="请输入提供商给你的 HTTPS Base URL" required /><small>地址完全由你填写，站点不预设服务商域名。{PROVIDERS[provider].endpointHint}；也可直接填完整 Endpoint。验证和分析时 Key 会发送到该地址，请仔细核对域名。</small></label>
            <div className="form-row three advanced-controls">
              <label><span>思考强度</span><select value={reasoningEffort} onChange={(event) => { setReasoningEffort(event.target.value as ReasoningEffort); invalidateVerification(); }}>{REASONING_OPTIONS.map((option) => <option value={option.value} key={option.value}>{option.label}</option>)}</select></label>
              <label><span>上下文预算</span><input type="number" min="8192" max="2000000" step="1024" value={contextTokens} onChange={(event) => { setContextTokens(event.target.value); invalidateVerification(); }} /><small>tokens；用于裁剪图注与会审材料，不能突破模型自身窗口。</small></label>
              <label><span>最大输出</span><input type="number" min="2048" max="131072" step="1024" value={maxOutputTokens} onChange={(event) => { setMaxOutputTokens(event.target.value); invalidateVerification(); }} /><small>tokens；作为提供商的输出上限发送。</small></label>
            </div>
            <p className="control-note">{provider === 'kimi' ? 'K3 的 minimal/low 会映射为 low，medium/high 映射为 high，xhigh/max 映射为 max。k3 最高 1,048,576 tokens 取决于会员档位；k3-256k 固定为 262,144。' : '思考强度会转换为各提供商的原生参数；若所选模型不支持该等级，连通性验证会返回明确错误。'}</p>
            <label><span>API Key</span><div className="key-field"><input type={showKey ? 'text' : 'password'} autoComplete="new-password" spellCheck={false} value={apiKey} onChange={(event) => { setApiKey(event.target.value); invalidateVerification(); }} placeholder={`${PROVIDERS[provider].keyPrefix}••••••••••••••••`} required /><button type="button" onClick={() => setShowKey((value) => !value)}>{showKey ? '隐藏' : '显示'}</button></div><small>验证会发起一次最小模型请求，可能计入提供商额度。Key 仅在本浏览器持久化，服务端不保存。</small></label>
            {message && <div className={`form-message ${message.type}`}>{message.text}</div>}
            <div className="credential-actions"><button className="test-connection" type="button" onClick={testConnection} disabled={testing || saving}>{testing ? <><i className="button-spinner" /> 正在验证…</> : '验证连接'}</button><button className="save-credential" type="submit" disabled={saving || testing}>{saving ? <><i className="button-spinner" /> 正在验证并保存…</> : <>{editingId ? '验证并更新' : '验证并保存在此浏览器'}<b>→</b></>}</button></div>
          </form>
        </div>
      </section>
    </div>
  );
}

function Intake({
  credentials,
  selectedCredential,
  onSelectCredential,
  onOpenSettings,
  onReport,
}: {
  credentials: PublicCredential[];
  selectedCredential: string;
  onSelectCredential: (id: string) => void;
  onOpenSettings: () => void;
  onReport: (report: FigureReport, previewUrl: string, credentialId: string) => void;
}) {
  const [figure, setFigure] = useState<File | null>(null);
  const [previewUrl, setPreviewUrl] = useState('');
  const [legend, setLegend] = useState('');
  const [reviewMode, setReviewMode] = useState(false);
  const [reviewIds, setReviewIds] = useState<string[]>([]);
  const [phase, setPhase] = useState(-1);
  const [error, setError] = useState('');
  const inputRef = useRef<HTMLInputElement>(null);
  const analyzing = phase >= 0;

  useEffect(() => {
    return () => {
      if (previewUrl) URL.revokeObjectURL(previewUrl);
    };
  }, [previewUrl]);

  useEffect(() => {
    if (!analyzing) return;
    const timer = window.setInterval(() => setPhase((value) => Math.min(value + 1, ANALYSIS_PHASES.length - 1)), 4_200);
    return () => window.clearInterval(timer);
  }, [analyzing]);

  const acceptFile = (file?: File) => {
    setError('');
    if (!file) return;
    if (!['image/png', 'image/jpeg', 'image/webp'].includes(file.type)) {
      setError('请上传 PNG、JPG 或 WebP 格式的 Figure 截图。');
      return;
    }
    if (file.size > 15 * 1024 * 1024) {
      setError('图片超过 15 MB，请先导出更小的截图。');
      return;
    }
    setFigure(file);
    setPreviewUrl(URL.createObjectURL(file));
  };

  const handleSelect = (event: ChangeEvent<HTMLInputElement>) => acceptFile(event.target.files?.[0]);
  const handleDrop = (event: DragEvent<HTMLDivElement>) => { event.preventDefault(); acceptFile(event.dataTransfer.files?.[0]); };

  const analyze = async () => {
    if (!figure || !selectedCredential) return;
    const validReviewIds = reviewIds.filter((id) => id !== selectedCredential && credentials.some((item) => item.id === id));
    const credentialIds = reviewMode
      ? [...new Set([selectedCredential, ...validReviewIds])].slice(0, 3)
      : [selectedCredential];
    const requestCredentials = credentialIds
      .map((id) => credentials.find((item) => item.id === id))
      .filter((item): item is PublicCredential => Boolean(item));
    if (reviewMode && requestCredentials.length < 2) {
      setError('专家会审至少需要选择两个已保存的模型配置。');
      return;
    }
    if (!requestCredentials.length) {
      setError('所选模型配置已不存在，请在模型后台重新选择。');
      return;
    }
    setError('');
    setPhase(0);
    try {
      const prepared = await prepareFigure(figure);
      setPhase(1);
      const response = await fetch('/api/analyze', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          credentials: requestCredentials,
          legend,
          image: prepared.dataUrl,
        }),
      });
      const payload = await response.json() as { report?: FigureReport; error?: string };
      if (!response.ok || !payload.report) throw new Error(payload.error || '模型没有返回分析报告。');
      setPhase(ANALYSIS_PHASES.length - 1);
      onReport(payload.report, prepared.dataUrl, requestCredentials[0].id);
    } catch (analysisError) {
      setError(analysisError instanceof Error ? analysisError.message : '解析失败，请稍后重试。');
      setPhase(-1);
    }
  };

  const selected = credentials.find((item) => item.id === selectedCredential);
  const toggleReviewCredential = (id: string) => {
    if (id === selectedCredential) return;
    setReviewIds((current) => current.includes(id) ? current.filter((item) => item !== id) : current.length < 2 ? [...current, id] : current);
  };

  return (
    <section className="workspace">
      <div className="intro-column">
        <div className="eyebrow"><span>01</span> FIGURE INTAKE</div>
        <h1>从论文 Figure，<br />到可执行的复现方案</h1>
        <p className="lede">上传 Figure 截图与对应图注。系统将识别面板结构、实验逻辑、数据类型与视觉编码，生成逐面板拆解和绘图路径。</p>
        <div className={`dropzone ${previewUrl ? 'has-preview' : ''}`} onDrop={handleDrop} onDragOver={(event) => event.preventDefault()}>
          <input ref={inputRef} type="file" accept="image/png,image/jpeg,image/webp" onChange={handleSelect} hidden />
          {previewUrl ? (
            <>
              <img src={previewUrl} alt="已上传的 Figure 预览" />
              <div className="file-strip"><span className="file-type">FIG</span><span><strong>{figure?.name}</strong><small>{figure ? `${(figure.size / 1024 / 1024).toFixed(2)} MB` : ''}</small></span><button type="button" onClick={() => inputRef.current?.click()}>更换</button></div>
            </>
          ) : (
            <button className="dropzone-button" type="button" onClick={() => inputRef.current?.click()}><span className="upload-glyph">↗</span><strong>将 Figure 拖到这里</strong><small>或点击选择清晰截图</small><em>PNG · JPG · WEBP　最大 15 MB</em></button>
          )}
        </div>
      </div>

      <aside className="legend-column">
        <div className="panel-heading"><div><span className="step-index">02</span><span>ANALYSIS CONTEXT</span></div><span className="recommended">强烈建议</span></div>
        <label htmlFor="legend">粘贴完整 Figure legend</label>
        <p>包括面板标记、统计方法、缩写和样本信息；这些细节会显著提高复现精度。</p>
        <div className="textarea-wrap"><textarea id="legend" value={legend} onChange={(event) => setLegend(event.target.value)} placeholder={'Figure 3. Single-cell landscape of...\n\n(A) UMAP visualization of...\n(B) Violin plots showing...'} /><span>{legend.length.toLocaleString()} 字符</span></div>

        <div className="model-picker">
          <div className="model-picker-heading"><span className="step-index">03</span><div><strong>选择解析模型</strong><small>后台保存后可持续复用</small></div><button type="button" onClick={onOpenSettings}>管理</button></div>
          <div className="analysis-mode-toggle"><button type="button" className={!reviewMode ? 'active' : ''} onClick={() => setReviewMode(false)}>单模型解析</button><button type="button" className={reviewMode ? 'active' : ''} onClick={() => setReviewMode(true)}>专家会审 <em>推荐</em></button></div>
          {credentials.length ? (
            <div className="select-wrap"><select value={selectedCredential} onChange={(event) => { const id = event.target.value; setReviewIds((current) => current.filter((item) => item !== id)); onSelectCredential(id); }}>{credentials.map((credential) => <option value={credential.id} key={credential.id}>{credential.label} · {credential.model}</option>)}</select><span>⌄</span></div>
          ) : (
            <button className="empty-model-button" type="button" onClick={onOpenSettings}><b>＋</b><span><strong>添加第一个模型配置</strong><small>支持 OpenAI、Claude、Gemini、Kimi 与兼容端点</small></span></button>
          )}
          {selected && <div className="selected-model-meta"><span className={`provider-dot provider-${selected.provider}`} />{PROVIDERS[selected.provider].label}<b>{selected.keyHint}</b></div>}
          {reviewMode && credentials.length > 1 && <div className="review-model-list"><p>再选择 1–2 位独立审阅者；主模型将复核并综合：</p>{credentials.filter((item) => item.id !== selectedCredential).map((credential) => { const active = reviewIds.includes(credential.id); return <button type="button" className={active ? 'active' : ''} onClick={() => toggleReviewCredential(credential.id)} key={credential.id}><i>{active ? '✓' : '+'}</i><span><strong>{credential.label}</strong><small>{credential.model}</small></span></button>; })}<small>会审会产生每个模型各 1 次分析，并增加 1 次综合请求。</small></div>}
        </div>

        <div className="evidence-key"><span><i className="dot visible" />截图可见</span><span><i className="dot explicit" />Legend 明示</span><span><i className="dot inferred" />模型推断</span><span><i className="dot pending" />待确认</span></div>
        {error && <div className="analysis-error">{error}</div>}
        <button className="analyze-button" type="button" disabled={!figure || !selectedCredential || analyzing} onClick={analyze}><span>{analyzing ? ANALYSIS_PHASES[phase] : reviewMode ? '开始专家会审' : '开始专业解析'}</span>{analyzing ? <i className="spinner" /> : <b>→</b>}</button>
        {analyzing && <div className="progress-track"><span style={{ width: `${((phase + 1) / ANALYSIS_PHASES.length) * 100}%` }} /></div>}
        <div className="privacy-copy"><span>◇</span><p><strong>按次处理</strong>Figure、legend 与所选 Key 只用于本次模型调用，不写入站点数据库；请勿在共享设备保存密钥。</p></div>
      </aside>
    </section>
  );
}

function PanelCard({ panel }: { panel: FigurePanel }) {
  return (
    <article className="panel-card">
      <header><span className="panel-letter">{panel.id}</span><div><small>PANEL TYPE</small><h3>{panel.chart_type}</h3></div><ConfidenceBadge value={panel.confidence} /></header>
      <p className="panel-purpose">{panel.purpose}</p>
      <div className="panel-finding"><span>主要发现</span><p>{panel.finding}</p></div>
      <div className="panel-grid"><div><h4>可见元素</h4><BulletList items={panel.visible_elements} /></div><div><h4>视觉编码</h4><BulletList items={panel.encodings} /></div><div><h4>输入数据</h4><BulletList items={panel.input_data} /></div><div><h4>方法路径</h4><BulletList items={panel.methods} /></div></div>
      <div className="interpretation"><strong>科学解读</strong><p>{panel.interpretation}</p></div>
      <footer>{panel.source_tags.map((tag) => <SourceChip value={tag} key={tag} />)}</footer>
    </article>
  );
}

function ReproductionReview({ referenceImage, credential }: { referenceImage: string; credential?: PublicCredential }) {
  const [candidate, setCandidate] = useState<File | null>(null);
  const [candidatePreview, setCandidatePreview] = useState('');
  const [comparison, setComparison] = useState<ComparisonReport | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    return () => {
      if (candidatePreview) URL.revokeObjectURL(candidatePreview);
    };
  }, [candidatePreview]);

  const chooseCandidate = (file?: File) => {
    setError('');
    setComparison(null);
    if (!file) return;
    if (!['image/png', 'image/jpeg', 'image/webp'].includes(file.type) || file.size > 15 * 1024 * 1024) {
      setError('请上传不超过 15 MB 的 PNG、JPG 或 WebP 复现图。');
      return;
    }
    setCandidate(file);
    setCandidatePreview(URL.createObjectURL(file));
  };

  const compare = async () => {
    if (!candidate || !credential || !referenceImage) return;
    setLoading(true);
    setError('');
    try {
      const prepared = await prepareFigure(candidate);
      const response = await fetch('/api/analyze', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          task: 'compare',
          credentials: [credential],
          image: referenceImage,
          candidateImage: prepared.dataUrl,
        }),
      });
      const payload = await response.json() as { comparison?: ComparisonReport; error?: string };
      if (!response.ok || !payload.comparison) throw new Error(payload.error || '没有获得验收报告。');
      setComparison(payload.comparison);
    } catch (compareError) {
      setError(compareError instanceof Error ? compareError.message : '验收失败，请稍后重试。');
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="reproduction-review">
      <section className="compare-intro"><div className="section-kicker">VISUAL ACCEPTANCE LOOP</div><h2>上传第一版复现图，开始逐项验收</h2><p>模型会同时查看参考 Figure 与你的草稿，按布局、比例、视觉编码、坐标轴、字体、图例和统计标注给出下一轮修正清单。</p></section>
      <div className="compare-images">
        <article><header><span>REFERENCE</span><strong>参考 Figure</strong></header><img src={referenceImage} alt="参考 Figure" /></article>
        <article className={!candidatePreview ? 'empty' : ''}><header><span>REPRODUCTION</span><strong>复现草稿</strong></header>{candidatePreview ? <img src={candidatePreview} alt="待验收的复现 Figure" /> : <button type="button" onClick={() => inputRef.current?.click()}><b>＋</b><span>上传复现图</span><small>PNG · JPG · WEBP</small></button>}<input ref={inputRef} type="file" accept="image/png,image/jpeg,image/webp" hidden onChange={(event) => chooseCandidate(event.target.files?.[0])} />{candidatePreview && <button className="replace-candidate" type="button" onClick={() => inputRef.current?.click()}>更换草稿</button>}</article>
      </div>
      {error && <div className="analysis-error">{error}</div>}
      {!credential && <div className="analysis-error">生成本报告时使用的模型配置已被删除。请返回首页选择模型并重新解析后，再开始复现验收。</div>}
      <button className="compare-button" type="button" disabled={!candidate || loading || !credential} onClick={compare}>{loading ? <><i className="spinner" /> 正在进行双图视觉验收…</> : <>开始逐项比对 <b>→</b></>}</button>

      {comparison && <div className="comparison-results">
        <section className="score-hero"><div className="score-ring" style={{ '--score': `${comparison.overall_score}%` } as CSSProperties}><strong>{comparison.overall_score}</strong><span>/ 100</span></div><div><span>OVERALL FIDELITY</span><h2>总体复现相似度</h2><p>{comparison.summary}</p></div></section>
        <section className="report-section"><div className="section-kicker">DIMENSION REVIEW</div><h2>逐维度验收</h2><div className="dimension-table">{comparison.dimensions.map((dimension) => <div key={dimension.name}><div className="dimension-score"><strong>{dimension.score}</strong><span>{dimension.name}</span><i><b style={{ width: `${dimension.score}%` }} /></i></div><div><span>参考图</span><p>{dimension.reference}</p></div><div><span>当前草稿</span><p>{dimension.candidate}</p></div><div className="dimension-fix"><span>{dimension.priority}优先级 · 修正建议</span><p>{dimension.fix}</p></div></div>)}</div></section>
        <div className="content-grid two-column"><section className="report-section"><div className="section-kicker">BLOCKERS</div><h2>阻断项</h2><BulletList items={comparison.blocking_issues} tone="caution" /></section><section className="report-section"><div className="section-kicker">NEXT ITERATION</div><h2>下一轮修改顺序</h2><ol className="numbered-list">{comparison.next_iteration.map((item, index) => <li key={item}><span>{String(index + 1).padStart(2, '0')}</span><p>{item}</p></li>)}</ol></section></div>
        <section className="comparison-limit"><strong>验收边界</strong><p>{comparison.limitations.join('；')}</p></section>
      </div>}
    </div>
  );
}

function ReportWorkspace({ report, previewUrl, credential, onNew, onSettings }: { report: FigureReport; previewUrl: string; credential?: PublicCredential; onNew: () => void; onSettings: () => void }) {
  const [tab, setTab] = useState<ReportTab>('overview');
  const [codeLanguage, setCodeLanguage] = useState<'python' | 'r'>('python');
  const [copyState, setCopyState] = useState('复制完整分析');
  const [promptCopyState, setPromptCopyState] = useState('复制 Prompt');

  const copyReport = async () => {
    try {
      await navigator.clipboard.writeText(reportToMarkdown(report));
      setCopyState('已复制');
    } catch {
      setCopyState('复制失败');
    }
    window.setTimeout(() => setCopyState('复制完整分析'), 1_600);
  };

  const download = () => {
    const blob = new Blob([reportToMarkdown(report)], { type: 'text/markdown;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = `${report.overview.title.replace(/[\\/:*?"<>|]/g, '-').slice(0, 70) || 'figure-analysis'}.md`;
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 0);
  };

  const copyRecommendedPrompt = async () => {
    try {
      await navigator.clipboard.writeText(report.reproduction.recommended_prompt.prompt);
      setPromptCopyState('已复制，可直接粘贴');
    } catch {
      setPromptCopyState('复制失败，请手动选择');
    }
    window.setTimeout(() => setPromptCopyState('复制 Prompt'), 1_800);
  };

  const downloadRecommendedPrompt = () => {
    const prompt = report.reproduction.recommended_prompt;
    const content = [
      prompt.title,
      `适用对象：${prompt.target}`,
      '',
      '使用前准备：',
      ...prompt.required_inputs.map((item) => `- ${item}`),
      '',
      '推荐 Prompt：',
      prompt.prompt,
      '',
      '预期交付：',
      ...prompt.expected_outputs.map((item) => `- ${item}`),
      '',
      '使用说明：',
      ...prompt.usage_notes.map((item) => `- ${item}`),
    ].join('\n');
    const blob = new Blob([content], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = `${report.overview.title.replace(/[\\/:*?"<>|]/g, '-').slice(0, 60) || 'figure'}-reproduction-prompt.txt`;
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 0);
  };

  return (
    <main className="report-shell">
      <Topbar onSettings={onSettings} compact />
      <header className="report-hero">
        <div className="report-title-block"><div className="eyebrow"><span>✓</span> ANALYSIS COMPLETE</div><h1>{report.overview.title}</h1><p>{report.overview.summary}</p></div>
        <div className="report-actions"><button type="button" onClick={copyReport}>{copyState}</button><button type="button" onClick={download}>导出 Markdown</button><button className="primary" type="button" onClick={onNew}>＋ 新的解析</button></div>
      </header>

      <nav className="report-tabs" aria-label="分析报告章节">{REPORT_TABS.map((item) => <button type="button" className={tab === item.id ? 'active' : ''} onClick={() => setTab(item.id)} key={item.id}><span>{item.index}</span>{item.label}</button>)}</nav>

      <div className="report-layout">
        <aside className="report-sidebar">
          <div className="figure-preview-card">
            <span>INPUT FIGURE</span>
            {previewUrl ? <img src={previewUrl} alt="本次分析的 Figure" /> : <div className="preview-placeholder">FIGURE</div>}
          </div>
          <div className="report-facts"><div><span>面板</span><strong>{report.overview.panels_detected}</strong></div><div><span>总体置信度</span><strong>{report.overview.overall_confidence}</strong></div><div><span>模型</span><strong>{report.meta.model}</strong></div></div>
          <div className="input-quality"><span>输入质量</span><p>{report.overview.input_quality}</p></div>
          <div className="source-legend"><span>证据标签</span><SourceChip value="截图可见" /><SourceChip value="Legend 明示" /><SourceChip value="模型推断" /><SourceChip value="待确认" /></div>
        </aside>

        <div className="report-content">
          {report.review && <section className="review-summary"><div><span>EXPERT CONSENSUS</span><h2>{report.review.models.length} 模型专家会审</h2><p>{report.review.synthesis_note}</p></div><div className="review-model-pills">{report.review.models.map((model) => <span key={`${model.provider}-${model.model}`}><i className={`provider-dot provider-${model.provider}`} />{model.model}<ConfidenceBadge value={model.confidence} /></span>)}</div></section>}
          {tab === 'overview' && (
            <>
              <section className="core-message"><span>CORE MESSAGE</span><p>{report.overview.core_message}</p><ConfidenceBadge value={report.overview.overall_confidence} /></section>
              <div className="content-grid two-column">
                <section className="report-section"><div className="section-kicker">SCIENTIFIC QUESTION</div><h2>研究问题与比较</h2><dl className="evidence-dl"><div><dt>研究问题</dt><dd>{report.evidence_chain.question}</dd></div><div><dt>核心比较</dt><dd>{report.evidence_chain.comparison}</dd></div></dl><h4>截图与图注支持的观察</h4><BulletList items={report.evidence_chain.observations} /></section>
                <section className="report-section"><div className="section-kicker">INFERENCE BOUNDARY</div><h2>证据边界</h2><h4>支持的结论</h4><BulletList items={report.evidence_chain.supported_conclusions} tone="positive" /><h4>不能直接推出</h4><BulletList items={report.evidence_chain.unsupported_conclusions} tone="caution" /></section>
              </div>
              <section className="report-section"><div className="section-kicker">VISUAL GRAMMAR</div><h2>视觉语法解码</h2><div className="visual-grid"><div><span>布局</span><p>{report.visual_grammar.layout}</p></div><div><span>字体</span><p>{report.visual_grammar.typography}</p></div><div><span>坐标轴</span><p>{report.visual_grammar.axes}</p></div><div><span>图例</span><p>{report.visual_grammar.legends}</p></div><div><span>标注</span><p>{report.visual_grammar.annotations}</p></div></div><div className="palette-row">{report.visual_grammar.palette.map((entry) => { const color = entry.match(/#[0-9a-fA-F]{6}/)?.[0] || '#b9b4aa'; return <span key={entry}><i style={{ backgroundColor: color }} />{entry}</span>; })}</div></section>
              <section className="report-section"><div className="section-kicker">QUESTIONS TO RESOLVE</div><h2>进一步确认后可提升精度</h2><div className="question-list">{report.follow_up_questions.map((question, index) => <div key={question}><span>{String(index + 1).padStart(2, '0')}</span><p>{question}</p></div>)}</div></section>
            </>
          )}

          {tab === 'panels' && <div className="panel-stack">{report.panels.map((panel) => <PanelCard panel={panel} key={panel.id} />)}</div>}

          {tab === 'methods' && (
            <>
              <section className="report-section data-hero"><div><div className="section-kicker">DATA MODALITY</div><h2>{report.data_requirements.modality}</h2><p>统计单位：{report.data_requirements.statistical_unit}</p></div><span>DATA → METHOD → PANEL</span></section>
              <div className="content-grid two-column"><section className="report-section"><h3>必需文件</h3><BulletList items={report.data_requirements.files} /><h3>元数据字段</h3><div className="tag-cloud">{report.data_requirements.metadata_fields.map((item) => <span key={item}>{item}</span>)}</div></section><section className="report-section"><h3>预处理路径</h3><ol className="numbered-list">{report.data_requirements.preprocessing.map((item, index) => <li key={item}><span>{String(index + 1).padStart(2, '0')}</span><p>{item}</p></li>)}</ol></section></div>
              <section className="report-section"><div className="section-kicker">QUALITY CONTROL</div><h2>质量控制与潜在混杂</h2><div className="content-grid two-column inset"><div><h4>必须核查</h4><BulletList items={report.data_requirements.qc} /></div><div><h4>潜在混杂</h4><BulletList items={report.evidence_chain.confounders} tone="caution" /></div></div></section>
            </>
          )}

          {tab === 'reproduce' && (
            <>
              <section className="prompt-entry-card"><div><span>MODEL-READY PROMPT</span><h2>把蓝图交给大模型继续执行</h2><p>已根据这张 Figure 的面板、数据、统计与视觉要求生成专属 Prompt。</p></div><button type="button" onClick={() => setTab('prompt')}>查看推荐 Prompt <b>→</b></button></section>
              <section className="report-section"><div className="section-kicker">REPRODUCTION PIPELINE</div><div className="section-title-row"><h2>可执行复现工作流</h2><div className="tag-cloud">{report.reproduction.toolchain.map((tool) => <span key={tool}>{tool}</span>)}</div></div><div className="workflow-list">{report.reproduction.workflow_steps.map((step, index) => <div key={`${step.title}-${index}`}><span>{String(index + 1).padStart(2, '0')}</span><div><h3>{step.title}</h3><p>{step.detail}</p><small>输出 · {step.output}</small></div></div>)}</div></section>
              <section className="report-section"><div className="section-kicker">PARAMETER RECOVERY</div><h2>关键参数与合理范围</h2><div className="parameter-table"><div className="parameter-head"><span>参数</span><span>推荐值 / 范围</span><span>对图形的影响</span><span>依据</span></div>{report.reproduction.parameters.map((parameter, index) => <div className="parameter-row" key={`${parameter.name}-${index}`}><strong>{parameter.name}</strong><span><b>{parameter.recommended}</b><small>{parameter.range}</small></span><p>{parameter.impact}</p><span><SourceChip value={parameter.source} /><ConfidenceBadge value={parameter.confidence} /></span></div>)}</div></section>
              <section className="report-section code-section"><div className="code-header"><div><div className="section-kicker">CODE SCAFFOLD</div><h2>代码框架</h2></div><div><button className={codeLanguage === 'python' ? 'active' : ''} type="button" onClick={() => setCodeLanguage('python')}>Python</button><button className={codeLanguage === 'r' ? 'active' : ''} type="button" onClick={() => setCodeLanguage('r')}>R</button><button type="button" onClick={() => navigator.clipboard.writeText(codeLanguage === 'python' ? report.reproduction.python_code : report.reproduction.r_code)}>复制代码</button></div></div><pre><code>{codeLanguage === 'python' ? report.reproduction.python_code : report.reproduction.r_code}</code></pre><p className="export-spec"><strong>导出规格</strong>{report.reproduction.export_spec}</p></section>
              <section className="report-section"><div className="section-kicker">MINIMUM REPRODUCIBLE CHECKLIST</div><h2>最小可复现清单</h2><div className="checklist">{report.minimum_checklist.map((item) => <label key={item}><input type="checkbox" /><span>{item}</span></label>)}</div></section>
            </>
          )}

          {tab === 'prompt' && (
            <>
              <section className="prompt-hero">
                <div><div className="section-kicker">TAILORED REPRODUCTION PROMPT</div><h2>{report.reproduction.recommended_prompt.title}</h2><p>这不是通用模板，而是本次分析根据面板结构、真实数据需求、统计边界和视觉语法组装出的执行指令。</p><span className="prompt-target">适用于 · {report.reproduction.recommended_prompt.target}</span></div>
                <div className="prompt-actions"><button type="button" className="primary" onClick={copyRecommendedPrompt} aria-live="polite">{promptCopyState}</button><button type="button" onClick={downloadRecommendedPrompt}>下载 .txt</button></div>
              </section>
              <div className="prompt-support-grid">
                <section><span>01 · INPUTS</span><h3>发送前准备</h3><BulletList items={report.reproduction.recommended_prompt.required_inputs} /></section>
                <section><span>02 · DELIVERABLES</span><h3>要求模型交付</h3><BulletList items={report.reproduction.recommended_prompt.expected_outputs} tone="positive" /></section>
              </div>
              <section className="prompt-card"><header><div><span>READY TO COPY</span><strong>推荐复现 Prompt</strong></div><button type="button" onClick={copyRecommendedPrompt}>{promptCopyState}</button></header><pre className="prompt-block"><code>{report.reproduction.recommended_prompt.prompt}</code></pre></section>
              <section className="report-section prompt-usage"><div><div className="section-kicker">HOW TO USE</div><h2>建议使用方式</h2><BulletList items={report.reproduction.recommended_prompt.usage_notes} /></div><button className="prompt-next" type="button" onClick={() => setTab('compare')}>完成第一版后进入复现验收 <b>→</b></button></section>
            </>
          )}

          {tab === 'validate' && (
            <>
              <div className="content-grid two-column"><section className="report-section"><div className="section-kicker">NUMERIC VALIDATION</div><h2>数值核查</h2><BulletList items={report.validation.numeric_checks} /></section><section className="report-section"><div className="section-kicker">VISUAL VALIDATION</div><h2>视觉核查</h2><BulletList items={report.validation.visual_checks} /></section><section className="report-section"><div className="section-kicker">SENSITIVITY</div><h2>敏感性分析</h2><BulletList items={report.validation.sensitivity_tests} /></section><section className="report-section"><div className="section-kicker">COMMON FAILURES</div><h2>常见失败点</h2><BulletList items={report.validation.common_failures} tone="caution" /></section></div>
              <section className="report-section"><div className="section-kicker">UNCERTAINTIES</div><h2>不确定项与补证路径</h2><div className="uncertainty-list">{report.uncertainties.map((item, index) => <div key={`${item.item}-${index}`}><span>{String(index + 1).padStart(2, '0')}</span><div><h3>{item.item}</h3><p>{item.reason}</p><small>如何核实 · {item.resolution}</small></div><ConfidenceBadge value={item.importance} /></div>)}</div></section>
            </>
          )}

          {tab === 'compare' && <ReproductionReview referenceImage={previewUrl} credential={credential} />}
        </div>
      </div>
    </main>
  );
}

export default function Home() {
  const [credentials, setCredentials] = useState<PublicCredential[]>([]);
  const [selectedCredential, setSelectedCredential] = useState('');
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [report, setReport] = useState<FigureReport | null>(null);
  const [reportPreview, setReportPreview] = useState('');
  const [reportCredentialId, setReportCredentialId] = useState('');
  const [loadError, setLoadError] = useState('');

  const updateCredentials = useCallback((next: PublicCredential[]) => {
    try {
      const usable = next.filter((item) => Boolean(item.endpoint));
      const nextSelection = usable.some((item) => item.id === selectedCredential) ? selectedCredential : usable[0]?.id || '';
      window.localStorage.setItem(MODEL_VAULT_STORAGE_KEY, JSON.stringify(next));
      window.localStorage.setItem(MODEL_SELECTION_STORAGE_KEY, nextSelection);
      setCredentials(next);
      setSelectedCredential(nextSelection);
      setLoadError('');
      return true;
    } catch {
      setLoadError('浏览器拒绝保存模型配置。请检查隐私设置或本机存储空间。');
      return false;
    }
  }, [selectedCredential]);

  const selectCredential = useCallback((id: string) => {
    setSelectedCredential(id);
    try {
      window.localStorage.setItem(MODEL_SELECTION_STORAGE_KEY, id);
    } catch {
      setLoadError('模型已切换，但浏览器无法记住本次选择。');
    }
  }, []);

  useEffect(() => {
    let active = true;
    const timer = window.setTimeout(() => {
      if (!active) return;
      try {
        const stored = window.localStorage.getItem(MODEL_VAULT_STORAGE_KEY);
        if (!stored) return;
        const parsed = JSON.parse(stored) as unknown;
        if (!Array.isArray(parsed)) throw new Error('invalid');
        const seenIds = new Set<string>();
        let migratedKimiModel = false;
        let needsEndpointRepair = false;
        const restored = parsed.reduce<PublicCredential[]>((valid, item) => {
          if (!item || typeof item !== 'object') return valid;
          const entry = item as Partial<PublicCredential>;
          const provider = entry.provider;
          if (provider !== 'openai' && provider !== 'anthropic' && provider !== 'gemini' && provider !== 'kimi' && provider !== 'compatible') return valid;
          if (typeof entry.id !== 'string' || !entry.id || seenIds.has(entry.id) || typeof entry.label !== 'string' || !entry.label.trim() || typeof entry.model !== 'string' || !entry.model.trim() || typeof entry.apiKey !== 'string' || entry.apiKey.length < 8) return valid;
          let normalizedEndpoint: string | null = null;
          if (typeof entry.endpoint === 'string' && entry.endpoint.trim()) {
            try {
              normalizedEndpoint = resolveProviderEndpoint(provider, entry.endpoint);
            } catch {
              needsEndpointRepair = true;
            }
          } else {
            needsEndpointRepair = true;
          }
          const restoredEffort = REASONING_OPTIONS.some((option) => option.value === entry.reasoningEffort) ? entry.reasoningEffort as ReasoningEffort : 'default';
          const restoredContext = Number.isInteger(entry.contextTokens) && Number(entry.contextTokens) >= 8_192 && Number(entry.contextTokens) <= 2_000_000 ? Number(entry.contextTokens) : 128_000;
          const restoredOutput = Number.isInteger(entry.maxOutputTokens) && Number(entry.maxOutputTokens) >= 2_048 && Number(entry.maxOutputTokens) < restoredContext ? Number(entry.maxOutputTokens) : 16_000;
          const legacyKimiModel = provider === 'kimi' && entry.model.trim().toLowerCase() === 'kimi-k3';
          if (legacyKimiModel) migratedKimiModel = true;
          seenIds.add(entry.id);
          valid.push({
            id: entry.id,
            label: entry.label.trim(),
            provider,
            model: legacyKimiModel ? 'k3' : entry.model.trim(),
            endpoint: normalizedEndpoint,
            apiKey: entry.apiKey,
            reasoningEffort: restoredEffort,
            contextTokens: restoredContext,
            maxOutputTokens: restoredOutput,
            keyHint: typeof entry.keyHint === 'string' ? entry.keyHint : `•••• ${entry.apiKey.slice(-4)}`,
            verifiedAt: normalizedEndpoint && !legacyKimiModel && typeof entry.verifiedAt === 'string' && !Number.isNaN(Date.parse(entry.verifiedAt)) ? entry.verifiedAt : undefined,
            verifiedLatencyMs: normalizedEndpoint && !legacyKimiModel && Number.isInteger(entry.verifiedLatencyMs) && Number(entry.verifiedLatencyMs) > 0 && Number(entry.verifiedLatencyMs) < 300_000 ? Number(entry.verifiedLatencyMs) : undefined,
            createdAt: typeof entry.createdAt === 'string' ? entry.createdAt : new Date().toISOString(),
            updatedAt: typeof entry.updatedAt === 'string' ? entry.updatedAt : new Date().toISOString(),
          });
          return valid;
        }, []).slice(0, 20);
        const savedSelection = window.localStorage.getItem(MODEL_SELECTION_STORAGE_KEY) || '';
        const usableRestored = restored.filter((item) => Boolean(item.endpoint));
        const restoredSelection = usableRestored.some((item) => item.id === savedSelection) ? savedSelection : usableRestored[0]?.id || '';
        const normalizedStorage = JSON.stringify(restored);
        if (normalizedStorage !== stored) window.localStorage.setItem(MODEL_VAULT_STORAGE_KEY, normalizedStorage);
        setCredentials(restored);
        setSelectedCredential(restoredSelection);
        if (needsEndpointRepair) setLoadError('旧配置中没有你自行填写的 Base URL。Key 仍保留在本浏览器；请在模型后台点击“编辑”补充地址并验证。');
        else if (migratedKimiModel) setLoadError('已将旧 Kimi 模型 ID“kimi-k3”自动更正为“k3”；建议在模型后台重新验证连接。');
        else if (restored.length !== parsed.length) setLoadError('部分旧的或无效模型配置已被忽略，请在模型后台核对。');
      } catch {
        setLoadError('当前浏览器中的模型配置无法读取。你可以在模型后台重新设置。');
      }
    }, 0);
    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, []);

  const handleReport = (nextReport: FigureReport, previewUrl: string, credentialId: string) => {
    setReportPreview(previewUrl);
    setReportCredentialId(credentialId);
    setReport(nextReport);
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };

  const usableCredentials = credentials.filter((item) => Boolean(item.endpoint));
  const settings = <CredentialSettings open={settingsOpen} credentials={credentials} onClose={() => setSettingsOpen(false)} onChanged={updateCredentials} />;

  if (report) {
    return <><ReportWorkspace report={report} previewUrl={reportPreview} credential={credentials.find((item) => item.id === reportCredentialId)} onNew={() => setReport(null)} onSettings={() => setSettingsOpen(true)} />{settings}</>;
  }

  return (
    <main className="app-shell">
      <Topbar onSettings={() => setSettingsOpen(true)} />
      {loadError && <div className="global-alert">{loadError}</div>}
      <Intake credentials={usableCredentials} selectedCredential={selectedCredential} onSelectCredential={selectCredential} onOpenSettings={() => setSettingsOpen(true)} onReport={handleReport} />
      <footer className="footer-line"><span>面板拆解</span><span>证据链</span><span>统计核查</span><span>绘图参数</span><span>复现蓝图</span></footer>
      {settings}
    </main>
  );
}
