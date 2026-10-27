# PR #2 依赖安全与兼容性验证（2026-10-26）

## 决策结论

在 PR #2 当前工作分支 `fix/review-2026-10-23`、提交
`b70dcf3e27f117f18f744c202f7610a58890b220` 上完成修复和验证。
该基线已经包含 PR #3；恢复的完整 68 文件 Git tree 为
`dca60400b7da75c1622a1e9d6aff615f952960f6`，与 GitHub 一致。

最终结果：完整 `npm audit` 为 **0 vulnerabilities**；lint、类型检查、
原有 **216 项**与新增 **27 项**测试全部通过（18 个文件、243/243、无跳过）；
正式 Vinext 生产构建、独立干净的 `npm ci --omit=dev` 构建和启动冒烟均通过。
这支持将本修复纳入 PR #2 后，解除本次依赖安全门禁阻塞。PR #2 原有的业务审阅及
已列明的其他设计决策仍由维护者判断；本任务没有合并 PR #2 或修改 main。

### 必须更正的审计前提

原 [braces 公告 GHSA-vfj7-8cjw-p6xm](https://github.com/advisories/GHSA-vfj7-8cjw-p6xm)
已于 **2026-10-23 撤回**，公告给出的原因是“不具有实际可利用性”。因此本次不能把历史
“6 high”当作 10 月 26 日的重现实测，也不能将公告撤回造成的计数变化归功于替换代码。

本次直接对未修改基线安装并执行完整 `npm audit --json`，实际发现：

| 项目 | 基线 | 最终处理 |
| --- | --- | --- |
| Zod / GHSA-mrhx-c7xc-m3w5 | `4.5.2`，1 high | 精确升级至首个修复版本 `4.6.6` |
| fast-uri / 4 个相关 GHSA | `3.1.8`，汇总为 1 moderate | 现有 `^3.0.1` 范围内定点更新锁文件至 `3.1.9` |
| fast-glob → micromatch → braces | 旧实现仍实际安装，本次 audit 不再报告该已撤回公告 | 按请求移除旧实现，使用限定消费者的 tinyglobby 适配层 |
| 完整审计计数 | 1 high + 1 moderate，0 critical | 所有级别均为 0 |

Zod 的 [正式公告](https://github.com/advisories/GHSA-mrhx-c7xc-m3w5) 将 `<4.6.6`
列为受影响版本。fast-uri 的 [3.1.9 发布](https://github.com/fastify/fast-uri/releases/tag/v3.1.9)
修复本次返回的四项公告；其在本项目中由
`react-server-dom-webpack → webpack → schema-utils / ajv-formats → ajv@8 → fast-uri`
引入，不能误写成仅 ESLint 的开发依赖。

**当前审计门禁的必要修复是上述两个正式版本更新。** glob 替换作为请求的独立治理项
实现，增加了有限兼容层的维护责任。提交将上游安全版本更新与适配层分开，便于分别审阅；
这里的完整验证结论对应最终组合代码。

## 调用契约和构建差异

参考 [agent-science-workbench PR #2](https://github.com/LyuWeiBio/agent-science-workbench/pull/2)
的精确 head 为 `306385d17e82a35a5859eb24ed2598b4262146e3`。
已同时核对其代码和目标项目实际安装的 npm 发布包。

| 条件 | 参考项目 | AI4Figure | 处理 |
| --- | --- | --- | --- |
| dynamic-import | 1.6.0 | 1.6.0 | 唯一消费接口为 `fastGlob.sync(fileGlobs, { cwd: dirname(importer) })` |
| commonjs | 0.10.4 | 0.10.4 | 直接复用 dynamic-import 的 `globFiles`，默认 loose |
| Vinext | 1.2.0 | 1.0.0-beta.8 | 以目标的真实构建结果验收 |
| Vite | 8.3.4 | 8.3.5 | 新增真实生产 fixture |
| plugin-rsc | 0.5.38 | 0.5.34 | 执行完整 RSC、client、SSR 生产构建 |
| Node | 支持 Node 22/24 | `>=22.23.2 <23`，engine-strict | 使用 Node 22.23.2、npm 11.21.1 |
| 测试运行器 | node:test 的 `.mjs` | Vitest，仅 `tests/**/*.test.ts` | 新测试全部纳入既有 `npm test` |
| 适配目录 | `build/` | `build/` 会被 lint 和源码指纹排除 | 放在 `scripts/dynamic-import-glob/` |
| 部署 | 包括独立 Cloudflare 目标 | Node 本机生产服务器 | 验证 README 的生产安装和启动流程 |

当前 `app/` 和 `lib/` 没有可变路径 `import()` / `require()` / `import.meta.glob`。
生产 wrapper 的 file URL 导入由 Node 原生处理。因此整应用 build 通过不足以证明
glob 分支正确；新增 fixture 明确让真实插件执行匹配、生成 runtime、打包并加载产物。

## 最小替换及真实依赖移除

根依赖为 `fast-glob: file:scripts/dynamic-import-glob`，override 精确限定：

```json
"vite-plugin-dynamic-import@1.6.0": {
  "fast-glob": "$fast-glob"
}
```

实际本地包为 **`@ai4figure/dynamic-import-glob@1.0.0`**，仅依赖固定的
`tinyglobby@0.2.17`。这是独立命名的私有适配包，不冒充 fast-glob 的官方修复版本。
根生产依赖锚定相对 `file:` 路径，使 `npm ci --omit=dev` 仍能构建。

锁文件中的 npm 消费者原始声明仍含 `fast-glob: ^3.3.2`，根别名也保留 fast-glob 这个
解析名；**这不代表 registry 实现仍在**。验证同时检查完整锁文件、`npm ls --all`
和从插件自身创建的 `createRequire().resolve('fast-glob')`，最终指向
`scripts/dynamic-import-glob/index.cjs`。原 registry fast-glob、micromatch、braces
及仅被旧链使用的节点共 **16 个锁文件 entries 被删除**。保留的 registry 包中只有
Zod 与 fast-uri 改版本，Vinext、Vite、React、RSC 及两个消费者插件版本未改。

npm 最初保留了旧 consumer 的嵌套锁定，即使 override 已写入。处理方式是只清除
dynamic-import consumer 的旧锁定记录，让 npm 重新解析并重新生成；随后使用正常
`npm ci` 验证。没有手写虚假的 registry 版本或 integrity，没有安装后覆盖
`node_modules`，没有 audit allowlist、等级降低或忽略项。

### 有限兼容范围及移植时修正

保留 file-only、默认隐藏文件行为、正负 patterns、globstar、扩展名 brace 列表、
去重、符号链接、绝对路径和词法父路径前缀。关闭 tinyglobby 的目录自动展开；
特别保留 `../src/../shared/`，因为生成的 runtime switch 使用路径字符串匹配。

独立审查发现参考实现对转义竖线目录的前缀还原有遗漏。目标补丁修复了 `\|`，并将
支持的转义明确收窄为 `! ( ) * ? [ ] { } |`。对普通字符、点、空格、`+`、`@` 等
额外转义，真实 fast-glob 和 tinyglobby 会产生不同匹配，现统一受控拒绝。
**34 组真实 fast-glob 3.3.3 差异对照通过**，其中包括全部 10 种允许转义的目录前缀。

仅接受 `sync(string | string[], { cwd })`；上限为 256 patterns、每项 10,000 字符、
嵌套深度 64。数值 brace ranges、未转义 regex/extglob、未闭合字符类、通配符之后
的 `.` / `..` 路径段、未支持的转义和未知 options 都抛出明确错误。它不实现完整
fast-glob API，也不作为任意不可信源码树的安全沙箱。详见
[适配层维护说明](../scripts/dynamic-import-glob/README.md)。

## 回归测试与验证证据

全部在 Linux x86_64、Node **22.23.2**、npm **11.21.1** 执行。
正式全套检查移除了环境的 `NODE_PATH`，避免宿主工具依赖参与解析；使用独立临时目录。
下面记录均来自本项目本次实测，不继承参考项目的 CI 成功结论。

| 检查 | 最终结果 | 证据 |
| --- | --- | --- |
| 干净 `npm ci` | exit 0；正常生命周期脚本 | [日志](dependency-security-2026-10-26/npm-ci.txt) |
| 完整 `npm audit` / `--json` | exit 0；0 vulnerabilities | [最终 JSON](dependency-security-2026-10-26/audit-after.json)、[基线 JSON](dependency-security-2026-10-26/audit-before.json) |
| `npm run lint` | 通过，适配层实际被覆盖 | [完整 check 日志](dependency-security-2026-10-26/npm-check.txt) |
| `npm run typecheck` | 通过 | 同上 |
| `npm test` | **243/243，18 文件，无失败、无跳过** | 同上 |
| `npm run build` | 正式 wrapper 与五阶段 Vinext 构建通过 | 同上 |
| `npm ls --all --json` | exit 0；无旧链、无 invalid/extraneous | [解析摘要](dependency-security-2026-10-26/dependency-resolution.txt) |
| 干净 `npm ci --omit=dev` | exit 0 | [生产检查记录](dependency-security-2026-10-26/production-check.json) |
| 仅生产依赖 audit、build、start | 通过；生产审计 0 | 同上及 [构建日志](dependency-security-2026-10-26/production-build.txt) |
| 最终代码/锁文件身份 | 文件 SHA-256、源码指纹已记录 | [验证清单](dependency-security-2026-10-26/validation-manifest.json) |

新增 27 项由三组组成：

- **8 项 glob/安装/指纹回归**：匹配、排除、扩展名、隐藏文件、链接、缺失文件、父路径、
  转义路径、异常 API、输入上限，以及修改适配器使源码指纹失效。
- **6 项真实插件回归**：ESM/CJS 两入口 × strict/默认 loose 的四次独立 Vite 生产构建；
  执行 JS、TS、index、alias、父路径和静态模块；验证隐藏/缺失/深层模块的接受或拒绝。
  另有 **48 次异常输入检查**置于 10 秒上限的原生子进程，以及生产构建拒绝 brace range
  且不输出 runnable entry。观察真实 transform hooks 和生成 runtime，未 mock matcher。
- **13 项安全版本回归**：Zod 对 2,048 个无效集合元素提前给出单个 `too_big`，合法数量
  边界、nested strict、trim、流事件 exactly-one-result；实际 Ajv 8 的相对 `$ref`；
  三个模型 JSON Schema 的完整序列化 SHA-256 与升级前完全一致，未修改 schema 来迁就依赖。

生产启动冒烟：`GET /` 200、`GET /og.png` 200 且与源文件字节哈希一致；CSP 存在；
两个 API 的无效输入均 400；foreign Host 403；TRACE 405。公开 `SITE_ORIGIN` 未配置
可信代理时拒绝启动（预期 exit 1）；在独立生产副本修改适配器后，旧构建同样被拒绝
（预期 exit 1），恢复后锁文件与源代码保持一致。

## 残余风险与合并注意事项

1. **参考适配器不是完整 API 替换。** 当前消费者及目标场景已验证；未来新增 pattern、
   options 或更新插件必须重新检查契约。当前严格拒绝的语法可改为显式模块映射/静态导入；
   不应直接放开 guards。待上游去掉旧链，可一并删除本地包、alias 和 override 后再验证。
2. **既有 CommonJS 插件限制仍存在。** 同一 importer 的两个动态 require 若匹配重叠模块，
   commonjs 0.10.4 会生成重复 import 绑定。用旧 fast-glob 与新适配器测试得到逐字符相同
   的转换和解析错误，见 [对照证据](dependency-security-2026-10-26/commonjs-overlap.json)。
   本次正向场景按参考方案使用独立 importer；未修改上游插件以扩大任务范围。当前应用
   不使用这些可变 require，因此未引入当前业务回退。
3. **审计结果有时间性。** “0”对应本次 registry 查询；不能证明未来无新公告。原 braces
   公告撤回和本次正式版本修复已分开记录。
4. **验证范围明确。** 已执行本机 Node/Linux 构建与真实 HTTP 冒烟；未声称 Windows/macOS
   或真实模型密钥调用通过。PR #2 原有超时、CSP nonce 等未纳入本依赖修复的事项保持原审阅范围。
5. **GitHub 状态与本地实测分开。** 本文记录命令证据；不能将它冒充新的 GitHub Actions
   成功状态。是否有分支保护、所需评审或其他合并限制，以提交后的 GitHub 状态为准。

### 复核命令

```bash
node --version                    # 项目要求 22.23.2–22.x
npm ci
npm audit                         # 完整审计，无严重度过滤
npm ls fast-glob micromatch braces tinyglobby zod fast-uri --all
npm run check                     # lint + typecheck + 243 tests + production build
```

另在干净 checkout 执行 README 的 `npm ci --omit=dev`、`npm run build`、`npm start`。
完整检查与正式构建不要与修改源码的任务并行，以免触发项目已有的生产指纹保护。
