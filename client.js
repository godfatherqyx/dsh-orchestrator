/**
 * DSH-Orchestrator — Client UI (Operate-mode web bundle).
 *
 * 1. `conversation.input.left` composer chip + Portal popover for per-session
 *    Planner ↔ Executor model & thinking effort configuration.
 * 2. Sidebar Control Center (`dsh-orchestrator`) with 4 focused surfaces:
 *    - Control Center (Overview): model routes, thinking efforts & policies
 *    - Impact: counterfactual savings, offload rate & KV-cache analytics
 *    - Sessions & Timeline: master-detail inspector with step waterfall & event rail
 *    - Models & Pricing: auto-discovered catalog with thinking efforts & editable rates
 */
window.__ModuleLoader__.load({
  id: 'dsh-orchestrator',
  factory(require) {
    const React = require('react')
    const ReactDOM = require('react-dom')
    const h = React.createElement
    const { useState, useEffect, useMemo, useRef } = React
    const createPortal = ReactDOM && ReactDOM.createPortal

    const NS = 'orchestrator'
    const PANEL_ID = 'dsh-orchestrator'
    const RIGHT_TAB_KIND = 'orchestrator'

    const en = {
      panel: 'Orchestrator',
      tagline: 'High-tier Planner orchestrates low-tier Executor in one session',
      refresh: 'Refresh',
      refreshModels: 'Refresh Models',
      loading: 'Loading…',
      error: 'Error',
      close: 'Close',
      off: 'Off',
      on: 'On',
      planning: 'Planning',
      executing: 'Executing',
      reviewing: 'Reviewing',
      direct: 'Direct',
      directOnce: 'Direct (1 turn)',
      'mode.label': 'Session Mode',
      'mode.orchestrated': 'Orchestrated',
      'mode.direct': 'Direct Executor',
      'mode.directOnce': 'Direct 1 Turn',
      'mode.directHint': 'Simple tasks stay on Executor with zero prompt/cache overhead (tracked as Single; auto-escalates if stuck).',
      planner: 'Planner Model',
      executor: 'Executor Model',
      fallbackExecutor: 'Fallback Executor (Optional, 429/error failover)',
      'fallbackExecutor.none': 'None (manual recovery)',
      'fallbackExecutor.hint': 'Auto-resumes active plan if primary Executor fails with 429 / upstream error.',
      'executor.effortHint': 'Tip: High/max thinking effort on Executor slows each step ~3×; default or medium is usually faster for implementation.',
      reviewer: 'Reviewer Model (Optional Final Review)',
      'reviewer.sameAsPlanner': 'Same as Planner (default)',
      'reviewer.offHint': 'Final review is currently Off — switch it to Smart or Always for the Reviewer model to run.',
      'reviewer.hint': 'Only replaces the model used for Final Review; Planning & handback still use Planner.',
      effort: 'Thinking Effort',
      effortDefault: 'Default',
      effortFixed: 'fixed',
      effortNone: 'No effort options',
      swap: 'Swap',
      saveGlobal: 'Save as Global Default',
      resetSession: 'Reset to Global',
      openCenter: 'Open Control Center',
      handbackNow: 'Hand back to Planner',
      enableSession: 'Enable Orchestrator in this session',
      enableGlobal: 'Enable Orchestrator by default in new sessions',
      unconfigured: 'Not selected',
      noModels: 'No models available in DSH runtime',
      'tab.overview': 'Control Center',
      'tab.impact': 'Impact',
      'tab.sessions': 'Sessions & Timeline',
      'tab.models': 'Models & Pricing',
      'policy.title': 'Orchestration Policies',
      'policy.reviewEvery': 'Periodic Planner checkpoint (every N executor steps, 0 = event-driven, recommended)',
      'policy.finalReview': 'Final review before closing turn',
      'policy.finalSmart': 'Smart (errors / unverified edits)',
      'policy.finalAlways': 'Always',
      'policy.finalOff': 'Off',
      'policy.compactBeforePlanner': 'Pre-return compact on Executor before Planner (K tokens, 0 = off; cuts Planner cold-start cacheWrite)',
      'policy.failover': 'Auto-failover to Planner after N consecutive Executor tool errors (0 = off)',
      'policy.readOnly': 'Read-only guard during Planning phase (blocks file edits & mutating shell commands)',
      'policy.blockShell': 'Block all shell tools during Planning phase (including read-only)',
      'policy.requireApproval': 'Ask user approval before handing off to Executor',
      'policy.maxHandoffs': 'Max handoffs per turn (circuit breaker)',
      'planner.effortHint': 'Tip: Choosing medium effort (when supported) avoids slow over-thinking during Planning.',
      'preset.apply': 'Apply Suggested Pair',
      'preset.caveat': 'Name-based suggestion; review providers and pricing before use.',
      'preset.saveGlobal': 'Save suggested routes as global defaults',
      'saved.global': 'Global defaults saved.',
      'saved.session': 'Session settings updated.',
      'chip.tooltip': 'Configure Planner ↔ Executor orchestration',
      'impact.emptyTitle': 'No orchestrated sessions recorded yet',
      'impact.emptyBody': 'Enable Orchestrator in any chat session and send a multi-step task. Quantified savings, offload rate, and KV-cache metrics will appear here automatically.',
      'impact.totalSaved': 'Est. Net Savings',
      'impact.offload': 'Executor Offload',
      'impact.cacheHit': 'Overall Cache Hit',
      'impact.sessionsCount': 'Orchestrated Sessions',
      'impact.lowFirstPassWarn': 'First-pass rate is below 70% — rework may erode savings. Consider upgrading Executor or tightening handoff specs.',
      'pair.effortTier': 'Same model, tiered thinking effort · ~1 step break-even',
      'pair.freeExec': 'Free Executor · 1 step break-even (optimal)',
      'pair.optimal': 'Price gap {ratio}× · ~{steps} step(s) break-even at 100K ctx',
      'pair.moderate': 'Price gap {ratio}× · ~{steps} step(s) break-even (watch rework)',
      'pair.weak': 'Price gap {ratio}× (<3×) — API savings may be thin after switch tax',
      'impact.costCard': 'Cost Quantification (Counterfactual Planner-Only vs Actual)',
      'impact.disclaimer': 'Same-trajectory counterfactual estimate (re-prices observed tokens at Planner rates). Does not reflect step inflation on weaker Executors or fewer steps on a stronger Planner.',
      'impact.plannerOnly': 'If Planner-Only',
      'impact.actualCost': 'Actual Orchestrated',
      'impact.savedBadge': 'Est. Saved',
      'impact.tokenCard': 'Token & Cache Composition by Role',
      'impact.allRole': 'All Orchestrated',
      'impact.tableTitle': 'Session ROI Breakdown',
      'impact.inspect': 'Inspect',
      'impact.legCacheRead': 'Cache Read',
      'impact.legUncached': 'Uncached Input',
      'impact.legCacheWrite': 'Cache Write',
      'impact.legOutput': 'Output',
      'breakdown.title': 'Token & Cost Breakdown by Role & Model',
      'breakdown.colRoleModel': 'Role / Model',
      'breakdown.colSteps': 'Steps',
      'breakdown.colInput': 'Input (Unc / Hit / Write)',
      'breakdown.colOutput': 'Output',
      'breakdown.colTotal': 'Total',
      'breakdown.colHit': 'Cache Hit',
      'breakdown.colCost': 'Cost',
      'breakdown.empty': 'No step telemetry recorded yet.',
      'sessions.emptyTitle': 'No sessions recorded yet',
      'sessions.emptyBody': 'Open a chat session and enable Orchestrator from the input bar to track phase transitions, handoffs, and per-step cache hit rates.',
      'sessions.search': 'Search session or plan…',
      'sessions.filterAll': 'All',
      'sessions.filterOrch': 'Orchestrated',
      'sessions.handoffs': 'Handoffs',
      'sessions.steps': 'Steps',
      'sessions.execSteps': 'Exec steps',
      'sessions.timelineTitle': 'Phase & Handoff Timeline',
      'sessions.noHistory': 'No handoffs recorded in this session yet.',
      'sessions.waterfallTitle': 'Per-Step Role & Cache Hit Rate',
      'sessions.noSteps': 'No step telemetry recorded yet for this session.',
      'sessions.activePlan': 'Active Handoff Plan',
      'sessions.verifyEvidence': 'Verification evidence',
      'sessions.viewImpact': 'View Impact',
      'models.title': 'Available Models & Pricing ($ / 1M Tokens)',
      'models.search': 'Search model or provider…',
      'models.allProviders': 'All Providers',
      'models.colModel': 'Model',
      'models.colCtx': 'Context',
      'models.colEfforts': 'Thinking Efforts',
      'models.colPrice': 'API Price (In / CacheR / CacheW / Out)',
      'models.colSource': 'Source',
      'models.colAction': 'Action',
      'models.edit': 'Edit',
      'models.save': 'Save',
      'models.reset': 'Reset',
      'models.cancel': 'Cancel',
      'models.free': 'FREE',
      'models.unpriced': 'Unpriced',
      'models.failures': 'Provider Warnings',
      'models.invalidRate': 'Rates must be non-negative numbers.',
      'models.invalidKey': 'Invalid model key.',
      'impact.unpricedWarn': 'Some models have no price data ({models}). They are counted as $0, so net savings may be overstated. Edit rates in Models & Pricing.',
      'sessions.telemetryError': 'Telemetry could not be loaded: {error}',
      'sidepane.open': 'Side Panel',
      'sidepane.guideDesc': 'Live session phase, mode switch, cost breakdown, and handoff timeline',
      'sidepane.headerTooltip': 'Open session Orchestrator panel',
      'sidepane.notEnabledTitle': 'Orchestrator is off in this session',
      'sidepane.notEnabledBody': 'Enable it from the composer chip below or click below to activate with your global defaults.',
      'sidepane.enableNow': 'Enable in Session',
      'sidepane.execError': 'Executor upstream error ({model}): {message}',
      'sidepane.switchTaxWarn': 'High context ({k}K) without host compaction — switch to Isolated or compact before returning to Planner to avoid switch tax.',
      'sidepane.forecast.direct': 'Next message runs directly on Executor (zero Planner cost).',
      'sidepane.forecast.isolated': 'Planner delegates heavy work to clean background Workers (zero Planner switch tax).',
      'sidepane.forecast.inline': 'Planner & Executor share this session context.',
      'sidepane.forecast.auto': 'Planner picks Inline for debugging or Isolated Workers for heavy waves.',
      'onboarding.title': 'Quick Start (3 steps)',
      'onboarding.step1': '1. Pick a strong Planner (reasoning/design)',
      'onboarding.step2': '2. Pick a fast/free Executor (implementation)',
      'onboarding.step3': '3. Enable orchestration or choose a preset below',
      'onboarding.applySuggested': 'Apply Suggested Pair',
      'presetCard.title': 'Scenario Presets (1-click)',
      'presetCard.balanced': 'Balanced Auto (Recommended)',
      'presetCard.balancedDesc': 'Planner auto-picks Inline or Isolated; smart final review & read-only plan.',
      'presetCard.waves': 'Heavy Isolated Waves',
      'presetCard.wavesDesc': 'Always spawn clean background Workers (up to 3 parallel) to protect main context.',
      'presetCard.strict': 'Strict High-Assurance',
      'presetCard.strictDesc': 'Same-session Inline + always final review + require approval before handoff.',
      'saved.preset': 'Preset applied globally',
      'execMode.title': 'Execution Mode',
      'execMode.auto': 'Auto',
      'execMode.autoDesc': 'Planner chooses Inline for debugging/small edits or Isolated for large waves.',
      'execMode.inline': 'Inline',
      'execMode.inlineDesc': 'Share one context; best for exploratory debugging & tight-coupled edits.',
      'execMode.isolated': 'Isolated',
      'execMode.isolatedDesc': 'Spawn clean background Workers; keeps main context lean with zero switch tax.',
      'caps.compaction': 'Idle Compaction',
      'caps.isolated': 'Isolated Workers',
      'caps.ready': 'Ready',
      'caps.unavailable': 'Unavailable',
      'drawer.extraRoutes': 'Backup & Dedicated Reviewer (optional)',
      'drawer.guardrails': 'Guardrails & Policy Fine-Tuning',
      'drawer.moreOptions': 'More options',
      'policy.maxParallelWorkers': 'Max parallel Isolated Workers (1–5)',
      'policy.finalReviewSub': 'When Executor finishes, decide if Planner/Reviewer checks the diff & verification.',
      'policy.readOnlySub': 'Block edit/write and mutating shell commands while in Planning or Final Review.',
      'policy.blockShellSub': 'Strictest lock: block all shell commands during Planning, even read-only.',
      'policy.requireApprovalSub': 'Pause and ask you to approve the plan before Executor starts.',
      'policy.compactSub': 'Auto-compact on cheap Executor when context exceeds threshold before returning.',
      'policy.failoverSub': 'Auto-handback to Planner after N consecutive tool errors.',
      'policy.maxWorkersSub': 'Cap concurrent background Workers when running parallel waves.',
      'workers.title': 'Isolated Workers',
      'workers.running': 'Running',
      'workers.completed': 'Completed',
      'workers.failed': 'Failed',
      'workers.stopped': 'Stopped',
      'workers.stop': 'Stop',
      'workers.modifiedFiles': 'Modified Files',
      'workers.outOfBounds': 'Out-of-bounds edits ({count}): {files}',
      'sessions.childWorkers': '+{count} workers',
      'intent.orch': '🧠 Orchestrated',
      'intent.quickFix': '⚡ Quick Fix (1×)',
      'intent.fastDirect': '🚀 Fast Direct',
      'slim.banner': 'Long chat ({k}K) — every turn re-reads full history',
      'slim.btn': 'Slim History',
      'slim.busy': 'Slimming...',
      'slim.done': 'History slimmed on cheap Executor — future turns cost less.',
      'slim.queued': 'History slimming queued right after this turn.',
      'slim.preSwitchDone': 'Auto-slimmed long history before switching Planner.',
      'slim.preSwitchQueued': 'Queued auto-slimming before switching Planner.',
      'switchGuard.msg': 'This chat is long ({k}K). Switching the main Planner makes the new model re-read everything (~{cost} first step). For a quick tweak, "⚡ Quick Fix (1×)" saves more.',
      'switchGuard.quickFix': '⚡ Use Quick Fix (Recommended)',
      'switchGuard.slimSwitch': '🧹 Slim & Switch',
      'switchGuard.forceSwitch': 'Switch Anyway',
      'impact.switchTip': '💡 Savings Tip: {tax} went to re-reading long history after mid-chat model switches. Use "⚡ Quick Fix (1×)", "Slim History", or Auto isolation to save most of it.',
      'sidepane.autoIsolated': 'Auto-isolating heavy work in clean Workers (~{k}K context)',
    }

    const zh = {
      panel: '编排器',
      tagline: '高阶规划模型编排低阶执行模型，单会话无缝协作',
      refresh: '刷新',
      refreshModels: '刷新模型列表',
      loading: '加载中…',
      error: '出错了',
      close: '关闭',
      off: '已关闭',
      on: '已开启',
      planning: '规划中',
      executing: '执行中',
      reviewing: '终审中',
      direct: '直连执行',
      directOnce: '直连 1 轮',
      'mode.label': '会话模式',
      'mode.orchestrated': '编排模式',
      'mode.direct': '直连 Executor',
      'mode.directOnce': '仅下轮直连',
      'mode.directHint': '简单任务直连 Executor，零提示词/缓存开销（记入 Single，不计入编排节省；卡住自动升回 Planner）。',
      planner: '高阶规划模型 (Planner)',
      executor: '低阶执行模型 (Executor)',
      fallbackExecutor: '备用执行模型 (Fallback，可选)',
      'fallbackExecutor.none': '不配置（异常时手动处理）',
      'fallbackExecutor.hint': '主 Executor 遇到 429 限流或上游报错中断时，自动切至备用模型续跑当前计划。',
      'executor.effortHint': '提示：Executor 开启 high/max 思考强度会使单步耗时增加约 3 倍，日常实施建议默认或 medium 档位。',
      reviewer: '独立终审模型 (Reviewer，可选)',
      'reviewer.sameAsPlanner': '沿用 Planner（默认）',
      'reviewer.offHint': '当前终审策略为「关闭」— 切换为「智能按需」或「每轮必审」后，配置的 Reviewer 模型才会执行终审。',
      'reviewer.hint': '仅替换最终 Review 阶段使用的模型；日常规划与异常回退仍由 Planner 负责。',
      effort: '思考强度',
      effortDefault: '默认',
      effortFixed: '固定',
      effortNone: '无独立档位',
      swap: '对调',
      saveGlobal: '设为全局默认',
      resetSession: '恢复全局默认',
      openCenter: '打开控制中心',
      handbackNow: '交回 Planner',
      enableSession: '在当前会话启用编排器',
      enableGlobal: '新会话默认启用编排器',
      unconfigured: '未选择',
      noModels: 'DSH 运行时暂无可用模型',
      'tab.overview': '控制中心',
      'tab.impact': '效果量化',
      'tab.sessions': '会话与时间线',
      'tab.models': '可用模型与价格',
      'policy.title': '编排策略',
      'policy.reviewEvery': '定期检查点间隔（每 N 个执行步回归复核；0 = 事件驱动，不中途打断，推荐）',
      'policy.finalReview': '结束前终审策略',
      'policy.finalSmart': '智能按需（异常/未验收改动）',
      'policy.finalAlways': '每轮必审',
      'policy.finalOff': '关闭',
      'policy.compactBeforePlanner': '收尾切回 Planner 前由 Executor 预压缩阈值（K tokens，0 = 关闭；大幅降低贵模型开局 cacheWrite）',
      'policy.failover': 'Executor 连续工具报错 N 次后自动熔断切回 Planner（0 = 关闭）',
      'policy.readOnly': '规划阶段启用只读守卫（同时拦截改文件工具及带写/部署副作用的 Shell 命令）',
      'policy.blockShell': '规划阶段完全禁止所有 Shell 命令（含只读查询）',
      'policy.requireApproval': '交接给执行模型前弹出用户确认',
      'policy.maxHandoffs': '单轮最大交接次数（熔断保护）',
      'planner.effortHint': '建议：支持思考强度切换的模型（如 gpt-6.2-sol / qwen4-max）设为 medium 可显著降低规划耗时。',
      'preset.apply': '一键应用推荐组合',
      'preset.caveat': '仅按模型名称推荐；使用前请核对供应商与价格。',
      'preset.saveGlobal': '将推荐路由保存为全局默认',
      'saved.global': '全局默认配置已保存。',
      'saved.session': '当前会话配置已更新。',
      'chip.tooltip': '配置 Planner ↔ Executor 双模型编排',
      'impact.emptyTitle': '暂无已记录的编排会话',
      'impact.emptyBody': '在任意对话输入框开启编排器并执行多步任务后，这里会自动统计实际节省成本、工作量卸载比例与 KV 缓存命中率。',
      'impact.totalSaved': '估算净节省',
      'impact.offload': '执行卸载率',
      'impact.cacheHit': '全量缓存命中率',
      'impact.sessionsCount': '已编排会话',
      'impact.lowFirstPassWarn': 'Executor 首过率低于 70%，返工成本可能吞噬价差收益；建议升级 Executor 档位或收紧交接契约。',
      'pair.effortTier': '同模型思考强度分层 · 约 1 步回本',
      'pair.freeExec': '免费 Executor · 1 步回本（极佳）',
      'pair.optimal': '价差 {ratio}× · 100K 上下文约 {steps} 步回本',
      'pair.moderate': '价差 {ratio}× · 100K 上下文约 {steps} 步回本（注意控制返工）',
      'pair.weak': '价差仅 {ratio}×（<3×）— 按量 API 扣税后收益偏薄，建议换更快/更低价执行模型',
      'impact.costCard': '成本量化对比（同轨迹假设全程 Planner vs 实际编排）',
      'impact.disclaimer': '注：按当前轨迹消耗 Token 换算全程 Planner 单价的同轨迹反事实估算，未计入不同模型能力带来的步数增减，仅供参考。',
      'impact.plannerOnly': '若全程使用 Planner',
      'impact.actualCost': '实际双模型编排',
      'impact.savedBadge': '估算节省',
      'impact.tokenCard': '分角色 Token 构成与缓存命中',
      'impact.allRole': '编排总计',
      'impact.tableTitle': '各会话 ROI 明细',
      'impact.inspect': '查看时间线',
      'impact.legCacheRead': '缓存读取 (Hit)',
      'impact.legUncached': '未命中输入',
      'impact.legCacheWrite': '缓存写入',
      'impact.legOutput': '输出',
      'breakdown.title': '分角色 × 分模型 Token 与成本明细',
      'breakdown.colRoleModel': '角色 / 模型',
      'breakdown.colSteps': '步数',
      'breakdown.colInput': '输入 (未命中 / 命中 / 写入)',
      'breakdown.colOutput': '输出',
      'breakdown.colTotal': '总 Token',
      'breakdown.colHit': '缓存命中率',
      'breakdown.colCost': '费用',
      'breakdown.empty': '暂无 Step 遥测记录。',
      'sessions.emptyTitle': '暂无会话记录',
      'sessions.emptyBody': '在任意对话输入框开启编排器后，可在此查看状态切换时间线、交接计划与逐 Step 缓存命中详情。',
      'sessions.search': '搜索会话 ID 或计划摘要…',
      'sessions.filterAll': '全部',
      'sessions.filterOrch': '已编排',
      'sessions.handoffs': '交接',
      'sessions.steps': '总步数',
      'sessions.execSteps': '执行步',
      'sessions.timelineTitle': '阶段切换与交接时间线',
      'sessions.noHistory': '该会话暂未发生模型交接记录。',
      'sessions.waterfallTitle': '逐 Step 模型角色与缓存命中率',
      'sessions.noSteps': '该会话暂无 Step 遥测记录。',
      'sessions.activePlan': '当前交接计划 (Active Plan)',
      'sessions.verifyEvidence': '验收证据',
      'sessions.viewImpact': '查看效果量化',
      'models.title': '可用模型与价格表 ($ / 1M Tokens)',
      'models.search': '搜索模型名、ID 或厂商…',
      'models.allProviders': '全部厂商',
      'models.colModel': '模型',
      'models.colCtx': '上下文',
      'models.colEfforts': '思考强度',
      'models.colPrice': 'API 单价 (输入 / 读缓存 / 写缓存 / 输出)',
      'models.colSource': '来源',
      'models.colAction': '操作',
      'models.edit': '改价',
      'models.save': '保存',
      'models.reset': '恢复默认',
      'models.cancel': '取消',
      'models.free': '限时免费',
      'models.unpriced': '未定价',
      'models.failures': '厂商探测告警',
      'models.invalidRate': '费率必须是非负数字。',
      'models.invalidKey': '模型键名无效。',
      'impact.unpricedWarn': '部分模型缺少价格数据（{models}），按 $0 计入，净节省可能被高估。请在「可用模型与价格」中补录费率。',
      'sessions.telemetryError': '遥测数据加载失败：{error}',
      'sidepane.open': '侧边面板',
      'sidepane.guideDesc': '查看当前会话编排阶段、直连切换、成本明细与交接时间线',
      'sidepane.headerTooltip': '打开当前会话编排面板',
      'sidepane.notEnabledTitle': '当前会话未开启编排器',
      'sidepane.notEnabledBody': '可通过下方输入框编排胶囊开启，或点击下方按钮按全局默认路由启用。',
      'sidepane.enableNow': '在此会话启用',
      'sidepane.execError': 'Executor 上游异常（{model}）：{message}',
      'sidepane.switchTaxWarn': '当前上下文已达 {k}K 且宿主压缩不可用——建议切到「隔离执行」或先压缩，避免高额切换税。',
      'sidepane.forecast.direct': '下条消息将直连 Executor（零 Planner 费用）。',
      'sidepane.forecast.isolated': 'Planner 将把重活派给干净的隔离 Worker（主会话零切换税）。',
      'sidepane.forecast.inline': 'Planner 与 Executor 共享当前会话上下文接力。',
      'sidepane.forecast.auto': 'Planner 将按任务自动选择同会话接力或隔离 Worker。',
      'onboarding.title': '3 步快速上手',
      'onboarding.step1': '1. 选一个强推理模型做 Planner（负责规划/把关）',
      'onboarding.step2': '2. 选一个快且便宜/免费的 Executor（负责改代码/跑测试）',
      'onboarding.step3': '3. 开启编排，或直接点下方场景预设',
      'onboarding.applySuggested': '一键套用推荐组合',
      'presetCard.title': '场景预设（一键配置）',
      'presetCard.balanced': '日常省钱均衡（推荐）',
      'presetCard.balancedDesc': '自动按需派隔离 Worker，开启智能终审与规划只读守卫。',
      'presetCard.waves': '大工程多波次重构',
      'presetCard.wavesDesc': '默认派干净的隔离 Worker（最多 3 路并发），主会话不膨胀。',
      'presetCard.strict': '高可靠严审模式',
      'presetCard.strictDesc': '同会话接力 + 每轮强制终审 + 交接前需人工确认。',
      'saved.preset': '已应用全局场景预设',
      'execMode.title': '执行模式',
      'execMode.auto': '自动 (Auto)',
      'execMode.autoDesc': '排障/小改走同会话，>15 步重活或大上下文自动派隔离 Worker。',
      'execMode.inline': '同会话 (Inline)',
      'execMode.inlineDesc': '共享上下文零转述，适合边查边改的疑难排障。',
      'execMode.isolated': '隔离执行 (Isolated)',
      'execMode.isolatedDesc': '派干净后台 Worker 干重活，保护主上下文且零切换税。',
      'caps.compaction': '空闲压缩',
      'caps.isolated': '隔离 Worker',
      'caps.ready': '就绪',
      'caps.unavailable': '未启用',
      'drawer.extraRoutes': '备用模型与独立终审（可选）',
      'drawer.guardrails': '护栏与策略微调',
      'drawer.moreOptions': '更多选项',
      'policy.maxParallelWorkers': '最大并行隔离 Worker 数 (1–5)',
      'policy.finalReviewSub': 'Executor 完成后，决定是否由 Planner/Reviewer 复核改动与验证证据。',
      'policy.readOnlySub': '规划与终审阶段拦截文件写入与修改型 shell 命令。',
      'policy.blockShellSub': '最严格锁定：规划期禁用一切 shell 工具（含只读）。',
      'policy.requireApprovalSub': '每次交接前弹窗等待你确认计划再动手。',
      'policy.compactSub': '上下文超阈值时先在便宜的 Executor 上空闲压缩，再切回 Planner。',
      'policy.failoverSub': 'Executor 连续 N 次工具报错后自动交回 Planner。',
      'policy.maxWorkersSub': '并行多波次执行时允许同时运行的后台 Worker 上限。',
      'workers.title': '隔离执行 Workers',
      'workers.running': '运行中',
      'workers.completed': '已完成',
      'workers.failed': '失败',
      'workers.stopped': '已中止',
      'workers.stop': '中止',
      'workers.modifiedFiles': '本轮改动文件',
      'workers.outOfBounds': '越界改动 ({count}): {files}',
      'sessions.childWorkers': '+{count} 子Worker',
      'intent.orch': '🧠 正常编排',
      'intent.quickFix': '⚡ 顺手改一下',
      'intent.fastDirect': '🚀 一直快速干',
      'slim.banner': '对话较长（{k}K），每次发送都会重读历史',
      'slim.btn': '一键瘦身',
      'slim.busy': '整理中…',
      'slim.done': '已用便宜模型整理历史，后续更省钱',
      'slim.queued': '已排队：本轮结束后自动整理历史',
      'slim.preSwitchDone': '长对话换主模型前已自动瘦身，避免重复计费',
      'slim.preSwitchQueued': '已排队：本轮结束后自动瘦身再切换',
      'switchGuard.msg': '当前对话较长（{k}K），直接换主模型会让新模型从头重读历史（首步约 {cost}）。如果只是小改动，用「⚡ 顺手改一下」更省钱。',
      'switchGuard.quickFix': '⚡ 改用本轮快速执行（推荐）',
      'switchGuard.slimSwitch': '🧹 先整理历史再换',
      'switchGuard.forceSwitch': '直接切换',
      'impact.switchTip': '💡 省钱体检：有 {tax} 花在了长对话切模型重读历史上。以后简单小改动直接点左下角「⚡ 顺手改一下」，或使用「一键瘦身」/ 默认自动隔离，可省掉大部分开销。',
      'sidepane.autoIsolated': '当前上下文 {k}K，已自动优先派隔离 Worker（免主会话切模税）',
    }

    function routeKey(route) {
      if (!route || !route.provider || !route.model) return ''
      return `${route.provider}/${route.model}`
    }

    function shortModelName(route) {
      if (!route || !route.model) return ''
      return route.model
    }

    function PairEconomicsBadge({ economics, planner, executor, catalog, t }) {
      const eco = economics || catalog?.pairEconomics || null
      if (!eco || !eco.matched || !planner?.model || !executor?.model) return null
      let text = ''
      let cls = 'exec'
      if (eco.mode === 'effort-tier') {
        text = t('pair.effortTier')
      } else if (eco.isFreeExecutor) {
        text = t('pair.freeExec')
      } else {
        const ratioVal = eco.blendedRatio ?? eco.ratio
        const r = !Number.isFinite(ratioVal) ? '∞' : (ratioVal >= 10 ? Math.round(ratioVal) : ratioVal.toFixed(1))
        const s = eco.breakEvenSteps != null ? String(eco.breakEvenSteps) : '∞'
        const coldS = eco.coldReturnBreakEvenSteps != null && eco.coldReturnBreakEvenSteps !== eco.breakEvenSteps
          ? ` (cold ~${eco.coldReturnBreakEvenSteps})`
          : ''
        if (eco.tier === 'optimal') {
          text = t('pair.optimal', { ratio: r, steps: `${s}${coldS}` })
        } else if (eco.tier === 'moderate') {
          text = t('pair.moderate', { ratio: r, steps: `${s}${coldS}` })
          cls = 'plan'
        } else {
          text = t('pair.weak', { ratio: r })
          cls = 'warn'
        }
      }
      return h('div', { style: { marginTop: 6 } },
        h('span', { className: `dsho-badge ${cls}`, style: { fontSize: 11 } }, text),
      )
    }

    /**
     * Number input that keeps a local draft so each keystroke does NOT fire an
     * RPC + disk flush. Commits on blur or Enter, and after 350ms of inactivity.
     */
    function DebouncedNumberInput({ value, min, max, style, onCommit, className }) {
      const [draft, setDraft] = useState(String(value ?? min ?? 0))
      const commitRef = useRef(onCommit)
      commitRef.current = onCommit
      useEffect(() => { setDraft(String(value ?? min ?? 0)) }, [value, min])
      useEffect(() => {
        if (draft.trim() === '') return
        const id = setTimeout(() => {
          const n = Number(draft)
          if (Number.isFinite(n) && n !== Number(value)) commitRef.current(n)
        }, 350)
        return () => clearTimeout(id)
      }, [draft, value])
      const commitNow = () => {
        if (draft.trim() === '') {
          setDraft(String(value ?? min ?? 0))
          return
        }
        const n = Number(draft)
        if (Number.isFinite(n) && n !== Number(value)) commitRef.current(n)
      }
      return h('input', {
        className: className || 'dsho-input',
        type: 'number',
        min,
        max,
        style,
        value: draft,
        onChange: (e) => setDraft(e.target.value),
        onBlur: commitNow,
        onKeyDown: (e) => { if (e.key === 'Enter') commitNow() },
      })
    }

    function fmtTime(ts) {
      if (!ts) return '—'
      try {
        return new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })
      } catch {
        return String(ts)
      }
    }

    function fmtNum(n) {
      if (n == null || !Number.isFinite(n)) return '—'
      if (Math.abs(n) >= 1000000) return `${(n / 1000000).toFixed(2)}M`
      if (Math.abs(n) >= 10000) return `${(n / 1000).toFixed(1)}K`
      return Math.round(n).toLocaleString()
    }

    function fmtCtx(n) {
      if (!n || !Number.isFinite(n)) return '—'
      if (n >= 1000000) return `${(n / 1000000).toFixed(n % 1000000 === 0 ? 0 : 1)}M`
      if (n >= 1000) return `${Math.round(n / 1000)}K`
      return String(n)
    }

    function fmtPct(ratio) {
      if (ratio == null || !Number.isFinite(ratio)) return '—'
      return `${(ratio * 100).toFixed(1)}%`
    }

    function fmtMs(ms) {
      if (ms == null || !Number.isFinite(ms) || ms <= 0) return '—'
      if (ms < 1000) return `${Math.round(ms)}ms`
      if (ms < 60000) return `${(ms / 1000).toFixed(1)}s`
      return `${(ms / 60000).toFixed(1)}m`
    }

    function fmtUsd(usd) {
      if (usd == null || !Number.isFinite(usd)) return '—'
      if (usd === 0) return '$0.0000'
      if (usd < 0.01) return `$${usd.toFixed(4)}`
      return `$${usd.toFixed(3)}`
    }

    /**
     * Resolve pricing strictly from the server-computed catalog. `attachCatalogPricing`
     * on the host already applies override precedence, promos, runtime cost metadata
     * and the official table via src/pricing.js, so the client must never duplicate
     * that logic (it previously drifted: `Number(x)||0` accepted negatives and
     * `!custom.input` misclassified $0 rates).
     * Returns a read-only shape or a canonical unpriced record.
     */
    function resolveClientPricing(provider, model, catalog) {
      const p = String(provider || '').trim()
      const m = String(model || '').trim()
      const pObj = (catalog?.providers || []).find((x) => x.id === p)
      const mObj = pObj?.models?.find((x) => x.id === m)
      if (mObj?.pricing && typeof mObj.pricing === 'object') return mObj.pricing
      return { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, matched: false, isCustom: false, isFree: false, source: 'Unpriced' }
    }

    async function callRpc(ctx, method, args, signal) {
      const conn = ctx.connection || (ctx.get && ctx.get('connection'))
      if (!conn || !conn.rpc) throw new Error('Harness connection is unavailable.')
      // A per-call timeout prevents a hung RPC from leaving the panel stuck loading.
      // An explicit caller signal still wins (used for cancellation when available).
      const timer = typeof AbortController !== 'undefined' ? new AbortController() : null
      let timeoutId = null
      if (timer && !signal) {
        timeoutId = setTimeout(() => timer.abort(), 15000)
      }
      try {
        const res = await conn.rpc.call('/api', `orchestrator/${method}`, { args: args || {} }, signal || timer?.signal)
        if (res && res.ok) return res.value
        const err = res && res.error
        throw new Error((err && (err.message || err.code)) || 'RPC call failed')
      } finally {
        if (timeoutId) clearTimeout(timeoutId)
      }
    }

    function createStore(ctx, t = (k) => k) {
      let state = {
        loading: true,
        error: null,
        catalog: { providers: [], failures: [], suggestedPair: { planner: null, executor: null } },
        global: null,
        hostCapabilities: null,
        pairEconomics: null,
        storageHealth: null,
        sessions: [],
        impact: null,
        sessionSnapshots: {},
        telemetryDetails: {},
        telemetryError: null,
        flash: null,
      }
      const listeners = new Set()
      let disposed = false
      let globalInflight = null
      let globalRefreshSeq = 0
      const sessionInflight = Object.create(null)
      const sessionRefreshSeq = Object.create(null)
      const telemetrySeq = Object.create(null)

      const emit = () => {
        for (const fn of listeners) fn(state)
      }

      const patchState = (next) => {
        state = { ...state, ...next }
        emit()
      }

      const refresh = async (sessionId, forceCatalog = false) => {
        if (disposed) return
        if (sessionId) {
          if (sessionInflight[sessionId] && !forceCatalog) return sessionInflight[sessionId]
          const seq = (sessionRefreshSeq[sessionId] || 0) + 1
          sessionRefreshSeq[sessionId] = seq
          const p = (async () => {
            try {
              const [catalog, st] = await Promise.all([
                callRpc(ctx, 'getCatalog', { force: Boolean(forceCatalog) }),
                callRpc(ctx, 'getState', { sessionId }),
              ])
              if (disposed || sessionRefreshSeq[sessionId] !== seq) return
              const nextSnaps = { ...state.sessionSnapshots }
              if (st) {
                nextSnaps[sessionId] = { effective: st.effective, session: st.session, pairEconomics: st.pairEconomics || null }
              }
              patchState({
                loading: false,
                error: null,
                catalog: catalog || state.catalog,
                storageHealth: st?.storageHealth || state.storageHealth,
                sessionSnapshots: nextSnaps,
              })
            } catch (err) {
              if (disposed || sessionRefreshSeq[sessionId] !== seq) return
              patchState({
                loading: false,
                error: err instanceof Error ? err.message : String(err),
              })
            } finally {
              if (sessionRefreshSeq[sessionId] === seq) delete sessionInflight[sessionId]
            }
          })()
          sessionInflight[sessionId] = p
          return p
        }

        if (globalInflight && !forceCatalog) return globalInflight
        const seq = ++globalRefreshSeq
        const p = (async () => {
          try {
            const [catalog, st] = await Promise.all([
              callRpc(ctx, 'getCatalog', { force: Boolean(forceCatalog) }),
              callRpc(ctx, 'getState', {}),
            ])
            if (disposed || seq !== globalRefreshSeq) return
            patchState({
              loading: false,
              error: null,
              catalog: catalog || state.catalog,
              global: st?.global || state.global,
              pairEconomics: st?.pairEconomics || catalog?.pairEconomics || state.pairEconomics,
              storageHealth: st?.storageHealth || state.storageHealth,
              hostCapabilities: st?.hostCapabilities || state.hostCapabilities,
              sessions: Array.isArray(st?.sessions) ? st.sessions : state.sessions,
              impact: st?.impact || state.impact,
            })
          } catch (err) {
            if (disposed || seq !== globalRefreshSeq) return
            patchState({
              loading: false,
              error: err instanceof Error ? err.message : String(err),
            })
          } finally {
            if (seq === globalRefreshSeq) globalInflight = null
          }
        })()
        globalInflight = p
        return p
      }

      const loadSessionTelemetry = async (sessionId) => {
        if (!sessionId || disposed) return null
        const seq = (telemetrySeq[sessionId] || 0) + 1
        telemetrySeq[sessionId] = seq
        try {
          const telRes = await callRpc(ctx, 'getTelemetry', { sessionId })
          if (disposed || telemetrySeq[sessionId] !== seq) return null
          const nextDetails = { ...state.telemetryDetails }
          if (telRes?.session) nextDetails[sessionId] = telRes.session
          patchState({ telemetryDetails: nextDetails, telemetryError: null })
          return telRes?.session || null
        } catch (err) {
          if (disposed || telemetrySeq[sessionId] !== seq) return null
          // Surface the failure instead of silently leaving the waterfall blank.
          patchState({ telemetryError: `Telemetry: ${err instanceof Error ? err.message : String(err)}` })
          return null
        }
      }

      const updateGlobal = async (patch, flashMsg) => {
        try {
          const res = await callRpc(ctx, 'updateGlobal', { patch })
          if (res && res.ok === false) throw new Error(res.error || 'Failed to update global config')
          await refresh()
          if (flashMsg) patchState({ flash: { text: flashMsg, ts: Date.now() } })
        } catch (err) {
          patchState({ error: err instanceof Error ? err.message : String(err) })
        }
      }

      const mergeSessionIntoList = (list, sessionId, res) => {
        if (!Array.isArray(list) || !sessionId || !res?.session) return list
        const eff = res.effective || {}
        const s = res.session
        const patch = {
          enabled: eff.enabled,
          phase: s.phase,
          directOnce: Boolean(s.directOnce),
          planner: eff.planner,
          executor: eff.executor,
          fallbackExecutor: eff.fallbackExecutor || null,
          reviewer: eff.reviewer || null,
          activePlanSummary: s.activePlanSummary,
          finalReview: eff.finalReview,
          reviewEverySteps: eff.reviewEverySteps,
          enforceReadOnlyInPlan: eff.enforceReadOnlyInPlan,
          compactBeforePlannerTokens: eff.compactBeforePlannerTokens,
          failoverConsecutiveErrors: eff.failoverConsecutiveErrors,
          executorStepsSinceReview: s.executorStepsSinceReview,
          totalHandoffs: s.totalHandoffs,
          completedTurns: s.completedTurns || 0,
          firstPassTurns: s.firstPassTurns || 0,
          autoFailoverCount: s.autoFailoverCount || 0,
          updatedAt: s.updatedAt,
          historyCount: Array.isArray(s.history) ? s.history.length : 0,
          verification: s.verification ?? null,
          lastExecutorError: s.lastExecutorError ?? null,
        }
        return list.map((item) => (item.sessionId === sessionId ? { ...item, ...patch } : item))
      }

      const updateSession = async (sessionId, patch, flashMsg) => {
        try {
          const res = await callRpc(ctx, 'updateSession', { sessionId, patch })
          if (res && res.ok === false) throw new Error(res.error || 'Failed to update session config')
          const nextSnaps = { ...state.sessionSnapshots, [sessionId]: { effective: res.effective, session: res.session } }
          const autoMsg = res.preSwitchCompacted
            ? t('slim.preSwitchDone')
            : (res.preSwitchCompactQueued ? t('slim.preSwitchQueued') : flashMsg)
          patchState({
            error: null,
            global: res.global || state.global,
            sessions: Array.isArray(res.sessions) ? res.sessions : mergeSessionIntoList(state.sessions, sessionId, res),
            impact: res.impact || state.impact,
            sessionSnapshots: nextSnaps,
            ...(autoMsg ? { flash: { text: autoMsg, ts: Date.now() } } : {}),
          })
          return res
        } catch (err) {
          patchState({ error: err instanceof Error ? err.message : String(err) })
          return null
        }
      }

      const resetSession = async (sessionId) => {
        try {
          const res = await callRpc(ctx, 'resetSession', { sessionId })
          if (res && res.ok === false) throw new Error(res.error || 'Failed to reset session')
          const nextSnaps = { ...state.sessionSnapshots, [sessionId]: { effective: res.effective, session: res.session } }
          patchState({
            error: null,
            sessions: Array.isArray(res.sessions) ? res.sessions : mergeSessionIntoList(state.sessions, sessionId, res),
            impact: res.impact || state.impact,
            sessionSnapshots: nextSnaps,
          })
        } catch (err) {
          patchState({ error: err instanceof Error ? err.message : String(err) })
        }
      }

      const forceHandback = async (sessionId) => {
        try {
          const res = await callRpc(ctx, 'forceHandback', { sessionId })
          if (res && res.ok === false) throw new Error(res.error || 'Handback failed')
          const nextSnaps = { ...state.sessionSnapshots, [sessionId]: { effective: res.effective, session: res.session } }
          patchState({
            error: null,
            sessions: Array.isArray(res.sessions) ? res.sessions : mergeSessionIntoList(state.sessions, sessionId, res),
            impact: res.impact || state.impact,
            sessionSnapshots: nextSnaps,
          })
        } catch (err) {
          patchState({ error: err instanceof Error ? err.message : String(err) })
        }
      }

      const updatePricingOverride = async (modelKey, pricing) => {
        try {
          const res = await callRpc(ctx, 'updatePricingOverride', { modelKey, pricing })
          if (res && res.ok === false) throw new Error(res.error || 'Failed to save pricing')
          patchState({
            error: null,
            ...(res.catalog ? { catalog: res.catalog } : {}),
            flash: { text: `${modelKey} pricing updated`, ts: Date.now() },
          })
          await refresh()
          return res
        } catch (err) {
          patchState({ error: err instanceof Error ? err.message : String(err) })
          return null
        }
      }

      const stopWorker = async (sessionId, workerId) => {
        try {
          const res = await callRpc(ctx, 'stopWorker', { sessionId, workerId })
          if (res && res.ok === false) throw new Error(res.error || 'Failed to stop worker')
          const nextSnaps = { ...state.sessionSnapshots, [sessionId]: { effective: res.effective, session: res.session } }
          patchState({
            error: null,
            hostCapabilities: res.hostCapabilities || state.hostCapabilities,
            sessionSnapshots: nextSnaps,
          })
        } catch (err) {
          patchState({ error: err instanceof Error ? err.message : String(err) })
        }
      }

      const compactSession = async (sessionId) => {
        try {
          const res = await callRpc(ctx, 'compactSession', { sessionId })
          if (res && res.ok === false) throw new Error(res.error || 'Failed to slim session history')
          const nextSnaps = { ...state.sessionSnapshots, [sessionId]: { effective: res.effective, session: res.session } }
          const msg = res.queued ? t('slim.queued') : t('slim.done')
          patchState({
            error: null,
            sessionSnapshots: nextSnaps,
            flash: { text: msg, ts: Date.now() },
          })
          return res
        } catch (err) {
          patchState({ error: err instanceof Error ? err.message : String(err) })
          return null
        }
      }

      return {
        getState: () => state,
        subscribe: (fn) => {
          listeners.add(fn)
          return () => listeners.delete(fn)
        },
        refresh,
        loadSessionTelemetry,
        updateGlobal,
        updateSession,
        resetSession,
        forceHandback,
        stopWorker,
        compactSession,
        updatePricingOverride,
        clearFlash: () => patchState({ flash: null }),
        dispose: () => {
          disposed = true
          listeners.clear()
        },
      }
    }

    function useStore(store) {
      const [snap, setSnap] = useState(() => store.getState())
      useEffect(() => {
        setSnap(store.getState())
        return store.subscribe(setSnap)
      }, [store])
      return snap
    }

    const CSS = `
.dsho-chip{display:inline-flex;align-items:center;gap:5px;height:26px;padding:0 9px;border-radius:999px;border:1px solid var(--dsw-alias-border-l2,rgba(128,128,128,.25));background:transparent;color:var(--dsw-alias-label-secondary);font-size:12px;font-weight:500;cursor:pointer;transition:background .15s,border-color .15s,color .15s;white-space:nowrap}
.dsho-chip:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.1));color:var(--dsw-alias-label-primary)}
.dsho-chip.active-plan{border-color:color-mix(in srgb,var(--color-blue-500,#3b82f6) 55%,transparent);background:color-mix(in srgb,var(--color-blue-500,#3b82f6) 11%,transparent);color:var(--dsw-alias-label-primary)}
.dsho-chip.active-exec{border-color:color-mix(in srgb,var(--color-emerald-500,#10b981) 55%,transparent);background:color-mix(in srgb,var(--color-emerald-500,#10b981) 11%,transparent);color:var(--dsw-alias-label-primary)}
.dsho-chip.active-rev{border-color:color-mix(in srgb,var(--color-violet-500,#8b5cf6) 55%,transparent);background:color-mix(in srgb,var(--color-violet-500,#8b5cf6) 11%,transparent);color:var(--dsw-alias-label-primary)}
.dsho-chip.active-direct{border-color:color-mix(in srgb,var(--color-cyan-500,#06b6d4) 55%,transparent);background:color-mix(in srgb,var(--color-cyan-500,#06b6d4) 11%,transparent);color:var(--dsw-alias-label-primary)}
.dsho-dot{width:7px;height:7px;border-radius:50%;flex:none;background:var(--dsw-alias-label-tertiary)}
.dsho-dot.plan{background:var(--color-blue-500,#3b82f6)}
.dsho-dot.exec{background:var(--color-emerald-500,#10b981);box-shadow:0 0 0 3px color-mix(in srgb,var(--color-emerald-500,#10b981) 20%,transparent)}
.dsho-dot.rev{background:var(--color-violet-500,#8b5cf6);box-shadow:0 0 0 3px color-mix(in srgb,var(--color-violet-500,#8b5cf6) 20%,transparent)}
.dsho-dot.direct{background:var(--color-cyan-500,#06b6d4);box-shadow:0 0 0 3px color-mix(in srgb,var(--color-cyan-500,#06b6d4) 20%,transparent)}
.dsho-chip.active-plan .dsho-dot{background:var(--color-blue-500,#3b82f6)}
.dsho-chip.active-exec .dsho-dot{background:var(--color-emerald-500,#10b981)}
.dsho-chip.active-rev .dsho-dot{background:var(--color-violet-500,#8b5cf6)}
.dsho-chip.active-direct .dsho-dot{background:var(--color-cyan-500,#06b6d4)}
.dsho-popover{position:fixed;z-index:2200;width:380px;max-width:calc(100vw - 24px);background:var(--dsw-alias-bg-overlay,#1e1e22);border:1px solid var(--dsw-alias-border-l2,rgba(128,128,128,.28));border-radius:12px;box-shadow:var(--dsw-shadow-lv3,0 16px 40px rgba(0,0,0,.35));padding:14px;color:var(--dsw-alias-label-primary);font-size:12.5px}
.dsho-pop-head{display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:10px}
.dsho-pop-title{font-weight:650;font-size:13px;display:flex;align-items:center;gap:6px}
.dsho-badge{display:inline-flex;align-items:center;gap:4px;padding:2px 7px;border-radius:999px;font-size:11px;font-weight:600;background:color-mix(in srgb,var(--color-neutral-500,#71717a) 15%,transparent);color:var(--dsw-alias-label-secondary);white-space:nowrap}
.dsho-badge.plan{background:color-mix(in srgb,var(--color-blue-500,#3b82f6) 15%,transparent);color:var(--color-blue-500,#3b82f6)}
.dsho-badge.exec{background:color-mix(in srgb,var(--color-emerald-500,#10b981) 15%,transparent);color:var(--color-emerald-500,#10b981)}
.dsho-badge.rev{background:color-mix(in srgb,var(--color-violet-500,#8b5cf6) 15%,transparent);color:var(--color-violet-500,#8b5cf6)}
.dsho-badge.direct{background:color-mix(in srgb,var(--color-cyan-500,#06b6d4) 15%,transparent);color:var(--color-cyan-500,#06b6d4)}
.dsho-badge.warn{background:color-mix(in srgb,var(--color-amber-500,#f59e0b) 15%,transparent);color:var(--color-amber-500,#f59e0b)}
.dsho-badge.bad{background:color-mix(in srgb,var(--color-red-500,#ef4444) 15%,transparent);color:var(--color-red-500,#ef4444)}
.dsho-role-row td{background:var(--dsw-alias-bg-layer-1,rgba(128,128,128,.05));font-weight:600}
.dsho-model-indent{padding-left:18px !important}
.dsho-effort-tag{display:inline-block;margin-left:5px;padding:1px 5px;border-radius:4px;font-size:10px;background:rgba(128,128,128,.16);color:var(--dsw-alias-label-secondary)}
.dsho-field{display:flex;flex-direction:column;gap:4px;margin-bottom:10px}
.dsho-field label{font-size:11.5px;font-weight:600;color:var(--dsw-alias-label-secondary)}
.dsho-meta-line{font-size:11px;color:var(--dsw-alias-label-tertiary);display:flex;align-items:center;gap:8px;flex-wrap:wrap;font-variant-numeric:tabular-nums}
.dsho-row{display:flex;align-items:center;gap:6px}
.dsho-select,.dsho-input{width:100%;box-sizing:border-box;height:30px;padding:0 8px;border-radius:7px;border:1px solid var(--dsw-alias-border-l2,rgba(128,128,128,.26));background:var(--dsw-alias-bg-base,rgba(0,0,0,.15));color:var(--dsw-alias-label-primary);font-size:12px;font-family:inherit;transition:border-color .15s}
.dsho-select:focus,.dsho-input:focus{outline:2px solid color-mix(in srgb,var(--dsw-alias-brand-primary,#3b82f6) 45%,transparent);outline-offset:-1px}
.dsho-select.effort{width:118px;flex:none}
.dsho-effort-fixed{height:30px;padding:0 9px;border-radius:7px;border:1px dashed var(--dsw-alias-border-l1,rgba(128,128,128,.24));display:inline-flex;align-items:center;font-size:11.5px;color:var(--dsw-alias-label-tertiary);white-space:nowrap;flex:none}
.dsho-btn{display:inline-flex;align-items:center;justify-content:center;gap:5px;height:28px;padding:0 10px;border-radius:7px;border:1px solid var(--dsw-alias-border-l2,rgba(128,128,128,.26));background:transparent;color:var(--dsw-alias-label-primary);font-size:12px;font-weight:500;cursor:pointer;white-space:nowrap;transition:background .15s,border-color .15s}
.dsho-btn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.12))}
.dsho-btn.primary{background:var(--dsw-alias-brand-primary,#3b82f6);border-color:transparent;color:#fff}
.dsho-btn.primary:hover:not(:disabled){filter:brightness(1.06)}
.dsho-btn.sm{height:24px;padding:0 8px;font-size:11.5px}
.dsho-btn:disabled{opacity:.5;cursor:not-allowed}
.dsho-switch{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:6px 0;font-size:12.5px;cursor:pointer}
.dsho-switch input{cursor:pointer}
.dsho-divider{height:1px;background:var(--dsw-alias-border-l1,rgba(128,128,128,.16));margin:10px 0}
.dsho-page{height:100%;overflow:auto;padding:20px 24px 48px;color:var(--dsw-alias-label-primary);container-type:inline-size;container-name:dsho-page}
.dsho-wrap{max-width:1100px;margin:0 auto;display:flex;flex-direction:column;gap:14px}
.dsho-header{display:flex;align-items:flex-start;justify-content:space-between;gap:12px;flex-wrap:wrap}
.dsho-h1{margin:0;font-size:18px;font-weight:700;display:flex;align-items:center;gap:8px;letter-spacing:-0.015em}
.dsho-sub{margin:3px 0 0;font-size:12.5px;color:var(--dsw-alias-label-secondary)}
.dsho-tabs{display:flex;gap:4px;flex-wrap:wrap;padding:3px;border-radius:10px;background:var(--dsw-alias-bg-layer-1,rgba(128,128,128,.07));border:1px solid var(--dsw-alias-border-l1,rgba(128,128,128,.16))}
.dsho-tab{height:28px;padding:0 12px;border-radius:7px;border:1px solid transparent;background:transparent;color:var(--dsw-alias-label-secondary);font-size:12.5px;font-weight:600;cursor:pointer;transition:background .15s,color .15s}
.dsho-tab:hover{color:var(--dsw-alias-label-primary)}
.dsho-tab.active{background:var(--dsw-alias-bg-overlay,rgba(128,128,128,.16));color:var(--dsw-alias-label-primary);border-color:var(--dsw-alias-border-l2,rgba(128,128,128,.22))}
.dsho-grid{display:grid;grid-template-columns:1fr 1fr;gap:14px}
.dsho-strip{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));background:var(--dsw-alias-bg-layer-1,rgba(128,128,128,.06));border:1px solid var(--dsw-alias-border-l1,rgba(128,128,128,.18));border-radius:12px;overflow:hidden}
.dsho-strip-item{padding:11px 14px;display:flex;flex-direction:column;gap:3px;border-right:1px solid var(--dsw-alias-border-l1,rgba(128,128,128,.14));text-align:left;background:transparent;border-top:none;border-bottom:none;border-left:none;color:inherit}
.dsho-strip-item:last-child{border-right:none}
.dsho-strip-item.clickable{cursor:pointer}
.dsho-strip-item.clickable:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.08))}
.dsho-strip-label{font-size:11px;font-weight:600;color:var(--dsw-alias-label-secondary)}
.dsho-strip-val{font-size:18px;font-weight:700;font-variant-numeric:tabular-nums;line-height:1.2}
.dsho-strip-sub{font-size:11px;color:var(--dsw-alias-label-tertiary);font-variant-numeric:tabular-nums}
.dsho-card{background:var(--dsw-alias-bg-layer-1,rgba(128,128,128,.06));border:1px solid var(--dsw-alias-border-l1,rgba(128,128,128,.18));border-radius:12px;padding:14px 16px}
.dsho-card h3{margin:0 0 10px;font-size:13.5px;font-weight:650;display:flex;align-items:center;justify-content:space-between;gap:8px}
.dsho-mono{font-family:var(--ds-font-family-code,ui-monospace,Menlo,monospace);font-size:11.5px;font-variant-numeric:tabular-nums}
.dsho-empty{border:1px dashed var(--dsw-alias-border-l2,rgba(128,128,128,.24));border-radius:12px;padding:28px 20px;text-align:center;display:flex;flex-direction:column;align-items:center;gap:8px;color:var(--dsw-alias-label-secondary)}
.dsho-empty-title{font-size:13.5px;font-weight:650;color:var(--dsw-alias-label-primary)}
.dsho-empty-body{font-size:12px;max-width:460px;line-height:1.5}
.dsho-split{display:grid;grid-template-columns:300px minmax(0,1fr);gap:14px;align-items:start}
.dsho-rail{background:var(--dsw-alias-bg-layer-1,rgba(128,128,128,.06));border:1px solid var(--dsw-alias-border-l1,rgba(128,128,128,.18));border-radius:12px;padding:10px;display:flex;flex-direction:column;gap:8px;max-height:680px;overflow:auto}
.dsho-sess-item{width:100%;text-align:left;padding:9px 10px;border-radius:9px;border:1px solid transparent;background:transparent;color:inherit;cursor:pointer;display:flex;flex-direction:column;gap:4px;transition:background .15s,border-color .15s}
.dsho-sess-item:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.08))}
.dsho-sess-item.active{background:color-mix(in srgb,var(--dsw-alias-brand-primary,#3b82f6) 10%,transparent);border-color:color-mix(in srgb,var(--dsw-alias-brand-primary,#3b82f6) 42%,transparent)}
.dsho-pill-group{display:flex;gap:4px;flex-wrap:wrap}
.dsho-pill{height:24px;padding:0 9px;border-radius:999px;border:1px solid var(--dsw-alias-border-l1,rgba(128,128,128,.22));background:transparent;color:var(--dsw-alias-label-secondary);font-size:11.5px;font-weight:500;cursor:pointer}
.dsho-pill.active{background:color-mix(in srgb,var(--dsw-alias-brand-primary,#3b82f6) 14%,transparent);border-color:color-mix(in srgb,var(--dsw-alias-brand-primary,#3b82f6) 45%,transparent);color:var(--dsw-alias-label-primary)}
.dsho-tl{position:relative;padding-left:22px;display:flex;flex-direction:column;gap:12px;margin-top:4px}
.dsho-tl::before{content:"";position:absolute;left:8px;top:6px;bottom:6px;width:1.5px;background:var(--dsw-alias-border-l1,rgba(128,128,128,.22))}
.dsho-tl-item{position:relative;display:flex;flex-direction:column;gap:3px}
.dsho-tl-node{position:absolute;left:-22px;top:2px;width:17px;height:17px;border-radius:50%;background:var(--dsw-alias-bg-overlay,#1e1e22);border:1.5px solid var(--dsw-alias-border-l2,rgba(128,128,128,.35));display:flex;align-items:center;justify-content:center}
.dsho-tl-node.handoff{border-color:var(--color-emerald-500,#10b981);color:var(--color-emerald-500,#10b981)}
.dsho-tl-node.handback,.dsho-tl-node.user_interrupt{border-color:var(--color-amber-500,#f59e0b);color:var(--color-amber-500,#f59e0b)}
.dsho-tl-node.review{border-color:var(--color-blue-500,#3b82f6);color:var(--color-blue-500,#3b82f6)}
.dsho-plan-pre{margin:6px 0 0;padding:10px 12px;border-radius:8px;background:var(--dsw-alias-bg-base,rgba(0,0,0,.16));border:1px solid var(--dsw-alias-border-l1,rgba(128,128,128,.16));font-family:var(--ds-font-family-code,ui-monospace,Menlo,monospace);font-size:11.5px;white-space:pre-wrap;max-height:240px;overflow:auto;line-height:1.45}
.dsho-err{padding:8px 12px;border-radius:8px;background:color-mix(in srgb,var(--color-red-500,#ef4444) 14%,transparent);color:var(--color-red-500,#ef4444);font-size:12px}
.dsho-flash{padding:7px 12px;border-radius:8px;background:color-mix(in srgb,var(--color-emerald-500,#10b981) 14%,transparent);color:var(--color-emerald-500,#10b981);font-size:12px}
.dsho-legend{display:flex;flex-wrap:wrap;gap:12px;font-size:11.5px;color:var(--dsw-alias-label-secondary);margin-bottom:8px}
.dsho-leg-item{display:inline-flex;align-items:center;gap:5px}
.dsho-leg-sw{width:10px;height:10px;border-radius:2px;flex:none}
.dsho-table-wrap{overflow-x:auto}
.dsho-table{width:100%;border-collapse:collapse;font-size:12px;font-variant-numeric:tabular-nums}
.dsho-table th,.dsho-table td{padding:7px 8px;border-bottom:1px solid var(--dsw-alias-border-l1,rgba(128,128,128,.15));text-align:left;vertical-align:middle}
.dsho-table th{font-size:11px;font-weight:600;color:var(--dsw-alias-label-secondary);white-space:nowrap}
.dsho-table td.num,.dsho-table th.num{text-align:right;white-space:nowrap}
.dsho-price-grid{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:6px}
@container dsho-page (max-width:780px){.dsho-grid,.dsho-split{grid-template-columns:1fr}.dsho-strip{grid-template-columns:repeat(2,minmax(0,1fr))}.dsho-strip-item{border-bottom:1px solid var(--dsw-alias-border-l1,rgba(128,128,128,.14))}.dsho-price-grid{grid-template-columns:repeat(2,minmax(0,1fr))}}
@container dsho-page (max-width:480px){.dsho-strip{grid-template-columns:1fr}}
.dsho-sidepane{height:100%;overflow:auto;padding:12px;display:flex;flex-direction:column;gap:10px;box-sizing:border-box;color:var(--dsw-alias-label-primary);font-size:12.5px}
.dsho-sidepane .dsho-strip{grid-template-columns:repeat(2,minmax(0,1fr))}
.dsho-sidepane .dsho-strip-item{border-bottom:1px solid var(--dsw-alias-border-l1,rgba(128,128,128,.14))}
.dsho-sidepane .dsho-card{padding:11px 12px}
.dsho-hdr-btn{position:relative;display:inline-flex;align-items:center;justify-content:center;width:26px;height:26px;padding:0;border:none;border-radius:6px;background:transparent;color:var(--dsw-alias-label-secondary);cursor:pointer;transition:background .15s,color .15s}
.dsho-hdr-btn:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.12));color:var(--dsw-alias-label-primary)}
.dsho-hdr-btn .dsho-hdr-dot{position:absolute;right:3px;bottom:3px;width:6px;height:6px;border-radius:50%;border:1.5px solid var(--dsw-alias-bg-base,#18181b)}
.dsho-onboarding{background:color-mix(in srgb,var(--dsw-alias-brand-primary,#3b82f6) 8%,transparent);border:1px solid color-mix(in srgb,var(--dsw-alias-brand-primary,#3b82f6) 30%,transparent);border-radius:12px;padding:12px 14px;display:flex;flex-direction:column;gap:8px}
.dsho-presets,.dsho-mode-cards{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:10px}
.dsho-preset-card,.dsho-mode-card{text-align:left;padding:10px 12px;border-radius:10px;border:1px solid var(--dsw-alias-border-l1,rgba(128,128,128,.22));background:var(--dsw-alias-bg-layer-1,rgba(128,128,128,.05));color:inherit;cursor:pointer;display:flex;flex-direction:column;gap:4px;transition:border-color .15s,background .15s}
.dsho-preset-card:hover,.dsho-mode-card:hover{border-color:color-mix(in srgb,var(--dsw-alias-brand-primary,#3b82f6) 50%,transparent);background:color-mix(in srgb,var(--dsw-alias-brand-primary,#3b82f6) 6%,transparent)}
.dsho-preset-card.active,.dsho-mode-card.active{border-color:color-mix(in srgb,var(--dsw-alias-brand-primary,#3b82f6) 65%,transparent);background:color-mix(in srgb,var(--dsw-alias-brand-primary,#3b82f6) 11%,transparent)}
.dsho-drawer{background:var(--dsw-alias-bg-layer-1,rgba(128,128,128,.05));border:1px solid var(--dsw-alias-border-l1,rgba(128,128,128,.18));border-radius:12px;padding:10px 14px}
.dsho-drawer>summary{cursor:pointer;font-size:13px;font-weight:600;color:var(--dsw-alias-label-primary);list-style:none;display:flex;align-items:center;justify-content:space-between}
.dsho-drawer-body{margin-top:10px;display:flex;flex-direction:column;gap:8px}
.dsho-cap-strip{display:flex;flex-wrap:wrap;gap:8px;margin-top:6px;font-size:11.5px;color:var(--dsw-alias-label-secondary)}
.dsho-cap-pill{display:inline-flex;align-items:center;gap:5px;padding:2px 8px;border-radius:999px;border:1px solid var(--dsw-alias-border-l1,rgba(128,128,128,.2));background:var(--dsw-alias-bg-base,rgba(0,0,0,.08))}
.dsho-worker-item{padding:8px 10px;border-radius:9px;border:1px solid var(--dsw-alias-border-l1,rgba(128,128,128,.18));background:var(--dsw-alias-bg-base,rgba(0,0,0,.08));display:flex;flex-direction:column;gap:4px}
.dsho-warn-banner{padding:8px 10px;border-radius:8px;border:1px solid color-mix(in srgb,var(--color-amber-500,#f59e0b) 45%,transparent);background:color-mix(in srgb,var(--color-amber-500,#f59e0b) 12%,transparent);color:var(--color-amber-500,#f59e0b);font-size:11.5px;line-height:1.4}
@container dsho-page (max-width:780px){.dsho-presets,.dsho-mode-cards{grid-template-columns:1fr}}
`

    function OrchestratorIcon({ size = 15, className = '' }) {
      return h('svg', {
        width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor',
        strokeWidth: 1.7, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true,
        className: className || undefined,
        style: { flex: 'none', display: 'block' },
      },
      h('rect', { x: 2.5, y: 2.5, width: 8, height: 8, rx: 2.2 }),
      h('circle', { cx: 6.5, cy: 6.5, r: 1.5, fill: '#3b82f6', stroke: 'none' }),
      h('rect', { x: 13.5, y: 13.5, width: 8, height: 8, rx: 2.2 }),
      h('circle', { cx: 17.5, cy: 17.5, r: 1.5, fill: '#10b981', stroke: 'none' }),
      h('path', { d: 'M10.5 6.5H15.5C16.6 6.5 17.5 7.4 17.5 8.5V11.8' }),
      h('path', { d: 'M13.5 17.5H8.5C7.4 17.5 6.5 16.6 6.5 15.5V12.2' }))
    }

    function VisionIcon({ size = 13 }) {
      return h('svg', {
        width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor',
        strokeWidth: 1.7, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true,
        style: { flex: 'none', opacity: 0.75 },
      },
      h('path', { d: 'M2 12s3.5-6 10-6 10 6 10 6-3.5 6-10 6-10-6-10-6z' }),
      h('circle', { cx: 12, cy: 12, r: 2.5 }))
    }

    function TimelineGlyph({ type }) {
      if (type === 'handoff') {
        return h('svg', { width: 9, height: 9, viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor', strokeWidth: 2, strokeLinecap: 'round', strokeLinejoin: 'round' },
          h('path', { d: 'M3 8h10M9 4l4 4-4 4' }))
      }
      if (type === 'handback' || type === 'user_interrupt') {
        return h('svg', { width: 9, height: 9, viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor', strokeWidth: 2, strokeLinecap: 'round', strokeLinejoin: 'round' },
          h('path', { d: 'M13 8H3M7 4L3 8l4 4' }))
      }
      return h('svg', { width: 9, height: 9, viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor', strokeWidth: 2, strokeLinecap: 'round', strokeLinejoin: 'round' },
        h('circle', { cx: 8, cy: 8, r: 3.5 }))
    }

    function RouteSelector({ label, value, catalog, onChange, t, compact = false, emptyLabel = null }) {
      const providers = catalog?.providers || []
      const currentKey = routeKey(value)
      const selectedModel = useMemo(() => {
        if (!value) return null
        const p = providers.find((x) => x.id === value.provider)
        return p?.models?.find((m) => m.id === value.model) || null
      }, [providers, value])
      const efforts = selectedModel?.reasoningEfforts || []
      const pricing = value ? resolveClientPricing(value.provider, value.model, catalog) : null

      const onModelSelect = (e) => {
        const raw = e.target.value
        if (!raw) { onChange(null); return }
        const idx = raw.indexOf('/')
        if (idx <= 0) return
        onChange({ provider: raw.slice(0, idx), model: raw.slice(idx + 1) })
      }

      const onEffortSelect = (e) => {
        if (!value) return
        const eff = e.target.value
        onChange(eff ? { provider: value.provider, model: value.model, reasoningEffort: eff } : { provider: value.provider, model: value.model })
      }

      const defaultEffLabel = selectedModel?.defaultEffort
        ? `${t('effortDefault')} (${selectedModel.defaultEffort})`
        : t('effortDefault')

      return h('div', { className: 'dsho-field' },
        h('label', null, label),
        h('div', { className: 'dsho-row' },
          h('select', { className: 'dsho-select', value: currentKey, onChange: onModelSelect },
            h('option', { value: '' }, emptyLabel || t('unconfigured')),
            currentKey && !providers.some((p) => p.id === value.provider && p.models.some((m) => m.id === value.model))
              ? h('option', { value: currentKey }, currentKey)
              : null,
            providers.map((p) => h('optgroup', { key: p.id, label: `${p.name} (${p.id})` },
              p.models.map((m) => h('option', { key: `${p.id}/${m.id}`, value: `${p.id}/${m.id}` }, `${m.name} — ${m.id}`)))),
          ),
          efforts.length > 1 && h('select', {
            className: 'dsho-select effort',
            value: value?.reasoningEffort || '',
            onChange: onEffortSelect,
            title: t('effort'),
          },
          h('option', { value: '' }, defaultEffLabel),
          efforts.map((ef) => h('option', { key: ef.id, value: ef.id }, ef.name || ef.id))),
          efforts.length === 1 && h('span', {
            className: 'dsho-effort-fixed',
            title: t('effort'),
          }, `${efforts[0].id} (${t('effortFixed')})`),
        ),
        value && !compact && h('div', { className: 'dsho-meta-line' },
          selectedModel?.contextWindow && h('span', null, `${fmtCtx(selectedModel.contextWindow)} ctx`),
          Array.isArray(selectedModel?.inputModalities) && selectedModel.inputModalities.includes('image') && h('span', { className: 'dsho-row', style: { gap: 3 } }, h(VisionIcon, { size: 12 }), 'Vision'),
          pricing && h('span', null, pricing.isFree
            ? t('models.free')
            : (pricing.matched ? `$${pricing.input}/$${pricing.cacheRead}/$${pricing.output} per 1M` : t('models.unpriced'))),
        ),
      )
    }

    function CostComparisonSvg({ plannerOnlyUsd, actualUsd, plannerUsd, executorUsd, reviewerUsd = 0, t }) {
      const maxVal = Math.max(0.0001, plannerOnlyUsd || 0, actualUsd || 0)
      const labelW = 148
      const barW = 410
      const rightW = 150
      const svgW = labelW + barW + rightW
      const svgH = 84

      const wBaseline = plannerOnlyUsd ? Math.max(4, (plannerOnlyUsd / maxVal) * barW) : 0
      const wPlan = actualUsd > 0 ? Math.max(plannerUsd > 0 ? 3 : 0, (plannerUsd / maxVal) * barW) : 0
      const wExec = actualUsd > 0 ? Math.max(executorUsd > 0 ? 3 : 0, (executorUsd / maxVal) * barW) : 0
      const wRev = actualUsd > 0 ? Math.max(reviewerUsd > 0 ? 3 : 0, (reviewerUsd / maxVal) * barW) : 0

      return h('svg', { viewBox: `0 0 ${svgW} ${svgH}`, style: { width: '100%', height: 'auto', display: 'block' } },
        h('text', { x: 0, y: 24, fill: 'currentColor', fontSize: 12, fontWeight: 600 }, t('impact.plannerOnly')),
        h('rect', { x: labelW, y: 11, width: barW, height: 18, rx: 4, fill: 'rgba(128,128,128,0.12)' }),
        wBaseline > 0 && h('rect', { x: labelW, y: 11, width: wBaseline, height: 18, rx: 4, fill: '#94a3b8' }),
        h('text', { x: labelW + barW + 10, y: 24, fill: 'currentColor', fontSize: 11.5, fontFamily: 'ui-monospace, Menlo, monospace' }, fmtUsd(plannerOnlyUsd)),

        h('text', { x: 0, y: 58, fill: 'currentColor', fontSize: 12, fontWeight: 600 }, t('impact.actualCost')),
        h('rect', { x: labelW, y: 45, width: barW, height: 18, rx: 4, fill: 'rgba(128,128,128,0.12)' }),
        wPlan > 0 && h('rect', { x: labelW, y: 45, width: wPlan, height: 18, rx: 3, fill: '#3b82f6' }),
        wExec > 0 && h('rect', { x: labelW + wPlan, y: 45, width: wExec, height: 18, rx: 3, fill: '#10b981' }),
        wRev > 0 && h('rect', { x: labelW + wPlan + wExec, y: 45, width: wRev, height: 18, rx: 3, fill: '#8b5cf6' }),
        h('text', { x: labelW + barW + 10, y: 58, fill: 'currentColor', fontSize: 11.5, fontFamily: 'ui-monospace, Menlo, monospace' }, fmtUsd(actualUsd)),
      )
    }

    function TokenCompositionSvg({ rows, t }) {
      const maxTotal = Math.max(1, ...rows.map((r) => r.summary?.total || 0))
      const rowH = 34
      const labelW = 148
      const barW = 410
      const rightW = 150
      const svgW = labelW + barW + rightW
      const svgH = Math.max(44, rows.length * rowH + 6)
      const colors = {
        cacheRead: '#10b981',
        uncachedInput: '#3b82f6',
        cacheWrite: '#f59e0b',
        output: '#8b5cf6',
      }

      return h('div', null,
        h('div', { className: 'dsho-legend' },
          h('span', { className: 'dsho-leg-item' }, h('span', { className: 'dsho-leg-sw', style: { background: colors.cacheRead } }), t('impact.legCacheRead')),
          h('span', { className: 'dsho-leg-item' }, h('span', { className: 'dsho-leg-sw', style: { background: colors.uncachedInput } }), t('impact.legUncached')),
          h('span', { className: 'dsho-leg-item' }, h('span', { className: 'dsho-leg-sw', style: { background: colors.cacheWrite } }), t('impact.legCacheWrite')),
          h('span', { className: 'dsho-leg-item' }, h('span', { className: 'dsho-leg-sw', style: { background: colors.output } }), t('impact.legOutput')),
        ),
        h('svg', { viewBox: `0 0 ${svgW} ${svgH}`, style: { width: '100%', height: 'auto', display: 'block' } },
          rows.map((row, idx) => {
            const s = row.summary || {}
            const y = idx * rowH + 6
            const segs = [
              { key: 'cacheRead', val: s.cacheRead || 0, color: colors.cacheRead },
              { key: 'uncachedInput', val: s.uncachedInput || 0, color: colors.uncachedInput },
              { key: 'cacheWrite', val: s.cacheWrite || 0, color: colors.cacheWrite },
              { key: 'output', val: s.output || 0, color: colors.output },
            ]
            let xCursor = labelW
            return h('g', { key: row.id },
              h('text', { x: 0, y: y + 14, fill: 'currentColor', fontSize: 11.5, fontWeight: 600 }, row.label),
              h('rect', { x: labelW, y: y + 2, width: barW, height: 16, rx: 4, fill: 'rgba(128,128,128,0.12)' }),
              segs.map((seg) => {
                const w = seg.val > 0 ? Math.max(2, (seg.val / maxTotal) * barW) : 0
                const rect = w > 0 ? h('rect', { key: seg.key, x: xCursor, y: y + 2, width: w, height: 16, fill: seg.color }) : null
                xCursor += w
                return rect
              }),
              h('text', {
                x: labelW + barW + 10, y: y + 14, fill: 'currentColor', fontSize: 11,
                fontFamily: 'ui-monospace, Menlo, monospace',
              }, `${fmtNum(s.total || 0)} (${fmtPct(s.cacheHitRate)})`),
            )
          }),
        ),
      )
    }

    function StepWaterfallSvg({ steps }) {
      const list = Array.isArray(steps) ? steps : []
      if (list.length === 0) return null
      const svgW = 680
      const svgH = 74
      const padL = 6
      const padR = 6
      const plotW = svgW - padL - padR
      const maxSteps = Math.max(list.length, 1)
      const colW = plotW / maxSteps
      const barW = Math.max(3, Math.min(18, colW - 2))
      const linePts = list.map((s, i) => {
        const cx = padL + i * colW + colW / 2
        const cy = 6 + (1 - (s.cacheHitRate || 0)) * 50
        return `${cx.toFixed(1)},${cy.toFixed(1)}`
      }).join(' ')

      return h('svg', { viewBox: `0 0 ${svgW} ${svgH}`, style: { width: '100%', height: 'auto', display: 'block' } },
        h('line', { x1: padL, y1: 56, x2: svgW - padR, y2: 56, stroke: 'rgba(128,128,128,0.2)', strokeWidth: 1 }),
        h('line', { x1: padL, y1: 6, x2: svgW - padR, y2: 6, stroke: 'rgba(128,128,128,0.15)', strokeDasharray: '3 3', strokeWidth: 1 }),
        list.map((s, i) => {
          const cx = padL + i * colW + (colW - barW) / 2
          const hit = s.cacheHitRate || 0
          const bh = Math.max(4, hit * 50)
          const fill = s.role === 'planner' ? '#3b82f6' : (s.role === 'executor' ? '#10b981' : (s.role === 'reviewer' ? '#8b5cf6' : '#94a3b8'))
          return h('g', { key: `${s.turn}:${s.step}:${i}` },
            h('rect', { x: cx, y: 56 - bh, width: barW, height: bh, rx: 2, fill, opacity: 0.78 },
              h('title', null, `T${s.turn}:S${s.step} · ${s.role} (${s.model}${s.reasoningEffort ? `@${s.reasoningEffort}` : ''}) · Cache ${fmtPct(s.cacheHitRate)} · In ${fmtNum(s.billedInput)} · Out ${fmtNum(s.output)} · ${fmtMs(s.durationMs)}`)),
          )
        }),
        list.length > 1 && h('polyline', {
          fill: 'none', stroke: 'currentColor', strokeOpacity: 0.65, strokeWidth: 1.4, points: linePts,
        }),
        h('text', { x: padL, y: 70, fill: 'currentColor', opacity: 0.55, fontSize: 9.5, fontFamily: 'ui-monospace, Menlo, monospace' }, 'S1'),
        h('text', { x: svgW - padR, y: 70, textAnchor: 'end', fill: 'currentColor', opacity: 0.55, fontSize: 9.5, fontFamily: 'ui-monospace, Menlo, monospace' }, `S${list.length} (${fmtPct(list[list.length - 1]?.cacheHitRate)})`),
      )
    }

    function RoleModelBreakdownTable({ summary, costByRoleModel, costByRole = null, t }) {
      const roles = [
        { key: 'planner', label: 'Planner', badge: 'plan' },
        { key: 'executor', label: 'Executor', badge: 'exec' },
        { key: 'reviewer', label: 'Reviewer', badge: 'rev' },
        { key: 'single', label: 'Single', badge: '' },
      ].filter((r) => (summary?.byRole?.[r.key]?.stepCount || 0) > 0)

      if (roles.length === 0) {
        return h('p', { className: 'dsho-sub' }, t('breakdown.empty'))
      }

      const rows = []
      for (const r of roles) {
        const rb = summary.byRole[r.key]
        const models = Object.values(summary.byRoleModel?.[r.key] || {})
          .sort((a, b) => (b.total - a.total) || String(a.key).localeCompare(String(b.key)))
        const roleUsd = costByRole?.[r.key]
          ?? models.reduce((acc, m) => acc + (costByRoleModel?.[r.key]?.[m.key]?.usd || 0), 0)
        const hasAnyCost = costByRole?.[r.key] != null || models.some((m) => costByRoleModel?.[r.key]?.[m.key]?.usd != null)

        rows.push(h('tr', { key: `role-${r.key}`, className: 'dsho-role-row' },
          h('td', null, h('span', { className: `dsho-badge ${r.badge}` }, r.label)),
          h('td', { className: 'num dsho-mono' }, String(rb.stepCount || 0)),
          h('td', { className: 'num dsho-mono' }, `${fmtNum(rb.uncachedInput || 0)} / ${fmtNum(rb.cacheRead || 0)} / ${fmtNum(rb.cacheWrite || 0)}`),
          h('td', { className: 'num dsho-mono' }, fmtNum(rb.output || 0)),
          h('td', { className: 'num dsho-mono' }, fmtNum(rb.total || 0)),
          h('td', { className: 'num dsho-mono' }, fmtPct(rb.cacheHitRate)),
          h('td', { className: 'num dsho-mono' }, hasAnyCost ? fmtUsd(roleUsd) : '—'),
        ))

        for (const m of models) {
          const mUsd = costByRoleModel?.[r.key]?.[m.key]?.usd
          rows.push(h('tr', { key: `rm-${r.key}-${m.key}` },
            h('td', { className: 'dsho-mono dsho-model-indent' },
              m.key,
              Array.isArray(m.efforts) && m.efforts.map((ef) => h('span', { key: ef, className: 'dsho-effort-tag' }, ef))),
            h('td', { className: 'num dsho-mono' }, String(m.stepCount || 0)),
            h('td', { className: 'num dsho-mono' }, `${fmtNum(m.uncachedInput || 0)} / ${fmtNum(m.cacheRead || 0)} / ${fmtNum(m.cacheWrite || 0)}`),
            h('td', { className: 'num dsho-mono' }, fmtNum(m.output || 0)),
            h('td', { className: 'num dsho-mono' }, fmtNum(m.total || 0)),
            h('td', { className: 'num dsho-mono' }, fmtPct(m.cacheHitRate)),
            h('td', { className: 'num dsho-mono' }, typeof mUsd === 'number' ? fmtUsd(mUsd) : '—'),
          ))
        }
      }

      return h('div', { className: 'dsho-table-wrap' },
        h('table', { className: 'dsho-table' },
          h('thead', null, h('tr', null,
            h('th', null, t('breakdown.colRoleModel')),
            h('th', { className: 'num' }, t('breakdown.colSteps')),
            h('th', { className: 'num' }, t('breakdown.colInput')),
            h('th', { className: 'num' }, t('breakdown.colOutput')),
            h('th', { className: 'num' }, t('breakdown.colTotal')),
            h('th', { className: 'num' }, t('breakdown.colHit')),
            h('th', { className: 'num' }, t('breakdown.colCost')),
          )),
          h('tbody', null, rows),
        ),
      )
    }

    function ImpactTab({ snap, onInspectSession, t }) {
      const impact = snap.impact
      const orchSessions = useMemo(() => (snap.sessions || []).filter((s) => (
        s.telemetry && s.telemetry.stepCount > 0 && (s.enabled || s.totalHandoffs > 0 || s.telemetry.byRole.executor.stepCount > 0)
      )), [snap.sessions])

      if (!impact || impact.sessionCount === 0) {
        return h('div', { className: 'dsho-empty' },
          h(OrchestratorIcon, { size: 26 }),
          h('div', { className: 'dsho-empty-title' }, t('impact.emptyTitle')),
          h('div', { className: 'dsho-empty-body' }, t('impact.emptyBody')),
        )
      }

      const s = impact.summary || {}
      const roleRows = [
        { id: 'all', label: t('impact.allRole'), summary: s },
        { id: 'planner', label: `Planner (${s.byRole?.planner?.stepCount || 0})`, summary: s.byRole?.planner },
        { id: 'executor', label: `Executor (${s.byRole?.executor?.stepCount || 0})`, summary: s.byRole?.executor },
        ...((s.byRole?.reviewer?.stepCount || 0) > 0
          ? [{ id: 'reviewer', label: `Reviewer (${s.byRole.reviewer.stepCount})`, summary: s.byRole.reviewer }]
          : []),
      ]
      const hasAnyReviewerSteps = (s.byRole?.reviewer?.stepCount || 0) > 0 || orchSessions.some((x) => (x.telemetry?.byRole?.reviewer?.stepCount || 0) > 0)

      return h('div', { style: { display: 'flex', flexDirection: 'column', gap: 14 } },
        h('div', { className: 'dsho-strip' },
          h('div', { className: 'dsho-strip-item' },
            h('span', { className: 'dsho-strip-label' }, t('impact.totalSaved')),
            h('span', { className: 'dsho-strip-val', style: { color: (impact.savedUsd ?? 0) >= 0 ? 'var(--color-emerald-500,#10b981)' : 'var(--color-amber-500,#f59e0b)' } },
              impact.savedUsd != null ? `${fmtUsd(impact.savedUsd)} (${fmtPct(impact.savedPct)})` : '—'),
            h('span', { className: 'dsho-strip-sub' }, `${fmtUsd(impact.actualUsd)} vs ${fmtUsd(impact.plannerOnlyUsd)}${impact.switchTaxUsd != null ? ` · Switch tax ~${fmtUsd(impact.switchTaxUsd)}` : ''}${impact.singleSteps > 0 ? ` · Direct/Single ${impact.singleSteps}s (${fmtUsd(impact.singleUsd)}) excl.` : ''}`),
          ),
          h('div', { className: 'dsho-strip-item' },
            h('span', { className: 'dsho-strip-label' }, t('impact.offload')),
            h('span', { className: 'dsho-strip-val' }, fmtPct(s.executorOffloadRate)),
            h('span', { className: 'dsho-strip-sub' }, `${s.byRole?.executor?.stepCount || 0}/${s.stepCount || 0} ${t('sessions.steps')} (${fmtPct(impact.stepOffloadRate)})`),
          ),
          h('div', { className: 'dsho-strip-item' },
            h('span', { className: 'dsho-strip-label' }, t('impact.cacheHit')),
            h('span', { className: 'dsho-strip-val' }, fmtPct(impact.overallHitRate ?? s.cacheHitRate)),
            h('span', { className: 'dsho-strip-sub' }, `Steady ${fmtPct(impact.sameModelSteadyHitRate ?? impact.executorSteadyHitRate)} · Switch S1 ${fmtPct(impact.switchHitRate)} (${impact.switchCount || 0}× · ${fmtNum(impact.switchUncachedTokens || 0)} unc)`),
          ),
          h('div', { className: 'dsho-strip-item' },
            h('span', { className: 'dsho-strip-label' }, t('impact.sessionsCount')),
            h('span', { className: 'dsho-strip-val' }, String(impact.sessionCount)),
            h('span', { className: 'dsho-strip-sub' }, impact.completedTurns > 0
              ? `First-pass ${fmtPct(impact.firstPassRate)} (${impact.firstPassTurns}/${impact.completedTurns}) · ${impact.reworkTurns || 0} rework · ${impact.autoFailoverCount || 0} failovers${(impact.avgPlannerStepMs || impact.avgExecutorStepMs) ? ` · Avg P ${fmtMs(impact.avgPlannerStepMs || 0)} / E ${fmtMs(impact.avgExecutorStepMs || 0)}` : ''}`
              : `${fmtNum(s.total || 0)} total tokens${(impact.avgPlannerStepMs || impact.avgExecutorStepMs) ? ` · Avg P ${fmtMs(impact.avgPlannerStepMs || 0)} / E ${fmtMs(impact.avgExecutorStepMs || 0)}` : ''}`),
          ),
        ),

        impact.lowFirstPassWarning && h('div', { className: 'dsho-err', style: { borderColor: 'rgba(245,158,11,0.45)', background: 'rgba(245,158,11,0.10)', color: 'var(--color-amber-500,#f59e0b)' } },
          t('impact.lowFirstPassWarn'),
        ),

        Array.isArray(impact.unpricedModels) && impact.unpricedModels.length > 0
          && h('div', { className: 'dsho-err', style: { borderColor: 'rgba(245,158,11,0.45)', background: 'rgba(245,158,11,0.10)', color: 'var(--color-amber-500,#f59e0b)' } },
            t('impact.unpricedWarn', { models: impact.unpricedModels.join(', ') }),
          ),

        ((impact.switchTaxUsd || 0) >= 1 || (impact.actualUsd > 0 && (impact.switchTaxUsd || 0) / impact.actualUsd >= 0.25)) && h('div', { className: 'dsho-warn-banner' },
          t('impact.switchTip', { tax: fmtUsd(impact.switchTaxUsd || 0) }),
        ),

        impact.plannerOnlyUsd != null && h('section', { className: 'dsho-card' },
          h('h3', null,
            t('impact.costCard'),
            impact.savedPct != null && h('span', { className: 'dsho-badge exec' }, `${t('impact.savedBadge')} ${fmtPct(impact.savedPct)}`),
          ),
          h(CostComparisonSvg, {
            plannerOnlyUsd: impact.plannerOnlyUsd,
            actualUsd: impact.actualUsd,
            plannerUsd: impact.actualByRole?.planner ?? impact.actualUsd,
            executorUsd: impact.actualByRole?.executor ?? 0,
            reviewerUsd: impact.actualByRole?.reviewer ?? 0,
            t,
          }),
          h('p', { className: 'dsho-sub', style: { fontSize: 11, marginTop: 8, marginBottom: 0 } }, t('impact.disclaimer')),
        ),

        h('section', { className: 'dsho-card' },
          h('h3', null, t('impact.tokenCard')),
          h(TokenCompositionSvg, { rows: roleRows, t }),
        ),

        h('section', { className: 'dsho-card' },
          h('h3', null, t('breakdown.title')),
          h(RoleModelBreakdownTable, {
            summary: s,
            costByRoleModel: impact.actualByRoleModel,
            costByRole: impact.actualByRole,
            t,
          }),
        ),

        h('section', { className: 'dsho-card' },
          h('h3', null, t('impact.tableTitle')),
          h('div', { className: 'dsho-table-wrap' },
            h('table', { className: 'dsho-table' },
              h('thead', null, h('tr', null,
                h('th', null, 'Session'),
                h('th', null, 'Planner → Executor'),
                h('th', { className: 'num' }, hasAnyReviewerSteps ? 'P / E / R' : 'P / E'),
                h('th', { className: 'num' }, 'Offload'),
                h('th', { className: 'num' }, 'Overall / Steady'),
                h('th', { className: 'num' }, 'Actual'),
                h('th', { className: 'num' }, t('impact.savedBadge')),
                h('th', null, ''),
              )),
              h('tbody', null, orchSessions.map((sess) => {
                const st = sess.telemetry
                const sv = sess.savings
                const stepSplit = hasAnyReviewerSteps
                  ? `${st.byRole?.planner?.stepCount || 0} / ${st.byRole?.executor?.stepCount || 0} / ${st.byRole?.reviewer?.stepCount || 0}`
                  : `${st.byRole?.planner?.stepCount || 0} / ${st.byRole?.executor?.stepCount || 0}`
                return h('tr', { key: sess.sessionId },
                  h('td', { className: 'dsho-mono' }, sess.sessionId.slice(0, 18)),
                  h('td', { className: 'dsho-mono' }, `${shortModelName(sess.planner) || '—'} → ${shortModelName(sess.executor) || '—'}${sess.reviewer ? ` → ${shortModelName(sess.reviewer)}` : ''}`),
                  h('td', { className: 'num dsho-mono' }, stepSplit),
                  h('td', { className: 'num dsho-mono' }, fmtPct(st.executorOffloadRate)),
                  h('td', { className: 'num dsho-mono' }, `${fmtPct(st.cacheHitRate)} / ${fmtPct(st.executorSteadyHitRate ?? st.cacheHitRate)}`),
                  h('td', { className: 'num dsho-mono' }, sv ? fmtUsd(sv.actualUsd) : '—'),
                  h('td', { className: 'num dsho-mono', style: { color: sv?.savedUsd > 0 ? 'var(--color-emerald-500,#10b981)' : (sv?.savedUsd < 0 ? 'var(--color-amber-500,#f59e0b)' : undefined) } },
                    sv?.savedUsd != null ? `${fmtUsd(sv.savedUsd)} (${fmtPct(sv.savedPct)})` : '—'),
                  h('td', { className: 'num' }, h('button', {
                    type: 'button',
                    className: 'dsho-btn sm',
                    onClick: () => onInspectSession(sess.sessionId),
                  }, t('impact.inspect'))),
                )
              })),
            ),
          ),
        ),
      )
    }

    function SessionsTab({ store, snap, selectedId, onSelectId, t }) {
      const [query, setQuery] = useState('')
      const [filterMode, setFilterMode] = useState('all')

      const filtered = useMemo(() => {
        const q = query.trim().toLowerCase()
        return (snap.sessions || []).filter((s) => {
          if (filterMode === 'orch' && !(s.enabled || s.totalHandoffs > 0 || (s.telemetry?.byRole?.executor?.stepCount || 0) > 0)) {
            return false
          }
          if (!q) return true
          return s.sessionId.toLowerCase().includes(q)
            || (s.activePlanSummary || '').toLowerCase().includes(q)
            || routeKey(s.planner).toLowerCase().includes(q)
            || routeKey(s.executor).toLowerCase().includes(q)
        })
      }, [snap.sessions, query, filterMode])

      const activeSession = useMemo(() => (
        filtered.find((s) => s.sessionId === selectedId)
        || (snap.sessions || []).find((s) => s.sessionId === selectedId)
        || filtered[0]
        || null
      ), [filtered, snap.sessions, selectedId])

      useEffect(() => {
        if (activeSession?.sessionId) {
          void store.refresh(activeSession.sessionId)
          void store.loadSessionTelemetry(activeSession.sessionId)
        }
      }, [activeSession?.sessionId, store])

      if ((snap.sessions || []).length === 0) {
        return h('div', { className: 'dsho-empty' },
          h(OrchestratorIcon, { size: 26 }),
          h('div', { className: 'dsho-empty-title' }, t('sessions.emptyTitle')),
          h('div', { className: 'dsho-empty-body' }, t('sessions.emptyBody')),
        )
      }

      const detail = activeSession ? snap.telemetryDetails[activeSession.sessionId] : null
      const sessDetail = activeSession ? snap.sessionSnapshots[activeSession.sessionId]?.session : null
      const tel = detail?.summary || activeSession?.telemetry
      const sv = detail?.savings || activeSession?.savings
      const history = sessDetail?.history || activeSession?.history || []
      const activePlanText = sessDetail?.activePlan ?? activeSession?.activePlan ?? null

      return h('div', { className: 'dsho-split' },
        h('aside', { className: 'dsho-rail' },
          h('input', {
            className: 'dsho-input',
            type: 'search',
            placeholder: t('sessions.search'),
            value: query,
            onChange: (e) => setQuery(e.target.value),
          }),
          h('div', { className: 'dsho-pill-group' },
            ['all', 'orch'].map((m) => h('button', {
              key: m,
              type: 'button',
              className: 'dsho-pill' + (filterMode === m ? ' active' : ''),
              onClick: () => setFilterMode(m),
            }, t(m === 'all' ? 'sessions.filterAll' : 'sessions.filterOrch'))),
          ),
          filtered.map((s) => {
            const isSel = activeSession?.sessionId === s.sessionId
            const dotClass = !s.enabled ? '' : (s.phase === 'direct' ? 'direct' : (s.phase === 'executing' ? 'exec' : (s.phase === 'reviewing' ? 'rev' : 'plan')))
            return h('button', {
              key: s.sessionId,
              type: 'button',
              className: 'dsho-sess-item' + (isSel ? ' active' : ''),
              onClick: () => onSelectId(s.sessionId),
            },
            h('div', { className: 'dsho-row', style: { justifyContent: 'space-between' } },
              h('span', { className: 'dsho-row', style: { gap: 6, minWidth: 0 } },
                h('span', { className: `dsho-dot ${dotClass}` }),
                h('span', { className: 'dsho-mono', style: { fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis' } }, s.sessionId.slice(0, 18)),
                (s.childCount > 0 || s.workerCount > 0) && h('span', { className: 'dsho-badge plan', style: { fontSize: 10 } },
                  t('sessions.childWorkers', { count: Math.max(s.childCount || 0, s.workerCount || 0) })),
              ),
              h('span', { className: 'dsho-mono', style: { fontSize: 10.5, opacity: 0.65 } }, fmtTime(s.updatedAt)),
            ),
            h('div', { className: 'dsho-mono', style: { fontSize: 11, color: 'var(--dsw-alias-label-secondary)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } },
              `${shortModelName(s.planner) || '—'} → ${shortModelName(s.executor) || '—'}${s.reviewer ? ` → ${shortModelName(s.reviewer)}` : ''}`),
            s.telemetry && h('div', { className: 'dsho-mono', style: { fontSize: 10.5, color: 'var(--dsw-alias-label-tertiary)' } },
              `${s.telemetry.stepCount} ${t('sessions.steps')} · Offload ${fmtPct(s.telemetry.executorOffloadRate)}${s.savings?.savedUsd ? ` · -${fmtUsd(s.savings.savedUsd)}` : ''}`),
            )
          }),
        ),

        activeSession && h('div', { style: { display: 'flex', flexDirection: 'column', gap: 12, minWidth: 0 } },
          h('section', { className: 'dsho-card' },
            h('div', { className: 'dsho-row', style: { justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 } },
              h('div', null,
                h('div', { className: 'dsho-row', style: { gap: 8, flexWrap: 'wrap' } },
                  h('span', { className: 'dsho-mono', style: { fontWeight: 700, fontSize: 13 } }, activeSession.sessionId),
                  h('span', { className: `dsho-badge ${activeSession.enabled ? (activeSession.phase === 'direct' ? 'direct' : (activeSession.phase === 'executing' ? 'exec' : (activeSession.phase === 'reviewing' ? 'rev' : 'plan'))) : ''}` },
                    activeSession.enabled
                      ? (activeSession.phase === 'direct'
                        ? (activeSession.directOnce ? t('directOnce') : t('direct'))
                        : (activeSession.phase === 'executing' ? t('executing') : (activeSession.phase === 'reviewing' ? t('reviewing') : t('planning'))))
                      : t('off')),
                ),
                h('div', { className: 'dsho-sub dsho-mono' },
                  `${routeKey(activeSession.planner) || t('unconfigured')}${activeSession.planner?.reasoningEffort ? `@${activeSession.planner.reasoningEffort}` : ''} → ${routeKey(activeSession.executor) || t('unconfigured')}${activeSession.executor?.reasoningEffort ? `@${activeSession.executor.reasoningEffort}` : ''}${activeSession.reviewer ? ` → R: ${routeKey(activeSession.reviewer)}${activeSession.reviewer.reasoningEffort ? `@${activeSession.reviewer.reasoningEffort}` : ''}` : ''}`),
              ),
              h('div', { className: 'dsho-row', style: { flexWrap: 'wrap' } },
                activeSession.enabled && activeSession.planner && activeSession.executor && h('button', {
                  type: 'button',
                  className: 'dsho-btn sm',
                  onClick: () => void store.updateSession(activeSession.sessionId, { directExecutor: activeSession.phase !== 'direct' }),
                }, activeSession.phase === 'direct' ? t('mode.orchestrated') : t('mode.direct')),
                (activeSession.phase === 'executing' || activeSession.phase === 'reviewing') && h('button', {
                  type: 'button',
                  className: 'dsho-btn sm',
                  onClick: () => void store.forceHandback(activeSession.sessionId),
                }, t('handbackNow')),
                h('button', {
                  type: 'button',
                  className: 'dsho-btn sm',
                  onClick: () => void store.resetSession(activeSession.sessionId),
                }, t('resetSession')),
              ),
            ),

            tel && h('div', { className: 'dsho-strip', style: { marginTop: 12 } },
              h('div', { className: 'dsho-strip-item' },
                h('span', { className: 'dsho-strip-label' }, t('sessions.steps')),
                h('span', { className: 'dsho-strip-val' }, String(tel.stepCount || 0)),
                h('span', { className: 'dsho-strip-sub' }, (tel.byRole?.reviewer?.stepCount || 0) > 0
                  ? `P ${tel.byRole?.planner?.stepCount || 0} / E ${tel.byRole?.executor?.stepCount || 0} / R ${tel.byRole.reviewer.stepCount}`
                  : `P ${tel.byRole?.planner?.stepCount || 0} / E ${tel.byRole?.executor?.stepCount || 0}`),
              ),
              h('div', { className: 'dsho-strip-item' },
                h('span', { className: 'dsho-strip-label' }, t('impact.offload')),
                h('span', { className: 'dsho-strip-val' }, fmtPct(tel.executorOffloadRate)),
                h('span', { className: 'dsho-strip-sub' }, `${fmtNum(tel.total || 0)} tokens`),
              ),
              h('div', { className: 'dsho-strip-item' },
                h('span', { className: 'dsho-strip-label' }, t('impact.cacheHit')),
                h('span', { className: 'dsho-strip-val' }, fmtPct(tel.cacheHitRate)),
                h('span', { className: 'dsho-strip-sub' }, (() => {
                  const cm = tel.cacheMetrics || activeSession?.telemetry?.cacheMetrics || null
                  const steady = fmtPct(cm?.sameModelSteadyHitRate ?? tel.executorSteadyHitRate)
                  const swCnt = cm?.switchCount != null ? `${cm.switchCount}×` : '—'
                  const swUnc = cm?.switchUncachedTokens != null ? `${fmtNum(cm.switchUncachedTokens)} unc` : '—'
                  return `Steady ${steady} · Switch ${swCnt} (${swUnc})`
                })()),
              ),
              h('div', { className: 'dsho-strip-item' },
                h('span', { className: 'dsho-strip-label' }, t('impact.totalSaved')),
                h('span', { className: 'dsho-strip-val', style: { color: sv?.savedUsd > 0 ? 'var(--color-emerald-500,#10b981)' : (sv?.savedUsd < 0 ? 'var(--color-amber-500,#f59e0b)' : undefined) } },
                  sv?.savedUsd != null ? fmtUsd(sv.savedUsd) : '—'),
                h('span', { className: 'dsho-strip-sub' }, sv ? `Actual ${fmtUsd(sv.actualUsd)}${sv.switchTaxUsd != null ? ` · Tax ~${fmtUsd(sv.switchTaxUsd)}` : ''}` : '—'),
              ),
            ),
            Array.isArray(sv?.unpricedModels) && sv.unpricedModels.length > 0
              && h('div', { className: 'dsho-err', style: { marginTop: 10, borderColor: 'rgba(245,158,11,0.45)', background: 'rgba(245,158,11,0.10)', color: 'var(--color-amber-500,#f59e0b)' } },
                t('impact.unpricedWarn', { models: sv.unpricedModels.join(', ') }),
              ),
            (sv?.switchTaxUsd || 0) >= 0.5 && h('div', { className: 'dsho-warn-banner', style: { marginTop: 10 } },
              t('impact.switchTip', { tax: fmtUsd(sv.switchTaxUsd) }),
            ),
          ),

          tel && h('section', { className: 'dsho-card' },
            h('h3', null, t('breakdown.title')),
            h(RoleModelBreakdownTable, {
              summary: tel,
              costByRoleModel: sv?.byRoleModel || detail?.cost?.byRoleModel,
              costByRole: sv?.byRole || detail?.cost?.byRole,
              t,
            }),
          ),

          h('section', { className: 'dsho-card' },
            h('h3', null,
              t('sessions.waterfallTitle'),
              detail?.steps?.length > 0 && h('div', { className: 'dsho-legend', style: { margin: 0 } },
                h('span', { className: 'dsho-leg-item' }, h('span', { className: 'dsho-leg-sw', style: { background: '#3b82f6' } }), 'Planner'),
                h('span', { className: 'dsho-leg-item' }, h('span', { className: 'dsho-leg-sw', style: { background: '#10b981' } }), 'Executor'),
                (tel?.byRole?.reviewer?.stepCount || 0) > 0 && h('span', { className: 'dsho-leg-item' }, h('span', { className: 'dsho-leg-sw', style: { background: '#8b5cf6' } }), 'Reviewer'),
              ),
            ),
            detail?.steps?.length > 0
              ? h(StepWaterfallSvg, { steps: detail.steps })
              : h('p', { className: 'dsho-sub' }, t('sessions.noSteps')),
          ),

          h('section', { className: 'dsho-card' },
            h('h3', null, t('sessions.timelineTitle'), h('span', { className: 'dsho-badge dsho-mono' }, `${history.length} events`)),
            history.length === 0
              ? h('p', { className: 'dsho-sub' }, t('sessions.noHistory'))
              : h('div', { className: 'dsho-tl' }, history.map((ev, idx) => {
                  const prevTs = idx > 0 ? history[idx - 1].ts : null
                  const delta = prevTs && ev.ts > prevTs ? ` (+${fmtMs(ev.ts - prevTs)})` : ''
                  const nodeKind = ev.type === 'handoff' ? 'handoff' : (ev.type === 'handback' || ev.type === 'user_interrupt' ? ev.type : 'review')
                  return h('div', { key: `${ev.ts}-${idx}`, className: 'dsho-tl-item' },
                    h('span', { className: `dsho-tl-node ${nodeKind}` }, h(TimelineGlyph, { type: ev.type })),
                    h('div', { className: 'dsho-row', style: { justifyContent: 'space-between', flexWrap: 'wrap' } },
                      h('div', { className: 'dsho-row', style: { flexWrap: 'wrap' } },
                        h('span', { className: `dsho-badge ${ev.type === 'handoff' || ev.type === 'pre_return_compact' ? 'exec' : (ev.type === 'executor_error' ? 'bad' : (ev.type === 'handback' || ev.type === 'error_failover' || ev.type === 'direct_escalate' || ev.type === 'executor_fallback' ? 'warn' : (ev.type === 'direct_enter' || ev.type === 'direct_exit' ? 'direct' : 'plan')))}` }, ev.type),
                        h('span', { className: 'dsho-mono' }, `${ev.fromModel || '?'} → ${ev.toModel || '?'}`),
                      ),
                      h('span', { className: 'dsho-mono', style: { fontSize: 11, color: 'var(--dsw-alias-label-tertiary)' } }, `${fmtTime(ev.ts)}${delta}`),
                    ),
                    (ev.summary || ev.reason) && h('div', { style: { fontSize: 12, color: 'var(--dsw-alias-label-secondary)' } },
                      ev.reason ? `${ev.summary} — ${ev.reason}` : ev.summary),
                  )
                })),
            activeSession.verification?.command && h('div', { className: 'dsho-row', style: { marginTop: 12, gap: 8, flexWrap: 'wrap' } },
              h('span', { className: 'dsho-strip-label' }, t('sessions.verifyEvidence')),
              h('span', { className: `dsho-badge ${activeSession.verification.status === 'failed' ? 'warn' : 'plan'}` }, activeSession.verification.status),
            ),
            activePlanText && h('details', { style: { marginTop: 12 } },
              h('summary', { style: { cursor: 'pointer', fontSize: 12, fontWeight: 600, color: 'var(--dsw-alias-label-secondary)' } },
                `${t('sessions.activePlan')}${activeSession.activePlanSummary ? `: ${activeSession.activePlanSummary}` : ''}`),
              h('pre', { className: 'dsho-plan-pre' }, activePlanText),
            ),
          ),
        ),
      )
    }

    function ModelsTab({ store, snap, t }) {
      const [query, setQuery] = useState('')
      const [providerFilter, setProviderFilter] = useState('all')
      const [editingKey, setEditingKey] = useState(null)
      const [draft, setDraft] = useState({ input: '', cacheRead: '', cacheWrite: '', output: '' })
      const [saving, setSaving] = useState(false)
      const [rateError, setRateError] = useState('')

      const providers = snap.catalog?.providers || []
      const q = query.trim().toLowerCase()

      const visibleProviders = useMemo(() => {
        return providers
          .filter((p) => providerFilter === 'all' || p.id === providerFilter)
          .map((p) => ({
            ...p,
            models: (p.models || []).filter((m) => !q
              || m.id.toLowerCase().includes(q)
              || m.name.toLowerCase().includes(q)
              || p.id.toLowerCase().includes(q)
              || p.name.toLowerCase().includes(q)),
          }))
          .filter((p) => p.models.length > 0)
      }, [providers, providerFilter, q])

      const beginEdit = (providerId, model) => {
        const key = `${providerId}/${model.id}`
        const pr = resolveClientPricing(providerId, model.id, snap.catalog)
        setEditingKey(key)
        setDraft({
          input: String(pr.input ?? 0),
          cacheRead: String(pr.cacheRead ?? 0),
          cacheWrite: String(pr.cacheWrite ?? pr.input ?? 0),
          output: String(pr.output ?? 0),
        })
      }

      const saveEdit = async (key) => {
        if (!key || ['__proto__', 'constructor', 'prototype'].includes(String(key).split('/').pop())) {
          setRateError('models.invalidKey')
          return
        }
        const parseRate = (v) => {
          const n = Number(v)
          return Number.isFinite(n) && n >= 0 ? n : -1
        }
        const rates = {
          input: parseRate(draft.input),
          cacheRead: parseRate(draft.cacheRead),
          cacheWrite: parseRate(draft.cacheWrite),
          output: parseRate(draft.output),
        }
        if (Object.values(rates).some((n) => n < 0)) {
          setRateError('models.invalidRate') // surfaced inline instead of silently returning
          return
        }
        setRateError('')
        setSaving(true)
        await store.updatePricingOverride(key, rates)
        setSaving(false)
        setEditingKey(null)
      }

      const resetEdit = async (key) => {
        setSaving(true)
        await store.updatePricingOverride(key, null)
        setSaving(false)
        setEditingKey(null)
      }

      return h('div', { style: { display: 'flex', flexDirection: 'column', gap: 12 } },
        h('section', { className: 'dsho-card' },
          h('div', { className: 'dsho-row', style: { justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 } },
            h('h3', { style: { margin: 0 } }, t('models.title')),
            h('button', {
              type: 'button',
              className: 'dsho-btn sm',
              onClick: () => void store.refresh(undefined, true),
            }, t('refreshModels')),
          ),
          h('div', { className: 'dsho-row', style: { marginTop: 10, flexWrap: 'wrap', gap: 8 } },
            h('input', {
              className: 'dsho-input',
              style: { maxWidth: 260 },
              type: 'search',
              placeholder: t('models.search'),
              value: query,
              onChange: (e) => setQuery(e.target.value),
            }),
            h('div', { className: 'dsho-pill-group' },
              h('button', {
                type: 'button',
                className: 'dsho-pill' + (providerFilter === 'all' ? ' active' : ''),
                onClick: () => setProviderFilter('all'),
              }, t('models.allProviders')),
              providers.map((p) => h('button', {
                key: p.id,
                type: 'button',
                className: 'dsho-pill' + (providerFilter === p.id ? ' active' : ''),
                onClick: () => setProviderFilter(p.id),
              }, `${p.name} (${p.models.length})`)),
            ),
          ),
        ),

        visibleProviders.length === 0
          ? h('section', { className: 'dsho-card' }, h('p', { className: 'dsho-sub' }, t('noModels')))
          : visibleProviders.map((p) => h('section', { key: p.id, className: 'dsho-card' },
              h('h3', null,
                h('span', null, `${p.name} `, h('span', { className: 'dsho-mono', style: { opacity: 0.65 } }, `(${p.id})`)),
                h('span', { className: 'dsho-badge dsho-mono' }, `${p.models.length}`),
              ),
              h('div', { className: 'dsho-table-wrap' },
                h('table', { className: 'dsho-table' },
                  h('thead', null, h('tr', null,
                    h('th', null, t('models.colModel')),
                    h('th', { className: 'num' }, t('models.colCtx')),
                    h('th', null, t('models.colEfforts')),
                    h('th', { className: 'num' }, t('models.colPrice')),
                    h('th', null, t('models.colSource')),
                    h('th', { className: 'num' }, t('models.colAction')),
                  )),
                  h('tbody', null, p.models.map((m) => {
                    const key = `${p.id}/${m.id}`
                    const pr = resolveClientPricing(p.id, m.id, snap.catalog)
                    const isEditing = editingKey === key
                    const efforts = m.reasoningEfforts || []
                    const priceCell = !pr.matched
                      ? t('models.unpriced')
                      : pr.isFree
                        ? t('models.free')
                        : `$${pr.input} / $${pr.cacheRead} / $${pr.cacheWrite} / $${pr.output}`
                    return h(React.Fragment, { key },
                      h('tr', null,
                        h('td', null,
                          h('div', { className: 'dsho-row', style: { gap: 6 } },
                            h('span', { style: { fontWeight: 600 } }, m.name),
                            Array.isArray(m.inputModalities) && m.inputModalities.includes('image') && h(VisionIcon, { size: 12 }),
                          ),
                          h('div', { className: 'dsho-mono', style: { fontSize: 11, color: 'var(--dsw-alias-label-tertiary)' } }, m.id),
                        ),
                        h('td', { className: 'num dsho-mono' }, fmtCtx(m.contextWindow)),
                        h('td', null,
                          efforts.length === 0
                            ? h('span', { style: { fontSize: 11, color: 'var(--dsw-alias-label-tertiary)' } }, '—')
                            : h('div', { className: 'dsho-row', style: { flexWrap: 'wrap', gap: 4 } },
                                efforts.map((ef) => h('span', {
                                  key: ef.id,
                                  className: `dsho-badge dsho-mono${m.defaultEffort === ef.id ? ' plan' : ''}`,
                                }, efforts.length === 1 ? `${ef.id} (${t('effortFixed')})` : ef.id)),
                              ),
                        ),
                        h('td', { className: 'num dsho-mono' },
                          h('span', { className: pr.isFree ? 'dsho-badge exec' : (!pr.matched ? 'dsho-badge warn' : '') }, priceCell)),
                        h('td', null,
                          h('span', { className: `dsho-badge${pr.isCustom ? ' plan' : ''}` }, pr.source || '—')),
                        h('td', { className: 'num' },
                          h('button', {
                            type: 'button',
                            className: 'dsho-btn sm',
                            onClick: () => (isEditing ? setEditingKey(null) : beginEdit(p.id, m)),
                          }, isEditing ? t('models.cancel') : t('models.edit'))),
                      ),
                      isEditing && h('tr', null,
                        h('td', { colSpan: 6, style: { padding: '8px 10px', background: 'var(--dsw-alias-bg-base,rgba(0,0,0,.14))' } },
                          h('div', { className: 'dsho-price-grid' },
                            h('label', { className: 'dsho-field', style: { margin: 0 } }, h('span', null, 'Input $/1M'),
                              h('input', { className: 'dsho-input dsho-mono', type: 'number', step: '0.001', value: draft.input, onChange: (e) => setDraft({ ...draft, input: e.target.value }) })),
                            h('label', { className: 'dsho-field', style: { margin: 0 } }, h('span', null, 'CacheRead $/1M'),
                              h('input', { className: 'dsho-input dsho-mono', type: 'number', step: '0.001', value: draft.cacheRead, onChange: (e) => setDraft({ ...draft, cacheRead: e.target.value }) })),
                            h('label', { className: 'dsho-field', style: { margin: 0 } }, h('span', null, 'CacheWrite $/1M'),
                              h('input', { className: 'dsho-input dsho-mono', type: 'number', step: '0.001', value: draft.cacheWrite, onChange: (e) => setDraft({ ...draft, cacheWrite: e.target.value }) })),
                            h('label', { className: 'dsho-field', style: { margin: 0 } }, h('span', null, 'Output $/1M'),
                              h('input', { className: 'dsho-input dsho-mono', type: 'number', step: '0.001', value: draft.output, onChange: (e) => setDraft({ ...draft, output: e.target.value }) })),
                          ),
                          rateError && h('div', { className: 'dsho-err', style: { marginTop: 8 } }, t(rateError)),
                          h('div', { className: 'dsho-row', style: { marginTop: 8, justifyContent: 'flex-end' } },
                            pr.isCustom && h('button', { type: 'button', className: 'dsho-btn sm', disabled: saving, onClick: () => void resetEdit(key) }, t('models.reset')),
                            h('button', { type: 'button', className: 'dsho-btn sm primary', disabled: saving, onClick: () => void saveEdit(key) }, t('models.save')),
                          ),
                        ),
                      ),
                    )
                  })),
                ),
              ),
            )),

        (snap.catalog?.failures || []).length > 0 && h('section', { className: 'dsho-card' },
          h('h3', null, t('models.failures')),
          snap.catalog.failures.map((f) => h('div', { key: f.id, className: 'dsho-err', style: { marginTop: 6 } }, `${f.id}: ${f.message}`)),
        ),
      )
    }

    function openSessionSidePane(sidebarRight, sessionId) {
      if (!sidebarRight) return false
      try {
        if (sessionId && typeof sidebarRight.openTabIn === 'function') {
          sidebarRight.openTabIn(sessionId, RIGHT_TAB_KIND)
          return true
        }
        if (typeof sidebarRight.openTab === 'function') {
          sidebarRight.openTab(RIGHT_TAB_KIND)
          return true
        }
      } catch { /* ignore */ }
      return false
    }

    function SessionHeaderButton({ store, sidebarRight, sessionId, t }) {
      const snap = useStore(store)
      const sessSnap = sessionId ? snap.sessionSnapshots[sessionId] : null
      const eff = sessSnap?.effective || snap.global || { enabled: false, planner: null, executor: null }
      const sess = sessSnap?.session || null
      const phase = sess?.phase || 'planning'
      const ready = Boolean(eff.enabled && eff.planner && eff.executor)
      const dotClass = phase === 'direct' ? 'direct' : (phase === 'executing' ? 'exec' : (phase === 'reviewing' ? 'rev' : 'plan'))
      const label = `${t('sidepane.headerTooltip')}${ready ? ` (${phase})` : ''}`

      return h('button', {
        type: 'button',
        className: 'dsho-hdr-btn',
        title: label,
        'aria-label': label,
        onClick: () => openSessionSidePane(sidebarRight, sessionId),
      },
      h(OrchestratorIcon, { size: 14 }),
      ready && h('span', { className: `dsho-hdr-dot dsho-dot ${dotClass}` }))
    }

    function SessionSidePane({ store, ctx, sessionId, t }) {
      const snap = useStore(store)
      const [optimisticMode, setOptimisticMode] = useState(null)

      useEffect(() => {
        if (!sessionId) return
        void store.refresh(sessionId)
        void store.loadSessionTelemetry(sessionId)
        const timer = setInterval(() => {
          if (typeof document !== 'undefined' && document.hidden) return
          void store.refresh(sessionId)
          void store.loadSessionTelemetry(sessionId)
        }, 8000)
        return () => clearInterval(timer)
      }, [sessionId, store])

      const sessSnap = sessionId ? snap.sessionSnapshots[sessionId] : null
      const eff = sessSnap?.effective || snap.global || { enabled: false, planner: null, executor: null }
      const sess = sessSnap?.session || null
      const detail = sessionId ? snap.telemetryDetails[sessionId] : null
      const tel = detail?.summary || null
      const sv = detail?.savings || null
      const phase = sess?.phase || 'planning'
      const ready = Boolean(eff.enabled && eff.planner && eff.executor)
      const history = Array.isArray(sess?.history) ? sess.history : []
      useEffect(() => { setOptimisticMode(null) }, [phase, sess?.directOnce])
      const activeModeId = optimisticMode || (phase === 'direct' ? (sess?.directOnce ? 'once' : 'direct') : 'orch')
      const badgeClass = eff.enabled
        ? (phase === 'direct' ? 'direct' : (phase === 'executing' ? 'exec' : (phase === 'reviewing' ? 'rev' : 'plan')))
        : ''
      const phaseLabel = eff.enabled
        ? (phase === 'direct'
          ? (sess?.directOnce ? t('directOnce') : t('direct'))
          : (phase === 'executing' ? t('executing') : (phase === 'reviewing' ? t('reviewing') : t('planning'))))
        : t('off')
      const singleSteps = tel?.byRole?.single?.stepCount || 0
      const caps = snap.hostCapabilities
      const workers = Array.isArray(sess?.workers) ? sess.workers : []
      const modFiles = Array.isArray(sess?.modifiedFiles) ? sess.modifiedFiles : []
      const oobFiles = Array.isArray(sess?.outOfBoundsFiles) ? sess.outOfBoundsFiles : []
      const execMode = eff.executionMode || 'auto'
      const forecastKey = phase === 'direct'
        ? 'sidepane.forecast.direct'
        : (execMode === 'isolated' ? 'sidepane.forecast.isolated' : (execMode === 'inline' ? 'sidepane.forecast.inline' : 'sidepane.forecast.auto'))
      const showSwitchTaxWarn = Boolean(
        ready
        && phase !== 'direct'
        && execMode !== 'isolated'
        && (sess?.lastBilledInput || 0) >= 200000
        && caps && !caps.compaction,
      )

      return h('div', { className: 'dsho-sidepane' },
        snap.error && h('div', { className: 'dsho-err' }, snap.error),
        snap.telemetryError && h('div', { className: 'dsho-err' },
          t('sessions.telemetryError', { error: snap.telemetryError })),
        sess?.lastExecutorError && h('div', { className: 'dsho-err' },
          t('sidepane.execError', { model: sess.lastExecutorError.model || 'Executor', message: sess.lastExecutorError.message || '' })),
        showSwitchTaxWarn && h('div', { className: 'dsho-warn-banner' },
          t('sidepane.switchTaxWarn', { k: Math.round((sess.lastBilledInput || 0) / 1000) })),

        h('section', { className: 'dsho-card' },
          h('div', { className: 'dsho-row', style: { justifyContent: 'space-between', flexWrap: 'wrap', gap: 6 } },
            h('div', { className: 'dsho-row', style: { gap: 6, minWidth: 0 } },
              h(OrchestratorIcon, { size: 15 }),
              h('span', { style: { fontWeight: 700, fontSize: 13 } }, t('panel')),
              h('span', { className: `dsho-badge ${badgeClass}` }, phaseLabel),
            ),
            h('div', { className: 'dsho-row', style: { gap: 4 } },
              (phase === 'executing' || phase === 'reviewing') && sessionId && h('button', {
                type: 'button',
                className: 'dsho-btn sm',
                onClick: () => void store.forceHandback(sessionId),
              }, t('handbackNow')),
              sessionId && h('button', {
                type: 'button',
                className: 'dsho-btn sm',
                onClick: () => {
                  void store.refresh(sessionId)
                  void store.loadSessionTelemetry(sessionId)
                },
              }, t('refresh')),
            ),
          ),
          h('div', { className: 'dsho-sub dsho-mono', style: { marginTop: 6 } },
            `${routeKey(eff.planner) || t('unconfigured')}${eff.planner?.reasoningEffort ? `@${eff.planner.reasoningEffort}` : ''} → ${routeKey(eff.executor) || t('unconfigured')}${eff.executor?.reasoningEffort ? `@${eff.executor.reasoningEffort}` : ''}${eff.reviewer ? ` → R: ${routeKey(eff.reviewer)}${eff.reviewer.reasoningEffort ? `@${eff.reviewer.reasoningEffort}` : ''}` : ''}`),
          !eff.enabled && sessionId && h('div', { style: { marginTop: 8, padding: '8px 10px', borderRadius: 8, background: 'rgba(128,128,128,.08)' } },
            h('div', { style: { fontWeight: 600, fontSize: 12 } }, t('sidepane.notEnabledTitle')),
            h('div', { className: 'dsho-sub', style: { fontSize: 11, marginTop: 2 } }, t('sidepane.notEnabledBody')),
            h('button', {
              type: 'button',
              className: 'dsho-btn sm primary',
              style: { marginTop: 6 },
              onClick: () => void store.updateSession(sessionId, { enabled: true }),
            }, t('sidepane.enableNow')),
          ),
          ready && sessionId && h('div', { style: { marginTop: 8 } },
            h('div', { className: 'dsho-pill-group' },
              [
                {
                  id: 'auto',
                  label: t('execMode.auto'),
                  active: activeModeId === 'orch' && execMode === 'auto',
                  patch: (activeModeId === 'direct' || activeModeId === 'once') ? { executionMode: 'auto', directExecutor: false } : { executionMode: 'auto' },
                  opt: 'orch',
                },
                {
                  id: 'isolated',
                  label: t('execMode.isolated'),
                  active: activeModeId === 'orch' && execMode === 'isolated',
                  patch: (activeModeId === 'direct' || activeModeId === 'once') ? { executionMode: 'isolated', directExecutor: false } : { executionMode: 'isolated' },
                  opt: 'orch',
                },
                {
                  id: 'inline',
                  label: t('execMode.inline'),
                  active: activeModeId === 'orch' && execMode === 'inline',
                  patch: (activeModeId === 'direct' || activeModeId === 'once') ? { executionMode: 'inline', directExecutor: false } : { executionMode: 'inline' },
                  opt: 'orch',
                },
                { id: 'direct', label: t('mode.direct'), active: activeModeId === 'direct', patch: { directExecutor: true }, opt: 'direct' },
                { id: 'once', label: t('mode.directOnce'), active: activeModeId === 'once', patch: { directExecutor: 'once' }, opt: 'once' },
              ].map((m) => h('button', {
                key: m.id,
                type: 'button',
                className: 'dsho-pill' + (m.active ? ' active' : ''),
                onClick: () => {
                  setOptimisticMode(m.opt)
                  void store.updateSession(sessionId, m.patch)
                },
              }, m.label)),
            ),
            h('p', { className: 'dsho-sub', style: { fontSize: 11, marginTop: 4, marginBottom: 0 } }, t(forecastKey)),
            sess?.contextHealth?.autoIsolatedActive && h('p', { className: 'dsho-sub', style: { fontSize: 11, marginTop: 3, marginBottom: 0, color: 'var(--color-emerald-500,#10b981)' } },
              t('sidepane.autoIsolated', { k: Math.round((sess.contextHealth.billedInput || 0) / 1000) })),
          ),
          ready && sessionId && sess?.contextHealth?.canCompact && (sess.contextHealth.recommendSlim || sess.contextHealth.approachingCliff) && h('div', {
            className: 'dsho-warn-banner',
            style: { marginTop: 8, display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' },
          },
          h('span', { style: { fontSize: 11 } }, t('slim.banner', { k: Math.round((sess.contextHealth.billedInput || 0) / 1000) })),
          h('button', {
            type: 'button',
            className: 'dsho-btn sm primary',
            onClick: () => void store.compactSession(sessionId),
          }, t('slim.btn')),
          ),
        ),

        workers.length > 0 && h('section', { className: 'dsho-card' },
          h('h3', null, t('workers.title'), h('span', { className: 'dsho-badge dsho-mono' }, String(workers.length))),
          h('div', { style: { display: 'flex', flexDirection: 'column', gap: 6 } },
            workers.map((w) => {
              const wDot = w.status === 'running' ? 'exec' : (w.status === 'completed' ? 'plan' : (w.status === 'failed' ? 'warn' : ''))
              const wStatusLabel = t(`workers.${w.status}`) || w.status
              return h('div', { key: w.workerId, className: 'dsho-worker-item' },
                h('div', { className: 'dsho-row', style: { justifyContent: 'space-between', gap: 6 } },
                  h('span', { className: 'dsho-row', style: { gap: 6, minWidth: 0 } },
                    h('span', { className: `dsho-dot ${wDot}` }),
                    h('span', { style: { fontWeight: 600, fontSize: 12, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, w.summary),
                  ),
                  h('div', { className: 'dsho-row', style: { gap: 4, flex: 'none' } },
                    h('span', { className: `dsho-badge ${w.status === 'running' ? 'exec' : (w.status === 'failed' ? 'bad' : 'plan')}` }, wStatusLabel),
                    w.status === 'running' && sessionId && h('button', {
                      type: 'button',
                      className: 'dsho-btn sm',
                      onClick: () => void store.stopWorker(sessionId, w.workerId),
                    }, t('workers.stop')),
                  ),
                ),
                h('div', { className: 'dsho-mono', style: { fontSize: 11, color: 'var(--dsw-alias-label-secondary)' } },
                  `${w.executor || 'Executor'} · ${w.steps || 0}s · ${w.toolCalls || 0} tools · ${(w.modifiedFiles || []).length} files${w.verifyStatus && w.verifyStatus !== 'not-requested' ? ` · ${w.verifyStatus}` : ''}`),
                Array.isArray(w.outOfBoundsFiles) && w.outOfBoundsFiles.length > 0 && h('div', { className: 'dsho-warn-banner', style: { padding: '4px 7px', fontSize: 11 } },
                  t('workers.outOfBounds', { count: w.outOfBoundsFiles.length, files: w.outOfBoundsFiles.slice(0, 4).join(', ') })),
              )
            }),
          ),
        ),

        (sess?.activePlan || sess?.verification?.command || modFiles.length > 0) && h('section', { className: 'dsho-card' },
          sess?.verification?.command && h('div', { className: 'dsho-row', style: { gap: 6, flexWrap: 'wrap', marginBottom: (sess?.activePlan || modFiles.length > 0) ? 6 : 0 } },
            h('span', { className: 'dsho-strip-label' }, t('sessions.verifyEvidence')),
            h('span', { className: `dsho-badge ${sess.verification.status === 'failed' ? 'warn' : 'plan'}` }, sess.verification.status),
            h('span', { className: 'dsho-mono', style: { fontSize: 11, opacity: 0.8 } }, sess.verification.command),
          ),
          oobFiles.length > 0 && h('div', { className: 'dsho-warn-banner', style: { marginBottom: 6 } },
            t('workers.outOfBounds', { count: oobFiles.length, files: oobFiles.slice(0, 5).join(', ') })),
          modFiles.length > 0 && h('div', { className: 'dsho-row', style: { gap: 4, flexWrap: 'wrap', marginBottom: sess?.activePlan ? 6 : 0 } },
            h('span', { className: 'dsho-strip-label' }, t('workers.modifiedFiles')),
            modFiles.slice(0, 8).map((fp) => h('span', { key: fp, className: `dsho-badge dsho-mono ${oobFiles.includes(fp) ? 'warn' : ''}` }, fp)),
          ),
          sess?.activePlan && h('details', { open: true },
            h('summary', { style: { cursor: 'pointer', fontSize: 12, fontWeight: 600, color: 'var(--dsw-alias-label-secondary)' } },
              `${t('sessions.activePlan')}${sess.activePlanSummary ? `: ${sess.activePlanSummary}` : ''}`),
            h('pre', { className: 'dsho-plan-pre' }, sess.activePlan),
          ),
        ),

        tel && tel.stepCount > 0 && h('section', { className: 'dsho-card' },
          h('div', { className: 'dsho-strip' },
            h('div', { className: 'dsho-strip-item' },
              h('span', { className: 'dsho-strip-label' }, t('impact.totalSaved')),
              h('span', { className: 'dsho-strip-val', style: { color: (sv?.savedUsd ?? 0) >= 0 ? 'var(--color-emerald-500,#10b981)' : 'var(--color-amber-500,#f59e0b)' } },
                sv?.savedUsd != null ? `${fmtUsd(sv.savedUsd)} (${fmtPct(sv.savedPct)})` : '—'),
              h('span', { className: 'dsho-strip-sub' }, sv
                ? `Actual ${fmtUsd(sv.actualUsd)}${sv.switchTaxUsd != null ? ` · Tax ~${fmtUsd(sv.switchTaxUsd)}` : ''}${(sv.singleUsd > 0 || singleSteps > 0) ? ` · Single ${singleSteps}s (${fmtUsd(sv.singleUsd || 0)}) excl.` : ''}`
                : '—'),
            ),
            h('div', { className: 'dsho-strip-item' },
              h('span', { className: 'dsho-strip-label' }, t('impact.offload')),
              h('span', { className: 'dsho-strip-val' }, fmtPct(tel.executorOffloadRate)),
              h('span', { className: 'dsho-strip-sub' }, `${fmtNum(tel.total || 0)} tokens`),
            ),
            h('div', { className: 'dsho-strip-item' },
              h('span', { className: 'dsho-strip-label' }, t('impact.cacheHit')),
              h('span', { className: 'dsho-strip-val' }, fmtPct(tel.cacheHitRate)),
              h('span', { className: 'dsho-strip-sub' }, `Steady ${fmtPct(tel.cacheMetrics?.sameModelSteadyHitRate ?? tel.executorSteadyHitRate)}`),
            ),
            h('div', { className: 'dsho-strip-item' },
              h('span', { className: 'dsho-strip-label' }, t('sessions.steps')),
              h('span', { className: 'dsho-strip-val' }, String(tel.stepCount || 0)),
              h('span', { className: 'dsho-strip-sub' }, `${(tel.byRole?.reviewer?.stepCount || 0) > 0
                ? `P ${tel.byRole?.planner?.stepCount || 0} / E ${tel.byRole?.executor?.stepCount || 0} / R ${tel.byRole.reviewer.stepCount}`
                : `P ${tel.byRole?.planner?.stepCount || 0} / E ${tel.byRole?.executor?.stepCount || 0}`}${(detail?.childSessions?.length || 0) > 0 ? ` · ${t('sessions.childWorkers', { count: detail.childSessions.length })}` : ''}${(sess?.completedTurns || 0) > 0 ? ` · FP ${sess.firstPassTurns || 0}/${sess.completedTurns}` : ''}`),
            ),
          ),
          Array.isArray(sv?.unpricedModels) && sv.unpricedModels.length > 0 && h('div', {
            className: 'dsho-err',
            style: { marginTop: 8, borderColor: 'rgba(245,158,11,0.45)', background: 'rgba(245,158,11,0.10)', color: 'var(--color-amber-500,#f59e0b)' },
          }, t('impact.unpricedWarn', { models: sv.unpricedModels.join(', ') })),
          sv?.plannerOnlyUsd != null && h('p', { className: 'dsho-sub', style: { fontSize: 11, marginTop: 8, marginBottom: 0 } }, t('impact.disclaimer')),
        ),

        tel && tel.stepCount > 0 && h('section', { className: 'dsho-card' },
          h('h3', null, t('breakdown.title')),
          h(RoleModelBreakdownTable, {
            summary: tel,
            costByRoleModel: sv?.byRoleModel || detail?.cost?.byRoleModel,
            costByRole: sv?.byRole || detail?.cost?.byRole,
            t,
          }),
        ),

        detail?.steps?.length > 0 && h('section', { className: 'dsho-card' },
          h('h3', null,
            t('sessions.waterfallTitle'),
            h('div', { className: 'dsho-legend', style: { margin: 0 } },
              h('span', { className: 'dsho-leg-item' }, h('span', { className: 'dsho-leg-sw', style: { background: '#3b82f6' } }), 'Planner'),
              h('span', { className: 'dsho-leg-item' }, h('span', { className: 'dsho-leg-sw', style: { background: '#10b981' } }), 'Executor'),
              (tel?.byRole?.reviewer?.stepCount || 0) > 0 && h('span', { className: 'dsho-leg-item' }, h('span', { className: 'dsho-leg-sw', style: { background: '#8b5cf6' } }), 'Reviewer'),
            ),
          ),
          h(StepWaterfallSvg, { steps: detail.steps }),
        ),

        h('section', { className: 'dsho-card' },
          h('h3', null, t('sessions.timelineTitle'), h('span', { className: 'dsho-badge dsho-mono' }, `${history.length} events`)),
          history.length === 0
            ? h('p', { className: 'dsho-sub' }, t('sessions.noHistory'))
            : h('div', { className: 'dsho-tl' }, history.map((ev, idx) => {
                const prevTs = idx > 0 ? history[idx - 1].ts : null
                const delta = prevTs && ev.ts > prevTs ? ` (+${fmtMs(ev.ts - prevTs)})` : ''
                const nodeKind = ev.type === 'handoff' ? 'handoff' : (ev.type === 'handback' || ev.type === 'user_interrupt' ? ev.type : 'review')
                return h('div', { key: `${ev.ts}-${idx}`, className: 'dsho-tl-item' },
                  h('span', { className: `dsho-tl-node ${nodeKind}` }, h(TimelineGlyph, { type: ev.type })),
                  h('div', { className: 'dsho-row', style: { justifyContent: 'space-between', flexWrap: 'wrap' } },
                    h('div', { className: 'dsho-row', style: { flexWrap: 'wrap' } },
                      h('span', { className: `dsho-badge ${ev.type === 'handoff' || ev.type === 'pre_return_compact' ? 'exec' : (ev.type === 'handback' || ev.type === 'error_failover' || ev.type === 'direct_escalate' ? 'warn' : (ev.type === 'direct_enter' || ev.type === 'direct_exit' ? 'direct' : 'plan'))}` }, ev.type),
                      h('span', { className: 'dsho-mono' }, `${ev.fromModel || '?'} → ${ev.toModel || '?'}`),
                    ),
                    h('span', { className: 'dsho-mono', style: { fontSize: 11, color: 'var(--dsw-alias-label-tertiary)' } }, `${fmtTime(ev.ts)}${delta}`),
                  ),
                  (ev.summary || ev.reason) && h('div', { style: { fontSize: 12, color: 'var(--dsw-alias-label-secondary)' } },
                    ev.reason ? `${ev.summary} — ${ev.reason}` : ev.summary),
                )
              })),
        ),

        h('div', { className: 'dsho-row', style: { justifyContent: 'flex-end' } },
          h('button', {
            type: 'button',
            className: 'dsho-btn sm',
            onClick: () => {
              try { ctx.layout?.selectPanel?.(PANEL_ID) } catch { /* ignore */ }
            },
          }, t('openCenter')),
        ),
      )
    }

    function ComposerControl({ store, ctx, sessionId, getSidebarRight, t }) {
      const snap = useStore(store)
      const [open, setOpen] = useState(false)
      const [pos, setPos] = useState({ left: 16, bottom: 56 })
      const [optimisticMode, setOptimisticMode] = useState(null)
      const btnRef = useRef(null)
      const popRef = useRef(null)

      useEffect(() => {
        if (!sessionId) return
        void store.refresh(sessionId)
      }, [sessionId, store])

      useEffect(() => {
        if (!open) return
        const onDoc = (ev) => {
          if (popRef.current && popRef.current.contains(ev.target)) return
          if (btnRef.current && btnRef.current.contains(ev.target)) return
          setOpen(false)
        }
        document.addEventListener('mousedown', onDoc)
        return () => document.removeEventListener('mousedown', onDoc)
      }, [open])

      const toggleOpen = () => {
        if (!open && btnRef.current) {
          const rect = btnRef.current.getBoundingClientRect()
          const left = Math.max(12, Math.min(rect.left, window.innerWidth - 392))
          const bottom = Math.max(12, window.innerHeight - rect.top + 8)
          setPos({ left, bottom })
          void store.refresh(sessionId)
        }
        setOpen((v) => !v)
      }

      const sessSnap = sessionId ? snap.sessionSnapshots[sessionId] : null
      const eff = sessSnap?.effective || snap.global || { enabled: false, planner: null, executor: null }
      const sess = sessSnap?.session || null
      const ctxHealth = sess?.contextHealth || null
      const phase = sess?.phase || 'planning'
      const ready = Boolean(eff.enabled && eff.planner && eff.executor)
      const [pendingPlannerSwitch, setPendingPlannerSwitch] = useState(null)
      const [slimming, setSlimming] = useState(false)
      useEffect(() => { setOptimisticMode(null) }, [phase, sess?.directOnce])
      useEffect(() => { setPendingPlannerSwitch(null) }, [sessionId, eff.planner?.provider, eff.planner?.model])
      const activeModeId = optimisticMode || (phase === 'direct' ? (sess?.directOnce ? 'once' : 'direct') : 'orch')
      const ctxK = Math.round((ctxHealth?.billedInput || 0) / 1000)

      const chipClass = ready
        ? `dsho-chip ${phase === 'direct' ? 'active-direct' : (phase === 'executing' ? 'active-exec' : (phase === 'reviewing' ? 'active-rev' : 'active-plan'))}`
        : 'dsho-chip'
      const chipLabel = ready
        ? (phase === 'direct'
          ? `⚡ ${shortModelName(eff.executor)}${sess?.directOnce ? ' (1×)' : ''}`
          : `${shortModelName(eff.planner)} → ${shortModelName(eff.executor)}${eff.reviewer ? ` → ${shortModelName(eff.reviewer)}` : ''}${ctxHealth?.approachingCliff || ctxHealth?.recommendSlim ? ` · ${ctxK}K` : ''}`)
        : t('panel')

      const popover = open && createPortal
        ? createPortal(
          h('div', {
            ref: popRef,
            className: 'dsho-popover',
            style: { left: `${pos.left}px`, bottom: `${pos.bottom}px` },
          },
          h('div', { className: 'dsho-pop-head' },
            h('div', { className: 'dsho-pop-title' },
              h(OrchestratorIcon, { size: 15 }),
              h('span', null, t('panel')),
            ),
            ready && h('span', { className: `dsho-badge ${phase === 'direct' ? 'direct' : (phase === 'executing' ? 'exec' : (phase === 'reviewing' ? 'rev' : 'plan'))}` },
              phase === 'direct'
                ? `${sess?.directOnce ? t('directOnce') : t('direct')} · ${shortModelName(eff.executor)}`
                : (phase === 'executing'
                  ? `${t('executing')} · ${shortModelName(eff.executor)}${eff.reviewEverySteps > 0 ? ` (${sess?.executorStepsSinceReview || 0}/${eff.reviewEverySteps})` : ''}`
                  : (phase === 'reviewing'
                    ? `${t('reviewing')} · ${shortModelName(eff.reviewer || eff.planner)}`
                    : `${t('planning')} · ${shortModelName(eff.planner)}`))),
          ),
          h('label', { className: 'dsho-switch', style: { marginBottom: 8 } },
            h('span', null, t('enableSession')),
            h('input', {
              type: 'checkbox',
              checked: Boolean(eff.enabled),
              onChange: (e) => void store.updateSession(sessionId, { enabled: e.target.checked }),
            }),
          ),
          sess?.lastExecutorError && h('div', { className: 'dsho-err', style: { marginBottom: 8 } },
            t('sidepane.execError', { model: sess.lastExecutorError.model || 'Executor', message: sess.lastExecutorError.message || '' })),
          ready && h('div', { style: { marginBottom: 8 } },
            h('div', { className: 'dsho-pill-group' },
              [
                { id: 'orch', label: t('intent.orch'), active: activeModeId === 'orch', patch: (activeModeId === 'direct' || activeModeId === 'once') ? { directExecutor: false } : {}, opt: 'orch' },
                { id: 'once', label: t('intent.quickFix'), active: activeModeId === 'once', patch: { directExecutor: 'once' }, opt: 'once' },
                { id: 'direct', label: t('intent.fastDirect'), active: activeModeId === 'direct', patch: { directExecutor: true }, opt: 'direct' },
              ].map((m) => h('button', {
                key: m.id,
                type: 'button',
                className: 'dsho-pill' + (m.active ? ' active' : ''),
                onClick: () => {
                  setOptimisticMode(m.opt)
                  if (Object.keys(m.patch).length > 0) void store.updateSession(sessionId, m.patch)
                },
              }, m.label)),
            ),
            phase === 'direct' && h('p', { className: 'dsho-sub', style: { fontSize: 11, marginTop: 4, marginBottom: 0 } }, t('mode.directHint')),
          ),
          ready && ctxHealth?.canCompact && (ctxHealth.recommendSlim || ctxHealth.approachingCliff) && h('div', {
            className: 'dsho-warn-banner',
            style: { marginBottom: 8, display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6, flexWrap: 'wrap' },
          },
          h('span', { style: { fontSize: 11 } }, t('slim.banner', { k: ctxK })),
          h('button', {
            type: 'button',
            className: 'dsho-btn sm primary',
            disabled: slimming,
            onClick: async () => {
              setSlimming(true)
              await store.compactSession(sessionId)
              setSlimming(false)
            },
          }, slimming ? t('slim.busy') : t('slim.btn')),
          ),
          h(RouteSelector, {
            label: t('planner'),
            value: eff.planner || null,
            catalog: snap.catalog,
            t,
            onChange: (route) => {
              const changingModel = Boolean(eff.planner && route && (eff.planner.provider !== route.provider || eff.planner.model !== route.model))
              if (changingModel && (ctxHealth?.billedInput || 0) >= 80000) {
                setPendingPlannerSwitch(route)
                return
              }
              void store.updateSession(sessionId, { planner: route })
            },
          }),
          pendingPlannerSwitch && h('div', { className: 'dsho-warn-banner', style: { marginBottom: 8, display: 'flex', flexDirection: 'column', gap: 6 } },
            h('span', { style: { fontSize: 11, lineHeight: 1.45 } }, t('switchGuard.msg', {
              k: ctxK,
              cost: ctxHealth?.coldSwitchEstimateUsd != null ? fmtUsd(ctxHealth.coldSwitchEstimateUsd) : '~$0.30+',
            })),
            h('div', { className: 'dsho-row', style: { gap: 4, flexWrap: 'wrap' } },
              h('button', {
                type: 'button',
                className: 'dsho-btn sm primary',
                onClick: () => {
                  setPendingPlannerSwitch(null)
                  setOptimisticMode('once')
                  void store.updateSession(sessionId, { directExecutor: 'once' })
                },
              }, t('switchGuard.quickFix')),
              ctxHealth?.canCompact && h('button', {
                type: 'button',
                className: 'dsho-btn sm',
                onClick: () => {
                  const next = pendingPlannerSwitch
                  setPendingPlannerSwitch(null)
                  void store.updateSession(sessionId, { planner: next, preSwitchCompact: true })
                },
              }, t('switchGuard.slimSwitch')),
              h('button', {
                type: 'button',
                className: 'dsho-btn sm',
                onClick: () => {
                  const next = pendingPlannerSwitch
                  setPendingPlannerSwitch(null)
                  void store.updateSession(sessionId, { planner: next, preSwitchCompact: false })
                },
              }, t('switchGuard.forceSwitch')),
            ),
          ),
          h(RouteSelector, {
            label: t('executor'),
            value: eff.executor || null,
            catalog: snap.catalog,
            t,
            onChange: (route) => void store.updateSession(sessionId, { executor: route }),
          }),
          ['high', 'max', 'xhigh'].includes(eff.executor?.reasoningEffort) && h('p', {
            className: 'dsho-sub',
            style: { fontSize: 11, marginTop: -4, marginBottom: 8, color: 'var(--color-amber-500,#f59e0b)' },
          }, t('executor.effortHint')),
          h(PairEconomicsBadge, { economics: snap.sessionSnapshots?.[sessionId]?.pairEconomics, planner: eff.planner, executor: eff.executor, catalog: snap.catalog, t }),
          snap.catalog?.suggestedPair?.planner && !eff.planner && !eff.executor && h('div', {
            className: 'dsho-row',
            style: { marginTop: 8, justifyContent: 'space-between', padding: '6px 8px', borderRadius: 8, background: 'rgba(128,128,128,.08)' },
          },
          h('span', { className: 'dsho-mono', style: { overflow: 'hidden', textOverflow: 'ellipsis' } },
            `${routeKey(snap.catalog.suggestedPair.planner)} → ${routeKey(snap.catalog.suggestedPair.executor)}`,
            h('div', { style: { fontSize: 10, opacity: 0.7 } }, t('preset.caveat'))),
          h('button', {
            type: 'button',
            className: 'dsho-btn sm primary',
            onClick: () => void store.updateSession(sessionId, {
              enabled: true,
              planner: snap.catalog.suggestedPair.planner,
              executor: snap.catalog.suggestedPair.executor,
            }),
          }, t('preset.apply')),
          ),
          h('details', { style: { marginTop: 8 } },
            h('summary', { style: { cursor: 'pointer', fontSize: 12, fontWeight: 600, color: 'var(--dsw-alias-label-secondary)' } }, t('drawer.moreOptions')),
            h('div', { style: { marginTop: 8 } },
              h('div', { className: 'dsho-switch' },
                h('span', null, t('execMode.title')),
                h('select', {
                  className: 'dsho-select',
                  style: { width: 'auto', minWidth: 138 },
                  value: eff.executionMode || 'auto',
                  onChange: (e) => void store.updateSession(sessionId, { executionMode: e.target.value }),
                },
                h('option', { value: 'auto' }, t('execMode.auto')),
                h('option', { value: 'isolated' }, t('execMode.isolated')),
                h('option', { value: 'inline' }, t('execMode.inline')),
                ),
              ),
              h(RouteSelector, {
                label: t('fallbackExecutor'),
                value: eff.fallbackExecutor || null,
                catalog: snap.catalog,
                emptyLabel: t('fallbackExecutor.none'),
                t,
                onChange: (route) => void store.updateSession(sessionId, { fallbackExecutor: route }),
              }),
              h(RouteSelector, {
                label: t('reviewer'),
                value: eff.reviewer || null,
                catalog: snap.catalog,
                emptyLabel: t('reviewer.sameAsPlanner'),
                t,
                onChange: (route) => void store.updateSession(sessionId, { reviewer: route }),
              }),
              eff.finalReview === 'off' && eff.reviewer && h('p', { className: 'dsho-sub', style: { fontSize: 11, marginTop: -4, marginBottom: 8, color: 'var(--color-amber-500,#f59e0b)' } },
                t('reviewer.offHint')),
              h('div', { className: 'dsho-switch' },
                h('span', null, t('policy.finalReview')),
                h('select', {
                  className: 'dsho-select',
                  style: { width: 'auto', minWidth: 138 },
                  value: eff.finalReview === true ? 'always' : (eff.finalReview === false ? 'off' : (eff.finalReview || 'smart')),
                  onChange: (e) => void store.updateSession(sessionId, { finalReview: e.target.value }),
                },
                h('option', { value: 'smart' }, t('policy.finalSmart')),
                h('option', { value: 'always' }, t('policy.finalAlways')),
                h('option', { value: 'off' }, t('policy.finalOff')),
                ),
              ),
              h('label', { className: 'dsho-switch' },
                h('span', null, t('policy.readOnly')),
                h('input', {
                  type: 'checkbox',
                  checked: eff.enforceReadOnlyInPlan !== false,
                  onChange: (e) => void store.updateSession(sessionId, { enforceReadOnlyInPlan: e.target.checked }),
                }),
              ),
              h('div', { className: 'dsho-row', style: { justifyContent: 'space-between', marginTop: 6, gap: 6, flexWrap: 'wrap' } },
                h('button', {
                  type: 'button',
                  className: 'dsho-btn sm',
                  disabled: !eff.planner && !eff.executor,
                  onClick: () => void store.updateSession(sessionId, { planner: eff.executor || null, executor: eff.planner || null }),
                }, t('swap')),
                h('button', {
                  type: 'button',
                  className: 'dsho-btn sm',
                  onClick: () => void store.resetSession(sessionId),
                }, t('resetSession')),
                h('button', {
                  type: 'button',
                  className: 'dsho-btn sm',
                  disabled: !eff.planner || !eff.executor,
                  onClick: () => void store.updateGlobal({
                    planner: eff.planner,
                    executor: eff.executor,
                    fallbackExecutor: eff.fallbackExecutor ?? null,
                    reviewer: eff.reviewer ?? null,
                    executionMode: eff.executionMode || 'auto',
                    reviewEverySteps: eff.reviewEverySteps,
                    finalReview: eff.finalReview,
                    enforceReadOnlyInPlan: eff.enforceReadOnlyInPlan,
                    requireUserApproval: eff.requireUserApproval,
                  }, t('saved.global')),
                }, t('saveGlobal')),
              ),
            ),
          ),
          h('div', { className: 'dsho-row', style: { justifyContent: 'space-between', marginTop: 10, gap: 6, flexWrap: 'wrap' } },
            (phase === 'executing' || phase === 'reviewing') && h('button', {
              type: 'button',
              className: 'dsho-btn sm',
              onClick: () => void store.forceHandback(sessionId),
            }, t('handbackNow')),
            sessionId && (getSidebarRight?.() || ctx.get?.('sidebarRight')) && h('button', {
              type: 'button',
              className: 'dsho-btn sm',
              onClick: () => {
                setOpen(false)
                openSessionSidePane(getSidebarRight?.() || ctx.get?.('sidebarRight'), sessionId)
              },
            }, t('sidepane.open')),
            h('button', {
              type: 'button',
              className: 'dsho-btn sm',
              style: { marginLeft: 'auto' },
              onClick: () => {
                setOpen(false)
                try { ctx.layout?.selectPanel?.(PANEL_ID) } catch { /* ignore */ }
              },
            }, t('openCenter')),
          )),
          document.body,
        )
        : null

      return h(React.Fragment, null,
        h('button', {
          ref: btnRef,
          type: 'button',
          className: chipClass,
          title: ready ? `${routeKey(eff.planner)} → ${routeKey(eff.executor)}` : t('chip.tooltip'),
          onClick: toggleOpen,
        },
        h('span', { className: 'dsho-dot' }),
        h('span', null, chipLabel)),
        popover)
    }

    function ControlPanel({ store, t }) {
      const snap = useStore(store)
      const [tab, setTab] = useState('overview')
      const [selectedSessId, setSelectedSessId] = useState(null)

      useEffect(() => {
        void store.refresh()
        // Full getState recomputes savings for every session; poll more slowly
        // and skip entirely while the tab is hidden to avoid needless CPU work.
        const timer = setInterval(() => {
          if (typeof document !== 'undefined' && document.hidden) return
          void store.refresh()
        }, 15000)
        return () => clearInterval(timer)
      }, [store])

      const g = snap.global || {
        defaultEnabled: false,
        executionMode: 'auto',
        maxParallelWorkers: 3,
        planner: null,
        executor: null,
        reviewEverySteps: 0,
        finalReview: 'smart',
        compactBeforePlannerTokens: 120000,
        failoverConsecutiveErrors: 3,
        requireUserApproval: false,
        enforceReadOnlyInPlan: true,
        blockShellInPlan: false,
        maxHandoffsPerTurn: 20,
      }
      const suggested = snap.catalog?.suggestedPair
      const impact = snap.impact
      const impactSum = impact?.summary
      const caps = snap.hostCapabilities
      const execMode = g.executionMode || 'auto'
      const presets = [
        {
          id: 'balanced',
          title: t('presetCard.balanced'),
          desc: t('presetCard.balancedDesc'),
          active: execMode === 'auto' && g.finalReview === 'smart' && Boolean(g.enforceReadOnlyInPlan) && !g.requireUserApproval,
          patch: { executionMode: 'auto', finalReview: 'smart', enforceReadOnlyInPlan: true, blockShellInPlan: false, requireUserApproval: false, compactBeforePlannerTokens: 120000, failoverConsecutiveErrors: 3, maxParallelWorkers: 3 },
        },
        {
          id: 'waves',
          title: t('presetCard.waves'),
          desc: t('presetCard.wavesDesc'),
          active: execMode === 'isolated' && g.finalReview === 'smart' && Boolean(g.enforceReadOnlyInPlan),
          patch: { executionMode: 'isolated', finalReview: 'smart', enforceReadOnlyInPlan: true, blockShellInPlan: false, requireUserApproval: false, maxParallelWorkers: 3 },
        },
        {
          id: 'strict',
          title: t('presetCard.strict'),
          desc: t('presetCard.strictDesc'),
          active: execMode === 'inline' && g.finalReview === 'always' && Boolean(g.requireUserApproval),
          patch: { executionMode: 'inline', finalReview: 'always', enforceReadOnlyInPlan: true, requireUserApproval: true },
        },
      ]

      return h('div', { className: 'dsho-page' },
        h('div', { className: 'dsho-wrap' },
          h('div', { className: 'dsho-header' },
            h('div', null,
              h('h1', { className: 'dsho-h1' }, h(OrchestratorIcon, { size: 20 }), t('panel')),
              h('p', { className: 'dsho-sub' }, t('tagline')),
              (snap.storageHealth?.stateCorruptBackup || snap.storageHealth?.telemetryCorruptBackup || snap.storageHealth?.newerVersionDetected)
                && h('div', { className: 'dsho-err', style: { marginTop: 8, borderColor: 'rgba(245,158,11,0.45)', background: 'rgba(245,158,11,0.10)', color: 'var(--color-amber-500,#f59e0b)' } },
                  [
                    snap.storageHealth.stateCorruptBackup ? `Corrupt state.json backed up to ${snap.storageHealth.stateCorruptBackup}.` : null,
                    snap.storageHealth.telemetryCorruptBackup ? `Corrupt telemetry.json backed up to ${snap.storageHealth.telemetryCorruptBackup}.` : null,
                    snap.storageHealth.newerVersionDetected ? 'Storage file was created by a newer plugin version; writes are paused to prevent data loss.' : null,
                  ].filter(Boolean).join(' '),
                ),
            ),
            h('div', { className: 'dsho-row', style: { flexWrap: 'wrap' } },
              h('div', { className: 'dsho-tabs' },
                ['overview', 'impact', 'sessions', 'models'].map((k) => h('button', {
                  key: k,
                  type: 'button',
                  className: 'dsho-tab' + (tab === k ? ' active' : ''),
                  onClick: () => setTab(k),
                }, t(`tab.${k}`))),
              ),
              h('button', {
                type: 'button',
                className: 'dsho-btn',
                onClick: () => void store.refresh(undefined, true),
              }, t('refresh')),
            ),
          ),
          snap.error && h('div', { className: 'dsho-err' }, snap.error),
          tab === 'sessions' && snap.telemetryError && h('div', { className: 'dsho-err' },
            t('sessions.telemetryError', { error: snap.telemetryError })),
          snap.flash && h('div', { className: 'dsho-flash' }, snap.flash.text),

          tab === 'overview' && h(React.Fragment, null,
            impact && impact.sessionCount > 0 && h('div', { className: 'dsho-strip' },
              h('button', { type: 'button', className: 'dsho-strip-item clickable', onClick: () => setTab('impact') },
                h('span', { className: 'dsho-strip-label' }, t('impact.totalSaved')),
                h('span', { className: 'dsho-strip-val', style: { color: 'var(--color-emerald-500,#10b981)' } },
                  impact.savedUsd != null ? `${fmtUsd(impact.savedUsd)} (${fmtPct(impact.savedPct)})` : '—'),
                h('span', { className: 'dsho-strip-sub' }, t('sessions.viewImpact')),
              ),
              h('button', { type: 'button', className: 'dsho-strip-item clickable', onClick: () => setTab('impact') },
                h('span', { className: 'dsho-strip-label' }, t('impact.offload')),
                h('span', { className: 'dsho-strip-val' }, fmtPct(impactSum?.executorOffloadRate)),
                h('span', { className: 'dsho-strip-sub' }, `${impactSum?.byRole?.executor?.stepCount || 0}/${impactSum?.stepCount || 0} ${t('sessions.steps')}`),
              ),
              h('button', { type: 'button', className: 'dsho-strip-item clickable', onClick: () => setTab('impact') },
                h('span', { className: 'dsho-strip-label' }, t('impact.cacheHit')),
                h('span', { className: 'dsho-strip-val' }, fmtPct(impact.overallHitRate ?? impactSum?.cacheHitRate)),
                h('span', { className: 'dsho-strip-sub' }, `Steady ${fmtPct(impact.sameModelSteadyHitRate ?? impact.executorSteadyHitRate)} · Switch ${impact.switchCount || 0}× (${fmtNum(impact.switchUncachedTokens || 0)} unc)`),
              ),
              h('button', { type: 'button', className: 'dsho-strip-item clickable', onClick: () => setTab('sessions') },
                h('span', { className: 'dsho-strip-label' }, t('impact.sessionsCount')),
                h('span', { className: 'dsho-strip-val' }, String(impact.sessionCount)),
                h('span', { className: 'dsho-strip-sub' }, `${fmtNum(impactSum?.total || 0)} tokens`),
              ),
            ),

            (!g.planner || !g.executor) && h('section', { className: 'dsho-onboarding' },
              h('div', { style: { fontWeight: 700, fontSize: 13 } }, t('onboarding.title')),
              h('div', { className: 'dsho-row', style: { gap: 12, flexWrap: 'wrap', fontSize: 12 } },
                h('span', null, t('onboarding.step1')),
                h('span', null, t('onboarding.step2')),
                h('span', null, t('onboarding.step3')),
              ),
              suggested?.planner && suggested?.executor && h('div', null,
                h('button', {
                  type: 'button',
                  className: 'dsho-btn sm primary',
                  onClick: () => void store.updateGlobal({
                    defaultEnabled: true,
                    planner: suggested.planner,
                    executor: suggested.executor,
                  }, t('saved.global')),
                }, `${t('onboarding.applySuggested')}: ${shortModelName(suggested.planner)} → ${shortModelName(suggested.executor)}`),
              ),
            ),

            h('section', { className: 'dsho-card' },
              h('h3', null, t('presetCard.title')),
              h('div', { className: 'dsho-presets' },
                presets.map((p) => h('button', {
                  key: p.id,
                  type: 'button',
                  className: 'dsho-preset-card' + (p.active ? ' active' : ''),
                  onClick: () => void store.updateGlobal(p.patch, t('saved.preset')),
                },
                h('div', { style: { fontWeight: 700, fontSize: 12.5 } }, p.title),
                h('div', { className: 'dsho-sub', style: { fontSize: 11.5 } }, p.desc),
                )),
              ),
            ),

            h('div', { className: 'dsho-grid' },
              h('section', { className: 'dsho-card' },
                h('h3', null, `${t('planner')} ↔ ${t('executor')}`),
                h('label', { className: 'dsho-switch', style: { marginBottom: 8 } },
                  h('span', null, t('enableGlobal')),
                  h('input', {
                    type: 'checkbox',
                    checked: Boolean(g.defaultEnabled),
                    onChange: (e) => void store.updateGlobal({ defaultEnabled: e.target.checked }, t('saved.global')),
                  }),
                ),
                h(RouteSelector, {
                  label: t('planner'),
                  value: g.planner,
                  catalog: snap.catalog,
                  t,
                  onChange: (route) => void store.updateGlobal({ planner: route }, t('saved.global')),
                }),
                h('p', { className: 'dsho-sub', style: { fontSize: 11, marginTop: -4, marginBottom: 10 } }, t('planner.effortHint')),
                h(RouteSelector, {
                  label: t('executor'),
                  value: g.executor,
                  catalog: snap.catalog,
                  t,
                  onChange: (route) => void store.updateGlobal({ executor: route }, t('saved.global')),
                }),
                ['high', 'max', 'xhigh'].includes(g.executor?.reasoningEffort) && h('p', {
                  className: 'dsho-sub',
                  style: { fontSize: 11, marginTop: -4, marginBottom: 10, color: 'var(--color-amber-500,#f59e0b)' },
                }, t('executor.effortHint')),
                h(PairEconomicsBadge, { economics: snap.pairEconomics, planner: g.planner, executor: g.executor, catalog: snap.catalog, t }),
                caps && h('div', { className: 'dsho-cap-strip' },
                  h('span', { className: 'dsho-cap-pill' },
                    h('span', { className: `dsho-dot ${caps.compaction ? 'plan' : 'warn'}` }),
                    `${t('caps.compaction')}: ${caps.compaction ? t('caps.ready') : t('caps.unavailable')}`),
                  h('span', { className: 'dsho-cap-pill' },
                    h('span', { className: `dsho-dot ${caps.subagents && caps.spawnProvider ? 'exec' : 'warn'}` }),
                    `${t('caps.isolated')}: ${caps.subagents && caps.spawnProvider ? t('caps.ready') : t('caps.unavailable')}`),
                ),
                h('div', { className: 'dsho-row', style: { marginTop: 8, flexWrap: 'wrap' } },
                  h('button', {
                    type: 'button',
                    className: 'dsho-btn',
                    disabled: !g.planner && !g.executor,
                    onClick: () => void store.updateGlobal({ planner: g.executor, executor: g.planner }, t('saved.global')),
                  }, t('swap')),
                  suggested?.planner && suggested?.executor && h('button', {
                    type: 'button',
                    className: 'dsho-btn primary',
                    onClick: () => void store.updateGlobal({
                      planner: suggested.planner,
                      executor: suggested.executor,
                    }, t('saved.global')),
                  }, `${t('preset.saveGlobal')}: ${shortModelName(suggested.planner)} → ${shortModelName(suggested.executor)}`),
                ),
              ),

              h('section', { className: 'dsho-card' },
                h('h3', null, t('execMode.title')),
                h('div', { className: 'dsho-mode-cards' },
                  [
                    { id: 'auto', title: t('execMode.auto'), desc: t('execMode.autoDesc') },
                    { id: 'inline', title: t('execMode.inline'), desc: t('execMode.inlineDesc') },
                    { id: 'isolated', title: t('execMode.isolated'), desc: t('execMode.isolatedDesc') },
                  ].map((m) => h('button', {
                    key: m.id,
                    type: 'button',
                    className: 'dsho-mode-card' + (execMode === m.id ? ' active' : ''),
                    onClick: () => void store.updateGlobal({ executionMode: m.id }, t('saved.global')),
                  },
                  h('div', { style: { fontWeight: 700, fontSize: 12.5 } }, m.title),
                  h('div', { className: 'dsho-sub', style: { fontSize: 11 } }, m.desc),
                  )),
                ),
              ),
            ),

            h('details', { className: 'dsho-drawer' },
              h('summary', null, t('drawer.extraRoutes')),
              h('div', { className: 'dsho-drawer-body' },
                h(RouteSelector, {
                  label: t('fallbackExecutor'),
                  value: g.fallbackExecutor || null,
                  catalog: snap.catalog,
                  emptyLabel: t('fallbackExecutor.none'),
                  t,
                  onChange: (route) => void store.updateGlobal({ fallbackExecutor: route }, t('saved.global')),
                }),
                h('p', { className: 'dsho-sub', style: { fontSize: 11, marginTop: -4, marginBottom: 6 } }, t('fallbackExecutor.hint')),
                h(RouteSelector, {
                  label: t('reviewer'),
                  value: g.reviewer || null,
                  catalog: snap.catalog,
                  emptyLabel: t('reviewer.sameAsPlanner'),
                  t,
                  onChange: (route) => void store.updateGlobal({ reviewer: route }, t('saved.global')),
                }),
                h('p', {
                  className: 'dsho-sub',
                  style: { fontSize: 11, marginTop: -4, marginBottom: 0, color: g.finalReview === 'off' ? 'var(--color-amber-500,#f59e0b)' : undefined },
                }, g.finalReview === 'off' ? t('reviewer.offHint') : t('reviewer.hint')),
              ),
            ),

            h('details', { className: 'dsho-drawer' },
              h('summary', null, t('drawer.guardrails')),
              h('div', { className: 'dsho-drawer-body' },
                h('div', { className: 'dsho-switch' },
                  h('span', null, t('policy.finalReview'), h('div', { className: 'dsho-sub', style: { fontSize: 11 } }, t('policy.finalReviewSub'))),
                  h('select', {
                    className: 'dsho-select',
                    style: { width: 'auto', minWidth: 168 },
                    value: g.finalReview === true ? 'always' : (g.finalReview === false ? 'off' : (g.finalReview || 'smart')),
                    onChange: (e) => void store.updateGlobal({ finalReview: e.target.value }, t('saved.global')),
                  },
                  h('option', { value: 'smart' }, t('policy.finalSmart')),
                  h('option', { value: 'always' }, t('policy.finalAlways')),
                  h('option', { value: 'off' }, t('policy.finalOff')),
                  ),
                ),
                h('label', { className: 'dsho-switch' },
                  h('span', null, t('policy.readOnly'), h('div', { className: 'dsho-sub', style: { fontSize: 11 } }, t('policy.readOnlySub'))),
                  h('input', {
                    type: 'checkbox',
                    checked: Boolean(g.enforceReadOnlyInPlan),
                    onChange: (e) => void store.updateGlobal({ enforceReadOnlyInPlan: e.target.checked }, t('saved.global')),
                  }),
                ),
                h('label', { className: 'dsho-switch' },
                  h('span', null, t('policy.blockShell'), h('div', { className: 'dsho-sub', style: { fontSize: 11 } }, t('policy.blockShellSub'))),
                  h('input', {
                    type: 'checkbox',
                    checked: Boolean(g.blockShellInPlan),
                    onChange: (e) => void store.updateGlobal({ blockShellInPlan: e.target.checked }, t('saved.global')),
                  }),
                ),
                h('label', { className: 'dsho-switch' },
                  h('span', null, t('policy.requireApproval'), h('div', { className: 'dsho-sub', style: { fontSize: 11 } }, t('policy.requireApprovalSub'))),
                  h('input', {
                    type: 'checkbox',
                    checked: Boolean(g.requireUserApproval),
                    onChange: (e) => void store.updateGlobal({ requireUserApproval: e.target.checked }, t('saved.global')),
                  }),
                ),
                h('label', { className: 'dsho-switch' },
                  h('span', null, t('policy.compactBeforePlanner'), h('div', { className: 'dsho-sub', style: { fontSize: 11 } }, t('policy.compactSub'))),
                  h(DebouncedNumberInput, {
                    style: { width: 72, textAlign: 'right' },
                    value: Math.round((g.compactBeforePlannerTokens ?? 120000) / 1000),
                    min: 0,
                    max: 500,
                    onCommit: (n) => {
                      const k = Math.max(0, Math.min(500, n))
                      void store.updateGlobal({ compactBeforePlannerTokens: k === 0 ? 0 : k * 1000 }, t('saved.global'))
                    },
                  }),
                ),
                h('label', { className: 'dsho-switch' },
                  h('span', null, t('policy.failover'), h('div', { className: 'dsho-sub', style: { fontSize: 11 } }, t('policy.failoverSub'))),
                  h(DebouncedNumberInput, {
                    style: { width: 64, textAlign: 'right' },
                    value: g.failoverConsecutiveErrors ?? 3,
                    min: 0,
                    max: 10,
                    onCommit: (n) => void store.updateGlobal({ failoverConsecutiveErrors: Math.max(0, Math.min(10, n)) }, t('saved.global')),
                  }),
                ),
                h('label', { className: 'dsho-switch' },
                  h('span', null, t('policy.maxParallelWorkers'), h('div', { className: 'dsho-sub', style: { fontSize: 11 } }, t('policy.maxWorkersSub'))),
                  h(DebouncedNumberInput, {
                    style: { width: 64, textAlign: 'right' },
                    value: g.maxParallelWorkers ?? 3,
                    min: 1,
                    max: 5,
                    onCommit: (n) => void store.updateGlobal({ maxParallelWorkers: Math.max(1, Math.min(5, n)) }, t('saved.global')),
                  }),
                ),
                h('div', { className: 'dsho-field' },
                  h('label', null, t('policy.reviewEvery')),
                  h(DebouncedNumberInput, {
                    value: g.reviewEverySteps,
                    min: 0,
                    max: 100,
                    onCommit: (n) => void store.updateGlobal({ reviewEverySteps: Math.max(0, Math.min(100, n)) }, t('saved.global')),
                  }),
                ),
                h('div', { className: 'dsho-field' },
                  h('label', null, t('policy.maxHandoffs')),
                  h(DebouncedNumberInput, {
                    value: g.maxHandoffsPerTurn,
                    min: 1,
                    max: 50,
                    onCommit: (n) => void store.updateGlobal({ maxHandoffsPerTurn: Math.max(1, Math.min(50, n)) }, t('saved.global')),
                  }),
                ),
              ),
            ),
          ),

          tab === 'impact' && h(ImpactTab, {
            snap,
            t,
            onInspectSession: (sid) => {
              setSelectedSessId(sid)
              setTab('sessions')
            },
          }),

          tab === 'sessions' && h(SessionsTab, {
            store,
            snap,
            selectedId: selectedSessId,
            onSelectId: setSelectedSessId,
            t,
          }),

          tab === 'models' && h(ModelsTab, { store, snap, t }),
        ),
      )
    }

    return {
      // Factory `inject` names Cordis CLIENT SERVICES available in this module's
      // context (slots/locale/layout/connection). This is a different layer than
      // package.json's `dsh.client.inject`, which names CLIENT PACKAGES the host
      // must load to provide slot DOM, locale, theme tokens and layout CSS before
      // this factory runs. Both declarations are intentional and must stay in sync.
      inject: ['slots', 'locale', 'layout', 'connection'],
      apply(ctx) {
        ctx.effect(() => {
          const style = document.createElement('style')
          style.setAttribute('data-dsh-orchestrator', '')
          style.textContent = CSS
          document.head.appendChild(style)
          return () => style.remove()
        }, 'dsh-orchestrator styles')

        ctx.effect(() => ctx.locale.register(NS, { en, zh }), 'dsh-orchestrator locale')
        const t = ctx.locale.bind(NS)
        const store = createStore(ctx, t)
        ctx.effect(() => () => store.dispose(), 'dsh-orchestrator store')

        let sidebarRightRef = null
        const getSidebarRight = () => sidebarRightRef || ctx.get?.('sidebarRight') || null

        const ComposerSlot = ({ sessionId }) => h(ComposerControl, { store, ctx, sessionId, getSidebarRight, t })
        ctx.slots.inject('conversation.input.left', () => ctx.slots.register({
          name: 'conversation.input.left',
          id: PANEL_ID,
          locale: NS,
          inject: (sessionId) => ({ sessionId }),
        }, ComposerSlot))

        ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
          name: 'sidebar.panellist',
          id: PANEL_ID,
          order: 25,
          label: () => t('panel'),
          locale: NS,
        }, OrchestratorIcon))

        ctx.slots.inject('main', () => ctx.slots.register({
          name: 'main',
          key: PANEL_ID,
          locale: NS,
        }, () => h(ControlPanel, { store, t })))

        if (typeof ctx.inject === 'function') {
          ctx.inject(['sidebarRight', 'sidebarRightTabs'], (rightCtx) => {
            sidebarRightRef = rightCtx.sidebarRight
            rightCtx.effect(() => () => {
              if (sidebarRightRef === rightCtx.sidebarRight) sidebarRightRef = null
            }, 'dsh-orchestrator: clear sidebarRight ref')

            rightCtx.effect(() => rightCtx.sidebarRightTabs.register({
              id: PANEL_ID,
              kind: RIGHT_TAB_KIND,
              priority: 'extension',
              title: () => t('panel'),
              guide: [{
                id: 'session',
                order: 40,
                title: () => t('panel'),
                description: () => t('sidepane.guideDesc'),
                icon: OrchestratorIcon,
              }],
            }), 'dsh-orchestrator: right sidebar tab type')

            const SidePaneSlot = ({ sessionId }) => h(SessionSidePane, { store, ctx, sessionId, t })
            rightCtx.effect(() => rightCtx.slots.inject('sidebar.right.pane.tab', () => rightCtx.slots.register({
              name: 'sidebar.right.pane.tab',
              key: PANEL_ID,
              locale: NS,
              inject: (sessionId) => ({ sessionId }),
            }, SidePaneSlot)), 'dsh-orchestrator: right sidebar pane body')

            const HeaderBtnSlot = ({ sessionId }) => h(SessionHeaderButton, { store, sidebarRight: rightCtx.sidebarRight, sessionId, t })
            rightCtx.effect(() => rightCtx.slots.inject('conversation.session.header.utilities', () => rightCtx.slots.register({
              name: 'conversation.session.header.utilities',
              id: PANEL_ID,
              order: 15,
              locale: NS,
              inject: (sessionId) => ({ sessionId }),
            }, HeaderBtnSlot)), 'dsh-orchestrator: session header utility button')
          })
        }
      },
    }
  },
})
