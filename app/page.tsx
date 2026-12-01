'use client';

import { ChangeEvent, DragEvent, FormEvent, KeyboardEvent as ReactKeyboardEvent, useCallback, useEffect, useRef, useState } from 'react';
import { API_KEY_CHARACTER_MESSAGE, API_KEY_PATTERN, DEFAULT_MAX_OUTPUT_TOKENS } from '@/lib/credential-limits';
import { PROVIDERS, resolveProviderEndpoint } from '@/lib/provider-config';
import { ApiRequestError, consumeAnalysisStream, fetchLocal, requestConnectionValidation } from '@/lib/client/api';
import { reportToMarkdown } from '@/lib/client/report-markdown';
import { PanelCodeCheck } from './panel-code-check';
import { commitCredentialVersioned, isCredentialStorageReset, normalizeCredentialSnapshotSelection, sharesCredentialOrigin, shouldApplyCredentialSnapshot, type CommitResult } from '@/lib/client/credential-state';
import {
  CREDENTIAL_VAULT_BROADCAST_CHANNEL,
  CREDENTIAL_VAULT_LEGACY_V1_KEY,
  CREDENTIAL_VAULT_LEGACY_V1_SELECTION_KEY,
  CREDENTIAL_VAULT_PULSE_KEY,
  CREDENTIAL_VAULT_SOURCE_ID,
  clearCredentialVault,
  CredentialVaultCapacityError,
  CredentialVaultConflictError,
  CredentialVaultPartialClearError,
  invalidateCredentialVaultOperations,
  loadCredentialVault,
  purgeSessionCredentialVault,
  saveCredentialVault,
} from '@/lib/client/credential-vault';
import { inspectFigure, prepareFigure } from '@/lib/client/image-pipeline';
import { createLatestOperationGate } from '@/lib/client/latest-operation';
import { clearWorkspace, isWorkspaceReset, loadWorkspace, loadWorkspaceIfChanged, resetCorruptWorkspace, saveWorkspace, WORKSPACE_BROADCAST_CHANNEL, WorkspaceConflictError, WorkspaceResetError, type WorkspaceVersion } from '@/lib/client/workspace-store';
import type { AnalysisPhase, ComparisonWorkspace, Confidence, ConnectionResult, EvidenceSource, FigurePanel, FigureReport, ModelCredential, ProviderId, ReasoningEffort, ReportTab, WorkspaceRecord } from '@/lib/types';

const REPORT_TABS = [
  { id: 'overview', label: '概览' },
  { id: 'panels', label: '逐图解析' },
  { id: 'methods', label: '数据与方法' },
  { id: 'reproduce', label: '复现步骤' },
  { id: 'prompt', label: '推荐 Prompt' },
  { id: 'validate', label: '核查' },
  { id: 'compare', label: '图像比对' },
] as const;

const REASONING_OPTIONS: Array<{ value: ReasoningEffort; label: string }> = [
  { value: 'default', label: '提供商默认' },
  { value: 'minimal', label: 'Minimal' },
  { value: 'low', label: 'Low' },
  { value: 'medium', label: 'Medium' },
  { value: 'high', label: 'High' },
  { value: 'xhigh', label: 'XHigh' },
  { value: 'max', label: 'Max' },
];

type CredentialDraft = Omit<Pick<ModelCredential, 'provider' | 'model' | 'endpoint' | 'apiKey' | 'reasoningEffort' | 'contextTokens' | 'maxOutputTokens'>, 'endpoint'> & { endpoint: string };
type WorkspaceSnapshot = Awaited<ReturnType<typeof loadWorkspace>>;
type PendingWorkspaceWrite = { record: WorkspaceRecord | null; failureMessage: string; baseVersion: WorkspaceVersion | null };
type WorkspaceConflictState = {
  localRecord: WorkspaceRecord | null;
  failureMessage: string;
};

function sameWorkspaceVersion(left: WorkspaceVersion | null, right: WorkspaceVersion | null) {
  return left?.epoch === right?.epoch && left?.revision === right?.revision;
}

// Another tab's report must not replace a figure, legend or analysis that is
// still being prepared here. The tab's workspace revision is left untouched, so
// a report this tab produces later goes through the normal conflict prompt.
const CREDENTIAL_STORAGE_RESET_MESSAGE = '浏览器中的本站存储已被重置（例如清除了站点数据）；本页已停用之前的密钥，并改用当前存储中的模型配置。';
const WORKSPACE_RESET_MESSAGE = '本机报告存储已清除，当前页面已同步。';
const DEFERRED_REMOTE_WORKSPACE_MESSAGE = '另一个标签页已保存新的分析报告；为保留当前输入与进行中的分析，本页暂未切换。生成本页报告时会请你选择保留哪一份，或刷新后查看。';
const REPORT_TAB_SESSION_KEY = 'ai4figure-active-report-tab';

function clearReportTabPreference() {
  try { window.sessionStorage.removeItem(REPORT_TAB_SESSION_KEY); } catch { /* optional preference */ }
}

function downloadTextFile(content: string, filename: string, type = 'text/plain;charset=utf-8') {
  const url = URL.createObjectURL(new Blob([content], { type }));
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1_000);
}

function confidenceClass(value: Confidence) {
  return value === '高' ? 'confidence-high' : value === '低' ? 'confidence-low' : 'confidence-mid';
}

