# Changelog

All notable changes to DSH-Orchestrator are documented here. Versions follow semantic versioning.

## 1.2.0-beta.1 (2026-12-28)

Offline technical acceptance passed against DSH `0.4.0-rc.1` (zero paid LLM calls; G1/G2, formal ranking, and public release remain closed).

- **DSH `0.4.0-rc.1` compatibility**: widened `engines.dsh` to `>=0.2.2-rc.2 <0.5.0-0` and peer dependencies to include `|| 0.4.0-rc.1`; enforced 4-argument `subagents.sendMessage(..., { signal })` with Worker lifecycle `AbortSignal` and `pending/accepted/failed` tracking; wired `workingDirectory.get(session)` / `host(session)` drift checks.
- **Trusted accounting & WAL hardening**: extracted `requestId`/`traceId` from `data.stream` `finish` chunks with conflict flags; prepended read-only `agent/request-finish` observation correlated with `agent/assistant-stream` `end.outcome` in both arrival orders; added replayable `{ type: 'enrich' }` WAL records with order-independent field-level conflict detection (including `admissionId`/`reservationId`).
- **Out-of-band admission receipt channel**: added `AdmissionReceiptLedger` (`admission-receipts.jsonl`), `AsyncLocalStorage`-scoped `getCurrentAdmissionReceipt()` (bound as a closure for Cordis `Proxy` compatibility across lazy async iterators), strict `auditPersisted`, side-effect-free `canLinkAdmissionToStep` pre-close check, strict usage bucket normalization, cross-admission `R1 != R2` retry-chain validation, and full-chain `complete` checking.
- **Worker residency & cold restart guards**: paired `subagent/start` and `subagent/end` by `parentSessionId + id + runId`, persisted `boundRunId` / `residencyActive` / `previousRunIds` through `normalizePersistedWorker`, blocked stale `runId` replays and unpaired/missing-`runId` external ends on tracked workers, and added conservative async `inspectDescendantsAsync`.
- **Verification**: `npm run check` OK, `npm test` 415/415, `npm run smoke` OK; dual-track offline settlement verified on `8183b29` × DSH `0.4.0-rc.1` (host retry `2/2`, in-stream `1/1`, coverage `2/2`, `64 → 61` released `3`, 30/30 fault controls per track, T04 C1/C3 `36/36` delivered, skip-check refused).

## 1.2.0-alpha.3 (2026-12-26)

- Persisted `cumulativeIncomplete = true` by calling `scheduleSave()` on live conflict early-return in `src/telemetry.js` (covering live, folded, and archived paths without resurrecting archived sessions into active `sessions`).
- Rejected contradictory inner vs outer `sessionId` / `parentSessionId` ownership claims in `src/benchmark-accounting.js` as `event_conflict` instead of allowing `lower_cost` wins.
- Added regression tests covering both edge controls in `tests/v12-stable-event-id.test.mjs` (391/391 pass).

## 1.2.0-alpha.2 (2026-12-26)

- Unified live `recordSessionEvent` deduplication and conflict detection with folded/archived WAL signatures (`rec.foldedWalKeys` / `rec.foldedWalSignatures` and `archivedLedgers[sid]`), preventing double counting and silent payload drift after overflow folding.
- Resolved outer parent/child session ownership (`run.sessionId` / `childSessions[].sessionId` / `parentSessionId`) in `benchmark-accounting.js` `stepContentSignature`, and removed `ts` from the payload signature to avoid 1ms timestamp-only false conflicts (aligned with `telemetry-ledger.js`).
- Added regression tests covering both Alpha.1 id-control counterexamples in `tests/v12-stable-event-id.test.mjs` (389/389 pass).

## 1.2.0-alpha.1 (2026-12-26)

- Added minimal stable event identity support across `telemetry`, `telemetry-ledger` WAL/archive folding, and `benchmark-accounting` (`eventId` / native `seq`, optional `requestId` / `retryOfRequestId` / `attemptIndex` / `providerRequestId` / `providerBillingId`), avoiding timestamp-only dedup collisions while flagging same-ID payload conflicts as incomplete (`walConflicts` / `cumulativeIncomplete` / `event_conflict`).
- Preserved legacy ledgers without fabricating historical IDs; retained folded WAL signatures across overflow folding and archive eviction.
- Included all Alpha joint-integration fixes: D1 shared accounting protocol (20/20), D2 boundary regressions (9/9), ordered pre-assigned task comparison (`taskOrderKey`), and unobserved completion claim controls (`claimObservedCount` / `unobservedClaimCount` / `falsePassOrNull`).

## 1.1.6 (2026-12-26)

`v1.2` Benchmark 准入前维护版：一次性收口 `v1.1.4` 独立复核清单中的全部 **22 项插件断言**（P1–P3、L1–L6、Q1–Q3、V1–V3、A1–A4）与离线比较器 **B1–B8**（`contractMode` 仍默认 `off`；12 RPC 合同不变；未启动任何付费模型评测）：

- **PR1 · 价目刷新与预算准入（P1–P3，`index.js`、`src/remote.js`）**：目录刷新时通过 `onCatalogUpdated` 同步更新 `_cachedRuntimeCosts`，确保面板、CLI 与契约提交使用同一版阶梯价表，超预算（如显示 `$1.00`、预算 `$0.50`）不再按旧费率放行。
- **PR2 · 累计账本与净节省范围一致性（L1–L6，`src/telemetry-ledger.js`、`src/telemetry.js`、`src/remote.js`）**：
  - `mergeBucketsInto` 保留显式分桶 `band`，跨档两桶（`65,536` / `65,537`）重启后金额完全一致。
  - 淘汰无关旧归档不再污染全局 `archivedEvicted`，仅标记对应父会话为不完整。
  - `v1.1.3` 已折入父账的 Worker 在升级后再次归档时，新增步单独写入并持久化 `postLegacyBuckets`，父树不丢新增消费、也不双计旧桶。
  - `getTelemetry` 与全局 `impact` 统一校验累计裁剪/不完整状态（修复 `getCumulativeUsageEntries` 调用名），避免混算不同范围的基线与净节省。
- **PR3 · Owner 额度恢复事务（Q1–Q3，`src/host-wiring.js`、`src/quota-store.js`）**：注册的 `/orchestrator quota recover` 命令正确透传 `recoverHostQuota`；恢复后同步内存 `events` 尾部与磁盘一致；恢复事务期间 `admit` 同步拒绝并返回 `ORCHESTRATOR_REQUEST_LIMIT`，防止并发覆盖已放行且落盘的用量。
- **PR4 · 验证证据与安全测试脚本识别（V1–V3，`src/verify-tracker.js`、`src/evidence.js`、`src/protocol.js`）**：
  - 同一验证命令包含多个同名子命令（如 `cd a && node --test ... && cd ../b && node --test ...`）时按 `dir::sub` 分键匹配，禁止只跑 A 代替 B。
  - Node test runner 汇总按段扫描，联合命令中任一独立段全为 `TODO`/空套件即判定为未有效通过。
  - `SAFE_VERIFY_SCRIPT_RE` 补充 `smoke` 后缀，无写入的 `npm run test:smoke` 不再误触发终审。
- **PR5 · 429 备用路由对齐与换题清理（A1–A4，`src/contract-runtime.js`、`src/state-machine.js`）**：重提切模统一使用 `resolveActiveContractRoute` 与审批展示一致；429 换题时一并清空 `state.activePlan`，不再泄漏旧计划正文到交接 brief。
- **PR6 · 离线比较器 B1–B8（`src/benchmark-accounting.js`）**：新增超预算整对不排名（`over_budget`）、完全平手返回 `tie`、预分配题号校验（`mismatched_tasks`）、首稿已对但复核不计救回、外验待定单独归类（不计 `falsePass`）、同题多尝试合并费用并按 step ID 去重、已开始但无用量证据拒绝排名。

Pre-`v1.2` Benchmark readiness maintenance release resolving all **22 plugin checks** (`P1`–`P3`, `L1`–`L6`, `Q1`–`Q3`, `V1`–`V3`, `A1`–`A4`) and offline comparator checks **`B1`–`B8`** (`contractMode` remains default `off`; 12 RPC contract unchanged; zero paid model runs):

- **PR1 (`P1`–`P3`)**: Propagates refreshed catalog costs via `onCatalogUpdated` so panel, CLI, and contract budget admission share the same tiered pricing.
- **PR2 (`L1`–`L6`)**: Preserves explicit bucket `band` across reload; scopes archive eviction to the owning parent session instead of global `archivedEvicted`; retains `postLegacyBuckets` on re-archived legacy v1.1.3 Workers across reload; aligns `getTelemetry` and `impact` net-savings withholding via `getCumulativeUsageEntries`.
- **PR3 (`Q1`–`Q3`)**: Wires `recoverHostQuota` into the registered Owner slash command, syncs recovered `events` tail to memory, and serializes `admit` during recovery commit to prevent lost increments.
- **PR4 (`V1`–`V3`)**: Scopes duplicate verify subcommands by `dir::sub`, inspects individual Node test runner summary blocks for empty/TODO-only suites, and adds `smoke` to `SAFE_VERIFY_SCRIPT_RE`.
- **PR5 (`A1`–`A4`)**: Selects `resolveActiveContractRoute` on contract submit to match fallback approval prompts, and clears `state.activePlan` on 429 topic switches.
- **PR6 (`B1`–`B8`)**: Updates `src/benchmark-accounting.js` to block over-budget winners, return `tie` deterministically, reject mismatched preassigned task sets, avoid counting already-correct reviewed runs as rescues, treat pending external acceptance as non-failure, merge multi-attempt task costs with deduplication, and withhold rankings when started runs lack usage evidence.

## 1.1.5 (2026-12-26)

状态机阶段写入收口重构与 Worker 生命周期修复补丁。按独立复核清单完成 `R1`–`R5`、`W1`–`W12`、`F1`–`F10` 收口（`contractMode` 仍默认 `off`；不改变现有默认模型角色、12 RPC 合同与 `v1.1.4` 其余已知条目）：

- **阶段写入收口与模块抽离（`src/session-transitions.js`、`src/worker-lifecycle.js`、`src/turn-lifecycle.js`）**：
  - 将普通会话全部 `.phase =` 写入集中到 `commitPhaseTransition` / `applySessionModePhase` / `finishOrdinaryTurn`（静态扫描门禁保证除 `session-transitions.js`、`storage.js`、`strict-turn.js` 外零直接写入）。
  - 抽离 `worker-lifecycle.js`（波次结算、中断受理分离、冷启动恢复）与 `turn-lifecycle.js`（空闲压缩、价格悬崖压缩、终审派发）。`src/state-machine.js` 从 `3,884` 降至 `~3,610` 行。
- **Worker 归属、波次隔离与停止语义（`R3`–`R5`、`W1`–`W5`、`W8`–`W9`、`F4`–`F6`）**：
  - 派发前捕获归属快照；过期激活仍以原 `originTurnSeq` 注册并锁住冲突文件，但不覆盖新轮计划/交接/批次；封闭输出 schema 显式声明可选 `superseded: boolean` 与 render 提示。
  - 引入控制器级单调 `#sessionTurnSeq`，防止 `off/on` 重建 runtime 后旧 Worker 污染新任务；波次结算严格校验 `instanceGen`/`wave`/`runId` 并仅累加本波 `waveToolErrors`。
  - 中断受理仅标 `stopRequested`（重复调用去重，批停失败/拒绝保留 `running` 与步数上限保护）；在途 `sendMessage` 过期但已受理时保留新旧目标并集并标 `unconfirmed`（`clearRuntime` 不抹在途恢复）；命令 `status`/`stop-worker` 与侧栏 EN/ZH 徽章统一区分 `stopRequested`/`unconfirmed`。
