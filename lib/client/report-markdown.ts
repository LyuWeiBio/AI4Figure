import { panelCodeReviewLabels, reviewPanelCode } from '../panel-code-review';
import type { ComparisonWorkspace, FigureReport, WorkspaceRecord } from '../types';

export function markdownCodeBlock(value: string, language: string) {
  const longestBacktickRun = Math.max(0, ...(value.match(/`+/g) || []).map((run) => run.length));
  const longestTildeRun = Math.max(0, ...(value.match(/~+/g) || []).map((run) => run.length));
  const marker = longestBacktickRun <= longestTildeRun ? '`' : '~';
  const markerLength = Math.max(3, Math.min(longestBacktickRun, longestTildeRun) + 1);
  const fence = marker.repeat(markerLength);
  return `${fence}${language}\n${value}\n${fence}`;
}

function entity(character: string) {
  return `&#${character.charCodeAt(0)};`;
}

function markdownText(value: string) {
  // Put bare addresses in code spans too. Some GFM parsers autolink after
  // decoding entities, but they leave text in code spans alone.
  const addresses = /(\b(?:https?:\/\/|www\.)[^\s<>\x60|]+|[\w.+-]+@[\w-]+(?:\.[\w-]+)+)/gi;
  return value.replace(/\r\n?/g, '\n').split(addresses).map((part, index) => index % 2
    ? `\`${part}\``
    : part.replace(/[&<>\x60*_~#[\]\\|:$@]/g, entity)
      .replace(/\bwww\./gi, (match) => `${match.slice(0, -1)}&#46;`)
      .replace(/^([ \t]*)([-+=])(?=[ \t+=-]|$)/gm, (_, indent: string, marker: string) => indent + entity(marker))
      .replace(/^([ \t]*\d{1,9})([.)])(?=[ \t]|$)/gm, (_, prefix: string, marker: string) => prefix + entity(marker))
      .replace(/^([ \t]+)/gm, (indent) => (indent.length >= 4 || indent.includes('\t')) ? indent.replace(/./g, entity) : indent)
  ).join('');
}

function inlineText(value: string) {
  return markdownText(value.replace(/\r\n?|\n/g, ' '));
}

export function markdownTableCell(value: string) {
  return markdownText(value).replace(/\n/g, '<br>');
}

function continued(value: string, indent = '  ') {
  return markdownText(value).replace(/\n/g, `\n${indent}`);
}

function bullets(items: string[]) {
  return items.length ? items.map((item) => `- ${continued(item)}`).join('\n') : '- 暂无可靠信息';
}

function numbered(items: string[]) {
  return items.length ? items.map((item, index) => {
    const prefix = `${index + 1}. `;
    return `${prefix}${continued(item, ' '.repeat(prefix.length))}`;
  }).join('\n') : '- 暂无可靠信息';
}

function reviewSection(review: NonNullable<FigureReport['review']>) {
  const sentence = review.requested !== undefined && review.succeeded !== undefined && review.failed !== undefined
    ? `请求 ${review.requested} 个模型，成功 ${review.succeeded} 个，失败 ${review.failed} 个。`
    : '';
  // The server's synthesis note already starts with this sentence.
  const counts = sentence && !review.synthesis_note.includes(sentence) ? `\n\n${sentence}` : '';
  const models = review.models.map((model) => `- ${model.provider} / ${inlineText(model.model)}（证据充分度：${model.confidence}）：${continued(model.core_message)}`).join('\n');
  const warnings = review.warnings?.length ? `\n\n### 复核提示\n${bullets(review.warnings)}` : '';
  return `## 多模型复核\n\n${continued(review.synthesis_note)}${counts}\n\n${models}${warnings}\n\n`;
}

function provenanceLines(meta: FigureReport['meta']) {
  const lines = [
    meta.stage ? `- 分析阶段：${meta.stage === 'synthesis' ? '多模型综合' : '独立分析'}` : '',
    meta.prompt_version ? `- 提示词版本：\`${meta.prompt_version}\`` : '',
    meta.reasoning_effort ? `- 推理参数：${meta.reasoning_effort}` : '',
    meta.max_output_tokens ? `- 输出上限：${meta.max_output_tokens} tokens（上下文预算 ${meta.context_tokens ?? '未知'}）` : '',
    meta.structured_mode ? `- 结构化输出：${meta.structured_mode}` : '',
    meta.image_sha256 ? `- 图片 SHA-256（重编码后的 Base64 正文）：\`${meta.image_sha256}\`` : '',
    meta.legend_sha256 ? `- Legend SHA-256（截断前全文）：\`${meta.legend_sha256}\`（发送 ${meta.legend_characters_sent ?? '?'} / ${meta.legend_characters ?? '?'} 字）` : '',
  ].filter(Boolean);
  return lines.length ? `\n${lines.join('\n')}` : '';
}

function comparisonSection({ candidateName, comparison }: ComparisonWorkspace) {
  if (!comparison) return '';
  const dimensions = comparison.dimensions.map((item) =>
    `| ${markdownTableCell(item.name)} | ${item.score ?? '无法判断'} | ${markdownTableCell(item.reference)} | ${markdownTableCell(item.candidate)} | ${item.priority} | ${markdownTableCell(item.fix)} |`
  ).join('\n');
  const meta = comparison.meta;
  const source = meta ? [
    `- 评分模型：${meta.provider} / ${inlineText(meta.model)}`,
    `- 评分时间：${meta.generated_at}`,
    `- 对照提示词版本：${meta.prompt_version}`,
    `- 参考图 SHA-256：${meta.reference_sha256}`,
    `- 复现图 SHA-256：${meta.candidate_sha256}`,
    `- 已评分维度：${comparison.dimensions.filter((item) => item.score !== null).length} / ${comparison.dimensions.length}`,
  ].join('\n') : '- 历史评分未记录对照模型、图片摘要和维度覆盖范围。';
  return `
## 图像对照

- 复现图：${continued(candidateName || '当前版本')}
- 视觉相似度（模型估计）：${comparison.overall_score === null ? '覆盖不足，未计算总分' : `${comparison.overall_score} / 100`}
${source}

${markdownText(comparison.summary)}

| 维度 | 估计分 | 参考图 | 复现图 | 优先级 | 修改建议 |
|---|---|---|---|---|---|
${dimensions}

### 优先修正项
${bullets(comparison.blocking_issues)}

### 下一轮修改顺序
${numbered(comparison.next_iteration)}

### 结果说明
${bullets(comparison.limitations)}
`;
}

/** The whole report as Markdown; backs both 复制完整分析 and 导出 Markdown. */
export function reportToMarkdown(report: FigureReport, workspace?: Pick<WorkspaceRecord, 'checkedItems' | 'comparison'>) {
  const panels = report.panels.map((panel) => `### Panel ${inlineText(panel.id)} · ${inlineText(panel.chart_type)}${panel.source_panel_ids?.length && (panel.source_panel_ids.length > 1 || panel.source_panel_ids[0] !== panel.id) ? `\n\n包含原图面板 ${inlineText(panel.source_panel_ids.join('、'))}` : ''}\n\n${markdownText(panel.purpose)}\n\n- 可见元素：${continued(panel.visible_elements.join('；'))}\n- 视觉编码：${continued(panel.encodings.join('；'))}\n- 输入数据：${continued(panel.input_data.join('；'))}\n- 主要发现：${continued(panel.finding)}\n- 科学解读：${continued(panel.interpretation)}\n- 方法：${continued(panel.methods.join('；'))}\n- 证据：${panel.source_tags.join(' / ')}；证据充分度：${panel.confidence}`).join('\n\n');
  const steps = report.reproduction.workflow_steps.map((step, index) => {
    const prefix = `${index + 1}. `;
    const pad = ' '.repeat(prefix.length);
    return `${prefix}**${inlineText(step.title)}** — ${continued(step.detail, pad)}\n${pad}- 输出：${continued(step.output, `${pad}  `)}`;
  }).join('\n');
  const parameters = report.reproduction.parameters.map((parameter) => `| ${markdownTableCell(parameter.name)} | ${markdownTableCell(parameter.recommended)} | ${markdownTableCell(parameter.range)} | ${markdownTableCell(parameter.impact)} | ${parameter.source} / ${parameter.confidence} |`).join('\n');
  const uncertainties = report.uncertainties.map((item) => `| ${markdownTableCell(item.item)} | ${markdownTableCell(item.reason)} | ${markdownTableCell(item.resolution)} | ${markdownTableCell(item.importance)} |`).join('\n');
  const visual = report.visual_grammar;
  const recommendedPrompt = report.reproduction.recommended_prompt;
  const promptBlock = markdownCodeBlock(recommendedPrompt.prompt, 'text');
  const pythonBlock = markdownCodeBlock(report.reproduction.python_code, 'python');
  const rBlock = markdownCodeBlock(report.reproduction.r_code, 'r');
  const alternativeScripts = (report.review?.script_candidates ?? []).map(({ language, provider, model, code }) =>
    `\n\n### 独立候选脚本 · ${language === 'python' ? 'Python' : 'R'} · ${provider} / ${inlineText(model)}\n\n请对照原图核对候选脚本的面板、数据字段和绘图参数，再渲染检查。\n\n${markdownCodeBlock(code, language)}`
  ).join('');
  const codeChecks = (['python', 'r'] as const).flatMap((language) => {
    const code = language === 'python' ? report.reproduction.python_code : report.reproduction.r_code;
    return reviewPanelCode(report.panels, code, language).map((check) =>
      `| ${language === 'python' ? 'Python' : 'R'} | ${markdownTableCell(check.panelId)} | ${markdownTableCell(check.expected)} | ${panelCodeReviewLabels[check.status]} | ${markdownTableCell(check.detail)} |`
    );
  }).join('\n');
  return `# ${inlineText(report.overview.title)}

> ${continued(report.overview.summary, '> ')}

- 分析模型：${report.meta.provider} / ${inlineText(report.meta.model)}
- 生成时间：${inlineText(report.meta.generated_at)}${provenanceLines(report.meta)}

${report.meta.notices?.length ? `## 输入提示\n\n${bullets(report.meta.notices)}\n\n` : ''}${report.review ? reviewSection(report.review) : ''}## Figure 概览

- 类型：${continued(report.overview.figure_type)}
- 面板：${report.overview.panels_detected}
- 证据充分度：${report.overview.overall_confidence}
- 输入质量：${continued(report.overview.input_quality)}
- 核心信息：${continued(report.overview.core_message)}

## 科学问题与证据链

**研究问题：** ${markdownText(report.evidence_chain.question)}

**比较：** ${markdownText(report.evidence_chain.comparison)}

### 观察
${bullets(report.evidence_chain.observations)}

### 支持的结论
${bullets(report.evidence_chain.supported_conclusions)}

### 不支持直接推出的结论
${bullets(report.evidence_chain.unsupported_conclusions)}

### 潜在混杂
${bullets(report.evidence_chain.confounders)}

## Panel 逐图解析

${panels}

## 版式与视觉编码

- 布局：${continued(visual.layout)}
- 字体：${continued(visual.typography)}
- 坐标轴：${continued(visual.axes)}
- 图例：${continued(visual.legends)}
- 标注：${continued(visual.annotations)}
- 配色：${continued(visual.palette.join('；'))}

## 数据需求

- 数据模态：${continued(report.data_requirements.modality)}
- 必需文件：${continued(report.data_requirements.files.join('；'))}
- 元数据字段：${continued(report.data_requirements.metadata_fields.join('；'))}
- 统计单位：${continued(report.data_requirements.statistical_unit)}

### 预处理路径
${numbered(report.data_requirements.preprocessing)}

### 质量控制
${bullets(report.data_requirements.qc)}

## 复现流程

工具链：${inlineText(report.reproduction.toolchain.join('、'))}

${steps}

## 关键参数

| 参数 | 推荐值 | 合理范围 | 对图形的影响 | 依据 |
|---|---|---|---|---|
${parameters}

## 推荐复现 Prompt

**${inlineText(recommendedPrompt.title)}**

适用对象：${inlineText(recommendedPrompt.target)}

### 使用前准备
${bullets(recommendedPrompt.required_inputs)}

### 预期交付
${bullets(recommendedPrompt.expected_outputs)}

${promptBlock}

### 使用说明
${bullets(recommendedPrompt.usage_notes)}

> **注意：**以下代码由模型生成，未经审查：可能含错误或被图片、legend 中的文字诱导出的恶意语句。运行前请逐行审阅，并在隔离环境中执行。

## Python 框架

${pythonBlock}

## R 框架

${rBlock}${alternativeScripts}

### 逐面板代码检查

按面板标记检查绘图调用。坐标轴、单位、分组和布局仍需用出图结果核对。

| 语言 | 面板 | 报告图型 | 静态检查 | 依据 |
|---|---|---|---|---|
${codeChecks}

**导出规格：** ${continued(report.reproduction.export_spec)}

## 核查

### 数值核查
${bullets(report.validation.numeric_checks)}

### 视觉核查
${bullets(report.validation.visual_checks)}

### 敏感性分析
${bullets(report.validation.sensitivity_tests)}

### 常见失败点
${bullets(report.validation.common_failures)}

## 不确定项与补证路径

${report.uncertainties.length ? `| 事项 | 原因 | 核实方式 | 重要性 |\n|---|---|---|---|\n${uncertainties}` : '- 暂无可靠信息'}

## 仍需确认的信息
${numbered(report.follow_up_questions)}

## 最小可复现清单
${[...new Set(report.minimum_checklist)].map((item) => `- [${workspace?.checkedItems.includes(item) ? 'x' : ' '}] ${continued(item)}`).join('\n') || '- 暂无可靠信息'}
${workspace ? comparisonSection(workspace.comparison) : ''}`;
}
