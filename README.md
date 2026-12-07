# AGY Auto Compact (`agy-auto-compact`)

[English](./README.en.md) | [架构设计](./docs/ARCHITECTURE.md) | [安全与隐私说明](./SECURITY.md) | [更新日志](./CHANGELOG.md)

面向 Antigravity 2.0（`>= 2.38.0`，可独立运行亦可与 `agy-powertools`、`agy-transcript-search` 协同工作）的零依赖、全栈式自动上下文压缩与防丢恢复伴生插件：

- **SSOT 单一真相源遥测**：直接通过 Antigravity Language Server Connect-RPC（`GetAllCascadeTrajectories` / 增量 `GetCascadeTrajectoryGeneratorMetadata` / `GetCascadeTrajectorySteps`）与只读 `node:sqlite` + 内置 Protobuf 解码（`conversations/<id>.db`）实时读取真实 Token 用量、上下文上限与运行状态，不再依赖高开销 React Fiber 猜测。
- **Idle-Safepoint 空闲安全点自动压缩（默认 `idle-auto`）**：在活跃对话从 `RUNNING` 正常切换回 `IDLE` 且跨过阈值时，展示 15 秒可打断/可延续的可见倒计时（输入即自动 `snooze`），在无损空闲窗口自动完成 `/compact`；当同会话连续压缩达到 `2` 次时自动降级为 Handoff 交接建议，防止上下文持续稀释。
- **Pre-Send 拦截 + 事务级 WAL 防丢队列**：支持 `pre-send-auto` 与 `confirm` 模式；跨页签切换期间通过 `outbox-wal` 原子持久化草稿、`@file`/`@folder` `ContextScopeItem` 与附件，优先使用服务端 `SendUserCascadeMessage`（`MESSAGE_DELIVERY_STRATEGY_WHEN_IDLE` + 3 态步进落盘校验 + `shredAndUnlink` 覆写销毁），异常时自动回退至 CDP 剪切板事件粘贴与安全校验。
- **官方 Aux Pane 仪表盘 + 事件驱动轻量胶囊**：通过 `sidecar.json` 注册官方 `SIDECAR_UI_ENTRYPOINT_AUX_PANE` 面板，提供多会话监控、Outbox 恢复队列、统一自动保存设置、Handoff 简报生成与实时 `doctor` 体检；页面内仅通过 `MutationObserver` 挂载轻量 `24.3% · 124k/512k` 胶囊，零 500ms 空闲轮询。
- **内置 `PreInvocation` 压缩后回水与重锚**：融合原 `agy-context-guard` 能力，在每次原生 `CHECKPOINT` 后仅注入一次 `<= 12,000` UTF-8 字节的纯 `systemMessage`（严禁 `metadata` 字段，免疫 Go `2.38.0` `proto_utils.go:34` panic），附带用户指令时间线、修改路径、仓库规则路径与 `agy-transcript-search_fts` 检索提示。

---

## 核心功能详解

### 1. 四种触发模式（`mode`）

| 模式 | 说明 | 适用场景 |
|---|---|---|
| **`idle-auto`**（默认） | 当活跃对话正常结束一轮回复（`RUNNING -> IDLE`）且达到 `percentThreshold` 或 `tokenThreshold` 时，启动 `15s`（`idleGraceMs`）可见倒计时并在空闲安全点自动触发 `/compact`；打字自动延后，支持一键取消/暂停 | 推荐日常主力模式：不打断正在发送的消息，也不等用户撞墙才压缩 |
| **`pre-send-auto`** | 在主输入框发送普通消息且达到阈值时拦截提交：先将完整草稿与 `@` 富节点/附件写入 `outbox` WAL，执行原生 `/compact` 并确认降幅后，自动在当前页或后台原会话无损续发 | 希望精确在发新指令前完成压缩并立刻续发 |
| **`confirm`** | 触发阈值时保持草稿与附件原封不动，在输入框上方弹出确认横幅（含可临时编辑的聚焦重点、`压缩后发送`、`本次直接发送`、`本会话暂停`、`取消` / `Esc`） | 需要逐次人工确认压缩时机 |
| **`off`** | 仅保留轻量设置与状态入口，不自动拦截或触发压缩（不运行空闲定时轮询） | 临时全关闭 |

### 2. 五大安全不变量（Idle-Safepoint FSM）