- **冷恢复未确认占用与精准释放（`W6a`/`W6b`、`F1`–`F3`）**：持久化对称保留 `status` 与 `wave`；冷恢复未知状态重建为未结算 `unconfirmed`（同步阻塞 `self`/`inline`/`isolated`/`resume`/契约冲突写入）；收到匹配 `subagent/end` 后同步清除内存与 `unconfirmedColdRestartWorkers` 并落盘，支持多 Worker 独立释放；冷恢复对相同 `pendingActionId` 去重历史。
- **Reviewer 返工、权限同步、压缩与验证一致性（`R1`–`R2`、`W7`、`W10`–`W12`、`F7`–`F10`）**：
  - `inline` 与 `self` 正常停轮在同一调用栈内恢复普通模式工具限制；`self → resume` 立即重新同步工具目录。
  - 专用 Reviewer 发起返工（新建或恢复）返回 `planning` 时先切换 Planner 模型再更新阶段/审查标记/工具目录（选模失败不放开 `self`）；契约审查 `steer` 失败退回时同步切回 Planner 并隐藏写工具。
  - 排队压缩与立即 CLI `slim` 在选模、压缩与回写前均校验作业有效性，避免覆盖并发 RPC 切换的新路由。
  - 混合验证中，后发 Worker 失败不再被先前 `inline passed` 短路计为 `verifiedTurns`；契约 `validateSubmitContext` 在审批后重验活跃 Worker 与 `unconfirmedColdRestartWorkers`。
- **发布边界**：本版为状态机重构与 Worker 生命周期修复补丁；`v1.1.4` 复核中单列的非本轮条目（预算展示与准入口径、跨版本账目、Owner 额度恢复扩展、分目录验证、`429` 后备用路由审批对齐）与真实付费模型基准评测仍留待后续版本与 `v1.2.0`。

State-machine phase-write consolidation and Worker lifecycle fix patch resolving `R1`–`R5`, `W1`–`W12`, and `F1`–`F10` (`contractMode` remains default `off`; 12 RPC contract unchanged):

- **Phase & lifecycle extraction (`src/session-transitions.js`, `src/worker-lifecycle.js`, `src/turn-lifecycle.js`)**: Centralizes all ordinary session `.phase` writes behind `commitPhaseTransition` / `applySessionModePhase` / `finishOrdinaryTurn` (guarded by a static scan test).
- **Worker ownership, wave isolation, and stop quiescence (`R3`–`R5`, `W1`–`W5`, `W8`–`W9`, `F4`–`F6`)**: Adds monotonic `#sessionTurnSeq`, immutable `instanceGen`/`wave`/`runId` settlement guards, `waveToolErrors` delta accumulation, closed-schema `superseded: boolean` output, deduplicated `stopRequested`/`unconfirmed` states (blocking conflicts until terminal confirmation), union target preservation for stale accepted `sendMessage` resumes, and EN/ZH sidepane + CLI status wording.
- **Cold-restart occupancy & release (`W6a`/`W6b`, `F1`–`F3`)**: Restores unknown persisted workers as unsettled `unconfirmed` records across restarts, blocks conflicting `self`/`inline`/`isolated`/`resume`/contract dispatches, and clears both memory and `unconfirmedColdRestartWorkers` independently upon matching `subagent/end`.
- **Reviewer rework, tool sync, compaction & verification (`R1`–`R2`, `W7`, `W10`–`W12`, `F7`–`F10`)**: Immediately restores ordinary tool restrictions on `inline`/`self` finish and `self → resume`; switches back to Planner before leaving `reviewing` on worker rework (and on failed contract review steer); validates job identity before model restore/compaction in both queued and immediate `slim`; prevents earlier `inline passed` from masking a subsequent Worker failure in `verifiedTurns`; re-checks active/unconfirmed Workers after contract approval.
- **Release scope**: Scoped to the transition/Worker refactor and review fixes; remaining `v1.1.4` backlog items and live paid benchmark ROI runs remain deferred to subsequent releases and `v1.2.0`.

## 1.1.4 (2026-12-26)

收口 `v1.1.3` 独立复核清单（R1–R7 + Scope Note）与三项结构性短板：核心状态机/契约/遥测模块拆分、P2/P3（`F-14` 不可读账本保全与 Owner 可审计恢复、`F-16` 桌面 UI 键盘无障碍与中英文告警），以及为 `v1.2.0` 真实编排收益评测准备的离线任务级记账校准（`contractMode` 仍默认 `off`；未新增模型角色或默认复核轮次）：

- **R1 · 验证跟踪器抽离与跨版本/跨目录修复（`src/verify-tracker.js`）**：统一非契约 `inline` 与 `isolated` Worker 的 `verifyCommand` 追踪；写入时无条件递增 `workRev` 并清空 `matchedSubcommands`（即使当前总状态为 `not-observed`），阻止“A 过 → 改坏 A → 只跑 B”拼成全部通过；新增 `extractVerifySubcommandSpecs` 与结果端 `structured.cwd` 校验，拦截子目录同名测试冒充根目录验证。
- **R2 · 零有效测试、全 TODO 与长输出保护（`src/evidence.js`）**：识别 Node `tests 0`（空套件）与 `todo` 全待办（以及 Jest `todo`）；优先使用 `onToolPostExecute` 基于完整未截断输出计算的 `runnerStats`，避免 2,048 字符预览截断把长多套件输出（如 Cargo）误判为空套件。
- **R3 & R6 · 累计账本模块抽离与口径统一（`src/telemetry-ledger.js`）**：
  - 恰好 1,000 步的完整新版记录落盘 `prunedStepCount: 0`，重载不再误标 `cumulative_history_incomplete`（`< 1,000` 步仍保持 `v1` 线格式兼容）。
  - 被归档的 Worker 不再并入父会话 `foldedChildIds`，保留独立 `archivedLedgers[k]`，同 ID 续做时精确计入新增用量并保持按调用者权限可见（预算门禁 `enforceFullTree: true` 仍计全树）。
  - 新增 `foldedWalKeys` 环形去重，防止快照写入后、清空 WAL 前崩溃导致 `prunedBuckets` 双重计费；支持 4K 子分桶与动态运行时阶梯阈值（如 `65,536`），阶梯跨桶时预算精确计价失败关闭。
  - `remote.js`、`/orchestrator usage` 与 `budgetStatus` 统一使用累计账本；已裁剪历史撤回序列相关的确定净节省（`savedUsd`/`savedPct = null`），`costPerPassedTurn` 仅统计完整已计价回合。
- **R4 & F-14 · 冷启动不可读账本保全与 Owner 可审计恢复（`src/quota-store.js`）**：`load()` 区分“读不到（`EACCES` 等）”与“读到了但损坏”；不可读或备份失败时置 `protectDiskLedger = true`，故障元数据仅写独立 `.fault.json`，严禁覆盖原件。新增 Owner 专属可审计恢复（`updateGlobal({ recoverHostQuota })` 与 `/orchestrator quota recover --confirm [--used N] <reason>`），严格保留历史 `used` 次数不归零，并追加 `.audit.jsonl` 审计日志。
- **A1 & R5 · 契约审批与对账模块抽离（`src/contract-approval.js`、`src/contract-reconcile.js`）**：审批详情完整展示条目→检查映射、显式 `cwd` 与独立全仓回归 `verifyCommand`；429 切换备用模型后在 `submit`/`bind` 中统一展示并锁定实际 `activeExecutorRoute`；新尝试获批激活后清除旧的 `contractApprovalInvalid` 失效标记；拒批后的修订/缩小方案可重新送审（获批前仍锁死 Shell）。
- **R7 & Scope Note**：`onTurnStopping` 改为按当前回合/批次等待 Worker；硬步数上限仅归属当前回合 Worker；终审提示新增 `workerVerifications` 明细与专用 `error_task_switch` 文案；429 换话题时将旧计划转入 `lastInterruptedPlanSummary`；`buildEvidenceScopeNote` 改为按真实条目→检查引用关系生成说明。
- **模块瘦身**：抽离 `verify-tracker.js`、`phase-runtime.js`、`smart-review.js`、`telemetry-ledger.js`、`contract-approval.js`、`contract-reconcile.js`，`src/state-machine.js` 净减 319 行、`src/contract-runtime.js` 净减 ~165 行、`src/telemetry.js` 净减 131 行。
- **F-16 · 桌面 UI 键盘无障碍与中英文告警**：Composer 弹层补充 `aria-haspopup`/`aria-expanded`/`aria-controls`/`role="dialog"`、`Escape` 关闭并恢复焦点；控制中心页签补充 WAI-ARIA `tablist`/`tab`/`tabpanel` 与 `ArrowRight`/`ArrowLeft`/`Home`/`End` 键盘导航；存储损坏、新版本写入暂停、预算不完整、额度锁定告警全部改为中英文 `t(...)` 本地化（修复 `ModelsTab` 空 `query.trim()` 防御）。
- **离线基准记账校准（`src/benchmark-accounting.js`）**：实现 1 行 = 1 预分配任务、父子与重试去重、未启动任务保留分母、外部验收与内部 `verified` 分离、缺价撤回结论、允许“便宜直跑胜出”的离线评估器（零付费调用）。真实付费模型编排收益评测留给 `v1.2.0`。
- **验证边界**：本地与三端 CI 使用模拟宿主与离线回归（`335/335` 通过，`review-v113.test.mjs` `18/18` 通过）；本地 macOS WebView 实测键盘交互与 EN→ZH 告警切换；原生 Windows 物理桌面 `pwsh` 端到端与真实付费模型基准对比仍未执行，计划在 `v1.2.0` 推进。

Resolves `v1.1.3` review items (`R1`–`R7` + scope note) and three structural gaps: core module decomposition, `F-14`/`F-16`, and offline task-level benchmark accounting calibration ahead of `v1.2.0` live ROI evaluation (`contractMode` remains default `off`; no new model roles or default review rounds):

- **R1 (`src/verify-tracker.js`)**: Unifies non-contract `inline` and `isolated` verify tracking with unconditional `workRev` invalidation on writes (clearing partial `matchedSubcommands` even when status is `not-observed`) and directory-aware subcommand/result `cwd` verification.
- **R2 (`src/evidence.js`)**: Detects Node empty (`tests 0`) and TODO-only suites (plus Jest `todo`), and prefers unclipped `runnerStats` computed in `onToolPostExecute` so 2,048-char log previews never flip long multi-suite runs (e.g. Cargo) into `empty_test_suite`.
- **R3 & R6 (`src/telemetry-ledger.js`)**: Marks exact 1,000-step records with `prunedStepCount: 0` (preserving `v1` wire format below 1,000); keeps archived Worker ledgers separate under `archivedLedgers[k]` so resumed Workers count only new deltas while preserving caller permission scope (budget enforcement uses `enforceFullTree: true`); adds `foldedWalKeys` WAL replay dedup across `prunedBuckets`; adds 4K sub-bands and dynamic runtime tier thresholds (`65,536`); unifies `remote.js`, `/orchestrator usage`, and `budgetStatus` on cumulative entries while withholding sequence-dependent `savedUsd`/`savedPct` on pruned histories and scoping `costPerPassedTurn` to fully priced turns.
- **R4 & F-14 (`src/quota-store.js`)**: Separates unreadable I/O errors from corrupt content so unreadable or un-backed-up ledgers are never overwritten (sidecar `.fault.json`); adds owner-only auditable recovery (`updateGlobal({ recoverHostQuota })` and `/orchestrator quota recover --confirm [--used N] <reason>`) that strictly preserves historical `used` counts and appends `.audit.jsonl`.
- **A1 & R5 (`src/contract-approval.js`, `src/contract-reconcile.js`)**: Displays item-to-check mappings, explicit `cwd`, and standalone `verifyCommand` in approval prompts; displays and pins actual `activeExecutorRoute` after 429 fallback across `submit`/`bind`; clears stale `contractApprovalInvalid` once a fresh approval succeeds; allows revised/shrunk resubmissions after rejection to re-prompt cleanly while keeping shell blocked.
- **R7 & Scope Note**: Scopes `onTurnStopping` waiting and hard-step caps to the active turn/batch; adds `workerVerifications` to final review notices and a dedicated `error_task_switch` notice; moves interrupted plans to `lastInterruptedPlanSummary`; derives `buildEvidenceScopeNote` from actual item-to-check references.
- **F-16**: Adds `Escape`-close + focus restoration, `role="dialog"`, `aria-expanded`, WAI-ARIA `tablist`/`tab`/`tabpanel` with arrow/Home/End keyboard navigation, and full EN/ZH localization for storage/corrupt/newer-version/incomplete-budget/quota-lock alerts.
- **Offline benchmark accounting (`src/benchmark-accounting.js`)**: Implements zero-cost task-level cohort accounting (`1 row = 1 pre-assigned task`, parent/child/retry dedup, unstarted denominator retention, external acceptance vs internal `verified`, unpriced withholding, allowing `direct_low_cost` to win). Live paid ROI benchmarks remain deferred to `v1.2.0`.

