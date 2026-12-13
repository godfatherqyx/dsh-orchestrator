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
      const missedTargets = Array.isArray(sess?.missedTargetFiles) ? sess.missedTargetFiles : []
      const touchedTests = Array.isArray(sess?.touchedTestFiles) ? sess.touchedTestFiles : []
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
        h(BudgetStatusBadge, { budgetStatus: sess?.budgetStatus, t }),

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
                    w.reattached && h('span', { className: 'dsho-badge plan' }, t('workers.reattached')),
                    h('span', { className: `dsho-badge ${w.status === 'running' ? 'exec' : (w.status === 'failed' || w.status === 'interrupted_restart' ? 'bad' : 'plan')}` }, wStatusLabel),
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

        (sess?.activePlan || sess?.contract || sess?.verification?.command || sess?.suggestedVerifyCommand?.command || modFiles.length > 0 || missedTargets.length > 0 || touchedTests.length > 0) && h('section', { className: 'dsho-card' },
          sess?.contract && h('div', { className: 'dsho-row', style: { gap: 6, flexWrap: 'wrap', marginBottom: 6 } },
            h('span', { className: 'dsho-strip-label' }, 'Contract'),
            h('span', { className: 'dsho-badge plan' }, sess.contract.workStatus || 'running'),
            h('span', { className: `dsho-badge ${sess.contract.verificationStatus === 'verified' ? 'exec' : 'warn'}` },
              `${sess.contract.verifiedItems || 0}/${sess.contract.totalItems || 0} ${sess.contract.verificationStatus || 'pending'}`),
          ),
          sess?.verification?.command && h('div', { className: 'dsho-row', style: { gap: 6, flexWrap: 'wrap', marginBottom: (sess?.activePlan || modFiles.length > 0) ? 6 : 0 } },
            h('span', { className: 'dsho-strip-label' }, t('sessions.verifyEvidence')),
            h('span', { className: `dsho-badge ${sess.verification.status === 'failed' ? 'warn' : 'plan'}` }, sess.verification.status),
            h('span', { className: 'dsho-mono', style: { fontSize: 11, opacity: 0.8 } }, sess.verification.command),
          ),
          !sess?.verification?.command && sess?.suggestedVerifyCommand?.command && h('div', { className: 'dsho-sub dsho-mono', style: { fontSize: 11, marginBottom: 6 } },
            t('audit.suggestedVerify', { cmd: sess.suggestedVerifyCommand.command })),
          touchedTests.length > 0 && h('div', { className: 'dsho-err', style: { marginBottom: 6, fontSize: 11 } },
            t('audit.testIntegrity', { count: touchedTests.length, files: touchedTests.slice(0, 5).join(', ') })),
          missedTargets.length > 0 && h('div', { className: 'dsho-warn-banner', style: { marginBottom: 6 } },
            t('audit.missedTargets', { count: missedTargets.length, files: missedTargets.slice(0, 5).join(', ') })),
          oobFiles.length > 0 && h('div', { className: 'dsho-warn-banner', style: { marginBottom: 6 } },
            t('workers.outOfBounds', { count: oobFiles.length, files: oobFiles.slice(0, 5).join(', ') })),
          sessionId && (sess?.stallRisk?.stalled || modFiles.length > 0 || sess?.activePlan) && h('div', { className: 'dsho-row', style: { marginBottom: 6, justifyContent: 'flex-end' } },
            h('button', {
              type: 'button',
              className: 'dsho-btn sm',
              onClick: () => void store.generateBrief(sessionId),
            }, t('brief.btn')),
          ),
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