1. **`BOOT_EXEMPT` 启动豁免**：Sidecar 启动时已经处于 `IDLE` 的历史会话自动标记豁免，直到经历一次真实对话轮次才纳入自动检测。
2. **仅在状态跃迁触发**：仅监听 `RUNNING/BUSY -> IDLE` 且正常结束的跃迁，自动跳过 `CANCELING`、子轨迹（subtrajectories）、Plan-Execute/Swarm 等待态以及超过 `idleRecentWindowMs`（默认 `1800000` ms / 30 分钟）未活跃的陈旧会话。
3. **全局并发上限 `1` 与可见倒计时**：同一时间最多只运行 1 个后台压缩任务；`idleGraceMs`（`15000` ms）期间用户输入触发 `snoozeByTyping` 自动延后，亦可一键 `Cancel` 或 `Pause`。
4. **连续压缩上限降级（`maxAutoCompactions: 2`）**：同会话压缩次数达到 `2` 次后，`idle-auto` 自动降级为一键 `Copy Handoff` 交接提示，避免反复静默压缩导致上下文遗忘。
5. **单调 `dispatchEpoch` 隔离 + 双轴评估**：每次状态跃迁递增 `dispatchEpoch`；`evaluateCompactionResult` 校验真实降幅（`minGainPercent: 8` / `minGainTokens: 20000`）与 `CHECKPOINT` 推进，并按 `hysteresisDropPct: 8` 迟滞自动解锁。

### 3. 自适应双通道传输与事务级 WAL 防丢

- **`transportMode: "auto"`（默认）**：
  - 优先使用 `lsClient.sendUserCascadeMessage` 直接向原 `cascadeId` 发送原生 `/compact`（`[/compact](slashCommand;compact)` + 复制自 `lastUserInputStepIndex` 的 `userConfig`），并通过 `MESSAGE_DELIVERY_STRATEGY_WHEN_IDLE` 在后台原会话无损排队续发，**即使用户在压缩途中切换标签页也不会串发到其他会话**。
  - 若 LS RPC 拒绝、超时或检测到前端尚未同步的本地覆盖设置，在 `"auto"` 模式下自动回退到 CDP `ClipboardEvent('paste')` 原生斜杠粘贴（严格校验 `[data-lexical-decorator="true"]` 芯片存在性，泄漏即回滚，绝不发送纯文本 `"/compact"`）。
- **WAL 保护与 3 态确认（`sent` / `failed` / `unknown` / `expired`）**：
  - 所有待续发草稿（支持 `\n\n` 多段、自动链接、数字/字母/罗马数字列表、剥离 `ghost-text`、`@file`/`@folder` `ContextScopeItem` 与媒体附件）在收到 Sidecar WAL 落盘确认（`ack-before-clear`）后才清空输入框；未持久化时（`persistOutboxWal: false`）仅驻留 Sidecar 内存，开启时以 `0o600` 原子写入 `PLUGIN_DATA/outbox/`。
  - **超大草稿直通例外（`> 16 KiB`）**：经精简冗余 `lexicalJSON` 后仍超过 `16,384` 字节的超大预发送草稿，或附件读取报错时，为绝不截断/丢弃正文，发送前同步校验会自动跳过拦截，交由 Antigravity 原生发送通道直接送出。
  - 崩溃重启时未决 `sending` 条目降级为 `unknown`，损坏的 WAL 保留为 `.corrupt.<ts>`；超过 `outboxTtlMs`（`600000` ms，10 分钟）仍未发出的条目仅标记 `status: "expired"` 并**继续保留在磁盘与 Aux Pane 队列中**，绝不静默覆写销毁——仅在确认 `clientMessageId` 已落盘（`sent`）或用户显式 `discard` 后才调用 `shredAndUnlink()` 零字节覆写清理。
  - 绝不在 RPC 网络超时或连接断开等模糊错误后重试 CDP（防止双发压缩）：仅在确定未执行前失败才回退，并通过 `tick()` 周期性核对轨迹状态完成兜底核销。

### 4. `PreInvocation` 压缩后回水与重锚（内置 `agy-context-guard` 能力）

- 通过根目录 `hooks.json` 注册 `node ./src/hook/pre-invocation.mjs`（5 秒超时，任何异常均 fail-open 返回 `{}` 且退出码 `0`）。
- 仅写 `PLUGIN_DATA/rehydrate-state/<cid>.json`，严格只读读取 `PLUGIN_DATA/config.json` 与历史 `../agy-context-guard/state/<cid>.json`（实现从旧版 `agy-context-guard` 零重复迁移）。
- 在转录日志 `SYSTEM_MESSAGE` 中同时识别 `[AGY-CONTEXT-GUARD REHYDRATE` 与 `[AGY-AUTO-COMPACT REHYDRATE` 双标记去重，杜绝重复注入。
- 严格遵循 `<= 12,000` UTF-8 字节上限，保留跨 Fork 祖先链（最多 4 跳）、最近修改的工作区文件路径、命中仓库的 `AGENTS.md`/`GEMINI.md` 路径与 `agy-transcript-search_fts` 检索建议。
- 仓库内提供简洁中性的开源默认状态锚点；个人定制提示可通过本地 `~/.gemini/antigravity/plugin_data/agy-auto-compact/config.json` 中的 `reanchorNote` 或 `reanchorFile` 覆盖（绝不进入 Git 仓库）。

