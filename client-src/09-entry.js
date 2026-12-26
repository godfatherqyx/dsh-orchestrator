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
              (snap.storageHealth?.stateCorruptDetected || snap.storageHealth?.stateCorruptBackup || snap.storageHealth?.telemetryCorruptDetected || snap.storageHealth?.telemetryCorruptBackup || snap.storageHealth?.newerVersionDetected)
                && h('div', { className: 'dsho-err', role: 'alert', style: { marginTop: 8, borderColor: 'rgba(245,158,11,0.45)', background: 'rgba(245,158,11,0.10)', color: 'var(--color-amber-500,#f59e0b)' } },
                  [
                    snap.storageHealth.stateCorruptBackup
                      ? t('storage.stateCorruptBackup', { path: snap.storageHealth.stateCorruptBackup })
                      : (snap.storageHealth.stateCorruptDetected ? t('storage.stateCorruptDetected') : null),
                    snap.storageHealth.telemetryCorruptBackup
                      ? t('storage.telemetryCorruptBackup', { path: snap.storageHealth.telemetryCorruptBackup })
                      : (snap.storageHealth.telemetryCorruptDetected ? t('storage.telemetryCorruptDetected') : null),
                    snap.storageHealth.newerVersionDetected ? t('storage.newerVersionPaused') : null,
                  ].filter(Boolean).join(' '),
                ),
            ),
            h('div', { className: 'dsho-row', style: { flexWrap: 'wrap' } },
              h('div', { className: 'dsho-tabs', role: 'tablist', 'aria-label': t('panel') },
                ['overview', 'impact', 'sessions', 'models'].map((k, idx, arr) => h('button', {
                  key: k,
                  id: `dsho-tab-${k}`,
                  type: 'button',
                  role: 'tab',
                  'aria-selected': tab === k,
                  'aria-controls': `dsho-tabpanel-${k}`,
                  tabIndex: tab === k ? 0 : -1,
                  className: 'dsho-tab' + (tab === k ? ' active' : ''),
                  onClick: () => setTab(k),
                  onKeyDown: (ev) => {
                    let nextIdx = -1
                    if (ev.key === 'ArrowRight') nextIdx = (idx + 1) % arr.length
                    else if (ev.key === 'ArrowLeft') nextIdx = (idx - 1 + arr.length) % arr.length
                    else if (ev.key === 'Home') nextIdx = 0
                    else if (ev.key === 'End') nextIdx = arr.length - 1
                    if (nextIdx >= 0) {
                      ev.preventDefault()
                      const nextKey = arr[nextIdx]
                      setTab(nextKey)
                      document.getElementById(`dsho-tab-${nextKey}`)?.focus?.()
                    }
                  },
                }, t(`tab.${k}`))),
              ),
              h('button', {
                type: 'button',
                className: 'dsho-btn',
                onClick: () => void store.refresh(undefined, true),
              }, t('refresh')),
            ),
          ),
          snap.error && h('div', { className: 'dsho-err', role: 'alert' }, snap.error),
          (snap.storageHealth?.writeFailures > 0 || snap.storageHealth?.contractCorruptCount > 0 || snap.storageHealth?.quotaCorruptDetected || snap.storageHealth?.quotaCorruptBackup) && h('div', { className: 'dsho-warn-banner', role: 'alert' },
            t('storage.writeFailureWarn', {
              failures: snap.storageHealth?.writeFailures || 0,
              corrupt: (snap.storageHealth?.contractCorruptCount || 0) + ((snap.storageHealth?.quotaCorruptDetected || snap.storageHealth?.quotaCorruptBackup) ? 1 : 0),
              error: snap.storageHealth?.lastWriteError || (snap.storageHealth?.hasWriteError ? t('storage.writeErrorOwner') : '—'),
            })),
          (snap.storageHealth?.quotaCorruptDetected || snap.storageHealth?.quotaWriteFaultDetected) && h('div', { className: 'dsho-err', role: 'alert' },
            `${t('quota.lockedWarn')} ${t('quota.recoverHint')}`),
          tab === 'sessions' && snap.telemetryError && h('div', { className: 'dsho-err' },
            t('sessions.telemetryError', { error: snap.telemetryError })),
          snap.flash && h('div', { className: 'dsho-flash' }, snap.flash.text),

          tab === 'overview' && h('div', { id: 'dsho-tabpanel-overview', role: 'tabpanel', 'aria-labelledby': 'dsho-tab-overview' },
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

            impact && impact.pairTrackRecords?.[0]?.sampleSufficient && h('div', { className: 'dsho-badge exec', style: { alignSelf: 'flex-start' } },
              t('overview.bestEmpirical', {
                pair: impact.pairTrackRecords[0].pairKey,
                rate: fmtPct(impact.pairTrackRecords[0].firstPassRate),
                turns: impact.pairTrackRecords[0].completedTurns,
              })),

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
                  'aria-pressed': Boolean(p.active),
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
                    'aria-pressed': execMode === m.id,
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
                  h('span', null, t('policy.stopTurnOnGuard'), h('div', { className: 'dsho-sub', style: { fontSize: 11 } }, t('policy.stopTurnOnGuardSub'))),
                  h('input', {
                    type: 'checkbox',
                    checked: Boolean(g.stopTurnOnGuardViolation),
                    onChange: (e) => void store.updateGlobal({ stopTurnOnGuardViolation: e.target.checked }, t('saved.global')),
                  }),
                ),
                h('label', { className: 'dsho-switch' },
                  h('span', null, t('policy.hideToolsInPlan'), h('div', { className: 'dsho-sub', style: { fontSize: 11 } }, t('policy.hideToolsInPlanSub'))),
                  h('input', {
                    type: 'checkbox',
                    checked: Boolean(g.hideDisallowedToolsInPlan),
                    onChange: (e) => void store.updateGlobal({ hideDisallowedToolsInPlan: e.target.checked }, t('saved.global')),
                  }),
                ),
                h('div', { className: 'dsho-switch' },
                  h('span', null, t('policy.contractMode'), h('div', { className: 'dsho-sub', style: { fontSize: 11 } }, t('policy.contractModeSub'))),
                  h('select', {
                    className: 'dsho-select',
                    style: { width: 'auto', minWidth: 168 },
                    value: g.contractMode || 'off',
                    onChange: (e) => void store.updateGlobal({ contractMode: e.target.value }, t('saved.global')),
                  },
                  h('option', { value: 'off' }, t('policy.contractOff')),
                  h('option', { value: 'record' }, t('policy.contractRecord')),
                  h('option', { value: 'on' }, t('policy.contractOn')),
                  ),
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
                h('div', { className: 'dsho-field' },
                  h('label', null, t('policy.billingMode')),
                  h('select', {
                    className: 'dsho-select',
                    value: g.billingMode || 'auto',
                    onChange: (e) => void store.updateGlobal({ billingMode: e.target.value }, t('saved.global')),
                  },
                  h('option', { value: 'auto' }, t('policy.billingAuto')),
                  h('option', { value: 'api' }, t('policy.billingApi')),
                  h('option', { value: 'token-plan' }, t('policy.billingTokenPlan')),
                  h('option', { value: 'free' }, t('policy.billingFree')),
                  ),
                ),
                h('div', { className: 'dsho-field' },
                  h('label', null, t('policy.budgetUsd')),
                  h(DebouncedNumberInput, {
                    value: g.sessionBudgetUsd ?? 0,
                    min: 0,
                    max: 10000,
                    onCommit: (n) => void store.updateGlobal({ sessionBudgetUsd: Math.max(0, Math.min(10000, n)) }, t('saved.global')),
                  }),
                ),
                h('div', { className: 'dsho-field' },
                  h('label', null, t('policy.budgetPlannerSteps')),
                  h(DebouncedNumberInput, {
                    value: g.sessionBudgetPlannerSteps ?? 0,
                    min: 0,
                    max: 5000,
                    onCommit: (n) => void store.updateGlobal({ sessionBudgetPlannerSteps: Math.max(0, Math.min(5000, Math.trunc(n))) }, t('saved.global')),
                  }),
                ),
              ),
            ),
          ),

          tab === 'impact' && h('div', { id: 'dsho-tabpanel-impact', role: 'tabpanel', 'aria-labelledby': 'dsho-tab-impact' }, h(ImpactTab, {
            store,
            snap,
            t,
            onInspectSession: (sid) => {
              setSelectedSessId(sid)
              setTab('sessions')
            },
          })),

          tab === 'sessions' && h('div', { id: 'dsho-tabpanel-sessions', role: 'tabpanel', 'aria-labelledby': 'dsho-tab-sessions' }, h(SessionsTab, {
            store,
            snap,
            selectedId: selectedSessId,
            onSelectId: setSelectedSessId,
            t,
          })),

          tab === 'models' && h('div', { id: 'dsho-tabpanel-models', role: 'tabpanel', 'aria-labelledby': 'dsho-tab-models' }, h(ModelsTab, { store, snap, t })),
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