function ConfidenceBadge({ value }: { value: Confidence }) {
  return <span className={`confidence-badge ${confidenceClass(value)}`}>证据充分度：{value}</span>;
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

function credentialFingerprint(credential: ModelCredential) {
  return JSON.stringify([
    credential.id, credential.label, credential.provider, credential.model, credential.endpoint,
    credential.apiKey, credential.reasoningEffort, credential.contextTokens, credential.maxOutputTokens,
    credential.keyHint, credential.secretPersistence, credential.verifiedAt, credential.verifiedLatencyMs, credential.structuredMode,
    credential.createdAt, credential.updatedAt,
  ]);
}

function BulletList({ items, tone = 'plain' }: { items: string[]; tone?: 'plain' | 'positive' | 'caution' }) {
  if (!items.length) return <p className="empty-copy">暂无可靠信息</p>;
  return (
    <ul className={`bullet-list ${tone}`}>
      {items.map((item, index) => <li key={`${item}-${index}`}>{item}</li>)}
    </ul>
  );
}

// An explicit smooth scroll overrides the CSS reduced-motion fallback, so pick
// the behavior from the user's setting.
function scrollToTop() {
  const reduceMotion = typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  window.scrollTo({ top: 0, behavior: reduceMotion ? 'auto' : 'smooth' });
}

function Topbar({ onSettings, onHome, compact = false }: { onSettings: () => void; onHome?: () => void; compact?: boolean }) {
  return (
    <header className={`topbar ${compact ? 'compact' : ''}`}>
      <button className="brand brand-button" type="button" onClick={onHome || scrollToTop} aria-label="科研 Figure 复现工作台首页">
        <strong>科研 Figure</strong><small>复现工作台</small>
      </button>
      <div className="topbar-center">生物图表分析与复现</div>
      <div className="topbar-actions">
        <div className="security-note">密钥默认仅保留到本次浏览器会话结束</div>
        <button className="settings-button" type="button" onClick={onSettings}>模型设置</button>
      </div>
    </header>
  );
}

function CredentialSettings({
  credentials,
  locked,
  canUseCredentials,
  onClose,
  onCommit,
  onRemove,
  onClear,
}: {
  credentials: ModelCredential[];
  locked: boolean;
  canUseCredentials: () => boolean;
  onClose: () => void;
  onCommit: (credential: ModelCredential, expectedUpdatedAt?: string) => Promise<CommitResult>;
  onRemove: (id: string) => Promise<boolean>;
  onClear: () => Promise<void>;
}) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const closeButtonRef = useRef<HTMLButtonElement>(null);
  const operationRef = useRef<AbortController | null>(null);
  const [provider, setProvider] = useState<ProviderId>('openai');
  const [label, setLabel] = useState(PROVIDERS.openai.label);
  const [model, setModel] = useState(PROVIDERS.openai.defaultModel);
  const [endpoint, setEndpoint] = useState(PROVIDERS.openai.defaultEndpoint);
  const [apiKey, setApiKey] = useState('');
  const [reasoningEffort, setReasoningEffort] = useState<ReasoningEffort>('medium');
  const [contextTokens, setContextTokens] = useState('128000');
  const [maxOutputTokens, setMaxOutputTokens] = useState(String(DEFAULT_MAX_OUTPUT_TOKENS));
  const [rememberKey, setRememberKey] = useState(false);
  const [showKey, setShowKey] = useState(false);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editingUpdatedAt, setEditingUpdatedAt] = useState<string | undefined>();
  const [validatedSignature, setValidatedSignature] = useState('');
  const [lastVerification, setLastVerification] = useState<ConnectionResult | null>(null);
  const [message, setMessage] = useState<{ type: 'error' | 'success'; text: string } | null>(null);
  const busy = saving || testing;

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    dialog.showModal();
    closeButtonRef.current?.focus();
    return () => {
      operationRef.current?.abort();
      operationRef.current = null;
      if (dialog.open) dialog.close();
    };
  }, []);

  const close = () => {
    operationRef.current?.abort();
    setShowKey(false);
    setApiKey('');
    onClose();
  };

  const changeProvider = (next: ProviderId) => {
    if (next === provider) return;
    setProvider(next);
    setLabel(PROVIDERS[next].label);
    setModel(PROVIDERS[next].defaultModel);
    setReasoningEffort(next === 'kimi' ? 'high' : 'medium');
    setContextTokens(next === 'kimi' ? '1048576' : '128000');
    setMaxOutputTokens(String(DEFAULT_MAX_OUTPUT_TOKENS));
    setEndpoint(PROVIDERS[next].defaultEndpoint);
    setApiKey('');
    setShowKey(false);
    setRememberKey(false);
    setValidatedSignature('');
    setLastVerification(null);
    setMessage(null);
  };

  const invalidateVerification = () => {
    setValidatedSignature('');
    setLastVerification(null);
    setMessage(null);
  };

  const changeEndpoint = (next: string) => {
    if (!sharesCredentialOrigin(endpoint, next)) {
      setApiKey('');
      setShowKey(false);
      setRememberKey(false);
    }
    setEndpoint(next);
    invalidateVerification();
  };

  const buildDraft = (): CredentialDraft => {
      const trimmedKey = apiKey.trim();
      const trimmedModel = model.trim();
      const parsedContextTokens = Number(contextTokens);
      const parsedMaxOutputTokens = Number(maxOutputTokens);
      if (trimmedKey.length < 8) throw new Error('API Key 格式过短，请检查后重试。');
      if (!API_KEY_PATTERN.test(trimmedKey)) throw new Error(API_KEY_CHARACTER_MESSAGE);
      if (!trimmedModel) throw new Error('请填写模型 ID。');
      if (!Number.isInteger(parsedContextTokens) || parsedContextTokens < 32_768 || parsedContextTokens > 2_000_000) throw new Error('上下文预算需为 32,768–2,000,000 tokens。');
      if (!Number.isInteger(parsedMaxOutputTokens) || parsedMaxOutputTokens < 2_048 || parsedMaxOutputTokens > 131_072) throw new Error('最大输出需为 2,048–131,072 tokens。');
      if (parsedMaxOutputTokens + 16_000 >= parsedContextTokens) throw new Error('最大输出需给系统提示、图片与输入至少预留 16,000 tokens。');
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

  const requestConnectionTest = (draft: CredentialDraft, signal: AbortSignal) => requestConnectionValidation({
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(draft),
      signal,
    }, draft);

  const testConnection = async () => {
    if (locked || !canUseCredentials()) {
      setMessage({ type: 'error', text: '凭据存储尚未安全核对；请先清除所有密钥或关闭后重试。' });
      return;
    }
    const controller = new AbortController();
    operationRef.current?.abort();
    operationRef.current = controller;
    setTesting(true);
    setMessage(null);
    try {
      const draft = buildDraft();
      const result = await requestConnectionTest(draft, controller.signal);
      if (controller.signal.aborted) return;
      setValidatedSignature(draftSignature(draft));
      setLastVerification(result);
      setMessage({ type: 'success', text: `视觉与结构化输出可用 · ${result.latencyMs.toLocaleString()} ms。${result.note}` });
    } catch (error) {
      if (controller.signal.aborted) return;
      setValidatedSignature('');
      setLastVerification(null);
      setMessage({ type: 'error', text: error instanceof Error ? error.message : '连通性验证失败。' });
    } finally {
      if (operationRef.current === controller) {
        operationRef.current = null;
        setTesting(false);
      }
    }
  };

  const save = async (event: FormEvent) => {
    event.preventDefault();
    if (locked || !canUseCredentials()) {
      setMessage({ type: 'error', text: '凭据存储尚未安全核对；本次验证未发送。请先清除所有密钥或关闭后重试。' });
      return;
    }
    const controller = new AbortController();
    operationRef.current?.abort();
    operationRef.current = controller;
    setSaving(true);
    setMessage(null);
    try {
      const trimmedLabel = label.trim();
      if (!trimmedLabel) throw new Error('请填写配置名称。');
      const draft = buildDraft();
      const now = new Date().toISOString();
      const existing = editingId ? credentials.find((item) => item.id === editingId) : undefined;
      if (editingId && !existing) throw new Error('该配置已被删除，连接验证未发送。');
      const unverifiedCredential: ModelCredential = {
        id: existing?.id || crypto.randomUUID(),
        label: trimmedLabel,
        ...draft,
        keyHint: `•••• ${draft.apiKey.slice(-4)}`,
        secretPersistence: rememberKey ? 'remembered' : 'session',
        verifiedAt: existing?.verifiedAt,
        verifiedLatencyMs: existing?.verifiedLatencyMs,
        createdAt: existing?.createdAt || now,
        updatedAt: now,
      };
      const preflight = commitCredentialVersioned(credentials, unverifiedCredential, editingId ? editingUpdatedAt : undefined);
      if (!preflight.ok) throw new Error(preflight.reason === 'deleted' ? '配置已被删除，连接验证未发送。' : preflight.reason === 'conflict' ? '配置已在其他标签页发生变化，连接验证未发送。' : '模型配置已达到容量上限：会话与长期配置各最多 20 个；连接验证未发送。');
      const signature = draftSignature(draft);
      const verification = signature === validatedSignature && lastVerification
        ? lastVerification
        : await requestConnectionTest(draft, controller.signal);
      if (controller.signal.aborted) return;
      const credential: ModelCredential = {
        ...unverifiedCredential,
        verifiedAt: verification.checkedAt,
        verifiedLatencyMs: verification.latencyMs,
        structuredMode: draft.provider === 'compatible' ? verification.capabilities.structuredMode : undefined,
      };
      const committed = await onCommit(credential, editingId ? editingUpdatedAt : undefined);
      if (!committed.ok) throw new Error(committed.reason === 'deleted' ? '配置已被删除，验证结果不会重新插回。' : committed.reason === 'conflict' ? '配置已在验证期间发生变化，请重新编辑后保存。' : committed.reason === 'limit' ? '模型配置已达到容量上限：会话与长期配置各最多 20 个。' : '浏览器拒绝保存配置，请检查隐私设置或本机存储空间。');
      setApiKey('');
      setShowKey(false);
      setEditingId(null);
      setEditingUpdatedAt(undefined);
      setValidatedSignature('');
      setLastVerification(null);
      setMessage({ type: 'success', text: `配置已通过视觉验证并${rememberKey ? '长期保存在此设备' : '保存到当前会话'}（${verification.latencyMs.toLocaleString()} ms）。` });
    } catch (error) {
      if (controller.signal.aborted) return;
      setMessage({ type: 'error', text: error instanceof Error ? error.message : '保存失败。' });
    } finally {
      if (operationRef.current === controller) {
        operationRef.current = null;
        setSaving(false);
      }
    }
  };

  const edit = (credential: ModelCredential) => {
    setEditingId(credential.id);
    setEditingUpdatedAt(credential.updatedAt);
    setProvider(credential.provider);
    setLabel(credential.label);
    setModel(credential.model);
    setEndpoint(credential.endpoint || '');
    setApiKey(credential.apiKey);
    setReasoningEffort(credential.reasoningEffort);
    setContextTokens(String(credential.contextTokens));
    setMaxOutputTokens(String(credential.maxOutputTokens));
    setRememberKey(credential.secretPersistence === 'remembered');
    setShowKey(false);
    setValidatedSignature('');
    setLastVerification(null);
    setMessage(credential.endpoint ? null : { type: 'error', text: '请补充你自己的 API Base URL，然后验证并更新。' });
  };

  const cancelEdit = () => {
    setEditingId(null);
    setEditingUpdatedAt(undefined);
    setProvider('openai');
    setLabel(PROVIDERS.openai.label);
    setModel(PROVIDERS.openai.defaultModel);
    setEndpoint(PROVIDERS.openai.defaultEndpoint);
    setApiKey('');
    setShowKey(false);
    setRememberKey(false);
    setReasoningEffort('medium');
    setContextTokens('128000');
    setMaxOutputTokens(String(DEFAULT_MAX_OUTPUT_TOKENS));
    setValidatedSignature('');
    setLastVerification(null);
    setMessage(null);
  };

  const remove = async (credential: ModelCredential) => {
    if (!window.confirm(`删除“${credential.label}”？报告正文会保留；之后的图像对照可改用其他已保存的模型。`)) return;
    setMessage(null);
    setSaving(true);
    try {
      if (!await onRemove(credential.id)) {
        setMessage({ type: 'error', text: '浏览器拒绝更新配置，请检查隐私设置。' });
        return;
      }
      if (editingId === credential.id) cancelEdit();
    } finally {
      setSaving(false);
    }
  };

  const clearAll = async () => {
    operationRef.current?.abort();
    operationRef.current = null;
    setApiKey('');
    setShowKey(false);
    setRememberKey(false);
    setEditingId(null);
    setEditingUpdatedAt(undefined);
    setValidatedSignature('');
    setLastVerification(null);
    setSaving(true);
    try { await onClear(); }
    finally { setSaving(false); }
  };

  return (
    <dialog ref={dialogRef} className="settings-dialog" aria-labelledby="settings-title" onCancel={(event) => { event.preventDefault(); close(); }}>
      <section className="settings-modal">
        <header className="settings-header">
          <div><span className="vault-kicker">模型连接</span><h2 id="settings-title">模型设置</h2><p>密钥默认只保留到本次浏览器会话结束；可单独选择长期记住。</p></div>
          <button ref={closeButtonRef} type="button" onClick={close} aria-label="关闭模型设置">×</button>
        </header>

        <div className="settings-grid">
          <div className="credential-library">
            <div className="section-label"><span>已保存配置</span><b>{credentials.length}</b></div>
            {credentials.length ? credentials.map((credential) => (
              <article className="credential-card" key={credential.id}>
                <div className={`provider-monogram provider-${credential.provider}`}>{credential.provider === 'compatible' ? 'API' : PROVIDERS[credential.provider].label.slice(0, 2)}</div>
                <div><strong>{credential.label}</strong><span>{credential.model}</span><small>{credential.keyHint}{credential.endpoint ? ` · ${credentialHostname(credential.endpoint)}` : ''}</small><small>思考强度 {credential.reasoningEffort} · 上下文 {credential.contextTokens.toLocaleString()} · 输出 {credential.maxOutputTokens.toLocaleString()}</small>{credential.endpoint ? credential.verifiedAt && <small className="verified-mark">已验证{credential.verifiedLatencyMs ? ` · ${credential.verifiedLatencyMs.toLocaleString()} ms` : ''}</small> : <small className="endpoint-missing">需补充 Base URL</small>}</div>
                <div className="credential-card-actions"><button type="button" disabled={busy || locked} onClick={() => edit(credential)} aria-label={`编辑 ${credential.label}`}>编辑</button><button type="button" disabled={busy || locked} onClick={() => { void remove(credential); }} aria-label={`删除 ${credential.label}`}>删除</button></div>
              </article>
            )) : (
              <div className="credential-empty"><strong>还没有模型配置</strong><p>在右侧添加一个支持图像输入的模型。保存后可继续复用。</p></div>
            )}
            <div className="vault-note"><p><strong>密钥说明</strong>请求先到本机站点的 /api，再由服务端转发到已授权的模型端点；服务端不持久保存 Key、图片或图注。</p><button type="button" disabled={busy} onClick={() => { if (window.confirm('清除所有模型配置和密钥？此操作无法撤销。')) void clearAll(); }}>清除所有密钥</button></div>
          </div>

          <form className="credential-form" onSubmit={save} aria-busy={busy}>
            {locked && <div className="form-message error" role="alert">当前凭据存储已锁定；编辑、连接测试与保存均不会发送。可关闭弹窗后重试，或使用左侧“清除所有密钥”重置。</div>}
            <fieldset className="credential-form-lock" disabled={busy || locked}>
            <div className="section-label"><span>{editingId ? '编辑模型配置' : '添加模型配置'}</span>{editingId ? <button type="button" onClick={cancelEdit}>取消编辑</button> : <b>新增</b>}</div>
            <div role="group" aria-labelledby="provider-format-label">
              <span id="provider-format-label" className="field-legend">接口格式</span>
              <div className="provider-options">
                {(Object.keys(PROVIDERS) as ProviderId[]).map((id) => (
                  <button className={provider === id ? 'active' : ''} aria-pressed={provider === id} type="button" key={id} onClick={() => changeProvider(id)}>{PROVIDERS[id].label}</button>
                ))}
              </div>
            </div>
            <div className="form-row two">
              <label><span>配置名称</span><input value={label} onChange={(event) => setLabel(event.target.value)} placeholder="例如 Kimi Coding" maxLength={60} required /></label>
              <label><span>模型 ID</span><input value={model} list={provider === 'kimi' ? 'kimi-coding-models' : undefined} onChange={(event) => { setModel(event.target.value); invalidateVerification(); }} placeholder={provider === 'kimi' ? '例如 k3' : '例如 gpt-5.4'} required /><datalist id="kimi-coding-models"><option value="k3" /><option value="k3-256k" /><option value="kimi-for-coding" /><option value="kimi-for-coding-highspeed" /></datalist><small>请求会原样使用此模型 ID。</small></label>
            </div>
            <label><span>API Base URL</span><input type="url" value={endpoint} onChange={(event) => changeEndpoint(event.target.value)} placeholder="请输入提供商给你的 HTTPS Base URL" required /><small>{PROVIDERS[provider].endpointHint}。内置协议只允许对应官方域名；自定义网关请选“OpenAI 兼容协议”并通过本地环境变量显式放行。验证和分析会把 Key 发送到该地址，更换域名后请重新填写 Key。</small></label>
            <div className="form-row three advanced-controls">
              <label><span>推理参数</span><select value={reasoningEffort} onChange={(event) => { setReasoningEffort(event.target.value as ReasoningEffort); invalidateVerification(); }}>{REASONING_OPTIONS.map((option) => <option value={option.value} key={option.value}>{option.label}</option>)}</select></label>
              <label><span>上下文预算</span><input type="number" min="32768" max="2000000" step="1" value={contextTokens} onChange={(event) => { setContextTokens(event.target.value); invalidateVerification(); }} /><small>tokens；用于裁剪图注与复核材料，不能突破模型自身窗口。</small></label>
              <label><span>最大输出</span><input type="number" min="2048" max="131072" step="1" value={maxOutputTokens} onChange={(event) => { setMaxOutputTokens(event.target.value); invalidateVerification(); }} /><small>tokens；分析与综合按此上限请求，需不超过模型自身输出上限（验证时按此值实测）。偏小会截断报告，偏大可能延长等待。</small></label>
            </div>
            <p className="control-note">{provider === 'kimi' ? 'K3 的 minimal/low 会映射为 low，medium/high 映射为 high，xhigh/max 映射为 max。k3 最高 1,048,576 tokens 取决于会员档位；k3-256k 固定为 262,144。' : '思考强度会转换为各提供商的原生参数（OpenAI 与兼容协议的 Max 按 XHigh 发送）；若所选模型不支持该等级，连通性验证会返回明确错误。'}</p>
            <label><span>API Key</span><div className="key-field"><input type={showKey ? 'text' : 'password'} autoComplete="new-password" spellCheck={false} value={apiKey} onChange={(event) => { setApiKey(event.target.value); invalidateVerification(); }} placeholder={`${PROVIDERS[provider].keyPrefix}••••••••••••••••`} required /><button type="button" onClick={() => setShowKey((value) => !value)}>{showKey ? '隐藏' : '显示'}</button></div><small>验证会识别一张随机小图并校验 JSON，可能计入少量额度。服务端不持久保存 Key。</small></label>
            <label className="remember-key"><input type="checkbox" checked={rememberKey} onChange={(event) => setRememberKey(event.target.checked)} /><span><strong>关闭浏览器后仍记住此 Key</strong><small>会把密钥明文保存在此浏览器的 IndexedDB；仅建议个人受控设备使用。</small></span></label>
            {message && <div className={`form-message ${message.type}`} role={message.type === 'error' ? 'alert' : 'status'} aria-live={message.type === 'success' ? 'polite' : undefined}>{message.text}</div>}
            <div className="credential-actions"><button className="test-connection" type="button" onClick={testConnection} disabled={testing || saving}>{testing ? <><i className="button-spinner" /> 正在测试…</> : '测试连接'}</button><button className="save-credential" type="submit" disabled={saving || testing}>{saving ? <><i className="button-spinner" /> 正在验证并保存…</> : editingId ? '验证并更新' : '验证并保存连接'}</button></div>
            </fieldset>
          </form>
        </div>
      </section>
    </dialog>
  );
}