---

## 环境要求与安装

### 前置要求

- **Node.js `>= 22.17.0`**（零第三方 npm 依赖，使用内置 `node:sqlite`、`fetch`、`WebSocket` 与 `node:http`）。
- Antigravity Desktop（`>= 2.38.0`；如需 CDP 回退与页内胶囊注入，请以 `--remote-debugging-port` 启动，例如通过官方或 `agy-powertools` 启动器）。

### 方式一：从源码仓库安装（推荐开发者）

```bash
git clone https://github.com/liangsiweiethan-wq/agy-auto-compact.git
cd agy-auto-compact
node scripts/install.mjs   # 或 npm run install-plugin
```

安装脚本会自动校验 Node `>= 22.17.0` 与 `node:sqlite`、校验 `plugin.json` / `hooks.json` / `sidecar.json`，通过临时暂存目录原子替换 `~/.gemini/config/plugins/agy-auto-compact/`（自动清理任何遗留目录，跳过 `.git/`、`test/`、`scripts/` 与符号链接）。

### 方式二：从 GitHub Release 压缩包安装

Release 压缩包已预打包为纯净运行时目录（不含 `scripts/` 与 `test/`）：

```bash
sha256sum -c SHA256SUMS.txt
mkdir -p ~/.gemini/config/plugins
tar -xzf agy-auto-compact-v2.0.0.tar.gz -C ~/.gemini/config/plugins/
agy plugin enable agy-auto-compact
```

安装或解压完成后重启 Antigravity 即可生效。

**从旧版 `agy-powertools-mods-auto-compact` / `agy-context-guard` 升级**：
- Sidecar 首次启动会自动调用 `migrateLegacyConfigIfNeeded()`，若 `plugin_data/agy-auto-compact/config.json` 尚不存在，则从 `../agy-powertools-mods-auto-compact/config.json` 迁移用户设置（并将过时的 `postIdleMetricWaitMs <= 3000` 自动升级为 `6000`、将旧版 `mode: "auto"` 映射为 `"pre-send-auto"`、写入 `schemaVersion: 2`）。
- `PreInvocation` Hook 会自动只读继承 `../agy-context-guard/state/<cid>.json` 的断点与压缩次数，可安全停用并移除旧版插件：
  ```bash
  agy plugin disable agy-context-guard && chmod 600 ~/.gemini/config/config.json
  ```

---

## 运维、体检与卸载命令

```bash
npm run check           # 递归语法检查 + <=400 LOC 门禁 + 危险 Sink 扫描 + 文档/配置一致性 + bundle 哈希校验
npm test                # 运行单元测试、Host 2.38.0 契约测试与故障注入矩阵 (< 2.5s)
npm run privacy-check   # 扫描隐私路径、真实 UUID、密钥、危险 Sink、个人提示泄漏与 manifest 合规
npm run doctor          # 只读实时体检（输出 toolOk/ready/ok；加 --strict 在未安装或未就绪时返回非 0；--json 输出 JSON）
npm run probe           # 只读 CDP 目标探测（脱敏 JSON 输出；--verbose 查看本地完整详情）
```

卸载命令：

```bash
# 仅卸载插件目录（保留 plugin_data 配置与状态）
node scripts/uninstall.mjs

# 彻底卸载并安全清理插件自有数据（config、outbox WAL、rehydrate-state、锁与日志；保留无关用户文件）
node scripts/uninstall.mjs --purge-data
```

---

## 完整配置参考（`config.json`）

位于 `~/.gemini/antigravity/plugin_data/agy-auto-compact/config.json`，支持在 Aux Pane 面板、页内胶囊弹窗或磁盘热修改（冷启动 JSON 损坏采用 **fail-closed** 策略自动降级为 `mode: "off"`）：