## 1.1.3 (2026-12-26)

包含 `f207831`（Windows NTFS 64 位 FileId `BigInt` 校验与 macOS 26 CI 稳定化）以及针对 `v1.1.2` 评审清单 P1-1 ～ P1-6 与 P2 项的收口修复（`contractMode` 仍默认 `off`）：

- **P1-1 · 检查目录、启动/结束摘要与普通路径失效**：仓库回归（`__repo_regression__`）有效目录固定为工作区根，子目录同名测试不再冒充全仓回归；`trackToolCall` 启动时记录 `startInputDigests`，回执到达与结算时核对并发/等长改写（拦截测试运行期间改坏文件）；普通 `inline` 路径后续写入撤销旧 `passed` 为 `stale` 并触发 `smart` 终审；敏感文件名目标（如 `secret-store.js`）继续不读内容并显式标为 `input_unconfirmed`。
- **P1-2 · 统一测试运行器输出解析**：新增 `analyzeTestRunnerOutput` 并在 `evidence.js`、`state-machine.js` 与 `workers.js` 复用，识别 Node（含 `TAP`/`spec` 与跳过）、pytest、Go、Cargo 多套件（通过单测不被空 doc-test 否决）、Jest 与 Mocha，静默退出 0 仍通过，非零退出不被“passed”文本覆盖。
- **P1-3 · 晚绑定审批锁定与 429 任务归属**：晚绑定在提问前锁定 `configGen`、`userTurnSeq`、`workRev`、执行路由、模式及唯一尝试身份（换模 A→B 与 A→B→A 均失效）；拒批后同回合修订重提允许重新送审，审批详情列全所有规划命令与目录；上游 429 无备用路由后，非明确“继续/重试”的新用户消息自动切回 `planning` 并保留中断快照。
- **P1-4 · 累计预算与缺价计量**：`TelemetryStore` 在步数/会话裁剪前将溢出用量折叠至按阶梯分桶的 `prunedBuckets` 与 `archivedLedgers`（保留 `CURRENT_TELEMETRY_VERSION = 1` 且兼容旧无裁剪字段格式，升级前已截断记录显式标为 `cumulativeIncomplete` 失败关闭）；`createSessionUsdReader` 与 `remote.js` 统一按累计用量核算预算。任意编排步缺价时（明确 `$0` 免费模型除外），`savedUsd`/`savedPct` 置 `null`，仅展示已知支出下界、缺价模型与计价步覆盖率。
- **P1-5 · 持久化额度恢复与首次故障卡片**：`HostQuotaStore` 写入失败立即置 `writeFault = true` 使首次拒绝即向客户端同步故障标记、保留额度卡片；核验失败时保护磁盘原文件不被后续拒绝替换，并要求盘面 `(dev, ino)` 与最后可信文件一致才允许自动恢复；`readPersistedSync()` 保持返回 JSON-safe 对象。
- **P1-6 · Worker 按当前批次归属与迟到结果隔离**：修复 `_evaluateSmartFinalReview` 中 `state.sessionId` 缺失问题；按当前波次/批次要求所有产生写入的 Worker 具备可信 `waveVerifyStatus === 'passed'`，历史通过不再掩盖新失败/未验证编辑；迟到结算的旧回合 Worker 进入 `lateSettledWorkers` 并保留审计历史，不污染新回合计数。
- **Review §4 / F-03 / F-07**：`step/end` 遇无助手产出的报错步时在 `turn/end(error)` 精确回滚并触发 `fallbackExecutor`；压缩后唤醒终审前同步隐藏受限工具（覆盖 Planner 与 Reviewer）；测试断言文本中的 `expected 200, got 401` 不再误判为 `missing credentials`；`contract-store` 持久化 `scopeNote` 并在 `/orchestrator status` 展示共用检查范围（保持 `taskProgress` 五键兼容）。
- **验证边界**：本地与三端 CI 使用模拟宿主与离线测试（`325/325` 通过）；未接入真实付费模型、未执行真实桌面 UI 键盘/中英文切换实测或原生 Windows 宿主端到端测试。历史基准与估算值不代表新版实测节省幅度。

Includes `f207831` (Windows NTFS 64-bit FileId `BigInt` check and macOS 26 CI stabilization) plus fixes for `v1.1.2` review checklist items P1-1 through P1-6 and targeted P2 items (`contractMode` remains default `off`):

- **P1-1 · Check scope, start/end digests & inline invalidation**: Pins `__repo_regression__` to workspace root so subdirectory checks never satisfy repo-wide regression; records `startInputDigests` at check launch to catch mid-flight modifications before exit; revokes inline `verifyEvidence` from `passed` to `stale` on subsequent writes and triggers `smart` final review; keeps sensitive-named targets unread while marking them `input_unconfirmed`.
- **P1-2 · Unified test-runner output parser**: Shares `analyzeTestRunnerOutput` across `evidence.js`, `state-machine.js`, and `workers.js` covering Node (TAP/spec & skipped), pytest, Go, multi-suite Cargo, Jest, and Mocha while keeping silent `exitCode: 0` commands passing and non-zero exits failing.
- **P1-3 · Late-bind approval pinning & 429 task ownership**: Pins `configGen`, `userTurnSeq`, `workRev`, route, mode, and attempt identity before prompting during late `bind` (invalidating both `A->B` and `A->B->A`); allows revised re-submission after `Keep planning` and lists all planned commands/cwds in approval detail; switches back to `planning` with an interrupt snapshot when a non-resume message arrives after an upstream 429 without fallback.
- **P1-4 · Cumulative budget & honest unpriced savings**: Folds evicted steps/sessions into tier-banded `prunedBuckets` and `archivedLedgers` in `TelemetryStore` (preserving `v1` wire format for unpruned snapshots and failing closed on legacy truncated records marked `cumulativeIncomplete`); aligns `createSessionUsdReader` and `remote.js` with cumulative session spend; sets `savedUsd`/`savedPct` to `null` whenever any orchestrated step is unpriced (explicit `$0` free models remain priced) and reports the known spend floor and priced step coverage.
- **P1-5 · Quota fault recovery & first-fault card visibility**: Marks `HostQuotaStore.writeFault = true` immediately on write error so the client card stays visible on the first rejection; protects unconfirmed on-disk files from replacement on subsequent rejections and requires matching `(dev, ino)` identity to auto-recover; keeps `readPersistedSync()` JSON-safe.
- **P1-6 · Worker batch attribution & late settlements**: Passes `sessionId` into `_evaluateSmartFinalReview`; evaluates only current-batch workers and requires every mutating worker in the batch to hold `waveVerifyStatus === 'passed'`; isolates late worker settlements from prior turns into `lateSettledWorkers` without corrupting the active turn.
- **Review §4 / F-03 / F-07**: Rolls back scheduled checkpoints on errored steps with no assistant output so `fallbackExecutor` runs; syncs tool hiding before post-compaction final review wake-ups (Planner & Reviewer); avoids classifying assertion text like `expected 200, got 401` as missing credentials; persists `scopeNote` in `contract-store` and renders it in `/orchestrator status` while keeping the 5-key `taskProgress` schema.
- **Verification scope**: Verified offline with simulated hosts and automated tests (`325/325` passing); live paid model benchmarks, desktop UI keyboard/locale QA, and native Windows host E2E are not included.

## 1.1.2 (2026-12-25)