function Intake({
  credentials,
  credentialReady,
  canUseCredentials,
  selectedCredential,
  onSelectCredential,
  onOpenSettings,
  onReport,
  credentialEpoch,
  onDraftActiveChange,
}: {
  credentials: ModelCredential[];
  credentialReady: boolean;
  canUseCredentials: () => boolean;
  selectedCredential: string;
  onSelectCredential: (id: string) => void | Promise<void>;
  onOpenSettings: () => void;
  onReport: (report: FigureReport, previewUrl: string, credentialId: string) => void;
  credentialEpoch: number;
  onDraftActiveChange: (active: boolean) => void;
}) {
  const [figure, setFigure] = useState<File | null>(null);
  const [previewUrl, setPreviewUrl] = useState('');
  const [legend, setLegend] = useState('');
  const [reviewMode, setReviewMode] = useState(false);
  const [evidenceReview, setEvidenceReview] = useState(false);
  const [reviewIds, setReviewIds] = useState<string[]>([]);
  const [selecting, setSelecting] = useState(false);
  const [analyzing, setAnalyzing] = useState(false);
  const [elapsedSeconds, setElapsedSeconds] = useState(0);
  const [phase, setPhase] = useState<AnalysisPhase>('queued');
  const [phaseMessage, setPhaseMessage] = useState('');
  const [error, setError] = useState('');
  const inputRef = useRef<HTMLInputElement>(null);
  const requestRef = useRef<AbortController | null>(null);
  const generationRef = useRef(0);
  const selectionGateRef = useRef(createLatestOperationGate());
  const draftActive = analyzing || selecting || Boolean(figure) || legend.trim() !== '';

  useEffect(() => {
    onDraftActiveChange(draftActive);
  }, [draftActive, onDraftActiveChange]);

  useEffect(() => () => onDraftActiveChange(false), [onDraftActiveChange]);

  useEffect(() => {
    const selectionGate = selectionGateRef.current;
    return () => {
      selectionGate.invalidate();
      requestRef.current?.abort();
      if (previewUrl) URL.revokeObjectURL(previewUrl);
    };
  }, [previewUrl]);

  useEffect(() => {
    if (!analyzing) return;
    const startedAt = Date.now();
    const timer = window.setInterval(() => setElapsedSeconds(Math.floor((Date.now() - startedAt) / 1_000)), 1_000);
    return () => window.clearInterval(timer);
  }, [analyzing]);

  useEffect(() => {
    if (!requestRef.current) return;
    generationRef.current += 1;
    requestRef.current.abort();
    requestRef.current = null;
    setAnalyzing(false);
    setPhaseMessage('模型配置已更改，当前分析已安全取消。');
  }, [credentialEpoch]);

  const acceptFile = async (file?: File) => {
    if (!file) return;
    const generation = selectionGateRef.current.begin();
    setSelecting(true);
    setError('');
    try {
      await inspectFigure(file);
      if (!selectionGateRef.current.isCurrent(generation)) return;
      const nextPreviewUrl = URL.createObjectURL(file);
      if (previewUrl) URL.revokeObjectURL(previewUrl);
      setFigure(file);
      setPreviewUrl(nextPreviewUrl);
    } catch (fileError) {
      if (!selectionGateRef.current.isCurrent(generation)) return;
      setError(fileError instanceof Error ? fileError.message : '无法读取这张图片。');
    } finally {
      if (selectionGateRef.current.finish(generation)) setSelecting(false);
    }
  };

  const handleSelect = (event: ChangeEvent<HTMLInputElement>) => { void acceptFile(event.target.files?.[0]); event.target.value = ''; };
  const handleDrop = (event: DragEvent<HTMLDivElement>) => { event.preventDefault(); if (!analyzing && !selecting) void acceptFile(event.dataTransfer.files?.[0]); };

  const cancelAnalysis = () => {
    requestRef.current?.abort();
    setPhaseMessage('分析已取消，不会继续更新当前页面。');
  };

  const analyze = async () => {
    if (!figure || !selectedCredential) return;
    if (selectionGateRef.current.isPending()) {
      setError('新 Figure 仍在检查中，请等待预览更新后再开始分析。');
      return;
    }
    if (!canUseCredentials()) {
      setError('正在安全核对模型配置，请稍候再发送分析请求。');
      return;
    }
    const validReviewIds = reviewIds.filter((id) => id !== selectedCredential && credentials.some((item) => item.id === id));
    const credentialIds = reviewMode
      ? [...new Set([selectedCredential, ...validReviewIds])].slice(0, 3)
      : [selectedCredential];
    const requestCredentials = credentialIds
      .map((id) => credentials.find((item) => item.id === id))
      .filter((item): item is ModelCredential => Boolean(item));
    if (reviewMode && requestCredentials.length < 2) {
      setError('多模型复核至少需要选择两个已保存的模型配置。');
      return;
    }
    if (!requestCredentials.length) {
      setError('所选模型配置已不存在，请在模型设置中重新选择。');
      return;
    }
    setError('');
    setElapsedSeconds(0);
    setPhase('preparing');
    setPhaseMessage('正在检查并重编码图片，移除不可见元数据。');
    setAnalyzing(true);
    const generation = generationRef.current + 1;
    generationRef.current = generation;
    requestRef.current?.abort();
    const controller = new AbortController();
    requestRef.current = controller;
    const requestId = crypto.randomUUID();
    try {
      const prepared = await prepareFigure(figure, controller.signal);
      if (controller.signal.aborted || generationRef.current !== generation) return;
      if (!canUseCredentials()) throw new Error('模型配置正在重新核对，本次分析未发送。');
      setPhase('queued');
      setPhaseMessage('图片已处理，正在发送分析请求。');
      const response = await fetchLocal('/api/analyze', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Request-Id': requestId },
        body: JSON.stringify({
          credentials: requestCredentials,
          ...(reviewMode && evidenceReview ? { reviewStrategy: 'evidence' } : {}),
          legend,
          image: prepared.dataUrl,
        }),
        signal: controller.signal,
      });
      let completedReport: FigureReport | undefined;
      let reportCredentialId = requestCredentials[0].id;
      await consumeAnalysisStream(response, (event) => {
        if (generationRef.current !== generation || controller.signal.aborted) return;
        if (event.type === 'progress') {
          setPhase(event.phase);
          setPhaseMessage(event.message);
        } else if (event.type === 'complete') {
          completedReport = event.report;
          // When the primary model fails, a reviewer writes the report.
          if (requestCredentials.some((item) => item.id === event.credentialId)) reportCredentialId = event.credentialId!;
        }
      }, controller.signal);
      if (!completedReport) throw new Error('模型调用结束，但没有收到完整报告。');
      if (generationRef.current !== generation || controller.signal.aborted) return;
      setAnalyzing(false);
      onReport(completedReport, prepared.dataUrl, reportCredentialId);
    } catch (analysisError) {
      if (controller.signal.aborted || (analysisError instanceof DOMException && analysisError.name === 'AbortError')) {
        if (generationRef.current === generation) setPhaseMessage('分析已取消。');
      } else if (generationRef.current === generation) {
        setPhaseMessage('');
        const message = analysisError instanceof ApiRequestError && analysisError.problem.requestId
          ? `${analysisError.message}（请求 ${analysisError.problem.requestId.slice(0, 8)}）`
          : analysisError instanceof Error ? analysisError.message : '解析失败，请稍后重试。';
        setError(message);
      }
    } finally {
      if (requestRef.current === controller) requestRef.current = null;
      if (generationRef.current === generation) setAnalyzing(false);
    }
  };

  const selected = credentials.find((item) => item.id === selectedCredential);
  const toggleReviewCredential = (id: string) => {
    if (id === selectedCredential) return;
    setReviewIds((current) => {
      // Deleted or now-primary configurations must not keep occupying the two
      // reviewer slots invisibly.
      const valid = current.filter((item) => item !== selectedCredential && credentials.some((credential) => credential.id === item));
      return valid.includes(id) ? valid.filter((item) => item !== id) : valid.length < 2 ? [...valid, id] : valid;
    });
  };
  const elapsedLabel = `${String(Math.floor(elapsedSeconds / 60)).padStart(2, '0')}:${String(elapsedSeconds % 60).padStart(2, '0')}`;

  return (
    <section className="workspace">
      <div className="intro-column">
        <div className="eyebrow"><span>1</span> 参考图</div>
        <h1>拆解论文 Figure，整理复现步骤</h1>
        <p className="lede">上传参考图和 Figure legend，整理面板结构、数据需求、分析方法、绘图参数、代码框架和核查项。</p>
        <div className={`dropzone ${previewUrl ? 'has-preview' : ''}`} onDrop={handleDrop} onDragOver={(event) => event.preventDefault()} aria-busy={analyzing || selecting}>
          <input ref={inputRef} type="file" accept="image/png,image/jpeg,image/webp" onChange={handleSelect} disabled={analyzing || selecting} hidden />
          {previewUrl ? (
            <>
              <img src={previewUrl} alt="已上传的 Figure 预览" />
              <div className="file-strip"><span className="file-type">图</span><span><strong>{figure?.name}</strong><small>{selecting ? '正在检查新图片…' : figure ? `${(figure.size / 1024 / 1024).toFixed(2)} MB` : ''}</small></span><button type="button" disabled={analyzing || selecting} onClick={() => inputRef.current?.click()}>更换</button></div>
            </>
          ) : (
            <button className="dropzone-button" type="button" disabled={selecting} onClick={() => inputRef.current?.click()}><span className="upload-glyph">＋</span><strong>{selecting ? '正在检查 Figure…' : '拖入 Figure 截图'}</strong><small>或点击选择文件</small><em>PNG、JPG、WEBP · 最大 15 MB</em></button>
          )}
        </div>
      </div>

      <aside className="legend-column" aria-busy={analyzing}>
        <div className="panel-heading"><div><span className="step-index">2</span><span>Figure legend</span></div><span className="recommended">建议填写</span></div>
        <label htmlFor="legend">粘贴完整 Figure legend</label>
        <p>完整图注有助于减少对面板含义、统计方法和样本信息的误判。</p>
        <div className="textarea-wrap"><textarea id="legend" value={legend} disabled={analyzing} maxLength={200_000} onChange={(event) => setLegend(event.target.value)} placeholder={'Figure 3. Single-cell landscape of...\n\n(A) UMAP visualization of...\n(B) Violin plots showing...'} /><span>{legend.length.toLocaleString()} 字符</span></div>

        <div className="model-picker">
          <div className="model-picker-heading"><span className="step-index">3</span><div><strong>选择模型</strong><small>密钥默认仅当前会话保存</small></div><button type="button" disabled={analyzing} onClick={onOpenSettings}>设置</button></div>
          <div className="analysis-mode-toggle"><button type="button" disabled={analyzing} aria-pressed={!reviewMode} className={!reviewMode ? 'active' : ''} onClick={() => setReviewMode(false)}>单模型</button><button type="button" disabled={analyzing} aria-pressed={reviewMode} className={reviewMode ? 'active' : ''} onClick={() => setReviewMode(true)}>多模型复核</button></div>
          {credentials.length ? (
            <div className="select-wrap"><select aria-label={reviewMode ? '选择主模型' : '选择模型'} value={selectedCredential} disabled={analyzing || !credentialReady} onChange={(event) => { const id = event.target.value; setReviewIds((current) => current.filter((item) => item !== id)); void onSelectCredential(id); }}>{credentials.map((credential) => <option value={credential.id} key={credential.id}>{credential.label} · {credential.model}</option>)}</select><span aria-hidden="true">⌄</span></div>
          ) : (
            <button className="empty-model-button" type="button" onClick={onOpenSettings}><b>＋</b><span><strong>添加第一个模型配置</strong><small>支持 OpenAI、Claude、Gemini、Kimi 与兼容端点</small></span></button>
          )}
          {selected && <div className="selected-model-meta"><span className={`provider-dot provider-${selected.provider}`} />{PROVIDERS[selected.provider].label}<b>{selected.keyHint}</b></div>}
          {reviewMode && credentials.length > 1 && (
            <div className="review-model-list">
              <p>再选择 1–2 个模型进行交叉核对</p>
              {credentials.filter((item) => item.id !== selectedCredential).map((credential) => {
                const active = reviewIds.includes(credential.id);
                return <button type="button" disabled={analyzing} aria-pressed={active} className={active ? 'active' : ''} onClick={() => toggleReviewCredential(credential.id)} key={credential.id}>
                  <i>{active ? '✓' : '+'}</i><span><strong>{credential.label}</strong><small>{credential.model}</small></span>
                </button>;
              })}
              <label className="evidence-review-option">
                <input type="checkbox" disabled={analyzing} checked={evidenceReview} onChange={(event) => setEvidenceReview(event.target.checked)} />
                轻量复核
              </label>
              <small>{evidenceReview ? '复核模型只整理逐面板证据，主模型负责完整报告与代码。' : '每个模型独立生成完整报告与代码，再由主模型综合。'}</small>
            </div>
          )}
        </div>

        <div className="evidence-key"><span><i className="dot visible" />截图可见</span><span><i className="dot explicit" />Legend 明示</span><span><i className="dot inferred" />模型推断</span><span><i className="dot pending" />待确认</span></div>
        {error && <div className="analysis-error" role="alert">{error}</div>}
        <button className="analyze-button" type="button" disabled={!figure || !selectedCredential || selecting || analyzing || !credentialReady} onClick={analyze}><span>{analyzing ? `${phase === 'preparing' ? '正在准备分析' : '分析中'} · ${elapsedLabel}` : selecting ? '正在检查新 Figure' : !credentialReady ? '正在核对模型配置' : reviewMode ? '开始多模型分析' : '生成分析报告'}</span>{(analyzing || selecting) && <i className="spinner" />}</button>
        {analyzing && <button className="cancel-analysis" type="button" onClick={cancelAnalysis}>取消分析</button>}
        {(analyzing || phaseMessage) && <div className="analysis-stage" role="status" aria-live="polite"><strong>{phase === 'synthesizing' ? '综合阶段' : phase === 'finalizing' ? '整理阶段' : phase === 'analyzing' ? '模型分析' : '准备阶段'}</strong><span>{phaseMessage}</span></div>}
        {analyzing && <div className="progress-track" role="progressbar" aria-label="分析正在进行"><span /></div>}
        <div className="privacy-copy"><p><strong>数据处理说明：</strong>Figure、legend 与所选 Key 会先发送到本机站点的 /api，再转发到已授权的模型端点；本站不持久保存这些内容。报告与处理后的图片会保存在本机浏览器中以便恢复。</p></div>
      </aside>
    </section>
  );
}

function PanelCard({ panel }: { panel: FigurePanel }) {
  return (
    <article className="panel-card">
      <header><span className="panel-letter">{panel.id}</span><div><small>图表类型</small><h3>{panel.chart_type}</h3></div><ConfidenceBadge value={panel.confidence} /></header>
      {panel.source_panel_ids?.length && (panel.source_panel_ids.length > 1 || panel.source_panel_ids[0] !== panel.id) && <p>包含原图面板 {panel.source_panel_ids.join('、')}</p>}
      <p className="panel-purpose">{panel.purpose}</p>
      <div className="panel-finding"><span>主要发现</span><p>{panel.finding}</p></div>
      <div className="panel-grid"><div><h4>可见元素</h4><BulletList items={panel.visible_elements} /></div><div><h4>视觉编码</h4><BulletList items={panel.encodings} /></div><div><h4>输入数据</h4><BulletList items={panel.input_data} /></div><div><h4>方法路径</h4><BulletList items={panel.methods} /></div></div>
      <div className="interpretation"><strong>科学解读</strong><p>{panel.interpretation}</p></div>
      <footer>{panel.source_tags.map((tag, index) => <SourceChip value={tag} key={index} />)}</footer>
    </article>
  );
}