| 配置键 | 类型 | 默认值 | 允许范围 | 说明 |
|---|---|---|---|---|
| `schemaVersion` | `number` | `2` | `2` | 配置结构版本 |
| `mode` | `string` | `"idle-auto"` | `"idle-auto"` \| `"pre-send-auto"` \| `"confirm"` \| `"off"` | 触发模式 |
| `transportMode` | `string` | `"auto"` | `"auto"` \| `"rpc"` \| `"cdp"` | 传输通道：`auto`（LS RPC 优先 + CDP 回退）、纯 `rpc` 或纯 `cdp` |
| `percentThreshold` | `number` | `60` | `10` – `95` | 上下文占用百分比触发阈值（与 `tokenThreshold` 为 **OR** 关系） |
| `tokenThreshold` | `number` | `240000` | `10000` – `2000000` | 上下文已用 Token 触发阈值（默认 `240k`，抢先于 ~250k 原生静默压缩） |
| `hysteresisDropPct` | `number` | `8` | `1` – `25` | 迟滞解锁区间（低于阈值该百分比后自动清除熔断与暂停） |
| `minGainPercent` | `number` | `8` | `1` – `50` | 判定有效压缩的最小百分比降幅 |
| `minGainTokens` | `number` | `20000` | `1000` – `200000` | 判定有效压缩的最小 Token 降幅 |
| `idleGraceMs` | `number` | `15000` | `1000` – `120000` | `idle-auto` 触发前的可见宽限倒计时（毫秒） |
| `idleRecentWindowMs` | `number` | `1800000` | `60000` – `86400000` | 仅对最近 30 分钟内活跃过的会话启用空闲自动压缩（毫秒） |
| `maxAutoCompactions` | `number` | `2` | `1` – `10` | 同一会话达到该连续压缩次数后自动降级为 Handoff 建议 |
| `autoResend` | `boolean` | `true` | `true` \| `false` | `pre-send-auto` 校验降幅后是否自动续发 |
| `cooldownMs` | `number` | `120000` | `5000` – `3600000` | 同会话两次自动压缩之间的最小冷却时间（毫秒） |
| `submitStartTimeoutMs` | `number` | `8000` | `1500` – `30000` | 等待 `/compact` 启动确认的超时时间（毫秒） |
| `compactionTimeoutMs` | `number` | `180000` | `15000` – `600000` | 等待 `/compact` 完成的最大超时时间（毫秒） |
| `idleSettleMs` | `number` | `1200` | `300` – `10000` | 恢复空闲后的稳定窗口（毫秒） |
| `postIdleMetricWaitMs` | `number` | `6000` | `500` – `30000` | 空闲稳定后等待上下文指标刷新的窗口（毫秒） |
| `sendReceiptTimeoutMs` | `number` | `4000` | `500` – `30000` | 等待续发落盘回执的超时时间（毫秒） |
| `outboxTtlMs` | `number` | `600000` | `30000` – `3600000` | 未决 WAL 条目进入 `expired` 状态前的存活窗口（毫秒；过期后仍保留供手动重试或丢弃） |
| `persistOutboxWal` | `boolean` | `true` | `true` \| `false` | 是否将待续发草稿持久化为 `0o600` WAL（关闭则仅驻留 Sidecar 内存） |
| `focusPreset` | `string` | `"none"` | `"none"` \| `"coding"` \| `"research"` \| `"writing"` \| `"handoff"` \| `"custom"` | 压缩聚焦模板 |
| `focusPrompt` | `string` | `""` | 最长 500 字符 | `focusPreset: "custom"` 时的自定义聚焦提示 |
| `rehydrateEnabled` | `boolean` | `true` | `true` \| `false` | 是否启用内置 `PreInvocation` 压缩后回水与 Hook 通知（与 `agy-context` 并存时可设为 `false` 避免重复注入） |
| `notifications.enabled` | `boolean` | `true` | `true` \| `false` | Hook 桌面通知总开关 |
| `notifications.onRehydrate` | `boolean` | `true` | `true` \| `false` | 压缩回水完成通知 |
| `notifications.onMultiCompaction` | `boolean` | `true` | `true` \| `false` | 达到连续压缩阈值的新建会话提醒 |
| `notifications.onWatermark` | `boolean` | `false` | `true` \| `false` | 150k/280k/400k 桌面水位通知（v2 默认关闭以减少打扰） |
| `reanchorNote` | `string` | `""` | 最长 2000 字符 | 本地自定义 `PreInvocation` 压缩后状态锚点文本 |
| `reanchorFile` | `string` | `""` | 最长 512 字符 | 本地自定义状态锚点文件路径（当 `reanchorNote` 为空时读取） |

---

## 许可证

[MIT License](./LICENSE)
