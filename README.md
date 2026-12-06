# Auto Compact for Antigravity (`agy-powertools-mods-auto-compact`)

[English](./README_EN.md) | [安全与隐私说明](./SECURITY.md) | [更新日志](./CHANGELOG.md)

面向 Antigravity 2.0（可与 [Agy Powertools](https://github.com/WhiteBr1ck/agy-powertools) 并排共存）的轻量社区伴生插件：当当前会话的上下文占用达到自定义 **百分比 `%` 或 Token 阈值** 时，自动拦截即将发出的消息，触发原生 `/compact`，在确认上下文确实下降后恢复并续发原消息，或先弹出非侵入式确认横幅由你决定。

---

## 核心功能

### 1. 方案 A（`auto`）—— 全自动两段式 `/compact` + 校验下降 + 自动续发

当你在主输入框按 `Enter`、`Cmd/Ctrl+Enter` 或点击发送按钮提交普通消息（自动跳过空内容、`/` 斜杠指令、自动补全菜单展开态与输入法组词态），且上下文达到 `percentThreshold` **或** `tokenThreshold` 时：

1. **草稿与附件快照**：完整保存 Lexical `EditorState`、纯文本及媒体附件列表（`getMediaAttachments()`）。若存在附件，先调用 `setMediaAttachments([])` 并回读确认已清空后才执行 `/compact`；若无法安全分离附件则立即中止并保留原草稿，防止误发图片/文件。
2. **插入原生 `/compact` 指令节点**：直接构造 Antigravity 原生 Lexical `beautifulMention` 节点（`trigger: '/'`、`value: 'compact'`、`SLASH_COMMAND_TYPE_SYSTEM` 元数据），若失败则回退到原生斜杠候选列表点击并二次校验芯片存在；支持附加可选的自定义 `focusPrompt`（压缩保留重点）。**绝不将纯文本 `"/compact"` 当普通消息发出**——未能构造并验证原生节点时自动还原草稿并中止。
3. **状态跟踪与真实下降校验**：等待 `/compact` 启动（`submitStartTimeoutMs`）→ 跟踪原会话 `cascadeId` 直至连续空闲稳定（`idleSettleMs`，上限 `compactionTimeoutMs`）→ 等待压缩后指标脱离 `compactedPending` 估算态（`postIdleMetricWaitMs`）。仅当指标真实回落到阈值以下且存在有效压缩信号时判定为 `dropped`；若触发指标缺失、仍为估算态、收益过低（`low-gain`）或仍高于阈值（`still-high`），绝不盲目续发，而是把原消息放回输入框，并对 `low-gain` / `still-high` 自动开启本会话熔断以防死循环。
4. **安全恢复与发送回执**：
   - 若 `autoResend: false`：压缩校验通过后仅将原草稿与附件恢复回输入框，不自动发送，且不触发熔断。
   - 若 `autoResend: true`：还原 Lexical 状态并执行附件双向一致性校验 → 100ms 复核窗口（检查是否已点击取消、切换会话、输入新内容/新附件或会话正忙）→ 仅发送一次 → 等待发送回执确认（`sendReceiptTimeoutMs`，检测会话进入忙碌态或输入框清空）后才清理备份。
5. **随时取消与多会话隔离**：压缩期间可随时点击横幅上的 `取消自动续发` 恢复原草稿；任务、暂停态、熔断态、冷却期与恢复按钮均严格按 `cascadeId` 隔离——压缩会话 A 时切换到会话 B 不会阻塞 B 的发送，也绝不会把 A 的草稿串发到 B，切离过原会话后亦不会在后台偷偷续发。
6. **防反复压缩机制**：内置单会话冷却期（`cooldownMs`）、熔断器（`circuitOpen`）、迟滞自动解锁（上下文回落至阈值下方 `hysteresisPercent` 后自动解除熔断/暂停）及连续压缩次数提醒（同会话压缩 ≥ 2 次提示适时新开会话）。

### 2. 方案 B（`confirm`）—— 非侵入式发送前确认横幅

触发阈值时不改动输入框内的草稿与附件，在输入框上方挂载确认横幅（`[data-testid="ptmod-auto-compact-confirm"]`），提供四个操作及 `Esc` 快捷键：

- **`压缩后发送`**：按当前最新草稿与附件执行方案 A 两段式 `/compact` 并在校验下降后续发。
- **`本次直接发送`**：为本会话标记一次放行（`bypassOnce`），跳过压缩直接发送本次消息。
- **`本会话暂停`**：暂停本会话的自动拦截，直到在状态徽章点击 `恢复` 或上下文回落至迟滞线以下。
- **`取消` / `Esc`**：关闭横幅，草稿与附件原封不动保留在输入框中。

### 3. 页内设置面板（`⚙ 设置`）与状态徽章

当会话达到阈值、处于暂停/熔断态或已打开设置时，输入框上方会显示轻量状态徽章（`ptmod-auto-compact-badge`），支持一键 `暂停`/`恢复`、`解除熔断` 与打开 `⚙ 设置` 面板（`ptmod-auto-compact-settings`）：

- 切换触发模式：`方案 A · 自动压缩并续发`（`auto`）/ `方案 B · 发送前确认`（`confirm`）/ `关闭`（`off`）
- 实时调整双阈值：`percentThreshold`（`%`，10–95）**或** `tokenThreshold`（`k`，10k–2000k）
- 开关 `压缩后自动续发 (方案 A)`（`autoResend`）与可选的 `本地崩溃草稿备份 (10min TTL)`（`persistDraftBackup`，默认关闭以保护隐私）
- 编辑 `压缩保留重点`（`focusPrompt`，最长 300 字符，自动清洗控制字符）
- 查看当前上下文读数、数据源与上次压缩统计（`before → after`）
- 点击 `立即 /compact` 手动执行一次原生压缩（不自动发送输入框内已有草稿）
- 点击 `保存设置` 后通过 CDP `Runtime.addBinding`（`__ptModAutoCompactBridge`）原子写入 `config.json` 并热更新到所有已附加页面，不中断运行中的任务、不重复堆积脚本注册。

---

## 前置条件与透明运行时披露

> 本节严格按照 Agy Powertools `COMPANION_PLUGINS.md` 第 4.4 条要求，完整披露本插件的依赖、运行时行为与本地读写范围。

### 运行前置条件

1. **Node.js ≥ 22.0.0**（使用内置 `fetch` 与全局 `WebSocket`，零第三方 npm 运行时依赖）。
2. **Antigravity 启用了本地远程调试端口（`--remote-debugging-port`）**：例如通过 `agy-powertools` 启动器启动，或手动附带 `--remote-debugging-port` 参数启动，以确保本地 `DevToolsActivePort` 文件存在。
3. **上下文读数与会话状态来源**：
   - 优先只读读取 `agy-powertools` 渲染的上下文环（`[data-testid="agy-context-ring-trigger"]` React Fiber / 文本回退）与 `globalThis.__agyNativeAdapter`（获取会话 `cascadeId` 与后台运行态），从而同时获取精确的百分比 `%` 与 Token 数量。
   - 若未安装或未启用 `agy-powertools` 上下文环，自动回退到 Antigravity 原生 `[data-testid="context-usage-indicator"]` 的 `aria-label` 百分比读数及原生 DOM 检测。

### 运行时机制披露

- **注册的 Sidecar**：通过 `sidecars/auto-compact/sidecar.json` 注册本地 Node.js 后台进程（`main.mjs`，`restart_policy: "always"`，`NODE_USE_ENV_PROXY: "0"`，`has_web_ui: false`，`allows_user_interactions: false`）。
- **页面脚本注入与 DOM 操作**：Sidecar 通过本机回环 CDP（`127.0.0.1`）校验浏览器版本与页面目标，仅向顶层本地 Antigravity Hub 页面调用 `Page.addScriptToEvaluateOnNewDocument` 与 `Runtime.evaluate` 注入内置渲染脚本，并注册 `Runtime.addBinding`（`__ptModAutoCompactBridge`）用于保存页内设置。渲染脚本会在满足条件时以编程方式向输入框写入原生 Lexical `/compact` 节点、提交压缩，并在完成后恢复/续发你的草稿与附件。

### 本地文件与存储读写清单（全平台）

| 用途 | 读写权限 | 路径 / 键名 |
|---|---|---|
| CDP 调试端口文件（macOS） | 只读 | `~/Library/Application Support/Antigravity/DevToolsActivePort` |
| CDP 调试端口文件（Windows） | 只读 | `%APPDATA%\Antigravity\DevToolsActivePort`（回退：`~\AppData\Roaming\Antigravity\DevToolsActivePort`） |
| CDP 调试端口文件（Linux） | 只读 | `$XDG_CONFIG_HOME/Antigravity/DevToolsActivePort`（回退：`~/.config/Antigravity/DevToolsActivePort`） |
| 插件安装目录（与 `agy-powertools` 并排） | 安装/卸载写入 | `~/.gemini/config/plugins/agy-powertools-mods-auto-compact/` |
| 插件配置（原子写入） | 读写 | `~/.gemini/antigravity/plugin_data/agy-powertools-mods-auto-compact/config.json` |
| 单实例心跳锁 | 读写 | `~/.gemini/antigravity/plugin_data/agy-powertools-mods-auto-compact/runtime.lock.json` |
| Sidecar 运行日志（256 KiB 轮转，不记录消息内容） | 追加写 | `~/.gemini/antigravity/plugin_data/agy-powertools-mods-auto-compact/auto-compact.log`（及 `.1`） |
| 可选崩溃草稿备份（**默认关闭**，10 分钟 TTL） | 仅开启时读写 | 浏览器 `localStorage` 前缀 `ptmod:auto-compact:draft:<cascadeId>` |

**环境变量覆盖（可选）**：
- `ANTIGRAVITY_CDP_PORT_FILE`（兼容 `AGY_BROWSER_ACTIVE_PORT_FILE`）：显式指定 `DevToolsActivePort` 文件路径。
- `ANTIGRAVITY_USER_DATA_DIR`：覆盖存放 `DevToolsActivePort` 的 Antigravity 用户数据目录。
- `ANTIGRAVITY_APP_DATA_DIR`：覆盖插件数据根目录前缀（默认 `~/.gemini/antigravity`）。

### 安全红线承诺

- **零外网请求**：仅访问 `127.0.0.1` 本地回环 CDP 端口，强制 `NODE_USE_ENV_PROXY=0` 且 `redirect: 'error'`，不联系任何外部域名。
- **零侵入修改**：绝不修改 `app.asar`、Antigravity 客户端二进制/安装目录，也绝不修改或覆写 `agy-powertools/` 内的任何文件与配置。
- **零凭据读取**：绝不读取、截获或落盘 OAuth Token、Refresh Token、API Key 或操作系统钥匙串 / Credential Manager / Secret Service。
- **零不安全 DOM/执行接口**：插件源码与渲染脚本零 `innerHTML` / `outerHTML` / `insertAdjacentHTML` / `eval(`，所有 UI 均通过 `document.createElement` + `textContent` 构建并隔离在 `data-agy-ext-root="agy-powertools-mods-auto-compact"` 下，复用原生与 Powertools 主题 CSS 变量。

---

## 安装、诊断与完整卸载

### 安装

```bash
git clone https://github.com/liangsiweiethan-wq/agy-powertools-mods-auto-compact.git
cd agy-powertools-mods-auto-compact
node scripts/install.mjs
```

安装脚本会校验 Node.js ≥ 22、`fetch` 与 `WebSocket`，将运行时文件复制到 `~/.gemini/config/plugins/agy-powertools-mods-auto-compact/`（跳过 `.git/`、`test/`、`.github/`、`scripts/` 与符号链接），并校验 `plugin.json` 合规性。安装完成后**重启 Antigravity** 即可生效。

> CI 或临时目录测试可使用 `node scripts/install.mjs --target-dir <目录>`，也可运行 `npm run install-plugin`。

### 只读诊断（`--probe`）

```bash
npm run probe
# 等价于：node sidecars/auto-compact/main.mjs --probe
```

- **严格只读**：不会创建或改写 `config.json`、`runtime.lock.json` 或日志文件。
- **默认脱敏**：输出会自动隐藏会话 ID（`/c/[redacted]`）、`cascadeId` 及 `DevToolsActivePort` 绝对路径，可直接贴到 Issue 排查问题。
- 如需本地查看完整目标 URL 与端口路径，可附加 `--verbose`：
  ```bash
  node sidecars/auto-compact/main.mjs --probe --verbose
  ```

### 开发与自检命令

```bash
npm run check          # 全部模块语法检查 (node --check)
npm test               # 运行 node:test 单元测试与渲染脚本 vm 仿真测试
npm run privacy-check  # 隐私路径/敏感词/危险 DOM Sink/manifest 扫描
```

### 完整卸载

```bash
# 仅卸载插件（保留 plugin_data 中的 config.json 以便重装复用）
node scripts/uninstall.mjs

# 彻底卸载并清除全部本地配置、锁文件与日志
node scripts/uninstall.mjs --purge-data
```

卸载脚本会先尽力通过 `--dispose-all` 通知在线 Antigravity 页面卸载事件监听与 UI，随后删除 `~/.gemini/config/plugins/agy-powertools-mods-auto-compact/`（附加 `--purge-data` 时同步删除 `~/.gemini/antigravity/plugin_data/agy-powertools-mods-auto-compact/`）。支持 `--target-dir <目录>` 与 `--data-dir <目录>` 参数。

> **窗口重载兜底提示**：如果卸载时 Antigravity 处于忙碌状态或未开启本地 CDP，请重新加载窗口或重启 Antigravity，以清除内存中残留的脚本实例；若此前开启过 `persistDraftBackup`，浏览器 `localStorage` 中以 `ptmod:auto-compact:draft:` 开头的临时条目会在 10 分钟后自动过期，也可在开发者工具中手动清除。

---

## 完整配置参考（`config.json`）

配置文件位于 `~/.gemini/antigravity/plugin_data/agy-powertools-mods-auto-compact/config.json`。可直接通过页内 `⚙ 设置` 修改，或手动编辑后等待 Sidecar 自动热重载（无需重启；若 JSON 语法错误将采用 **fail-closed** 策略：运行中保持上一份有效配置，冷启动解析失败则自动降级为 `mode: "off"`）。

| 配置键 | 类型 | 默认值 | 允许范围 | 说明 |
|---|---|---|---|---|
| `mode` | `string` | `"auto"` | `"auto"` \| `"confirm"` \| `"off"` | 触发模式：`auto`（方案 A 全自动）、`confirm`（方案 B 确认横幅）、`off`（关闭；若省略 `mode` 且旧配置含 `enabled: false` 亦映射为 `"off"`） |
| `percentThreshold` | `number` | `60` | `10` – `95` | 上下文使用率百分比触发阈值（与 `tokenThreshold` 为 **OR** 关系） |
| `tokenThreshold` | `number` | `300000` | `10000` – `2000000` | 上下文已用 Token 触发阈值（适配 1M 等大窗口，如 300k 即触发） |
| `autoResend` | `boolean` | `true` | `true` \| `false` | 方案 A 压缩校验通过后是否自动续发原消息；设为 `false` 则仅恢复草稿到输入框 |
| `focusPrompt` | `string` | `""` | 最长 300 字符 | 可选的 `/compact` 保留重点提示（自动过滤控制字符并折叠空白） |
| `persistDraftBackup` | `boolean` | `false` | `true` \| `false` | 是否启用浏览器 `localStorage` 崩溃草稿备份（10 分钟 TTL，隐私优先默认关闭；关闭后自动清理旧条目） |
| `minGainPercent` | `number` | `5` | `1` – `50` | 判定压缩产生有效收益的最小百分比降幅 |
| `minGainTokens` | `number` | `15000` | `1000` – `200000` | 判定压缩产生有效收益的最小 Token 降幅 |
| `hysteresisPercent` | `number` | `8` | `1` – `25` | 迟滞解锁区间：上下文降至阈值下方该比例后自动解除单会话熔断与暂停 |
| `cooldownMs` | `number` | `120000` | `5000` – `3600000` | 同一会话两次自动压缩尝试之间的最小冷却时间（毫秒，默认 2 分钟） |
| `submitStartTimeoutMs` | `number` | `8000` | `1500` – `30000` | 等待 `/compact` 启动确认（进入忙碌或输入框清空）的超时时间（毫秒） |
| `compactionTimeoutMs` | `number` | `180000` | `15000` – `600000` | 等待 `/compact` 执行完成的最大超时时间（毫秒，默认 3 分钟） |
| `idleSettleMs` | `number` | `1200` | `300` – `10000` | 会话恢复空闲后连续稳定确认时长（毫秒），防瞬态抖动误判 |
| `postIdleMetricWaitMs` | `number` | `4000` | `500` – `15000` | 空闲稳定后等待上下文指标脱离 `compactedPending` 并刷新读数的时长（毫秒） |
| `sendReceiptTimeoutMs` | `number` | `2500` | `500` – `10000` | 自动续发后等待宿主发送回执（进入忙碌或输入框清空）的超时时间（毫秒） |

---

## Agy Powertools 精选目录元数据（`plugins/registry.json`）

如需提交至 Agy Powertools 的 `plugins/registry.json` 精选伴生插件目录，可直接使用以下元数据片段：

```json
{
  "id": "agy-powertools-mods-auto-compact",
  "name": "agy-powertools-mods-auto-compact",
  "author": "liangsiweiethan-wq",
  "repoUrl": "https://github.com/liangsiweiethan-wq/agy-powertools-mods-auto-compact",
  "releasesUrl": "https://github.com/liangsiweiethan-wq/agy-powertools-mods-auto-compact/releases",
  "category": "extension",
  "summary": {
    "zh-CN": "在上下文达到自定义 % 或 Token 阈值时，自动执行原生 /compact 并在校验下降后续发原消息（支持方案 A 全自动与方案 B 发送前确认）。",
    "en": "Triggers native Antigravity /compact at configurable % or token thresholds with verified drop and auto-resend (Mode A) or confirm-before-send banner (Mode B)."
  },
  "riskNote": {
    "zh-CN": "独立社区维护。注册本地 Node.js sidecar，仅通过 127.0.0.1 本地 CDP 连接 Antigravity Hub 顶层页面并注入脚本以读取上下文、触发 /compact 与恢复草稿；零外网请求、不改 app.asar、不读取凭据或钥匙串；崩溃草稿 localStorage 备份默认关闭。",
    "en": "Independently maintained companion mod. Registers a local Node.js sidecar connecting strictly to 127.0.0.1 local CDP on top-level Antigravity Hub pages to read context usage, submit native /compact, and restore/resend drafts; zero outbound network requests, zero app.asar edits, zero credential/keychain access; localStorage draft backup is opt-in (off by default)."
  },
  "legacyCompatible": false,
  "recommendedNaming": "agy-powertools-mods-*"
}
```

---

## 许可证

[MIT License](./LICENSE)