根据[项目目标与取舍原则](docs/strategy/PROJECT-GOALS.zh.md)，落实 [v1.1.1 评审](https://github.com/godfatherqyx/dsh-orchestrator/blob/v1.1.2/docs/strategy/Review-v1.1.1.zh.md)附录 A 的四组修复与 CI 回归测试（[原复现脚本](https://github.com/godfatherqyx/dsh-orchestrator/blob/v1.1.2/docs/strategy/repro-v111.mjs)）：

- **PR 1 · 结案证据与诚实摘要**：`validateContractSubmit` 统一拦截变更任务仅引用 `before` 基线检查的提交（显式与紧凑模式）；`EvidenceTracker.summarize()` 在结算时强制校验 `workRev` 并在变更任务缺失 `after` 检查时返回 `missing`；`decision.js` 与 `status-summary.js` 不再无条件宣称 `all_requirements_verified` / `and regression`，未配置回归时如实标明。
- **PR 2 · 角色与工具快照同步**：`attachAgent` 将 `strict` 传入 `onAgentCreated(agent, { strict })`，在身份登记后、首次工具同步前标记严格代理（修复 `strict + hideDisallowedToolsInPlan: true` 首步 `ORCHESTRATOR_UNCONFIRMED_SURFACE`）；`onAgentCreated`、`onInboxClaimed`、`step/end` 检查点、`_finalizeTurn` 及 `contract-runtime` 返回规划路径均在 `pre-step` 快照捕获前同步 `tools.restrict`。
- **PR 3 · 单一检查命令身份（含模拟 Windows `pwsh`）**：打通模拟 `win32` 仅 `pwsh` 的受控检查能力探测与计划生成；`ArtifactIsolationManager` 预创建 `pytest_tmp`，POSIX 与 Windows `pytest` 隔离均使用幂等 CLI 旗标并支持空格与中文路径；`executeSubmit` 与晚绑定 `action: 'bind'` 均在审批/绑定前完成命令改写（尊重原样执行约束），守卫阻止回退执行未隔离原命令，使建议、守卫与回执记证共享同一命令身份。
- **PR 4 · 额度故障锁与动态调限显示**：`HostQuotaStore` 与 `bindHostAttemptLimit` 将持久化 `writeFault` 与 `used` 解耦，写入失败回滚 `used` 并保持锁定，仅在 `quotaUncommitted` 且 `verifyPersisted` 核验盘面一致时允许恢复；`storageHealth` 增加 `quotaWriteFaultDetected`；客户端 `normalizeHostQuota` 按事件真实类型逆推计数并兼容动态调限（`2 -> 4 -> 2`），侧栏区分故障锁定与历史上限记录。
- **治理与门禁**：更新 `CONTRIBUTING.md`、`.github/PULL_REQUEST_TEMPLATE.md`、`.github/ISSUE_TEMPLATE/feature_request.yml` 接入项目目标与三项 PR 取舍问题，由 `scripts/check-docs.mjs` 强制校验。
- **验证边界**：Windows `pwsh`-only 路径为模拟 `win32` 测试验证，尚未进行 Windows 实机端到端验证。

Documents the [project goals and tradeoffs](docs/strategy/PROJECT-GOALS.zh.md) and ships the four fixes from Appendix A of the [v1.1.1 review](https://github.com/godfatherqyx/dsh-orchestrator/blob/v1.1.2/docs/strategy/Review-v1.1.1.zh.md) with CI regression tests ([original reproducer](https://github.com/godfatherqyx/dsh-orchestrator/blob/v1.1.2/docs/strategy/repro-v111.mjs)):

- **PR 1 · Settlement evidence & honest summaries**: `validateContractSubmit` rejects mutating tasks whose machine-verified items only reference `before` checks across both explicit and compact inputs; `EvidenceTracker.summarize()` enforces `workRev` and returns `missing` when a mutating task lacks an `after` check; `decision.js` and `status-summary.js` replace unconditional `all_requirements_verified` / `and regression` wording with evidence-scoped summaries.
- **PR 2 · Atomic role & tool snapshot sync**: `attachAgent` passes `{ strict }` into `onAgentCreated` so strict agents are marked after live registration and before initial tool sync (fixing `ORCHESTRATOR_UNCONFIRMED_SURFACE` on step 1 when `hideDisallowedToolsInPlan: true`); returns to `planning` in `onInboxClaimed`, scheduled checkpoints, `_finalizeTurn`, and `contract-runtime` sync `tools.restrict` immediately before the next step snapshot is captured.
- **PR 3 · Single check command identity (incl. simulated Windows `pwsh`)**: Enables simulated `win32` `pwsh`-only capability probing and controlled check plans; adds `pytest_tmp` and idempotent space/Unicode-safe POSIX/Windows `pytest` isolation flags; runs command rewriting before approval/binding in both `submit` and late `bind` (honoring literal-command constraints) while guarding against un-isolated raw fallback commands so guidance, guards, and receipts share one command identity.
- **PR 4 · Quota fault lock & dynamic-limit UI projection**: Separates `writeFault` from `used` in `HostQuotaStore` and `bindHostAttemptLimit`, rolling back `used` on persistence failures and recovering only when `quotaUncommitted` plus `verifyPersisted` confirm an intact ledger; exposes `quotaWriteFaultDetected` in `storageHealth`; updates `normalizeHostQuota` to walk events by their actual `code` so dynamic limit changes (`2 -> 4 -> 2`) stay visible, with locked/historical labels in the sidebar.
- **Governance & checks**: Links `docs/strategy/PROJECT-GOALS.zh.md` and the 3-part tradeoff check in `CONTRIBUTING.md`, `.github/PULL_REQUEST_TEMPLATE.md`, and `.github/ISSUE_TEMPLATE/feature_request.yml`, enforced by `scripts/check-docs.mjs`.
- **Verification scope**: Windows `pwsh`-only paths are verified in simulated `win32` automated tests; live Windows host E2E remains separately scoped.

## 1.1.1 (2026-12-25)

针对 `v1.1.0` 代码审查发现的 P1/P2 问题进行第一轮修复并补充回归测试（后续复核见 `v1.1.2`）：

- **P1 #1 · `inline` 模式 `checkPlanGate` 一致性**：抽取 `isContractExecutionModeSupported()` 统一契约执行模式判断；`checkGuard` 对已建立但尚未授权的 `checkPlanGate` 不再限定 `executionMode === 'auto'`，确保 `inline` 模式下被拒绝的原测试命令同样硬拦截。
- **P1 #2 · `stopTurnOnGuardViolation` 全拒绝分支覆盖**：将 `checkGuard` 内全部活跃会话拒绝分支（`checkPlanGate`、`awaitingCheckPlan`、`isContractPathActive`、`checkToolGuard`、`guardPlannedCheck`）及 `tools/execute` 的 `planned.denied` / `IsolationRootError` 统一收口到 `triggerOrdinaryTurnGuardStop()`。
- **P1 #3 · 全生命周期工具可见性同步与严格初始化**：新增 `syncSessionPhaseTools()` 并在 `executeHandoff`（`inline`/`self`/`isolated`）、`executeHandback`、`onTurnStopping`、`error_failover`、`direct_failover`、`setDirectMode`、`contract-runtime` 阶段切换及 RPC/CLI 配置变更时同步更新 `tools.restrict()`；新增 `probeAgentToolUnrestricted()` 使能力探测不受临时只读隐藏遮蔽；在 `attachAgent` 中前置 `bindStrictAgent()` 确保严格模式识别先于 `onAgentCreated`。
- **P1 #4 · 宿主额度账本持久损坏锁与同步落盘**：`HostQuotaStore` 损坏时改用 `copyFile` 备份并在原路径原子写入 `{ schemaVersion: 1, corruptLocked: true }` 哨兵，确保连续冷启动始终保持锁定直到显式 `resetCorruptLock()`；`bindHostAttemptLimit` 通过 `saveSync()` 在放行前同步落盘，写入失败时回滚并 fail-closed。
- **P1 #5 · Windows 预绑定隔离规划与诚实冻结参数检查**：`planIsolatedCheckCommand` / `prepareCheckPlan` / `adviseContractArtifactIsolation` 支持在审批/绑定前根据实际平台和 shell 生成兼容空格与中文路径的单行隔离命令，`checkDispatch` 严格匹配批准的 shell 与命令；运行期 `prepareBashIsolation` 不再伪造改写命令，仅对已预隔离命令返回 `isolated: true`。
- **P2 #1 · 审批期锁定 `executionMode` 与 `configGen`**：`submitToken` 与 `approvalToken` 固定提交时的 `executionMode`/`contractMode`/`configGen`；CLI 所有会话变更子命令统一递增 `configGen`。
- **P2 #2 · Worker 对账明细修复**：`inspectReconcile` 由不存在的 `listForSession` 改为 `listForParent`，完整汇总修改文件与越界文件。
- **P2 #3 · 非 Owner `storageHealth` 白名单脱敏**：`buildStorageHealth()` 与 `exportReport` 仅对通过双信号复核的宿主 Owner 返回存储路径、备份路径、`stores` 详情和原始错误信息；普通会话调用者仅收到布尔/计数摘要。

Addresses P1/P2 findings from the `v1.1.0` code review with regression tests (follow-up gaps resolved in `v1.1.2`):

- **P1 #1 · `inline` `checkPlanGate` parity**: Extracted `isContractExecutionModeSupported()` across `contract.js`, `contract-runtime.js`, and `check-plan.js`; `checkGuard` enforces any live `checkPlanGate` regardless of `auto` vs `inline`.
- **P1 #2 · Complete `stopTurnOnGuardViolation` coverage**: Routed every active-session denial in `checkGuard` and `tools/execute` (`planned.denied` / `IsolationRootError`) through `triggerOrdinaryTurnGuardStop()`.
- **P1 #3 · End-to-end tool visibility lifecycle & strict init order**: Added `syncSessionPhaseTools()` across handoff (`inline`/`self`/`isolated`), handback, review, failover, direct mode, contract transitions, RPC, and CLI mutations; added `probeAgentToolUnrestricted()` so capability checks are not masked by temporary read-only hiding; called `bindStrictAgent()` before `onAgentCreated()` in `attachAgent`.
- **P1 #4 · Durable corrupt quota lock & synchronous writes**: `HostQuotaStore` now copies corrupt files to `.corrupt-<ts>` and writes a durable `corruptLocked: true` sentinel so repeated cold restarts remain locked until explicit `resetCorruptLock()`; `bindHostAttemptLimit` persists synchronously via `saveSync()` before upstream dispatch and fails closed on write failure.
- **P1 #5 · Pre-approval Windows isolation & honest frozen-args check**: `planIsolatedCheckCommand`, `prepareCheckPlan`, and `adviseContractArtifactIsolation` now generate single-line platform/shell-aware commands supporting Windows paths with spaces and Unicode/Chinese characters; `checkDispatch` verifies both approved shell and command; runtime `prepareBashIsolation` honestly reports `runtime_args_frozen_requires_preplanned_command` on unrewritten commands.
- **P2 #1 · Pin `executionMode` & `configGen` across approvals**: Pinned `executionMode`, `contractMode`, and `configGen` in both `submitToken` and `approvalToken`; bumped `configGen` on all mutating CLI subcommands.
- **P2 #2 · Fix Worker reconcile reporting**: Replaced `workers.listForSession` with `workers.listForParent` in `inspectReconcile` and included worker modified/OOB files.
- **P2 #3 · Non-owner `storageHealth` allow-list**: Restricted host paths, `.corrupt-*` backups, raw `lastWriteError`, `stores`, and `observationHealth` to verified live host owners; non-owner callers receive only safe status booleans and counts.

## 1.1.0 (2026-12-25)

正式发布 `dsh-orchestrator@1.1.0`：把严格模式的按轮次强停与工具隔离解耦下放给常规模式，补齐 UI/CLI 可用性、持久化宿主额度、四存储健康汇总、`inline` 契约支持与 Windows 测试隔离，并全面更新对外文档。

- **普通模式按轮次强停（`stopTurnOnGuardViolation`）与工具隐藏（`hideDisallowedToolsInPlan`）**：新增两项会话可覆盖策略（默认 `false`），可通过 UI 或 `/orchestrator guard-stop <on|off>`、`/orchestrator hide-plan-tools <on|off>` 开启。越界拦截后仅中止当前回合（取消排队调用、阻断后续步），下一条用户消息自动恢复，无需重启宿主；规划/终审阶段动态隐藏写入类与 CUA 工具（开启 `blockShellInPlan` 时一并隐藏 Shell），同时保留 `run_code` 不传入 `tools.restrict` 并在 Prompt 装配层过滤。专用 `createOnlyTarget` 严格路径保持 RC10 语义不变。
- **UI 与 CLI 可用性提升**：控制中心、输入框弹窗与右侧边栏均新增 `contractMode`（`off`/`record`/`on`）、`stopTurnOnGuardViolation` 与 `hideDisallowedToolsInPlan` 开关；右侧边栏新增只读 **契约账本与对账（Contract Ledger & Reconcile）** 卡片（支持一键复制对账 CLI 命令）；`/orchestrator status` 针对通过复核的 Owner 显示共享 `llm/stream` 额度摘要。
- **可选持久化宿主额度（`persistHostQuota`）与四存储健康汇总**：新增 `HostQuotaStore`（`<storageDir>/host-quota.json`），启用后跨重启保留 `used`/`blocked`/事件并在账本损坏时 fail-closed；统一 `store` / `telemetry` / `observations` / `contracts`（及可选 `quota`）的 `getHealth()` 与写入失败计数，并在卸载清理时输出警告日志（严格/限额测试模式保持零数字脱敏）。
- **拓宽契约模式与跨平台支持**：`contractMode: "on"` 现支持 `executionMode: "inline"`（固定由执行者承接）；`inspectReconcile` 合并隔离 Worker 修改文件统计；`prepareBashIsolation` 新增 Windows（`win32`）`pwsh` 原生环境变量与纯 CLI 旗标（`pytest`/`jest`/`vitest`/`c8`/`nyc`/`eslint`）隔离支持。
- **文档全面升级**：清理 `README.md`、`README_en.md`、`docs/INSTALL.md`、`docs/DETAIL.md`、`docs/CONFIG.md` 中的历史 `1.0.0-rc.10` 内部审阅警告，切换为正式 `v1.1.0` 安装与使用指南。

Official release of `dsh-orchestrator@1.1.0`: brings turn-scoped guard stops and read-only tool hiding into ordinary mode, adds UI/CLI controls, optional persistent host quota, unified 4-store health reporting, `inline` contract eligibility, Windows test isolation, and refreshed user-facing documentation.

- **Ordinary-mode guard stop (`stopTurnOnGuardViolation`) & tool hiding (`hideDisallowedToolsInPlan`)**: Two new session-overridable booleans (default `false`), controllable via UI or `/orchestrator guard-stop <on|off>` and `/orchestrator hide-plan-tools <on|off>`. Guard violations abort only the active turn (cancelling queued calls and blocking subsequent steps) and unlock automatically on the next user turn without restarting the host. Read-only Planning/Review dynamically hides mutating and CUA tools (plus shell tools when `blockShellInPlan` is enabled), skipping reserved `run_code` in `tools.restrict` while filtering it in prompt assembly. Dedicated `createOnlyTarget` strict mode stays untouched.
- **UI & CLI usability**: Added `contractMode` (`off`/`record`/`on`), `stopTurnOnGuardViolation`, and `hideDisallowedToolsInPlan` controls to Control Center, composer popover, and right sidebar; added read-only **Contract Ledger & Reconcile** sidebar card with copyable CLI command; `/orchestrator status` displays shared `llm/stream` quota for verified live owners.
- **Optional persistent host quota (`persistHostQuota`) & 4-store health**: Added `HostQuotaStore` (`<storageDir>/host-quota.json`) persisting `used`/`blocked`/events across restarts and failing closed on corruption; unified `getHealth()` and write-failure counters across `store`, `telemetry`, `observations`, `contracts`, and optional `quota`, with non-silent flush warnings in ordinary mode.
- **Broader contract mode & Windows isolation**: `contractMode: "on"` now supports `executionMode: "inline"` (always assigned to Executor); `inspectReconcile` surfaces isolated Worker file/OOB counts; `prepareBashIsolation` adds Windows (`win32`) `pwsh` env preambles and pure CLI-flag isolation for `pytest`/`jest`/`vitest`/`c8`/`nyc`/`eslint`.
- **Documentation refresh**: Replaced stale `1.0.0-rc.10` internal candidate banners across `README.md`, `README_en.md`, `docs/INSTALL.md`, `docs/DETAIL.md`, and `docs/CONFIG.md` with official `v1.1.0` guidance.

## 1.0.0 (2026-12-25)

正式发布 `dsh-orchestrator@1.0.0`（基于 RC10 验证通过的最终代码，基点 `6655a04`）。

- **P0 · 越界停止。** 仅 `createOnlyTarget` 专用模式：识别到当前批次越界即同步锁住本次插件生命周期的后续派发，尽力取消本轮。同修订落账成功才记 `paused` / `guard_violation`。`guard_stopped` 不算完成，须人工核对，不能撤销已启动的操作。
- **P1 · 角色与请求。** 严格模式只继承四个原生文件工具，本层按角色开放契约。移除旧交接及其催促，禁止子 Agent；换角须新步。步前核查工具与提示，流入口核查实际请求；须与 Agent 循环共用同一 `@deepseek-ai/dsh-llm` 实例。[专用宿主限制](docs/LIMITATIONS.md#strict-file-acceptance)
- **P2 · 额度。** 保留 12 个 RPC。通过所有者与双信号复核的 `getState` 可返回共享额度和最近 20 条脱敏内存事件；会话侧栏展示，状态命令只引路。不是审计日志或账单。[核对方法](docs/TASK-PROGRESS.zh.md)
- **验证结果。** 仓库检查与全量单测 `282/282` 通过；DSH `0.3.0-rc.5` 离线隔离容器反控验收 `20/20` 通过（含 `N5`/`N6a` 真实插件守卫强停与零工作区写入、`N6b` 两步五工具投影切换、`N7c` 31/32 步长程只读、`N7d` 脏表面拦截、`N8` 受控重试双占额、`N9a-limit` 额度门 `ORCHESTRATOR_REQUEST_LIMIT`）。

Official release of `dsh-orchestrator@1.0.0` (promoted from verified RC10, based on `6655a04`).

- **P0 · Violation stop.** Only in dedicated `createOnlyTarget` mode, a detected violation in the current batch synchronously locks further dispatch for this plugin lifetime and requests turn cancellation. Only a successful same-revision commit records `paused` / `guard_violation`. `guard_stopped` means incomplete. Inspect manually; started work cannot be undone.
- **P1 · Roles and requests.** In strict mode, inherit only four native file tools and offer contracts locally by role. No legacy handoff or nudges, no child Agents. Role changes require a new step. Check tools and prompts before the step and the actual request at stream entry. Use the Agent loop's own `@deepseek-ai/dsh-llm` instance. [Dedicated host limits](docs/LIMITATIONS.md#strict-file-acceptance)
- **P2 · Quota.** Still 12 RPCs. After owner and dual-signal rechecks, `getState` can include shared counts and up to 20 sanitized events in memory. The session sidebar shows them; status only points there. Neither an audit log nor a bill. [How to check](docs/TASK-PROGRESS.en.md)
- **Verification.** Repo checks and full unit test suite `282/282` pass; DSH `0.3.0-rc.5` isolated offline container acceptance `20/20` pass (including real plugin guard stop with zero workspace writes on `N5`/`N6a`, 2-step 5-tool projection switch on `N6b`, 31/32-step read-only run on `N7c`, dirty surface rejection on `N7d`, controlled retry double quota on `N8`, and `ORCHESTRATOR_REQUEST_LIMIT` gate on `N9a-limit`).

## 1.0.0-rc.10 (历史候选 / Historical candidate)

基点 `6655a04`。原本地 `1.0.0` 另行封存；本候选按 SemVer 排在它之前，不是自动升级。未发布、未安装、未经实机验证。

- **P0 · 越界停止。** 仅 `createOnlyTarget` 专用模式：识别到当前批次越界即同步锁住本次插件生命周期的后续派发，尽力取消本轮。同修订落账成功才记 `paused` / `guard_violation`。`guard_stopped` 不算完成，须人工核对，不能撤销已启动的操作。
- **P1 · 角色与请求。** 严格模式只继承四个原生文件工具，本层按角色开放契约。移除旧交接及其催促，禁止子 Agent；换角须新步。步前核查工具与提示，流入口核查实际请求；须与 Agent 循环共用同一 `@deepseek-ai/dsh-llm` 实例。[专用宿主限制](docs/LIMITATIONS.md#strict-file-acceptance)
- **P2 · 额度。** 保留 12 个 RPC。通过所有者与双信号复核的 `getState` 可返回共享额度和最近 20 条脱敏内存事件；会话侧栏展示，状态命令只引路。不是审计日志或账单。[核对方法](docs/TASK-PROGRESS.zh.md)

PM 最近一次离线单测 `282/282`（`161 + 121`）。此前的 39 项和 green9 合成组件检查曾通过，最终包由 PM 另验。以上均不是真宿主验证。真实 DSH + 进程内模拟适配器零外联、实机和发布须分关另获授权。

Based on `6655a04`. The separately archived local `1.0.0` has higher SemVer precedence. Do not expect an automatic upgrade. Not published, installed or live-tested.

- **P0 · Violation stop.** Only in dedicated `createOnlyTarget` mode, a detected violation in the current batch synchronously locks further dispatch for this plugin lifetime and requests turn cancellation. Only a successful same-revision commit records `paused` / `guard_violation`. `guard_stopped` means incomplete. Inspect manually; started work cannot be undone.
- **P1 · Roles and requests.** In strict mode, inherit only four native file tools and offer contracts locally by role. No legacy handoff or nudges, no child Agents. Role changes require a new step. Check tools and prompts before the step and the actual request at stream entry. Use the Agent loop's own `@deepseek-ai/dsh-llm` instance. [Dedicated host limits](docs/LIMITATIONS.md#strict-file-acceptance)
- **P2 · Quota.** Still 12 RPCs. After owner and dual-signal rechecks, `getState` can include shared counts and up to 20 sanitized events in memory. The session sidebar shows them; status only points there. Neither an audit log nor a bill. [How to check](docs/TASK-PROGRESS.en.md)

Latest PM offline unit run: `282/282` (`161 + 121`). The earlier 39 checks and green9 synthetic component checks passed previously. Final package checks are separate and pending PM verification. None establishes real-host behavior. Real DSH with a zero-network in-process mock adapter, live testing and publication require separate new approvals.

## Historical 1.0.0 local build (未发布 / unpublished)

- 沿用 RC9 程序，仅更新版本与文档。此构建未安装、未经实机验证。新增[从 0.9.0 或 0.9.1 升级、核验与恢复](https://github.com/godfatherqyx/dsh-orchestrator/blob/v1.1.2/docs/UPGRADE-1.0.0.zh.md)说明。两个[宿主限制](docs/CONFIG.md#host-only-config-fields)默认均关闭。
- **历史记录补充：** RC9 封存后在 DSH `0.3.0-rc.4` 上完成一次仅评审、无命令的文件任务，显示 `3/3` 已完成。越界工具虽被拒绝，整轮却未按约停止。该次例外不代表合规或修复。见[已知限制](docs/LIMITATIONS.md#strict-file-acceptance)。
- Same runtime as RC9; only the version and documentation changed. This build was not installed or live-tested. See [upgrade, verification and recovery from 0.9.0 or 0.9.1](https://github.com/godfatherqyx/dsh-orchestrator/blob/v1.1.2/docs/UPGRADE-1.0.0.en.md). Both [host controls](docs/CONFIG.md#host-only-config-fields) default to off.
- **Update to the historical record:** After packaging, RC9 completed one reviewer-only file task without commands on DSH `0.3.0-rc.4` (`3/3`). A prohibited tool was denied but the turn did not stop as required. The one-time exception establishes neither compliance nor a fix. See [known limitations](docs/LIMITATIONS.md#strict-file-acceptance).

## 1.0.0-rc.9 (未发布，仅供离线审阅 / Unreleased, offline review only)

- 禁止安装、覆盖现有环境、发送真实请求或发布。实机测试须另行授权，既往授权和豁免均不沿用。
- 三项通过离线检查：拒绝缺少可用 Shell 的契约检查；新增两个可选[宿主参数](docs/CONFIG.md#host-only-config-fields)，`maxHostModelAttempts` 限制本次插件生命周期内的模型调用尝试，`createOnlyTarget` 仅允许原生 `write` 排他创建指定文件。未实机验证，不替代上游限额、沙箱或审批。
- Do not install, overwrite an existing environment, send live requests or publish. Live testing requires fresh authorization. No prior permissions or waivers carry over.
- Three changes passed offline checks: reject contract checks without a usable shell and add two optional [host fields](docs/CONFIG.md#host-only-config-fields). `maxHostModelAttempts` caps model attempts for one plugin lifetime. `createOnlyTarget` restricts writes to exclusive creation of one target by native `write`. No live validation. These controls do not replace upstream limits, sandboxing or approval.

## 1.0.0-rc.8 (未发布，实机未完成全部验收 / Unreleased, live acceptance incomplete)

- 修复混合验收跳过终审和同轮进度丢失。[4+1 实机记录](docs/TASK-PROGRESS.zh.md)：终审批准后达到 `4/5`，仍待人工，未完成。仅评审项场景未确认完成结算。
- Fixed skipped final review of mixed items and loss of progress within a turn. The [4+1 live case](docs/TASK-PROGRESS.en.md) reached `4/5` after final approval, still awaiting human confirmation, not complete. The reviewer-only case did not establish verified completion and settlement.

## 1.0.0-rc.7 (未发布，实机未通过 / Unreleased, failed live testing)

单次实机接手中，模型自动切换成功，文件达标，但终审被跳过，同轮进度丢失。不可回退到 RC7。

In one live handoff, the model switched automatically and the file met requirements, but final review was skipped and progress was lost in the same turn. Do not roll back to RC7.

- **请勿安装。** 退回的文件须实改并重新终审；批准后、结算前发现文件变动，撤销批准并暂停。错写可能先落盘再冻结上报，不自动回滚，也不是沙箱隔离。
- 冷启动归档时，临时选模不授予写权限。旧方案失效且排队的新方案被拒时，模型切回规划者。真实文件测试须另获授权。[使用与回退](docs/UPGRADE.md)。
- **Do not install.** A returned file needs a substantive correction and fresh final review. A change detected between approval and settlement revokes approval and pauses the task. Out-of-scope writes may reach disk before the task is frozen and escalated. There is no automatic rollback or filesystem sandbox.
- During cold-start archiving, temporary model selection does not grant write access. If the first proposal becomes stale and the queued proposal is refused, routing returns to the Planner. Live file tests require fresh authorization. [Usage and rollback](docs/UPGRADE.md#english).

## 1.0.0-rc.6 (unreleased, historical candidate)

原候选后续只实测了一个纯文字场景。文件交付仍有已知阻断，不能作为生产回退目标；该结果不适用于 RC7。

Later live testing covered one text-only scenario on the original candidate. Known file delivery blockers rule it out as a production rollback target. This result does not apply to RC7.

- Match contract action descriptions to each role. For a text-only contract with no target files or checks, the Executor returns only the requested text and the host handles the handoff. Delivery is not approval.
- Keep the self-review block, escalation path and approval rules intact. Only an authorized final reviewer may issue a verdict. The host must still provide `remoteAccess`. At the time of the original RC6 handoff, live verification was pending.
- 契约终审保护（初次交接时待验证）：若宿主无法选定终审模型或缺少回交通道，任务暂停，不授予终审权限，也不计为已核验完成。RC5 实测未观察到这一情况。
- Contract final review safeguard (pending verification at initial handoff): if the host cannot select the final review model or has no handback channel, pause the task without authorizing final review or counting it as verified completion. This case was not observed in the RC5 smoke test.

## 1.0.0-rc.5 (unreleased, blocked after smoke testing)

- Declare `remoteAccess` as a required host service. Standard DSH `0.3.0-rc.4` Web and Desktop include it. The plugin does not activate if the host lacks it. Authorization and approval rules are unchanged.
- An RC5 smoke test reached the Executor, whose attempt to call `review` on its own work was blocked. The run ended before a valid handback or final verdict.

## 1.0.0-rc.4 (unreleased, blocked after independent QA)

- Independent QA passed for RC4. A subsequent standard-host test exposed a missing `remoteAccess` dependency declaration in the plugin, which caused owner access to be denied. The RC4 results do not cover RC5.

- Only the host owner can change global settings or model pricing. Session access alone does not authorize either write. Contract mode still defaults to `off`.
- Add a bilingual permission message. Use consistent Chinese step and Shell labels and a neutral example model ID.
- Keep the S1 test child's environment minimal. Only propagate `ELECTRON_RUN_AS_NODE=1` when the parent is Electron in Node mode. Refuse to launch a detected Electron executable without that flag. RC4 passed 540/540 tests on each of standalone Node 22 and Electron's Node 24; these checks do not establish host compatibility.
- Review [permissions, peer warnings and rollback risks](docs/UPGRADE.md#english) · [权限、依赖提示与回退风险](docs/UPGRADE.md). Do not expose a 0.9.1 rollback to untrusted remote users. Real-model workflows, multi-account Gateway, Windows/Linux hosts and long-running stability remain unverified.

## 1.0.0-rc.3 (unreleased, independent QA: conditional GO for pre-release checks only)

- The RC3 result does not apply to RC4. Independent QA reported 535/535 tests passing on standalone Node 22.23.5 and five S1 failures on Electron's Node 24.22.3 (RES-004). Four missing-peer warnings were observed in the RC3 isolated profile (RES-005).

- Bind Remote checks to the current Cordis invocation, including filtered lists and exports. Share mutation queues, never caller identities. Suppress provider errors after revocation.
- Return the canonical session key in the snapshot so the client can confirm mode and ordinary setting updates without trusting an uncorrelated response. Do not persist an extra identity field.
- Translate verification states in both session views and clarify who decides reviews and what to do when work pauses. Document removal checks without promising link cleanup.

## 1.0.0-rc.2 (internal review baseline, not released)

- Recheck session access at queued work and asynchronous response boundaries. Suppress restricted details and late telemetry. A confirmed save is distinct from an unknown outcome.
- Localize task stages, rework and mode notices. Verify previous results before resending interrupted work; inspect deliverables after completion.
- Rehearse [upgrade and rollback from 0.9.1](docs/UPGRADE.md#english) · [升级与回退](docs/UPGRADE.md). No change to default contract mode.

## 1.0.0-rc.1 (internal review baseline, not released)

- Inspect verified item counts and outstanding reviews in the session sidebar or with `/orchestrator status`. Contract mode remains off by default.
- Distinguish uncertain mode changes from confirmed saves with inaccessible details. Guard against stale responses when changing sessions.
- Reject overlapping handoffs on the same controller and parent session. Check activity and completion notices before resending; this is not durable deduplication.
- Recheck dependent comparisons after their baseline changes. Do not reuse a successful subcommand after a retry with unknown outcome.

## 0.9.1

- **Foreground checks**: Plan eligible single `npm test` Jest coverage checks before binding. Protect pre-existing reports, preserve coverage thresholds, and distinguish refused dispatch from a test failure. A blank check is not permission to execute a later command.
- **Command permission**: Stop if a supported Jest plan requires flags the user explicitly forbade. A refused or expired plan does not authorize falling back to the original command or another shell invocation in that task.
- **Known limitation**: After scope-only approval, late binding of `npm test` with explicit coverage and cache directories is not supported by the Jest planner. A refusal means no test ran. See [how to re-plan](docs/LIMITATIONS.md#contract-mode-contractmode).
- **Delivery**: Check artifact type, freshness, coverage evidence and unexpected files including Git-ignored output. A successful process cannot by itself verify the task. See the [scope and rollback notes](https://github.com/godfatherqyx/dsh-orchestrator/blob/v1.1.2/docs/UPGRADE-0.9.1.zh.md). The default remains `off`.

- **Controlled escalation & slim contract protocol**: Added `action: "escalate"` with pre-OOB/in-flight/active-writer guards and conservative revision carry-over (`carryOverOnRevision`); slimmed `orchestrator_contract` via role-scoped `tools.include`, controller-bound identity/revision checks, and compact `submit` (`plan / targets / verify / replanIf`).
- **Verification split & ledger hardening**: Split verification into `machine / reviewer / human` (`verifyBy`), fixed O8/O10 spin/late-check edge cases, rejected unreferenced `after` checks while enforcing `unverifiedAfterChecks` in `decide()` Priority 8, bound input digests per check, and blocked `escalate` on unresolved `TOOL_OUTCOME_UNKNOWN` or `background_running` side effects.

## 0.9.0

- **Contract & Evidence Verification (`contractMode: off | record | on`, default `off`)**:
  - Added `contractMode` policy switch (`src/config-fields.js`, `src/storage.js`, `docs/CONFIG.md`, `/orchestrator contract <off|record|on>`). `off` and `record` are byte-equivalent on prompts, tool admission, routing, approvals, and final reviews, while `record` writes isolated attribution logs to `<storageDir>/observations/<sessionId>.jsonl`.
  - Added `src/contract.js`, `src/evidence.js`, `src/decision.js`, and `src/contract-store.js` (`<storageDir>/contracts/<sessionId>.json`) for grounded requirements, SHA-256 baseline/post-verify tamper detection, frozen `tools/result` + async `agent/turn-stopping` hooks, and 10-priority single-action `decide(snapshot)` settlement.
  - Preserved `telemetry.json` (`version: 1`) and `telemetry.json.wal.jsonl` wire format untouched; updated `completedTurns` / `costPerCompletedTurn` labeling for accuracy.

## 0.8.6

- **Inline `wait_agent` Deadlock Guard (`src/protocol.js`, `src/state-machine.js`, `src/host-wiring.js`)**: Blocked `wait_agent` during inline `executing` phase unless a real background subagent was spawned in that execution turn, and clarified inline handoff output (`YOU are now the Executor ... do NOT call wait_agent`) so lightweight Executors never hang waiting for a non-existent worker.
- **Isolated Worker Polling & Preemption Guard**: Blocked `wait_agent` in `planning` phase while Orchestrator isolated Worker(s) are running (when no unmanaged subagent exists), refused `mode: "self"` and `inline` handoffs while an isolated Worker is still active in the workspace, and tightened isolated handoff/resume messages to instruct ending the turn immediately for automatic completion delivery.

## 0.8.5

- **Read-only Shell Guard Wrapper Unwrapping (P1)**: `extractWrappedShellCommands()` and `extractSshRemoteCommand()` now run `unwrapCommandTokens()` before inspecting the command head, closing bypasses with leading env assignments (`CI=1 bash -c ...`) or wrappers (`timeout`, `nohup`, `nice`, `time`, `sudo`, `ionice`, `command`).
- **Tighter Subcommand & Write Allow-Lists (P2)**: Blocked `sort -o`, `uniq` 2-file output, `yq -i`, quoted `sed` `w`/`e` writes, quoted `awk` redirection/`system()`, `git remote` mutating verbs (`add`/`remove`/`set-url`/etc.), mutating `gh`/`go`/`cargo` subcommands, and `npm`/`pnpm`/`yarn` `exec`/`dlx`/`pkg set`/arbitrary `run` scripts.
- **Scoped `final_review` Verification Pass-Through (P3)**: Added `isSafeFinalVerifyCommand()` so `final_review` only passes through safe test/lint/typecheck/build-check runners matching `verifyCommand` (blocking package installers like `npm ci` or `--write`/`--fix` formatters) and logs `final_verify_passthrough` in session history.
- **Benchmark Reporting Transparency (P5)**: Updated `README.md` / `README_en.md` benchmark tables with measured plugin versions (`v0.8.2`/`v0.8.3`), explicit `n = 1` sample-size disclosure, and cost-per-passed-task comparisons alongside Arm B.

## 0.8.4 — Counterfactual Verbosity Calibration & Shell Guard Edge Cases

- **Counterfactual Ledger Calibration (`src/pricing.js`)**:
  - Added cross-model output verbosity & cache-hit calibration in `calculateOrchestratorSavings()`: when `>= 3` Planner steps with output exist, counterfactual Executor output is capped at `1.5×` observed Planner average output, and Executor steps with lower cache hit than the Planner's own steady-state hit are normalized to the Planner's steady cache hit rather than penalizing a concise Planner for a verbose/cold-cache cheap Executor.
- **Read-Only Shell Guard Edge Cases (`src/protocol.js`)**:
  - Allowed POSIX `command -v` / `command -V` lookup-only probes (while still unwrapping and checking `command <cmd>`), `uv python list|find|dir`, and shell `exit` / `return` keywords.

## 0.8.3 — Benchmark-Driven Governance, Shell Guard & Verify Matching Fixes

Six high-impact fixes derived from two full 12-task benchmark rounds (`qwen4-max` + `qwen3.8-flash` and `hy4std` + `hy4flash-free`, zero new config keys):

- **Isolated Worker Wave Step Reset (`waveSteps` & `maxWorkerResumes`)**: `markResumed()` now resets per-wave step/call/error counters (`waveSteps`) while preserving cumulative `steps` for telemetry, preventing resumed Workers from immediately hitting the 50-step ceiling on step 51 (with a 3-wave resume cap).
- **Read-Only Shell Guard & `final_review` Verify Pass-Through (`src/protocol.js`)**: Fixed heredoc body scanning (`python - <<'EOF'`), `for`/`select` loop headers, `env -u`/`-C`/`-S` flag arguments, `export`/`unset`/`arch`/`od`/`nl`/`seq`, `git` global options (`-C`, `-c`, `--version`), `uv` read-only subcommands, and read-only `npx` test/lint/typecheck tools (`tsc`, `jest`, `vitest`, `ava`, `tsd`, `eslint`, `prettier --check`); additionally allows commands matching `verifyCommand` during `final_review` so Planners never spawn expensive workarounds just to run verification.
- **Safe `verifyCommand` Normalization & Deleted Temp File Filtering**: `matchVerifyCommand` safely normalizes exit-code-preserving `2>&1`, `2>/dev/null`, and trailing `&& echo ...` markers (while flagging trailing `| tail`/`| head` pipes as `unconfirmed` instead of `not-observed` and still rejecting extra mutating subcommands); `outOfBoundsFiles` filters out temporary files already deleted from an existing `workspaceRoot`.
- **High-Context Auto-Isolation Priority & Escalating Planning Nudges**: In `executionMode: "auto"`, context `>= 100K` takes precedence over `mode: "inline"` hints; `maxPlanNudgesPerPhase` defaults to `5` with an `URGENT` escalation at step `>= 15`; `mode: "self"` schema explicitly guides 1–3 line scope notes instead of multi-thousand-char plans.
- **Worker Shell-Scripted Edit Tracking**: `IsolatedWorkerRegistry` counts mutating shell calls (`shellWriteCalls`) so bulk script edits do not trigger false `0 files` / `missedTargetFiles` alarms in `final_review`.

## 0.8.2 — Capsule Economics Fix, Self-Execute Scope Guardrail & Docs/Test Hardening

- **Conversation Capsule `pairEconomics` Fix (`evaluatePairEconomics` & `remote.js`)**:
  - Free-Executor pairs (e.g., an unpriced Planner paired with a free Executor such as `hy4flash-free`) now return `matched: true, isFreeExecutor: true` instead of disappearing.
  - Unpriced paid pairs return explicit `unpricedModels` hints rendered in the capsule badge (`pair.unpriced`).
  - Deduplicated concurrent `getCatalog` + `getState` host cost loading and returned fresh `pairEconomics` directly from `updateSession`, `resetSession`, and `forceHandback`, eliminating stale capsule advice after switching models.
- **Planner Self-Execute (`mode: "self"`) Runtime Scope Guardrail**:
  - Tracks distinct files edited and steps taken during a `mode: "self"` planning turn and injects a one-time `[orchestrator: self-execute scope notice]` (plus `planner_self_scope_warn` history) if edits exceed `5` files or `12` steps.
- **Test Integrity Regex & Governance SSOT**:
  - Expanded `TEST_FILE_RE` in `src/policy.js` to cover Go (`*_test.go`), Python (`test_*.py`, `*_test.py`), Java/Kotlin/C# (`*Test.*`, `*Tests.*`, `*Spec.*`), and Ruby (`*_spec.rb`, `*_test.rb`).
  - Consolidated internal classification/anti-thrashing thresholds into `GOVERNANCE_DEFAULTS` in `src/policy.js` and replaced hardcoded export version `'0.8.0'` in `src/export.js` with `package.json` version.
- **Docs, Contributor Guide & CI Drift Guard**:
  - Synced `README.md`, `README_en.md`, `docs/DETAIL.md`, `docs/LIMITATIONS.md`, and `CONTRIBUTING.md` (`12` typert RPCs, `client-src/` build workflow), marked `client.js` as `linguist-generated=true` in `.gitattributes`, and upgraded `scripts/check-docs.mjs` to enforce version/mode/contributing consistency.

## 0.8.1 — Planner Intelligence & Anti-Thrashing Execution Governance

Planner intelligence and anti-thrashing execution governance (zero new config keys or UI complexity):

- **Smart `auto` Mode Classification (`resolveExecutionMode`)**: `mode: "auto"` now deterministically selects `inline` for compact scope (`<=4` target files, `<2,500`-char plan, normal context) and escalates to `isolated` for `>=5` files, `>=2,500`-char plans, or high context (`>=100K`).
- **Planner Self-Execute (`mode: "self"`)**: Planners can claim a turn directly via `orchestrator_handoff_to_executor({ mode: "self", ... })` for subjective aesthetic/UI taste, creative copy, exploratory design, or tiny `<=5`-file tweaks — unlocking file/shell tools for that single turn without weakening the Read-Only Guard on subsequent turns.
- **Anti-Thrashing & Isolated Worker Governance**: Added single-file repeated micro-edit tracking (`>=8×` edits) and 1-tool serial loop auditing (`evaluateExecutionEfficiency`), built-in `45`-step Inline efficiency checkpoints, and runtime Isolated Worker pacing/wrap-up steers (`25`/`40` steps) plus a `50`-step hard cap (`interruptByUser`).
- **Skeptical Evidence-First Review & Prose `verifyCommand` Fallback**: Fixed `planningStepsInPhase` not resetting on Isolated dispatch/settlement (preventing `[planning nudge]` collisions during `[plan review]`); classified natural-language `verifyCommand` strings into `criteria-only` evidence; and upgraded Isolated `final_review` notices to require spot-checking actual workspace diffs/outputs instead of trusting Worker self-reports.

## 0.8.0 — Credible Ledger, WAL Crash Recovery, Guardrails & Empirical Track Records

- **Crash-proof persistence & worker reconciliation**:
  - Added append-only JSONL WAL (`telemetry.json.wal.jsonl`) to `TelemetryStore` with startup replay, deduplication, corrupt-tail tolerance, and automatic compaction so un-flushed steps survive hard crashes.
  - Persisted running `activeWorkers` and `reworkTurns` in `state.json`; `reconcileColdRestart()` now probes `ctx.subagents` to reattach live workers or mark interrupted ones (`interrupted_restart`) instead of losing them.
- **Anti-pitfall guardrails & quality loops (`src/policy.js`)**:
  - **Closed two cold-start leaks**: `direct_exit` back to Planner at `>= 100K` auto-slims via cheap Executor first; KV-cache cooling (`>= 5m` idle at `>= 100K`) surfaces a subtle Composer slimming prompt.
  - **Final-review audits**: Plan Coverage (`missedTargetFiles` + `outOfBoundsFiles`) and **Test Integrity Alert** (`touchedTestFiles` / `undeclaredTestFiles`) are injected into `final_review` and surfaced in the Side Pane.
  - **Suggested verify command, Worker split advice, Stall breaker & Clean-slate brief**: auto-detects repo test commands (`package.json`, `pyproject.toml`, `composer.json`, `go.mod`, `Cargo.toml`, `Makefile`), warns when `>= 8` files are packed into 1 Isolated Worker, detects stall/rework loops, and generates a deterministic de-noised handoff brief (`/orchestrator brief` / `generateBrief`).
- **Credible ledger, subscription mode, budgets, track records & export (`src/pricing.js`, `src/export.js`, `src/remote.js`)**:
  - Added `orchestrationTaxUsd` (`switchTaxUsd + reviewerUsd + reworkUsd`), `costPerPassedTurn`, empirical `evaluatePairEconomics`, `billingMode` (`auto` / `api` / `token-plan` / `free`) with `quotaSavedSteps`, soft per-session budgets (`sessionBudgetUsd`, `sessionBudgetPlannerSteps` / `/orchestrator budget`), empirical `pairTrackRecords` leaderboard, and 1-click JSON/CSV export (`/orchestrator export` / `exportReport`, 12th RPC).
- **Modular client architecture & Golden Replay tests**:
  - Split `client.js` into `client-src/01..09*.js` + `locale/{en,zh}.json` assembled deterministically by `scripts/build-client.mjs` (`--check` enforced in `npm run check`), and added `tests/policy-and-wal.test.mjs` and `tests/golden-replay.test.mjs`.

## 0.7.0 — Zero-friction cost guardrails, out-of-bounds fixes & beginner UX

- **Out-of-bounds false-positive fixes**:
  - Captured session `cwd` as `workspaceRoot` and passed it into `computeOutOfBoundsFiles`, `findOverlappingTargets`, and tool-call path normalization so relative `targetFiles` and absolute `file_path` arguments match cleanly without false alarms.
  - Added per-activation `turnModifiedFiles` tracking in `IsolatedWorkerRegistry`; `resumeWorkerId` clears `turnModifiedFiles` on each rework wave so narrowed `targetFiles` no longer flag earlier waves' legitimate edits as out-of-bounds.
- **Silent beginner cost guardrails**:
  - **Long-context tier cliff guard**: automatically clamps idle compaction threshold to 80% of a model's long-context pricing tier (e.g. `272K` / `200K`) and runs cheap-Executor compaction before expensive Planner steps cross the 2× pricing cliff (`cliff_compact`).
  - **Context-aware Auto → Isolated upgrade**: in `executionMode: 'auto'`, handoffs at `>= 100K` context automatically prefer clean `Isolated Workers` (`spawn`) when available (gracefully falling back to `inline` if unavailable).
  - **Auto-slim before mid-chat Planner switch**: `updateSession` automatically runs `compactSessionNow()` on the cheap Executor before switching to a new Planner when context is `>= 100K` (unless `preSwitchCompact: false`).
  - **One-click history slimming**: added `compactSession` RPC (10th Typert method), `controller.compactSessionNow()`, and `/orchestrator slim` command.
- **Per-segment counterfactual savings & beginner-friendly UI**:
  - Upgraded `calculateOrchestratorSavings` to anchor each step against the active Planner model at that point in the session timeline instead of retroactively repricing historical expensive-Planner steps at a cheaper model selected later.
  - Added plain-language 3-button intent row (`🧠 Orchestrated` / `⚡ Quick Fix (1×)` / `🚀 Fast Direct`), one-click **Slim History** banner, pre-switch cold-prefill guard card (`Use Quick Fix` / `Slim & Switch` / `Switch Anyway`), and plain-language **Savings Tip** banner in Impact & Sessions.

## 0.6.0 — Host-contract fixes, guard overhaul, telemetry & UI hardening

- **Host-contract & Isolated Worker fixes**:
  - Fixed `subagents.startActivation` parameter (`prompt` instead of `content`) so Isolated Workers launch cleanly on DSH `0.2.2-rc.2`.
  - Isolated `origin: 'subagent'` children across **all** controller hooks (`checkGuard`, `onPreStep`, `onTurnStopping`, `onAgentStatus`, `isToolAdmitted`, `getPromptSection`, `stabilizePromptAssembly`) while keeping ordinary historical session forks (`origin` unset) orchestrable.
  - Unified `stopReason` settlement (`completed`, `aborted`, `error`, `max-tokens`, `refusal`) with idempotent single-history-entry emission; `resumeWorkerId` now enforces `maxParallelWorkers` & target/modified-file overlap checks and updates `targetFiles`/`verifyCommand`; Isolated Worker turns now trigger parent final review and record `completedTurns`.
  - `tools/post-execute` now captures structured foreground Bash `exitCode`, `signal`, and `timedOut` so nonzero exits (`isError: false`) fail verification, trigger `smart` review, and withhold `firstPassTurns`.
- **Security, persistence & concurrency**:
  - Hardened `sessions` & `telemetry.sessions` against `__proto__`/`constructor`/`prototype` pollution (`Object.create(null)`, `isValidSessionId`, `Object.hasOwn`).
  - Fixed full-store eviction in `ensureSession`, backed up corrupt `state.json`/`telemetry.json` to `.corrupt-<ts>` (refusing to overwrite newer versions), added text length caps, and serialized per-session RPC mutations so concurrent save failures never cross-corrupt memory and disk.
  - Made `forceHandback` select-before-commit atomic; added `Promise.race` timeout + `(turnSeq, configGen, expectedPhase)` re-validation to idle compaction; stopped running Workers on disable/dispose and required host interrupt support in `stopWorker`.
  - Capped `maxFinalReviewRounds` for **both** dedicated Reviewer and Planner self-review; ensured switching execution mode does not interrupt active `executing`/`reviewing`.
- **Read-only guard & telemetry/UI accuracy**:
  - Upgraded `detectMutatingShellCommand` with structural segment/wrapper unwrapping (`if`/`for`/`(...)`/`{...}`/`env`/`command`/`nohup`/`timeout`), pipe-to-shell detection, and a read-only command allow-list; fail-closed unparseable shell tool args.
  - Counted billed `assistant/attempt` retries and stream-only `assistant/message` usage while separating logical `stepCount` from `attemptCount`; unified `runtimeCostsByKey`, per-session cache/switch aggregation, round-trip break-even calculation (server-authoritative), `approximate` prefix-match flags, `/orchestrator usage` parent-child parity, `getTelemetry` `cacheMetrics`, and independent global vs per-session client refreshes.
- **CI, host-wiring tests & docs**:
  - Extracted `src/host-wiring.js` with FakeCordisHost contract tests (`tests/host-contract.test.mjs`), added per-file `scripts/check-syntax.mjs`, trimmed screenshots from npm `files`, expanded CI to Linux/macOS/Windows + `npm run smoke`, and synced all documentation.

## 0.5.1 — Cordis v4 `static inject` hotfix

- **Fixed `/api/orchestrator/*` HTTP 404**: restored Cordis v4 array syntax (`static inject = ['agents', 'llm', 'tools', 'systemPrompt']`) in `index.js` — Cordis v4 `Inject.resolve()` treats object keys (`{ required, optional }`) as literal required service names, which stalled `OrchestratorService` startup. Optional services (`compaction`, `subagents`, `remoteAccess`, `userQuestions`) continue to resolve dynamically via `ctx.get(...)` and reactive `ctx.inject(['subagents'], ...)`.
- **Hardened `scripts/smoke-host.mjs`**: asserts array `static inject` and `ctx.get(...)` optional service access to prevent regression.

## 0.5.0 — Isolated Workers, parent-child telemetry, compaction inject fix & simplified UI

- **Isolated Worker execution (`spawn` + warm rework)**: added `executionMode` (`auto` / `inline` / `isolated`) and `maxParallelWorkers` (`1..5`). In `isolated` mode, Planner delegates self-contained tasks to clean `ctx.subagents` (`spawn`) Workers without switching the parent model (zero Planner switch tax), enforces `maxParallelWorkers` and `targetFiles` overlap checks, supports `resumeWorkerId` follow-up fixes via `sendMessage` reusing the Worker's warm KV cache, and exposes `stopWorker` (RPC, UI button, and `/orchestrator stop-worker`).
- **Parent-child telemetry merging**: `TelemetryStore` and `src/remote.js` automatically associate child sessions via `parentSession` and fold child Worker steps, cache metrics, and costs into the parent session's Impact & Sessions views.
- **Fixed Cordis `optional inject` wiring (superseded by `v0.5.1`)**: originally declared `compaction`, `subagents`, `remoteAccess`, and `userQuestions` in `static inject.optional` (reverted to array `static inject` + `ctx.get(...)` in `v0.5.1`), and surfaced live `hostCapabilities` in UI & `/orchestrator status`.
- **Modified-file tracking & out-of-bounds review**: tracks files edited via `edit`/`write`/`apply_patch`, surfaces them in `[plan review]` and the right sidebar, and triggers `smart` final review automatically whenever edits fall outside `targetFiles`.
- **Streamlined progressive-disclosure UI**: redesigned Control Center with a 3-step onboarding guide, 3 one-click scenario presets, execution mode cards, host capability health pills, and collapsible advanced drawers; simplified Composer popover; upgraded right sidebar with next-turn forecast, 200K+ switch-tax warning, and live Isolated Worker cards.
- **Host smoke verification**: added `scripts/smoke-host.mjs` (`npm run smoke`) to verify optional host service wiring, all 9 Typert RPCs, and the full Isolated Worker lifecycle.

## 0.4.0 — Direct Executor, native compaction, fallback routing, right sidebar & atomic hardening

- **Direct Executor mode**: added sticky and single-turn (`direct` / `once`) mode in the same session with zero system-prompt/cache mutation, two-layer stuck escalation (`orchestrator_handback_to_planner` + automatic failure-loop circuit breaker), and honest `single` accounting excluded from counterfactual savings.
- **Native host idle compaction & `fallbackExecutor`**: replaced model-callable `compress` steering with DSH `ctx.compaction.compactNow()` on `idle` before switching back to Planner, and added `fallbackExecutor` auto-failover on upstream turn errors plus seamless mid-execution manual Executor swap resume.
- **Per-session right sidebar & header utility button**: registered native `sidebarRightTabs` (`dsh-orchestrator`), `sidebar.right.pane.tab`, conversation top-right utility icon button, and Composer popover shortcut for live phase/mode/cost/timeline control.
- **Upgraded `smart` review & verification matching**: triggers on unobserved/failed `verifyCommand`, `>= 3` unverified writes, or `handoff.review: "required"|"skip"`; `verifyCommand` now supports safe subcommand-subset coverage (splitting top-level `&&`/`;`, ignoring `cd`).
- **Atomic model switching & KV-cache/storage hygiene**:
  - Unified all `agent.model.select()` transitions through `_trySelectModel` with strict select-before-commit semantics so failed model switches never leave `executing`/`reviewing`/`direct` half-committed.
  - Hardened read-only shell guard with recursive unwrapping (`bash -c`/`sh -c`/`eval`/`xargs`/`find -exec`), command substitution (`$(...)` / backticks), expanded Python/Node/Ruby/Perl rules, `git stash`/`pull`/`clone`, `find -delete`, and PowerShell cmdlet/alias rules.
  - Removed `reasoningEffort` from `buildProtocolSection` so effort tweaks no longer invalidate prompt prefixes.
  - Avoided creating empty unused session records on `agent/created`, pruned unused shells first, stripped `history`/`activePlan` from `listSessionsSummary()` (with on-demand fetch in `SessionsTab`), and scoped store rollback snapshots in `src/remote.js`.
  - Fixed RPC session isolation, JSON `tool/call.arguments` parsing, `agent/inbox/claimed` turn-boundary resets, Reviewer counterfactual pricing, single-turn `firstPassTurns` settlement, persistence error rollback, and documentation alignment (`docs/INSTALL.md`, `docs/LIMITATIONS.md`).

## 0.3.3 — Optional dedicated Reviewer & per-role-model token breakdown

- **Optional dedicated Reviewer model**: added an optional `reviewer` route (Control Center, Composer popover, host fallback `reviewerProvider`/`reviewerModel`/`reviewerReasoningEffort`, and `/orchestrator reviewer`) that replaces only the Final Review step (`reviewing` phase with read-only guard, pragmatic diff/verification review prompt, direct fix handoff back to Executor capped at 2 review rounds, pre-return compaction support, and a UI linkage hint when `finalReview === 'off'`).
- **Per-role × per-model token & cost breakdown**: `summarizeSteps` and `calculateStepsCost` now aggregate `byRoleModel` (merging multiple reasoning efforts of the same `provider/model` into one row with effort tags), surfaced in **Impact**, **Sessions & Timeline** (including purple Reviewer waterfall/legend), and `/orchestrator usage`.
- **Follow-up hardening**: `DebouncedNumberInput` ignores empty drafts and unchanged blurs; host repair errors (`TOOL_OUTCOME_UNKNOWN` / `TOOL_NOT_STARTED`) do not increment error-failover streaks; `getCatalog().routeStatus` reflects saved global routes including `reviewer`.

## 0.3.2 — Correctness and consent hardening

- **Client pricing**: removed the duplicated `resolveClientPricing` logic; the client now reads `mObj.pricing` computed by the server, eliminating the `Number(x)||0` / `!x` drift. Invalid pricing rates now show an inline error instead of silently returning.
- **Unpriced warning**: SessionsTab now surfaces a per-session unpriced-model warning (Impact already had a global banner).
- **Testability**: extracted the 8 typert remote method implementations into dependency-free `src/remote.js`; `index.js` delegates with gateway-safe signatures. Added real execution tests for all 8 methods (including `getTelemetry` with steps, `unpricedModels` propagation, `__proto__` rejection, error paths).
- **Regressions**: added a tool-admission stability test across all phases including disable; added a client inject-contract test explaining service-name vs package-name layers.
- **Repo hygiene**: added `CONTRIBUTING.md`, issue/PR templates, compatibility matrix and npm naming note to both READMEs; `check-docs` now verifies required docs are packaged.
- **Approval gate**: fails closed when no answerer exists; `NO_PROVIDER` is no longer reported as user cancellation; the awaited approval is discarded if the abort signal, session record, routes, handoff budget, or user-turn counter changed in the meantime.
- **Route consent**: `custom` and `unverified` routes both require an explicit `--custom` (CLI) or `confirm<Role>Custom` (remote) before persisting; a provider whose model listing failed is `unverified` rather than silently rejected or silently accepted. Known models are normalised to the catalog's canonical id, and unchanged stored routes are not re-validated.
- **Verification evidence**: only an exact shell-command match on one call id is associated; host repair results (`ToolOutcomeUnknownError` / `ToolNotStartedError`) mean unknown, not failed; an unconfirmed outcome is never reported as success; a new user turn clears prior evidence; status is exposed in the session list and panel without injecting raw commands into prompts.
- **Recommendations**: the composer suggestion only appears when both routes are unset, and saving suggested routes as global defaults is a separate action that does not enable orchestration.

## 0.3.1 — Engineering hardening

- **Fixed**: `getTelemetry(sessionId)` threw `ReferenceError` because `computeSteadyStateHitRate` was used but not imported; the UI silently swallowed the error, leaving Sessions telemetry blank.
- **Fixed**: `finalReview` config schema was `z.boolean()` while storage/UI used `'smart'|'always'|'off'`; the schema now accepts both canonical strings and legacy booleans.
- **Fixed**: `resetSessionOverrides` did not clear `compactBeforePlannerTokens` / `failoverConsecutiveErrors`; overrides are now derived from a single field table.
- **Fixed**: `validateRouteAvailable` now checks the model's supported thinking efforts when a catalog is available, and the "suggested pair" is suppressed when only one model exists.
- **Fixed**: cold restart resets a persisted `executing` phase to `planning` with an audit entry (runtime counters are not persisted).
- **Hardened**: stored pricing overrides reject `__proto__` / `constructor` / `prototype` keys and use a null-prototype map.
- **Hardened**: Planning shell guard also detects `ed`/`ex`, `awk -i inplace`, `ruby -i`, and `git config --global/--local/--system`.
- **Honesty**: unpriced models are surfaced in the Impact panel; `DETAIL.md` documents all counterfactual assumptions; `LIMITATIONS.md` added.
- **UI**: telemetry errors surfaced as a banner; monotonic sequence guards prevent stale responses overwriting newer state; numeric inputs debounced; auto-refresh 5s → 15s and skipped when the tab is hidden; RPC calls have a 15s timeout.
- **Manifest**: added `engines.dsh`/`engines.node`, relaxed the typert peer range, removed the ineffective `dsh.compatibility.dshReleases`, added `scripts.check` and CI workflow; locale metadata now uses the official `meta.*` shape with `meta.detail`.
- **Tests**: added real RPC/Route/config/cold-restart/static-import/unpriced-propagation tests; added `scripts/check-docs.mjs` doc-vs-code consistency guard.

## 0.3.0

- Fast-failover after N consecutive Executor tool errors, first-pass rate tracking, structured handoff (`targetFiles`/`verifyCommand`/`replanIf`), pair-economics guard.

## 0.2.3

- Fixed switch-token display and steady-state cacheWrite counterfactual; effort/role switch detection.

## 0.2.2

- Executor pre-return compaction before Planner; stronger batching nudges.

## 0.2.1

- Smart final review, switch-tax-adjusted savings, transparent cache metrics.

## 0.1.0

- Initial Planner ↔ Executor single-session orchestration with handoff tools and impact panel.