function ReproductionReview({
  referenceImage,
  credentials,
  originalCredentialId,
  reportMeta,
  defaultCredentialId,
  credentialReady,
  canUseCredentials,
  value,
  onChange,
  credentialEpoch,
}: {
  referenceImage: string;
  credentials: ModelCredential[];
  originalCredentialId: string;
  reportMeta: FigureReport['meta'];
  defaultCredentialId: string;
  credentialReady: boolean;
  canUseCredentials: () => boolean;
  value: ComparisonWorkspace;
  onChange: (value: ComparisonWorkspace) => void;
  credentialEpoch: number;
}) {
  const [preparing, setPreparing] = useState(false);
  const [chosenCredentialId, setChosenCredentialId] = useState('');
  // Session keys end with the tab and re-added keys get new IDs, so the model
  // that wrote the report may be gone. The user then picks another saved
  // model explicitly; the label below always names the model that will run.
  const originalAvailable = credentials.some((item) => item.id === originalCredentialId
    && item.provider === reportMeta.provider && item.model === reportMeta.model);
  const comparisonCredentialId = credentials.some((item) => item.id === chosenCredentialId)
    ? chosenCredentialId
    : originalAvailable
      ? originalCredentialId
      : credentials.some((item) => item.id === defaultCredentialId) ? defaultCredentialId : credentials[0]?.id || '';
  const credential = credentials.find((item) => item.id === comparisonCredentialId);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [phaseMessage, setPhaseMessage] = useState('');
  const inputRef = useRef<HTMLInputElement>(null);
  const requestRef = useRef<AbortController | null>(null);
  const generationRef = useRef(0);
  const valueRef = useRef(value);

  useEffect(() => {
    valueRef.current = value;
  }, [value]);

  useEffect(() => {
    return () => {
      generationRef.current += 1;
      requestRef.current?.abort();
    };
  }, []);

  useEffect(() => {
    if (!requestRef.current) return;
    generationRef.current += 1;
    requestRef.current.abort();
    requestRef.current = null;
    setPreparing(false);
    setLoading(false);
    setPhaseMessage('模型配置已更改，当前图像对照已安全取消。');
  }, [credentialEpoch]);

  const chooseCandidate = async (file?: File) => {
    if (!file) return;
    requestRef.current?.abort();
    const controller = new AbortController();
    requestRef.current = controller;
    const generation = generationRef.current + 1;
    generationRef.current = generation;
    setPreparing(true);
    setError('');
    setPhaseMessage('');
    try {
      const prepared = await prepareFigure(file, controller.signal);
      if (controller.signal.aborted || generationRef.current !== generation) return;
      onChange({ candidateImage: prepared.dataUrl, candidateName: file.name, comparison: null });
      setPhaseMessage('复现图已安全重编码，可以开始对照。');
    } catch (fileError) {
      if (!controller.signal.aborted && generationRef.current === generation) {
        setPhaseMessage('');
        setError(fileError instanceof Error ? fileError.message : '无法处理这张复现图。');
      }
    } finally {
      if (requestRef.current === controller) requestRef.current = null;
      if (generationRef.current === generation) setPreparing(false);
    }
  };

  const compare = async () => {
    if (!value.candidateImage || !credential?.endpoint || !referenceImage) return;
    if (!canUseCredentials()) {
      setError('正在安全核对模型配置，请稍候再发送图像对照请求。');
      return;
    }
    requestRef.current?.abort();
    const controller = new AbortController();
    requestRef.current = controller;
    const generation = generationRef.current + 1;
    generationRef.current = generation;
    setLoading(true);
    setError('');
    setPhaseMessage('正在发送两张已处理图片。');
    const comparedCandidate = value.candidateImage;
    try {
      const response = await fetchLocal('/api/analyze', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Request-Id': crypto.randomUUID() },
        body: JSON.stringify({
          task: 'compare',
          credentials: [credential],
          image: referenceImage,
          candidateImage: value.candidateImage,
        }),
        signal: controller.signal,
      });
      let completed: ComparisonWorkspace['comparison'] | undefined;
      await consumeAnalysisStream(response, (event) => {
        if (controller.signal.aborted || generationRef.current !== generation) return;
        if (event.type === 'progress') setPhaseMessage(event.message);
        if (event.type === 'complete' && event.comparison) completed = event.comparison;
      }, controller.signal);
      if (!completed) throw new Error('没有获得完整的图像对照结果。');
      if (controller.signal.aborted || generationRef.current !== generation) return;
      // Another tab may have replaced the candidate while this request ran.
      const latest = valueRef.current;
      if (latest.candidateImage !== comparedCandidate) {
        setPhaseMessage('复现图已在对照期间被更换，本次结果未保存。');
        return;
      }
      setPhaseMessage('');
      onChange({ ...latest, comparison: completed });
    } catch (compareError) {
      if (generationRef.current !== generation) return;
      if (controller.signal.aborted) setPhaseMessage('图像对照已取消。');
      else {
        setPhaseMessage('');
        setError(compareError instanceof Error ? compareError.message : '图像对照失败，请稍后重试。');
      }
    } finally {
      if (requestRef.current === controller) requestRef.current = null;
      if (generationRef.current === generation) setLoading(false);
    }
  };

  const cancel = () => requestRef.current?.abort();
  const scored = value.comparison?.dimensions.filter((dimension) => dimension.score !== null).length;
  const comparisonMeta = value.comparison?.meta;

  return (
    <div className="reproduction-review" aria-busy={loading || preparing}>
      <section className="compare-intro"><div className="section-kicker">图像对照</div><h2>上传复现图，与参考图逐项对照</h2><p>将比较两张图的布局、比例、视觉编码、坐标轴、字体、图例和统计标注，并整理需要修改的项目。</p></section>
      <div className="compare-images">
        <article><header><span>参考图</span><strong>原始 Figure</strong></header><img src={referenceImage} alt="参考 Figure" /></article>
        <article className={!value.candidateImage ? 'empty' : ''}><header><span>复现图</span><strong>{value.candidateName || '当前版本'}</strong></header>{value.candidateImage ? <img src={value.candidateImage} alt="待比对的复现 Figure" /> : <button type="button" disabled={preparing || loading} onClick={() => inputRef.current?.click()}><b>＋</b><span>{preparing ? '正在处理图片…' : '上传复现图'}</span><small>PNG、JPG、WEBP</small></button>}<input ref={inputRef} type="file" accept="image/png,image/jpeg,image/webp" disabled={preparing || loading} hidden onChange={(event) => { void chooseCandidate(event.target.files?.[0]); event.target.value = ''; }} />{value.candidateImage && <button className="replace-candidate" type="button" disabled={preparing || loading} onClick={() => inputRef.current?.click()}>更换图片</button>}</article>
      </div>
      {error && <div className="analysis-error" role="alert">{error}</div>}
      {credentials.length > 0 && <label className="compare-model-picker"><span>对照模型</span><div className="select-wrap"><select value={comparisonCredentialId} disabled={loading || preparing} onChange={(event) => setChosenCredentialId(event.target.value)}>{credentials.map((item) => <option value={item.id} key={item.id}>{item.label} · {item.model}{originalAvailable && item.id === originalCredentialId ? '（生成本报告的模型）' : ''}</option>)}</select><span aria-hidden="true">⌄</span></div></label>}
      {!originalAvailable && (credentials.length
        ? <p className="control-note compare-model-note">原报告由 {reportMeta.provider} / {reportMeta.model} 生成，其原配置已更改或不可用。本次对照将使用上方所选模型。</p>
        : <div className="analysis-error" role="alert">没有可用的模型配置：生成本报告时使用的配置已删除、会话密钥已过期或端点需要修复。请在模型设置中添加后再对照。</div>)}
      {phaseMessage && <div className="analysis-stage" role="status" aria-live="polite"><span>{phaseMessage}</span></div>}
      <div className="compare-actions"><button className="compare-button" type="button" disabled={!value.candidateImage || loading || preparing || !credential?.endpoint || !credentialReady} onClick={compare}>{loading ? <><i className="spinner" /> 正在比较两张图片…</> : !credentialReady ? '正在核对模型配置' : '开始对照'}</button>{loading && <button className="cancel-analysis" type="button" onClick={cancel}>取消对照</button>}</div>

      {value.comparison && <div className="comparison-results">
        <section className="score-hero"><div className="score-ring"><strong>{value.comparison.overall_score ?? '—'}</strong><span>{value.comparison.overall_score === null ? '覆盖不足' : '/ 100'}</span></div><div><span>{comparisonMeta ? `已评分 ${scored} / ${value.comparison.dimensions.length} 项` : '历史评分 · 覆盖范围未记录'}</span><h2>视觉差异概览</h2><p>{value.comparison.summary} 评分用于安排修改顺序。{comparisonMeta && '各项均可判断时，以分项平均值作为总分。'}</p></div></section>
        {comparisonMeta ? <details className="comparison-provenance">
          <summary>评分来源 · {comparisonMeta.provider} / {comparisonMeta.model}</summary>
          <p>评分时间 <time dateTime={comparisonMeta.generated_at}>{comparisonMeta.generated_at}</time></p>
          <p>对照提示词版本 <code>{comparisonMeta.prompt_version}</code></p>
          <p>参考图 SHA-256 <code>{comparisonMeta.reference_sha256}</code></p>
          <p>复现图 SHA-256 <code>{comparisonMeta.candidate_sha256}</code></p>
        </details> : <p>本次历史评分未记录对照模型和图片摘要。</p>}
        <section className="report-section"><div className="section-kicker">分项结果</div><h2>逐项对照</h2><div className="dimension-table">{value.comparison.dimensions.map((dimension, index) => <div key={index}><div className="dimension-score"><strong>{dimension.score ?? '待判断'}</strong><span>{dimension.name}</span>{dimension.score !== null && <i><b style={{ width: `${dimension.score}%` }} /></i>}</div><div><span>参考图</span><p>{dimension.reference}</p></div><div><span>当前复现图</span><p>{dimension.candidate}</p></div><div className="dimension-fix"><span>{dimension.priority}优先级 · 修改建议</span><p>{dimension.fix}</p></div></div>)}</div></section>
        <div className="content-grid two-column"><section className="report-section"><div className="section-kicker">优先处理</div><h2>优先修正项</h2><BulletList items={value.comparison.blocking_issues} tone="caution" /></section><section className="report-section"><div className="section-kicker">修改顺序</div><h2>下一轮修改顺序</h2><ol className="numbered-list">{value.comparison.next_iteration.map((item, index) => <li key={index}><span>{String(index + 1).padStart(2, '0')}</span><p>{item}</p></li>)}</ol></section></div>
        <section className="comparison-limit"><strong>结果说明</strong><p>{value.comparison.limitations.join('；')}</p></section>
      </div>}
    </div>
  );
}

function ReportWorkspace({ workspace, credentials, defaultCredentialId, credentialReady, canUseCredentials, credentialEpoch, onWorkspaceChange, onNew, onSettings }: { workspace: WorkspaceRecord; credentials: ModelCredential[]; defaultCredentialId: string; credentialReady: boolean; canUseCredentials: () => boolean; credentialEpoch: number; onWorkspaceChange: (patch: Partial<WorkspaceRecord>) => void; onNew: () => void; onSettings: () => void }) {
  const { report, referenceImage: previewUrl } = workspace;
  const reportIdentity = report.meta.generated_at;
  const [tab, setTabState] = useState<ReportTab>(() => {
    try {
      const saved = JSON.parse(window.sessionStorage.getItem(REPORT_TAB_SESSION_KEY) ?? 'null');
      if (saved?.report === reportIdentity) {
        const selected = REPORT_TABS.find((item) => item.id === saved.tab);
        if (selected) return selected.id;
      }
    } catch { /* fall back to the legacy report preference */ }
    return workspace.activeTab;
  });
  const [codeLanguage, setCodeLanguage] = useState<'python' | 'r'>('python');
  const scriptCandidate = report.review?.script_candidates?.find((item) => item.language === codeLanguage);
  const [copyState, setCopyState] = useState('复制完整分析');
  const [promptCopyState, setPromptCopyState] = useState('复制文本');
  const [codeCopyState, setCodeCopyState] = useState('复制代码');

  const updateWorkspace = (patch: Partial<WorkspaceRecord>) => {
    onWorkspaceChange({ ...patch, updatedAt: new Date().toISOString() });
  };

  const setTab = (next: ReportTab) => {
    setTabState(next);
    try {
      window.sessionStorage.setItem(REPORT_TAB_SESSION_KEY, JSON.stringify({ report: reportIdentity, tab: next }));
    } catch { /* navigation is always available */ }
  };
  // In-content shortcuts unmount the focused button; follow it with focus.
  const goToTab = (next: ReportTab) => {
    setTab(next);
    window.requestAnimationFrame(() => document.getElementById(`report-tab-${next}`)?.focus());
  };

  const copyReport = async () => {
    try {
      await navigator.clipboard.writeText(reportToMarkdown(report, workspace));
      setCopyState('已复制');
    } catch {
      setCopyState('复制失败');
    }
    window.setTimeout(() => setCopyState('复制完整分析'), 1_600);
  };

  const download = () => {
    downloadTextFile(reportToMarkdown(report, workspace), `${report.overview.title.replace(/[\\/:*?"<>|]/g, '-').slice(0, 70) || 'figure-analysis'}.md`, 'text/markdown;charset=utf-8');
  };

  const copyRecommendedPrompt = async () => {
    try {
      await navigator.clipboard.writeText(report.reproduction.recommended_prompt.prompt);
      setPromptCopyState('已复制');
    } catch {
      setPromptCopyState('复制失败，请选择正文后复制');
    }
    window.setTimeout(() => setPromptCopyState('复制文本'), 1_800);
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
    downloadTextFile(content, `${report.overview.title.replace(/[\\/:*?"<>|]/g, '-').slice(0, 60) || 'figure'}-reproduction-prompt.txt`);
  };

  const copyCode = async () => {
    try {
      await navigator.clipboard.writeText(codeLanguage === 'python' ? report.reproduction.python_code : report.reproduction.r_code);
      setCodeCopyState('已复制');
    } catch {
      setCodeCopyState('复制失败');
    }
    window.setTimeout(() => setCodeCopyState('复制代码'), 1_600);
  };

  const handleTabKeyDown = (event: ReactKeyboardEvent<HTMLButtonElement>, index: number) => {
    let nextIndex = index;
    if (event.key === 'ArrowRight') nextIndex = (index + 1) % REPORT_TABS.length;
    else if (event.key === 'ArrowLeft') nextIndex = (index - 1 + REPORT_TABS.length) % REPORT_TABS.length;
    else if (event.key === 'Home') nextIndex = 0;
    else if (event.key === 'End') nextIndex = REPORT_TABS.length - 1;
    else return;
    event.preventDefault();
    const next = REPORT_TABS[nextIndex];
    setTab(next.id);
    const button = event.currentTarget.parentElement?.querySelector<HTMLButtonElement>(`#report-tab-${next.id}`);
    button?.focus();
    button?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  };

  return (
    <main className="report-shell">
      <Topbar onSettings={onSettings} onHome={onNew} compact />
      <header className="report-hero">
        <div className="report-title-block"><div className="eyebrow" id="report-status">报告已生成</div><h1 id="report-title" tabIndex={-1} aria-describedby="report-status">{report.overview.title}</h1><p>{report.overview.summary}</p></div>
        <div className="report-actions"><button type="button" onClick={copyReport}>{copyState}</button><button type="button" onClick={download}>导出 Markdown</button><button className="primary" type="button" onClick={onNew}>分析另一张图</button></div>
      </header>

      <nav className="report-tabs" role="tablist" aria-label="分析报告章节">{REPORT_TABS.map((item, index) => <button id={`report-tab-${item.id}`} role="tab" aria-selected={tab === item.id} aria-controls={`report-panel-${item.id}`} tabIndex={tab === item.id ? 0 : -1} type="button" className={tab === item.id ? 'active' : ''} onClick={() => setTab(item.id)} onKeyDown={(event) => handleTabKeyDown(event, index)} key={item.id}>{item.label}</button>)}</nav>

      <div className="report-layout">
        <aside className="report-sidebar">
          <div className="figure-preview-card">
            <span>参考图</span>
            {previewUrl ? <img src={previewUrl} alt="本次分析的 Figure" /> : <div className="preview-placeholder">Figure</div>}
          </div>
          <div className="report-facts"><div><span>面板数</span><strong>{report.overview.panels_detected}</strong></div><div><span>证据充分度</span><strong>{report.overview.overall_confidence}</strong></div><div><span>分析模型</span><strong>{report.meta.model}</strong></div></div>
          <div className="input-quality"><span>输入质量</span><p>{report.overview.input_quality}</p></div>
          <div className="source-legend"><span>证据标签</span><SourceChip value="截图可见" /><SourceChip value="Legend 明示" /><SourceChip value="模型推断" /><SourceChip value="待确认" /></div>
        </aside>

        <div className="report-content" id={`report-panel-${tab}`} role="tabpanel" aria-labelledby={`report-tab-${tab}`} tabIndex={0}>
          {report.review && <section className="review-summary"><div><span>多模型复核</span><h2>{report.review.models.length} 个模型的结果摘要</h2><p>{report.review.synthesis_note}</p></div><div className="review-model-pills">{report.review.models.map((model, index) => <span key={index}><i className={`provider-dot provider-${model.provider}`} />{model.model}<ConfidenceBadge value={model.confidence} /></span>)}</div></section>}
          {report.review?.warnings?.length ? <section className="review-warnings" role="status"><strong>复核提示</strong><BulletList items={report.review.warnings} tone="caution" /></section> : null}
          {report.meta.notices?.length ? <section className="review-warnings input-notices" role="status"><strong>输入提示</strong><BulletList items={report.meta.notices} tone="caution" /></section> : null}
          {tab === 'overview' && (
            <>
              <section className="core-message"><span>图示主要结论</span><p>{report.overview.core_message}</p><ConfidenceBadge value={report.overview.overall_confidence} /></section>
              <div className="content-grid two-column">
                <section className="report-section"><div className="section-kicker">研究问题</div><h2>研究问题与比较</h2><dl className="evidence-dl"><div><dt>研究问题</dt><dd>{report.evidence_chain.question}</dd></div><div><dt>核心比较</dt><dd>{report.evidence_chain.comparison}</dd></div></dl><h4>截图与图注支持的观察</h4><BulletList items={report.evidence_chain.observations} /></section>
                <section className="report-section"><div className="section-kicker">结论边界</div><h2>证据边界</h2><h4>支持的结论</h4><BulletList items={report.evidence_chain.supported_conclusions} tone="positive" /><h4>不能直接推出</h4><BulletList items={report.evidence_chain.unsupported_conclusions} tone="caution" /></section>
              </div>
              <section className="report-section"><div className="section-kicker">版式与编码</div><h2>版式与视觉编码</h2><div className="visual-grid"><div><span>布局</span><p>{report.visual_grammar.layout}</p></div><div><span>字体</span><p>{report.visual_grammar.typography}</p></div><div><span>坐标轴</span><p>{report.visual_grammar.axes}</p></div><div><span>图例</span><p>{report.visual_grammar.legends}</p></div><div><span>标注</span><p>{report.visual_grammar.annotations}</p></div></div><div className="palette-row">{report.visual_grammar.palette.map((entry, index) => { const color = entry.match(/#[0-9a-fA-F]{6}/)?.[0] || '#b9b4aa'; return <span key={index}><i style={{ backgroundColor: color }} />{entry}</span>; })}</div></section>
              <section className="report-section"><div className="section-kicker">待确认信息</div><h2>仍需确认的信息</h2><div className="question-list">{report.follow_up_questions.map((question, index) => <div key={index}><span>{String(index + 1).padStart(2, '0')}</span><p>{question}</p></div>)}</div></section>
            </>
          )}

          {tab === 'panels' && <div className="panel-stack">{report.panels.map((panel, index) => <PanelCard panel={panel} key={index} />)}</div>}

          {tab === 'methods' && (
            <>
              <section className="report-section data-hero"><div><div className="section-kicker">数据类型</div><h2>{report.data_requirements.modality}</h2><p>统计单位：{report.data_requirements.statistical_unit}</p></div></section>
              <div className="content-grid two-column"><section className="report-section"><h3>必需文件</h3><BulletList items={report.data_requirements.files} /><h3>元数据字段</h3><div className="tag-cloud">{report.data_requirements.metadata_fields.map((item, index) => <span key={index}>{item}</span>)}</div></section><section className="report-section"><h3>预处理路径</h3><ol className="numbered-list">{report.data_requirements.preprocessing.map((item, index) => <li key={index}><span>{String(index + 1).padStart(2, '0')}</span><p>{item}</p></li>)}</ol></section></div>
              <section className="report-section"><div className="section-kicker">质量控制</div><h2>质量控制与潜在混杂</h2><div className="content-grid two-column inset"><div><h4>必须核查</h4><BulletList items={report.data_requirements.qc} /></div><div><h4>潜在混杂</h4><BulletList items={report.evidence_chain.confounders} tone="caution" /></div></div></section>
            </>
          )}

          {tab === 'reproduce' && (
            <>
              <section className="prompt-entry-card"><div><span>复现 Prompt</span><h2>已整理可复制的复现任务说明</h2><p>发送前请补齐占位字段，并核对真实数据与统计单位。</p></div><button type="button" onClick={() => goToTab('prompt')}>查看 Prompt</button></section>
              <section className="report-section"><div className="section-kicker">复现流程</div><div className="section-title-row"><h2>复现步骤</h2><div className="tag-cloud">{report.reproduction.toolchain.map((tool, index) => <span key={index}>{tool}</span>)}</div></div><div className="workflow-list">{report.reproduction.workflow_steps.map((step, index) => <div key={`${step.title}-${index}`}><span>{String(index + 1).padStart(2, '0')}</span><div><h3>{step.title}</h3><p>{step.detail}</p><small>输出：{step.output}</small></div></div>)}</div></section>
              <section className="report-section"><div className="section-kicker">参数建议</div><h2>关键参数与合理范围</h2><div className="parameter-table"><div className="parameter-head"><span>参数</span><span>推荐值 / 范围</span><span>对图形的影响</span><span>依据</span></div>{report.reproduction.parameters.map((parameter, index) => <div className="parameter-row" key={`${parameter.name}-${index}`}><strong>{parameter.name}</strong><span><b>{parameter.recommended}</b><small>{parameter.range}</small></span><p>{parameter.impact}</p><span><SourceChip value={parameter.source} /><ConfidenceBadge value={parameter.confidence} /></span></div>)}</div></section>
              <section className="report-section code-section">
                <div className="code-header"><div><div className="section-kicker">代码框架</div><h2>Python / R 代码框架</h2></div><div>
                  <button className={codeLanguage === 'python' ? 'active' : ''} type="button" aria-pressed={codeLanguage === 'python'} onClick={() => setCodeLanguage('python')}>Python</button>
                  <button className={codeLanguage === 'r' ? 'active' : ''} type="button" aria-pressed={codeLanguage === 'r'} onClick={() => setCodeLanguage('r')}>R</button>
                  <button type="button" onClick={copyCode} aria-live="polite">{codeCopyState}</button>
                  <button type="button" onClick={() => codeLanguage === 'python'
                    ? downloadTextFile(report.reproduction.python_code, 'figure-reproduction.py')
                    : downloadTextFile(report.reproduction.r_code, 'figure-reproduction.R')}>下载脚本</button>
                </div></div>
                <PanelCodeCheck key={codeLanguage + report.meta.generated_at} report={report} language={codeLanguage} />
                <p className="untrusted-code-note" role="note"><strong>未经审查的模型生成代码</strong>可能含错误或被图片、legend 中的文字诱导出的恶意语句；运行前请逐行审阅，并在隔离环境中执行。</p>
                <pre><code>{codeLanguage === 'python' ? report.reproduction.python_code : report.reproduction.r_code}</code></pre>
                {scriptCandidate && <details className="script-candidate">
                  <summary>查看独立候选脚本 · {scriptCandidate.provider} / {scriptCandidate.model}</summary>
                  <p>请对照原图核对候选脚本的面板、数据字段和绘图参数，再渲染检查。</p>
                  <button type="button" onClick={() => downloadTextFile(scriptCandidate.code,
                    codeLanguage === 'python' ? 'figure-candidate.py' : 'figure-candidate.R')}>下载候选脚本</button>
                  <pre><code>{scriptCandidate.code}</code></pre>
                </details>}
                <p className="export-spec"><strong>导出规格</strong>{report.reproduction.export_spec}</p>
              </section>
              <section className="report-section"><div className="section-kicker">准备清单</div><h2>最小复现清单</h2><div className="checklist">{[...new Set(report.minimum_checklist)].map((item) => <label key={item}><input type="checkbox" checked={workspace.checkedItems.includes(item)} onChange={(event) => updateWorkspace({ checkedItems: event.target.checked ? [...new Set([...workspace.checkedItems, item])] : workspace.checkedItems.filter((entry) => entry !== item) })} /><span>{item}</span></label>)}</div></section>
            </>
          )}

          {tab === 'prompt' && (
            <>
              <section className="prompt-hero">
                <div><div className="section-kicker">复现任务说明</div><h2>{report.reproduction.recommended_prompt.title}</h2><p>复制下方内容，并与参考图、Figure legend 和真实数据一并发送给模型。发送前请补充其中的占位字段。</p><span className="prompt-target">建议用于：{report.reproduction.recommended_prompt.target}</span></div>
                <div className="prompt-actions"><button type="button" className="primary" onClick={copyRecommendedPrompt} aria-live="polite">{promptCopyState}</button><button type="button" onClick={downloadRecommendedPrompt}>下载文本</button></div>
              </section>
              <div className="prompt-support-grid">
                <section><span>发送前准备</span><h3>需要提供</h3><BulletList items={report.reproduction.recommended_prompt.required_inputs} /></section>
                <section><span>期望输出</span><h3>模型应交付</h3><BulletList items={report.reproduction.recommended_prompt.expected_outputs} tone="positive" /></section>
              </div>
              <section className="prompt-card"><header><div><span>Prompt 正文</span><strong>复现任务说明（草稿）</strong></div><button type="button" onClick={copyRecommendedPrompt}>{promptCopyState}</button></header><pre className="prompt-block"><code>{report.reproduction.recommended_prompt.prompt}</code></pre></section>
              <section className="report-section prompt-usage"><div><div className="section-kicker">使用方法</div><h2>发送前核对</h2><BulletList items={report.reproduction.recommended_prompt.usage_notes} /></div><button className="prompt-next" type="button" onClick={() => goToTab('compare')}>有复现图后进行图像对照</button></section>
            </>
          )}

          {tab === 'validate' && (
            <>
              <div className="content-grid two-column"><section className="report-section"><div className="section-kicker">数值</div><h2>数值核查</h2><BulletList items={report.validation.numeric_checks} /></section><section className="report-section"><div className="section-kicker">图形</div><h2>视觉核查</h2><BulletList items={report.validation.visual_checks} /></section><section className="report-section"><div className="section-kicker">稳健性</div><h2>敏感性分析</h2><BulletList items={report.validation.sensitivity_tests} /></section><section className="report-section"><div className="section-kicker">常见问题</div><h2>常见失败点</h2><BulletList items={report.validation.common_failures} tone="caution" /></section></div>
              <section className="report-section"><div className="section-kicker">不确定性</div><h2>不确定项与补证路径</h2><div className="uncertainty-list">{report.uncertainties.map((item, index) => <div key={`${item.item}-${index}`}><span>{String(index + 1).padStart(2, '0')}</span><div><h3>{item.item}</h3><p>{item.reason}</p><small>核实方式：{item.resolution}</small></div><ConfidenceBadge value={item.importance} /></div>)}</div></section>
            </>
          )}

          {/* Stays mounted while hidden: unmounting would abort a running comparison whenever the user (or another tab) switches report tabs. */}
          <div hidden={tab !== 'compare'}><ReproductionReview key={report.meta.generated_at} referenceImage={previewUrl} credentials={credentials} originalCredentialId={workspace.credentialId} reportMeta={report.meta} defaultCredentialId={defaultCredentialId} credentialReady={credentialReady} canUseCredentials={canUseCredentials} credentialEpoch={credentialEpoch} value={workspace.comparison} onChange={(comparison) => updateWorkspace({ comparison })} /></div>
        </div>
      </div>
    </main>
  );
}

export default function Home() {
  const [credentials, setCredentials] = useState<ModelCredential[]>([]);
  const [selectedCredential, setSelectedCredential] = useState('');
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [workspace, setWorkspace] = useState<WorkspaceRecord | null>(null);
  const [loadError, setLoadError] = useState('');
  const [credentialEpoch, setCredentialEpoch] = useState(0);
  const [credentialHydrated, setCredentialHydrated] = useState(false);
  const [workspaceConflict, setWorkspaceConflict] = useState<WorkspaceConflictState | null>(null);
  const [workspaceConflictBusy, setWorkspaceConflictBusy] = useState(false);
  const [workspaceResetGeneration, setWorkspaceResetGeneration] = useState(0);
  const credentialsRef = useRef<ModelCredential[]>([]);
  const selectedCredentialRef = useRef('');
  const vaultRevisionRef = useRef(0);
  const credentialHydratedRef = useRef(false);
  const credentialLoadGenerationRef = useRef(0);
  const pendingCredentialSelectionRef = useRef<string | null>(null);
  const credentialSelectionDrainActiveRef = useRef(false);
  const initialCredentialLoadPendingRef = useRef(true);
  const intakeDraftActiveRef = useRef(false);
  const deferredWorkspaceVersionRef = useRef<WorkspaceVersion | null>(null);
  const focusReportTitleRef = useRef(false);
  const workspaceRef = useRef<WorkspaceRecord | null>(null);
  const workspaceVersionRef = useRef<WorkspaceVersion | null>(null);
  const workspaceResetGenerationRef = useRef(0);
  const workspaceMutationRef = useRef(0);
  const workspaceHydratedRef = useRef(false);
  const pendingWorkspaceWriteRef = useRef<PendingWorkspaceWrite | null>(null);
  const workspaceDrainActiveRef = useRef(false);
  const workspaceConflictRecoveryRef = useRef(false);
  const workspaceConflictRef = useRef<WorkspaceConflictState | null>(null);
  const workspaceConflictBusyRef = useRef(false);
  const workspaceConflictGenerationRef = useRef(0);
  const settingsTriggerRef = useRef<HTMLElement | null>(null);

  const canUseCredentials = useCallback(() => credentialHydratedRef.current, []);
  const handleIntakeDraftActive = useCallback((active: boolean) => {
    intakeDraftActiveRef.current = active;
  }, []);
  // Announce each deferred remote revision once; the periodic reconcile would
  // otherwise repost it every 15 s over credential lock and error notices.
  const deferRemoteWorkspace = useCallback((version: WorkspaceVersion) => {
    if (sameWorkspaceVersion(version, deferredWorkspaceVersionRef.current)) return;
    deferredWorkspaceVersionRef.current = version;
    setLoadError(DEFERRED_REMOTE_WORKSPACE_MESSAGE);
  }, []);

  const openSettings = useCallback(() => {
    if (!credentialHydratedRef.current) {
      setLoadError('本机模型配置尚未安全读取；编辑与保存将保持锁定，但你仍可在设置中显式执行“清除所有密钥”来恢复。');
    }
    settingsTriggerRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setSettingsOpen(true);
  }, []);

  const closeSettings = useCallback(() => {
    setSettingsOpen(false);
    window.requestAnimationFrame(() => {
      // The trigger may be gone: saving the first model replaces 添加第一个模型配置.
      const trigger = settingsTriggerRef.current;
      if (trigger?.isConnected && !(trigger instanceof HTMLButtonElement && trigger.disabled)) {
        trigger.focus();
        return;
      }
      const fallback = ['.model-picker select:not(:disabled)', '.model-picker-heading button:not(:disabled)', '.settings-button']
        .map((selector) => document.querySelector<HTMLElement>(selector))
        .find(Boolean);
      fallback?.focus();
    });
  }, []);

  const persistCredentials = useCallback(async (next: ModelCredential[], requestedSelection?: string) => {
    if (!credentialHydratedRef.current) {
      setLoadError('本机模型配置尚未读取完成，本次更改未保存。');
      return false;
    }
    const generation = ++credentialLoadGenerationRef.current;
    // Keep the order the vault reloads (session entries, then remembered ones);
    // otherwise the next background reconcile sees a "changed" list and aborts
    // running work.
    const ordered = [
      ...next.filter((item) => item.secretPersistence !== 'remembered'),
      ...next.filter((item) => item.secretPersistence === 'remembered'),
    ];
    try {
      const usable = ordered.filter((item) => Boolean(item.endpoint));
      const preferred = requestedSelection ?? selectedCredentialRef.current;
      const nextSelection = usable.some((item) => item.id === preferred) ? preferred : usable[0]?.id || '';
      const version = await saveCredentialVault(ordered, nextSelection, vaultRevisionRef.current);
      if (!shouldApplyCredentialSnapshot(generation, credentialLoadGenerationRef.current, version.revision, vaultRevisionRef.current)) return false;
      vaultRevisionRef.current = version.revision;
      credentialsRef.current = ordered;
      selectedCredentialRef.current = nextSelection;
      setCredentials(ordered);
      setSelectedCredential(nextSelection);
      setCredentialEpoch((current) => current + 1);
      setLoadError('');
      return true;
    } catch (error) {
      if (generation !== credentialLoadGenerationRef.current) return false;
      if (error instanceof CredentialVaultConflictError) {
        credentialHydratedRef.current = false;
        setCredentialHydrated(false);
        setCredentialEpoch((current) => current + 1);
        const recoveryGeneration = ++credentialLoadGenerationRef.current;
        try {
          const restored = await loadCredentialVault();
          const reset = isCredentialStorageReset(recoveryGeneration, credentialLoadGenerationRef.current, restored.revision, vaultRevisionRef.current);
          if (!reset && !shouldApplyCredentialSnapshot(recoveryGeneration, credentialLoadGenerationRef.current, restored.revision, vaultRevisionRef.current)) return false;
          const normalized = normalizeCredentialSnapshotSelection(restored.credentials, restored.selectedId);
          vaultRevisionRef.current = restored.revision;
          credentialHydratedRef.current = true;
          setCredentialHydrated(true);
          credentialsRef.current = normalized.credentials;
          selectedCredentialRef.current = normalized.selectedId;
          setCredentials(normalized.credentials);
          setSelectedCredential(normalized.selectedId);
          if (reset) {
            setLoadError(CREDENTIAL_STORAGE_RESET_MESSAGE);
            return false;
          }
        } catch {
          if (recoveryGeneration !== credentialLoadGenerationRef.current) return false;
          credentialHydratedRef.current = false;
          setCredentialHydrated(false);
          credentialsRef.current = [];
          selectedCredentialRef.current = '';
          setCredentials([]);
          setSelectedCredential('');
          setSettingsOpen(false);
        }
      }
      if (generation !== credentialLoadGenerationRef.current && !(error instanceof CredentialVaultConflictError)) return false;
      setLoadError(error instanceof CredentialVaultConflictError
        ? error.message
        : error instanceof CredentialVaultCapacityError
          ? error.message
        : '浏览器拒绝保存模型配置。请检查隐私设置或本机存储空间。');
      return false;
    }
  }, []);

  const commitCredential = useCallback(async (credential: ModelCredential, expectedUpdatedAt?: string): Promise<CommitResult> => {
    const decision = commitCredentialVersioned(credentialsRef.current, credential, expectedUpdatedAt);
    if (!decision.ok) return decision;
    // Adding a model selects it. Editing one (for example a reviewer's expired
    // key) keeps the current primary unless nothing usable was selected.
    const current = selectedCredentialRef.current;
    const currentUsable = decision.next.some((item) => item.id === current && Boolean(item.endpoint));
    const requestedSelection = expectedUpdatedAt === undefined || !currentUsable ? credential.id : undefined;
    return await persistCredentials(decision.next, requestedSelection) ? { ok: true } : { ok: false, reason: 'storage' };
  }, [persistCredentials]);

  const removeCredential = useCallback(async (id: string) => {
    const current = credentialsRef.current;
    const next = current.filter((item) => item.id !== id);
    if (next.length === current.length) return true;
    return persistCredentials(next);
  }, [persistCredentials]);

  const clearCredentials = useCallback(async () => {
    const generation = ++credentialLoadGenerationRef.current;
    setCredentialEpoch((current) => current + 1);
    try {
      const version = await clearCredentialVault(credentialHydratedRef.current ? vaultRevisionRef.current : undefined);
      // A completed clear is authoritative whatever its revision: storage is empty.
      if (generation !== credentialLoadGenerationRef.current) return;
      vaultRevisionRef.current = version.revision;
      credentialHydratedRef.current = true;
      setCredentialHydrated(true);
      credentialsRef.current = [];
      selectedCredentialRef.current = '';
      setCredentials([]);
      setSelectedCredential('');
      setLoadError('所有模型配置与密钥均已从会话存储和长期存储中清除。');
    } catch (error) {
      if (generation !== credentialLoadGenerationRef.current) return;
      if (error instanceof CredentialVaultPartialClearError) {
        vaultRevisionRef.current = Math.max(vaultRevisionRef.current, error.revision);
        credentialHydratedRef.current = false;
        setCredentialHydrated(false);
        purgeSessionCredentialVault();
        credentialsRef.current = [];
        selectedCredentialRef.current = '';
        setCredentials([]);
        setSelectedCredential('');
        closeSettings();
      } else if (error instanceof CredentialVaultConflictError) {
        credentialHydratedRef.current = false;
        setCredentialHydrated(false);
        const recoveryGeneration = ++credentialLoadGenerationRef.current;
        try {
          const restored = await loadCredentialVault();
          const reset = isCredentialStorageReset(recoveryGeneration, credentialLoadGenerationRef.current, restored.revision, vaultRevisionRef.current);
          if (!reset && !shouldApplyCredentialSnapshot(recoveryGeneration, credentialLoadGenerationRef.current, restored.revision, vaultRevisionRef.current)) return;
          const normalized = normalizeCredentialSnapshotSelection(restored.credentials, restored.selectedId);
          vaultRevisionRef.current = restored.revision;
          credentialHydratedRef.current = true;
          setCredentialHydrated(true);
          credentialsRef.current = normalized.credentials;
          selectedCredentialRef.current = normalized.selectedId;
          setCredentials(normalized.credentials);
          setSelectedCredential(normalized.selectedId);
          if (reset) {
            setLoadError(normalized.credentials.length
              ? `${CREDENTIAL_STORAGE_RESET_MESSAGE} 如需清除这些配置，请再次点击“清除所有密钥”。`
              : CREDENTIAL_STORAGE_RESET_MESSAGE);
            return;
          }
        } catch {
          if (recoveryGeneration !== credentialLoadGenerationRef.current) return;
          credentialHydratedRef.current = false;
          setCredentialHydrated(false);
          credentialsRef.current = [];
          selectedCredentialRef.current = '';
          setCredentials([]);
          setSelectedCredential('');
          setSettingsOpen(false);
        }
      }
      setLoadError(error instanceof CredentialVaultPartialClearError
        ? `${error.message} 本页与新版存储已失效；请恢复站点存储权限后再次点击“清除所有密钥”。`
        : error instanceof CredentialVaultConflictError ? `${error.message} 已同步权威版本。` : '浏览器拒绝清除模型配置，请检查隐私设置。');
    }
  }, [closeSettings]);

  const selectCredential = useCallback((id: string) => {
    pendingCredentialSelectionRef.current = id;
    if (credentialSelectionDrainActiveRef.current) return;
    credentialSelectionDrainActiveRef.current = true;
    const drainCredentialSelections = async () => {
      try {
        while (pendingCredentialSelectionRef.current !== null) {
          const requested = pendingCredentialSelectionRef.current;
          pendingCredentialSelectionRef.current = null;
          if (requested === selectedCredentialRef.current) continue;
          if (!credentialsRef.current.some((credential) => credential.id === requested)) {
            setLoadError('所选模型配置已不存在，当前选择未更改。');
            continue;
          }
          if (!await persistCredentials(credentialsRef.current, requested)) {
            setLoadError('模型选择未更改，因为浏览器无法安全保存本次选择。');
          }
        }
      } finally {
        credentialSelectionDrainActiveRef.current = false;
        if (pendingCredentialSelectionRef.current !== null) {
          credentialSelectionDrainActiveRef.current = true;
          void drainCredentialSelections();
        }
      }
    };
    void drainCredentialSelections();
  }, [persistCredentials]);

  const applyWorkspaceReset = useCallback((authoritative: WorkspaceSnapshot | null) => {
    workspaceVersionRef.current = authoritative?.version ?? null;
    workspaceHydratedRef.current = authoritative !== null;
    pendingWorkspaceWriteRef.current = null;
    deferredWorkspaceVersionRef.current = null;
    workspaceConflictRecoveryRef.current = false;
    workspaceConflictGenerationRef.current += 1;
    workspaceConflictRef.current = null;
    workspaceMutationRef.current += 1;
    intakeDraftActiveRef.current = false;
    focusReportTitleRef.current = false;
    workspaceRef.current = authoritative?.record ?? null;
    clearReportTabPreference();
    setWorkspaceResetGeneration(++workspaceResetGenerationRef.current);
    setWorkspaceConflict(null);
    setWorkspace(workspaceRef.current);
    setLoadError(WORKSPACE_RESET_MESSAGE);
  }, []);

  const presentWorkspaceConflict = useCallback((pending: PendingWorkspaceWrite, authoritative: WorkspaceSnapshot) => {
    if (isWorkspaceReset(pending.baseVersion ?? workspaceVersionRef.current, authoritative.version)) {
      applyWorkspaceReset(authoritative);
      return;
    }
    workspaceVersionRef.current = authoritative.version;
    const conflict: WorkspaceConflictState = {
      localRecord: pending.record,
      failureMessage: pending.failureMessage,
    };
    workspaceConflictRecoveryRef.current = false;
    workspaceConflictGenerationRef.current += 1;
    workspaceConflictRef.current = conflict;
    pendingWorkspaceWriteRef.current = null;
    workspaceHydratedRef.current = false;
    setWorkspaceConflict(conflict);
    setLoadError('检测到本页与另一标签页同时修改工作区。两份内容都已保留，请选择要采用的版本。');
  }, [applyWorkspaceReset]);

  const startWorkspaceStoragePump = useCallback(() => {
    if (workspaceConflictRef.current || workspaceDrainActiveRef.current) return;
    workspaceDrainActiveRef.current = true;
    const loadMutation = workspaceMutationRef.current;
    const pumpWorkspaceStorage = async () => {
      let retryBlocked = false;
      try {
        if (!workspaceHydratedRef.current) {
          let restored: WorkspaceSnapshot;
          let recovered = false;
          const deferred = intakeDraftActiveRef.current && !workspaceRef.current
            && !pendingWorkspaceWriteRef.current && !workspaceConflictRecoveryRef.current
            ? deferredWorkspaceVersionRef.current : null;
          try {
            const snapshot = deferred ? await loadWorkspaceIfChanged(deferred) : await loadWorkspace();
            if (!snapshot) return;
            restored = snapshot;
          } catch {
            await resetCorruptWorkspace();
            restored = await loadWorkspace();
            recovered = true;
          }
          if (isWorkspaceReset(workspaceVersionRef.current ?? deferred, restored.version)) {
            applyWorkspaceReset(restored);
            return;
          }
          if (restored.record && !workspaceRef.current && !pendingWorkspaceWriteRef.current
            && !workspaceConflictRecoveryRef.current && intakeDraftActiveRef.current) {
            deferRemoteWorkspace(restored.version);
            return;
          }
          workspaceVersionRef.current = restored.version;
          workspaceHydratedRef.current = true;
          const queued = pendingWorkspaceWriteRef.current;
          const staleQueuedBase = queued !== null && (queued.baseVersion === null
            ? restored.version.revision !== 0 || restored.record !== null
            : !sameWorkspaceVersion(queued.baseVersion, restored.version));
          if (workspaceConflictRecoveryRef.current || staleQueuedBase) {
            if (queued) presentWorkspaceConflict(queued, restored);
            else {
              workspaceConflictRecoveryRef.current = false;
              workspaceMutationRef.current += 1;
              workspaceRef.current = restored.record;
              setWorkspace(restored.record);
            }
          } else {
            if (queued?.baseVersion === null) queued.baseVersion = restored.version;
            if (!queued && workspaceMutationRef.current === loadMutation) {
              workspaceMutationRef.current += 1;
              workspaceRef.current = restored.record;
              setWorkspace(restored.record);
              if (restored.record) setLoadError(recovered ? '检测到另一标签页已修复工作区，当前页面已恢复其最新版本。' : '已恢复上次保存在本机浏览器中的分析报告。');
              else if (recovered) setLoadError('上次报告已损坏并从本机工作区隔离，已继续使用新的工作区。');
            }
          }
        }
        while (pendingWorkspaceWriteRef.current) {
          const pending = pendingWorkspaceWriteRef.current;
          const startedResetGeneration = workspaceResetGenerationRef.current;
          pendingWorkspaceWriteRef.current = null;
          try {
            if (!pending.baseVersion || !sameWorkspaceVersion(pending.baseVersion, workspaceVersionRef.current)) {
              const authoritative = await loadWorkspace();
              if (workspaceResetGenerationRef.current === startedResetGeneration) {
                presentWorkspaceConflict(pendingWorkspaceWriteRef.current ?? pending, authoritative);
              }
              break;
            }
            const committedVersion = pending.record
              ? await saveWorkspace(pending.record, pending.baseVersion)
              : await clearWorkspace(pending.baseVersion);
            if (workspaceResetGenerationRef.current !== startedResetGeneration) break;
            workspaceVersionRef.current = committedVersion;
            const nextPending = pendingWorkspaceWriteRef.current as PendingWorkspaceWrite | null;
            if (nextPending && sameWorkspaceVersion(nextPending.baseVersion, pending.baseVersion)) nextPending.baseVersion = committedVersion;
          } catch (error) {
            if (workspaceResetGenerationRef.current !== startedResetGeneration) break;
            if (error instanceof WorkspaceConflictError) {
              try {
                const authoritative = await loadWorkspace();
                if (workspaceResetGenerationRef.current === startedResetGeneration) {
                  presentWorkspaceConflict(pendingWorkspaceWriteRef.current ?? pending, authoritative);
                }
              } catch {
                if (workspaceResetGenerationRef.current !== startedResetGeneration) break;
                if (error instanceof WorkspaceResetError) {
                  applyWorkspaceReset(null);
                  break;
                }
                if (!pendingWorkspaceWriteRef.current) pendingWorkspaceWriteRef.current = pending;
                workspaceConflictRecoveryRef.current = true;
                workspaceHydratedRef.current = false;
                retryBlocked = true;
                setLoadError(`${error.message} 当前页面暂时无法读取权威版本；本地最新改动已暂存，但不会自动覆盖另一标签页。`);
              }
            } else {
              if (!pendingWorkspaceWriteRef.current) pendingWorkspaceWriteRef.current = pending;
              workspaceHydratedRef.current = false;
              retryBlocked = true;
              setLoadError(`${pending.failureMessage} 本次改动仍保留在当前页面；恢复本机存储权限后将自动重试。`);
            }
            break;
          }
        }
      } catch {
        workspaceHydratedRef.current = false;
        retryBlocked = true;
        const pending = pendingWorkspaceWriteRef.current;
        setLoadError(pending
          ? `${pending.failureMessage} 本机工作区尚未安全读取，本次改动仅保留在当前页面；恢复存储权限后将自动重试。`
          : '本机工作区无法安全读取；恢复站点存储权限后，页面会自动重试。');
      } finally {
        workspaceDrainActiveRef.current = false;
        if (!retryBlocked && pendingWorkspaceWriteRef.current) {
          workspaceDrainActiveRef.current = true;
          void pumpWorkspaceStorage();
        }
      }
    };
    void pumpWorkspaceStorage();
  }, [applyWorkspaceReset, deferRemoteWorkspace, presentWorkspaceConflict]);

  const scheduleWorkspaceWrite = useCallback((record: WorkspaceRecord | null, failureMessage: string) => {
    const conflict = workspaceConflictRef.current;
    if (conflict) {
      const updated = { ...conflict, localRecord: record, failureMessage };
      workspaceConflictGenerationRef.current += 1;
      workspaceConflictRef.current = updated;
      setWorkspaceConflict(updated);
      setLoadError('工作区冲突尚未解决；本页最新改动已保留，但不会写入权威版本。');
      return;
    }
    const existing = pendingWorkspaceWriteRef.current;
    pendingWorkspaceWriteRef.current = {
      record,
      failureMessage,
      baseVersion: existing?.baseVersion ?? workspaceVersionRef.current,
    };
    startWorkspaceStoragePump();
  }, [startWorkspaceStoragePump]);

  const resolveWorkspaceConflict = useCallback(async (choice: 'authoritative' | 'local') => {
    if (workspaceConflictBusyRef.current || !workspaceConflictRef.current) return;
    const startedGeneration = workspaceConflictGenerationRef.current;
    const startedMutation = workspaceMutationRef.current;
    workspaceConflictBusyRef.current = true;
    setWorkspaceConflictBusy(true);
    try {
      const authoritative = await loadWorkspace();
      const conflict = workspaceConflictRef.current;
      if (!conflict) return;
      if (isWorkspaceReset(workspaceVersionRef.current, authoritative.version)) {
        applyWorkspaceReset(authoritative);
        return;
      }
      if (workspaceConflictGenerationRef.current !== startedGeneration || workspaceMutationRef.current !== startedMutation) {
        setLoadError('选择期间本页工作区又发生了变化；最新改动仍保留，请重新确认要采用的版本。');
        return;
      }
      workspaceConflictRef.current = null;
      workspaceConflictGenerationRef.current += 1;
      workspaceConflictRecoveryRef.current = false;
      pendingWorkspaceWriteRef.current = null;
      setWorkspaceConflict(null);
      workspaceVersionRef.current = authoritative.version;
      workspaceHydratedRef.current = true;
      workspaceMutationRef.current += 1;
      if (choice === 'authoritative') {
        workspaceRef.current = authoritative.record;
        setWorkspace(authoritative.record);
        setLoadError('已采用最新的权威工作区，本页冲突分支未写入。');
        return;
      }
      workspaceRef.current = conflict.localRecord;
      setWorkspace(conflict.localRecord);
      pendingWorkspaceWriteRef.current = {
        record: conflict.localRecord,
        failureMessage: conflict.failureMessage,
        baseVersion: authoritative.version,
      };
      setLoadError('已选择保留本页工作区，正在基于最新 revision 提交；若版本再次变化会重新请求确认。');
      startWorkspaceStoragePump();
    } catch {
      setLoadError('暂时无法重新读取权威工作区，冲突尚未解决；两份内容仍保留在当前页面。');
    } finally {
      workspaceConflictBusyRef.current = false;
      setWorkspaceConflictBusy(false);
    }
  }, [applyWorkspaceReset, startWorkspaceStoragePump]);

  useEffect(() => {
    let active = true;
    const generation = ++credentialLoadGenerationRef.current;
    const timer = window.setTimeout(() => {
      if (!active) return;
      void (async () => {
        try {
          const restoredVault = await loadCredentialVault();
          if (!active || !shouldApplyCredentialSnapshot(generation, credentialLoadGenerationRef.current, restoredVault.revision, vaultRevisionRef.current)) return;
          let resolvedRevision = restoredVault.revision;
          // loadCredentialVault has already validated and normalized every entry.
          const restored = restoredVault.credentials;
          const needsEndpointRepair = restored.some((credential) => !credential.endpoint);
          const restoredSelection = normalizeCredentialSnapshotSelection(restored, restoredVault.selectedId).selectedId;
          if (restoredSelection !== restoredVault.selectedId) {
            const version = await saveCredentialVault(restored, restoredSelection, restoredVault.revision);
            resolvedRevision = version.revision;
            if (!active || !shouldApplyCredentialSnapshot(generation, credentialLoadGenerationRef.current, resolvedRevision, vaultRevisionRef.current)) return;
          }
          if (!shouldApplyCredentialSnapshot(generation, credentialLoadGenerationRef.current, resolvedRevision, vaultRevisionRef.current)) return;
          vaultRevisionRef.current = resolvedRevision;
          credentialsRef.current = restored;
          selectedCredentialRef.current = restoredSelection;
          setCredentials(restored);
          setSelectedCredential(restoredSelection);
          credentialHydratedRef.current = true;
          setCredentialHydrated(true);
          if (restoredVault.notice) setLoadError(restoredVault.notice);
          else if (needsEndpointRepair) setLoadError('旧配置缺少可用的 Base URL。Key 已保留在当前会话；请在模型设置中补充地址并重新验证。');
        } catch {
          if (active && generation === credentialLoadGenerationRef.current) {
            credentialHydratedRef.current = false;
            setCredentialHydrated(false);
            setLoadError('当前浏览器中的模型配置无法安全读取；为避免覆盖已有密钥，模型设置暂时锁定。请恢复站点存储权限后重新聚焦页面或刷新。');
          }
        } finally {
          initialCredentialLoadPendingRef.current = false;
        }
      })();
      startWorkspaceStoragePump();
    }, 0);
    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, [startWorkspaceStoragePump]);

  useEffect(() => {
    let active = true;
    let channel: BroadcastChannel | null = null;
    const sameVault = (restored: Awaited<ReturnType<typeof loadCredentialVault>>) => restored.selectedId === selectedCredentialRef.current
      && restored.credentials.length === credentialsRef.current.length
      && restored.credentials.every((credential, index) => credentialFingerprint(credential) === credentialFingerprint(credentialsRef.current[index]));
    const failClosed = (revision: number, message: string, purgeCredentials = true, clearMemory = purgeCredentials) => {
      if (!active) return;
      invalidateCredentialVaultOperations(purgeCredentials);
      credentialLoadGenerationRef.current += 1;
      credentialHydratedRef.current = false;
      setCredentialHydrated(false);
      vaultRevisionRef.current = Math.max(vaultRevisionRef.current, revision);
      if (purgeCredentials) purgeSessionCredentialVault();
      if (clearMemory) {
        credentialsRef.current = [];
        selectedCredentialRef.current = '';
        setCredentials([]);
        setSelectedCredential('');
      }
      setCredentialEpoch((current) => current + 1);
      setSettingsOpen(false);
      setLoadError(message);
    };
    let backgroundReconcileActive = false;
    const reconcile = (minimumRevision = 0, announce = false) => {
      // Routine checks (focus, visibility, interval) re-read storage without
      // locking the page: nothing indicates a change, and flipping the lock
      // would disable the settings form and the analysis buttons on every
      // tick. Cross-tab signals have already failed closed before calling.
      const background = !announce && minimumRevision === 0;
      if (background && (backgroundReconcileActive || initialCredentialLoadPendingRef.current)) return;
      const wasHydratedAtStart = credentialHydratedRef.current;
      if (background) {
        backgroundReconcileActive = true;
      } else {
        credentialHydratedRef.current = false;
        setCredentialHydrated(false);
      }
      // A background read must not invalidate a save or clear that starts
      // meanwhile; any such operation bumps the generation and wins.
      const generation = background ? credentialLoadGenerationRef.current : ++credentialLoadGenerationRef.current;
      void loadCredentialVault().then(async (restored) => {
        const reset = isCredentialStorageReset(generation, credentialLoadGenerationRef.current, restored.revision, vaultRevisionRef.current);
        if (!active || restored.revision < minimumRevision
          || (!reset && !shouldApplyCredentialSnapshot(generation, credentialLoadGenerationRef.current, restored.revision, vaultRevisionRef.current))) return;
        const normalized = normalizeCredentialSnapshotSelection(restored.credentials, restored.selectedId);
        let resolvedRevision = restored.revision;
        if (normalized.selectedId !== restored.selectedId) {
          const version = await saveCredentialVault(normalized.credentials, normalized.selectedId, restored.revision);
          resolvedRevision = version.revision;
        }
        if (!active || resolvedRevision < minimumRevision
          || generation !== credentialLoadGenerationRef.current
          || (!reset && resolvedRevision < vaultRevisionRef.current)) return;
        credentialHydratedRef.current = true;
        setCredentialHydrated(true);
        if (resolvedRevision === vaultRevisionRef.current
          && sameVault({ ...restored, selectedId: normalized.selectedId, revision: resolvedRevision })) {
          if (!wasHydratedAtStart) setLoadError(restored.notice || '已重新核对本机模型配置，模型设置现已可用。');
          return;
        }
        vaultRevisionRef.current = resolvedRevision;
        credentialsRef.current = normalized.credentials;
        selectedCredentialRef.current = normalized.selectedId;
        setCredentials(normalized.credentials);
        setSelectedCredential(normalized.selectedId);
        setCredentialEpoch((current) => current + 1);
        setSettingsOpen(false);
        setLoadError(restored.notice || (reset
          ? CREDENTIAL_STORAGE_RESET_MESSAGE
          : announce ? '另一个标签页已更新模型配置；当前页面已同步，未恢复旧密钥。' : '已重新核对本机模型配置。'));
      }).catch(() => {
        if (!active || generation !== credentialLoadGenerationRef.current) return;
        if (minimumRevision > vaultRevisionRef.current) {
          failClosed(minimumRevision, '另一个标签页修改了凭据存储，但当前页面无法安全读取；为避免继续使用旧密钥，已隔离本页内存中的模型配置。', false, true);
        } else {
          failClosed(vaultRevisionRef.current, announce
            ? '另一个标签页修改了凭据存储，但新旧版本无法安全合并；当前分析已取消，本页内存密钥已隔离。请关闭旧标签页后在模型设置中清除所有密钥并重新添加。'
            : '本机凭据存储核对失败；当前分析已取消，本页内存密钥已隔离，会话副本仍保留以便恢复。请重新聚焦页面，或在模型设置中显式清除。', false, true);
        }
      }).finally(() => {
        if (background) backgroundReconcileActive = false;
      });
    };
    const handleRevision = (value: { revision?: unknown; source?: unknown; cleared?: unknown }) => {
      const revision = Number(value.revision);
      if (value.source === CREDENTIAL_VAULT_SOURCE_ID || !Number.isSafeInteger(revision) || revision <= vaultRevisionRef.current) return;
      if (value.cleared === true) {
        failClosed(revision, '另一个标签页已清除全部模型配置；当前分析已取消，本页旧密钥已失效。');
      } else {
        failClosed(revision, '另一个标签页已更新模型配置；当前请求入口已锁定，旧内存密钥已隔离，正在读取权威版本。', false, true);
      }
      reconcile(revision, true);
    };
    const onStorage = (event: StorageEvent) => {
      if (event.key === CREDENTIAL_VAULT_LEGACY_V1_SELECTION_KEY) {
        reconcile(0, true);
        return;
      }
      if (event.key === CREDENTIAL_VAULT_LEGACY_V1_KEY) {
        failClosed(vaultRevisionRef.current, '旧版标签页更新或删除了 v1 模型配置；当前分析已取消，正在按来源标记隔离受影响的密钥。', false, true);
        reconcile(0, true);
        return;
      }
      if (event.key === CREDENTIAL_VAULT_PULSE_KEY && event.newValue) {
        try { handleRevision(JSON.parse(event.newValue) as { revision?: unknown; source?: unknown; cleared?: unknown }); }
        catch { /* ignore malformed cross-tab pulses */ }
      }
    };
    const onVisibility = () => {
      if (document.visibilityState === 'visible') reconcile();
    };
    const onFocus = () => reconcile();
    const onPageShow = () => reconcile();
    try {
      if (typeof BroadcastChannel !== 'undefined') {
        channel = new BroadcastChannel(CREDENTIAL_VAULT_BROADCAST_CHANNEL);
        channel.onmessage = (event: MessageEvent<{ revision?: unknown; source?: unknown; cleared?: unknown }>) => handleRevision(event.data || {});
      }
    } catch {
      channel = null;
    }
    window.addEventListener('storage', onStorage);
    window.addEventListener('focus', onFocus);
    window.addEventListener('pageshow', onPageShow);
    document.addEventListener('visibilitychange', onVisibility);
    const interval = window.setInterval(() => reconcile(), 15_000);
    return () => {
      active = false;
      window.clearInterval(interval);
      window.removeEventListener('storage', onStorage);
      window.removeEventListener('focus', onFocus);
      window.removeEventListener('pageshow', onPageShow);
      document.removeEventListener('visibilitychange', onVisibility);
      channel?.close();
    };
  }, []);

  useEffect(() => {
    let active = true;
    let channel: BroadcastChannel | null = null;
    let reconcileActive = false;
    const reconcileWorkspace = () => {
      if (!active || reconcileActive) return;
      if (!workspaceHydratedRef.current && !workspaceConflictRef.current && !workspaceDrainActiveRef.current) {
        startWorkspaceStoragePump();
        return;
      }
      const observedVersion = workspaceVersionRef.current;
      if (!observedVersion) return;
      reconcileActive = true;
      const mutation = workspaceMutationRef.current;
      const deferred = deferredWorkspaceVersionRef.current;
      const known = !workspaceRef.current && intakeDraftActiveRef.current && deferred?.epoch === observedVersion.epoch
        && deferred.revision > observedVersion.revision ? deferred : observedVersion;
      void loadWorkspaceIfChanged(known).then((restored) => {
        if (!restored || !active || !sameWorkspaceVersion(workspaceVersionRef.current, observedVersion)) return;
        if (isWorkspaceReset(observedVersion, restored.version)) {
          applyWorkspaceReset(restored);
          return;
        }
        if (restored.version.revision <= observedVersion.revision
          || workspaceMutationRef.current !== mutation
          || workspaceConflictRef.current
          || workspaceDrainActiveRef.current
          || pendingWorkspaceWriteRef.current) return;
        if (restored.record && !workspaceRef.current && intakeDraftActiveRef.current) {
          deferRemoteWorkspace(restored.version);
          return;
        }
        workspaceVersionRef.current = restored.version;
        workspaceHydratedRef.current = true;
        workspaceMutationRef.current += 1;
        workspaceRef.current = restored.record;
        setWorkspace(restored.record);
        setLoadError(restored.record ? '检测到另一标签页保存了更新的工作区，当前页面已同步。' : '检测到另一标签页清除了工作区，当前页面已同步。');
      }).catch(() => {
        // A later focus or interval retries; known local state remains readable meanwhile.
      }).finally(() => {
        reconcileActive = false;
      });
    };
    try {
      if (typeof BroadcastChannel !== 'undefined') {
        channel = new BroadcastChannel(WORKSPACE_BROADCAST_CHANNEL);
        channel.onmessage = reconcileWorkspace;
      }
    } catch {
      channel = null;
    }
    const onVisibility = () => {
      if (document.visibilityState === 'visible') reconcileWorkspace();
    };
    window.addEventListener('focus', reconcileWorkspace);
    window.addEventListener('pageshow', reconcileWorkspace);
    document.addEventListener('visibilitychange', onVisibility);
    const interval = window.setInterval(reconcileWorkspace, 15_000);
    return () => {
      active = false;
      window.clearInterval(interval);
      window.removeEventListener('focus', reconcileWorkspace);
      window.removeEventListener('pageshow', reconcileWorkspace);
      document.removeEventListener('visibilitychange', onVisibility);
      channel?.close();
    };
  }, [applyWorkspaceReset, deferRemoteWorkspace, startWorkspaceStoragePump]);

  const handleReport = (nextReport: FigureReport, previewUrl: string, credentialId: string) => {
    const nextWorkspace: WorkspaceRecord = {
      version: 1,
      report: nextReport,
      referenceImage: previewUrl,
      credentialId,
      activeTab: 'overview',
      checkedItems: [],
      comparison: { candidateImage: '', candidateName: '', comparison: null },
      updatedAt: new Date().toISOString(),
    };
    workspaceMutationRef.current += 1;
    workspaceRef.current = nextWorkspace;
    setWorkspace(nextWorkspace);
    scheduleWorkspaceWrite(nextWorkspace, '报告已生成，但浏览器无法把工作区保存到本机。');
    // The Intake controls (and their focus) unmount; move focus to the report.
    focusReportTitleRef.current = true;
    scrollToTop();
  };

  // Only a report generated in this tab takes focus; a restored or synced one does not.
  useEffect(() => {
    if (!workspace || !focusReportTitleRef.current) return;
    focusReportTitleRef.current = false;
    window.requestAnimationFrame(() => document.getElementById('report-title')?.focus({ preventScroll: true }));
  }, [workspace]);

  const handleWorkspaceChange = useCallback((patch: Partial<WorkspaceRecord>) => {
    const current = workspaceRef.current;
    if (!current) return;
    const nextWorkspace = { ...current, ...patch, updatedAt: typeof patch.updatedAt === 'string' ? patch.updatedAt : new Date().toISOString() };
    workspaceMutationRef.current += 1;
    workspaceRef.current = nextWorkspace;
    setWorkspace(nextWorkspace);
    scheduleWorkspaceWrite(nextWorkspace, '工作区已更新，但浏览器无法保存最新状态。');
  }, [scheduleWorkspaceWrite]);

  const startNewAnalysis = useCallback(() => {
    if (workspaceRef.current && !window.confirm('开始新分析会从本机工作区删除当前报告、参考图和复现图，且无法撤销。已导出的文件不会受影响。是否继续？')) return;
    clearReportTabPreference();
    workspaceMutationRef.current += 1;
    workspaceRef.current = null;
    setWorkspace(null);
    scheduleWorkspaceWrite(null, '页面已切换到新分析，但旧的本机工作区未能清除。');
    scrollToTop();
  }, [scheduleWorkspaceWrite]);

  const usableCredentials = credentials.filter((item) => Boolean(item.endpoint));
  const settings = settingsOpen ? <CredentialSettings credentials={credentials} locked={!credentialHydrated} canUseCredentials={canUseCredentials} onClose={closeSettings} onCommit={commitCredential} onRemove={removeCredential} onClear={clearCredentials} /> : null;
  const workspaceConflictNotice = workspaceConflict ? (
    <div className="global-alert workspace-conflict-alert" role="alert">
      <span>本页工作区与另一标签页的版本发生冲突。系统没有自动覆盖任何一方，请选择保留哪一份。</span>
      <div className="workspace-conflict-actions">
        <button type="button" disabled={workspaceConflictBusy} onClick={() => { void resolveWorkspaceConflict('authoritative'); }}>采用另一标签页版本</button>
        <button type="button" disabled={workspaceConflictBusy} onClick={() => { void resolveWorkspaceConflict('local'); }}>保留本页并重新提交</button>
      </div>
    </div>
  ) : null;

  // The settings dialog keeps one fixed slot in both layouts, so a report
  // appearing or closing while it is open does not remount it and wipe the form.
  const body = workspace
    ? <>{loadError && <div className="global-alert" role="status">{loadError}</div>}{workspaceConflictNotice}<ReportWorkspace key={`${workspaceResetGeneration}:${workspace.report.meta.generated_at}`} workspace={workspace} credentials={usableCredentials} defaultCredentialId={selectedCredential} credentialReady={credentialHydrated} canUseCredentials={canUseCredentials} credentialEpoch={credentialEpoch} onWorkspaceChange={(patch) => {
      if (workspaceResetGenerationRef.current === workspaceResetGeneration) handleWorkspaceChange(patch);
    }} onNew={startNewAnalysis} onSettings={openSettings} /></>
    : (
    <main className="app-shell">
      <Topbar onSettings={openSettings} />
      {loadError && <div className="global-alert" role="status">{loadError}</div>}
      {workspaceConflictNotice}
      <Intake key={workspaceResetGeneration} credentials={usableCredentials} credentialReady={credentialHydrated} canUseCredentials={canUseCredentials} selectedCredential={selectedCredential} credentialEpoch={credentialEpoch} onSelectCredential={selectCredential} onOpenSettings={openSettings} onReport={(report, preview, credentialId) => {
        if (workspaceResetGenerationRef.current === workspaceResetGeneration) handleReport(report, preview, credentialId);
      }} onDraftActiveChange={handleIntakeDraftActive} />
      <footer className="footer-line">报告包括：逐图说明、数据与方法、复现步骤、代码框架、Prompt 和核查项。</footer>
    </main>
    );

  return <>{body}{settings}</>;
}
