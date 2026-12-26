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

    const TASK_BADGES = Object.freeze({
      completed: 'exec',
      progress_unknown: 'warn',
      progress_unconfirmed: 'warn',
      evidence_inconsistent: 'warn',
      guard_stopped: 'bad',
      interrupted_reconcile: 'bad',
      environment_blocked: 'warn',
      check_failed: 'bad',
      checking: 'plan',
      awaiting_review_and_human: 'warn',
      awaiting_review: 'warn',
      awaiting_human: 'warn',
      awaiting_final_review: 'warn',
      paused: 'plan',
      abandoned: 'bad',
      in_progress: 'plan',
    })

    function HostStreamQuota({ quota, t }) {
      const { hostLlmStreamAttempts: counts, hostLlmStreamEvents: events } = quota
      const { enabled, used, limit, remaining, blocked } = counts
      const isFaultLocked = enabled && remaining === 0 && used < limit
      return h('section', { className: 'dsho-card', style: { minWidth: 0, overflowWrap: 'anywhere', fontVariantNumeric: 'tabular-nums' } },
        h('h3', { style: { flexWrap: 'wrap', marginBottom: enabled ? 4 : 0 } }, t('quota.title'),
          (!enabled || remaining === 0) && h('strong', null, t(!enabled ? 'quota.unlimited' : (isFaultLocked ? 'quota.locked' : 'quota.exhausted')))),
        enabled && h('div', null, t('quota.counts', { used, limit, remaining, blocked })),
        enabled && h('p', { className: 'dsho-sub' }, t('quota.scope')),
        enabled && h('details', { style: { marginTop: 6 } },
          h('summary', { style: { cursor: 'pointer', fontWeight: 600 } }, t('quota.events', { count: events.length })),
          h('p', { className: 'dsho-sub' }, t('quota.rules')),
          h('p', { className: 'dsho-sub' }, t('quota.retention')),
          events.length > 0 && h('ul', { style: { paddingInlineStart: '1.25em', margin: '6px 0 0' } },
            events.map((event, idx) => {
              const historical = event.remaining !== Math.max(0, limit - event.used)
                && !(isFaultLocked && event.code === 'LIMIT_REJECTED')
              const text = t('quota.event', {
                result: t(event.code === 'ADMITTED' ? 'quota.admitted' : 'quota.rejected'),
                used: event.used, remaining: event.remaining, blocked: event.blocked,
              })
              return h('li', { key: `${idx}:${event.code}:${event.used}:${event.blocked}` },
                historical ? `${text} · ${t('quota.historical')}` : text)
            }),
          ),
        ),
      )
    }

    function SessionSidePane({ store, ctx, sessionId, t }) {
      const snap = useStore(store)
      const [mountGate, setMountGate] = useState({ sessionId: null, store: null, minSeq: 0 })

      useEffect(() => {
        if (!sessionId) {
          setMountGate({ sessionId: null, store, minSeq: 0 })
          return
        }
        void store.refresh(sessionId, false, true)
        const startedSeq = typeof store.getSessionRefreshSeq === 'function' ? store.getSessionRefreshSeq(sessionId) : 0
        setMountGate({ sessionId, store, minSeq: startedSeq })
        void store.loadSessionTelemetry(sessionId)
        const timer = setInterval(() => {
          if (typeof document !== 'undefined' && document.hidden) return
          void store.refresh(sessionId, false, false)
          void store.loadSessionTelemetry(sessionId)
        }, 8000)
        return () => clearInterval(timer)
      }, [sessionId, store])

      const sessFetch = sessionId ? (snap.sessionFetchStates?.[sessionId] || null) : null
      const isFreshForMount = Boolean(
        sessionId
        && mountGate.store === store
        && mountGate.sessionId === sessionId
        && mountGate.minSeq > 0
        && sessFetch
        && sessFetch.seq >= mountGate.minSeq,
      )
      const isValidDetail = isFreshForMount && sessFetch.status === 'ok'
      const isBrandNewDisabled = isFreshForMount && sessFetch.status === 'empty_disabled'
      const sessSnap = (sessionId && isValidDetail) ? snap.sessionSnapshots[sessionId] : null
      const eff = sessSnap?.effective || snap.global || { enabled: false, planner: null, executor: null }
      const sess = sessSnap?.session || null
      const quota = isValidDetail && sess?.sessionId === sessionId && store.getState().sessionSnapshots[sessionId] === sessSnap
        ? normalizeHostQuota(sessSnap) : null
      const contractReconcile = isValidDetail ? (sessSnap?.contractReconcile || null) : null
      const detail = (sessionId && isValidDetail) ? snap.telemetryDetails[sessionId] : null
      const tel = detail?.summary || null
      const sv = detail?.savings || null
      const phase = sess?.phase || 'planning'
      const ready = Boolean(eff.enabled && eff.planner && eff.executor)
      const history = Array.isArray(sess?.history) ? sess.history : []
      const activeModeId = phase === 'direct' ? (sess?.directOnce ? 'once' : 'direct') : 'orch'
      const modeState = (sessionId && isValidDetail) ? (snap.sessionModeStates?.[sessionId] || null) : null
      const isModePending = Boolean(modeState?.pending)
      const updateNotice = (sessionId && (isValidDetail || isBrandNewDisabled)) ? (snap.sessionUpdateNotices?.[sessionId] || null) : null
      const badgeClass = eff.enabled
        ? (phase === 'direct' ? 'direct' : (phase === 'executing' ? 'exec' : (phase === 'reviewing' ? 'rev' : 'plan')))
        : ''
      const phaseLabel = eff.enabled
        ? (phase === 'direct'
          ? (sess?.directOnce ? t('directOnce') : t('direct'))
          : (phase === 'executing' ? t('executing') : (phase === 'reviewing' ? t('reviewing') : t('planning'))))
        : t('off')
      const singleSteps = tel?.byRole?.single?.stepCount || 0
      const caps = (isValidDetail && sessSnap && Object.prototype.hasOwnProperty.call(sessSnap, 'hostCapabilities'))
        ? sessSnap.hostCapabilities
        : snap.hostCapabilities
      const rawTaskEntry = (sessionId && isValidDetail) ? (snap.sessionTaskProgress?.[sessionId] || null) : null
      const taskEntry = (rawTaskEntry && rawTaskEntry.seq === sessFetch.seq) ? rawTaskEntry : null
      const taskProg = taskEntry && (taskEntry.status === 'ok' || taskEntry.status === 'invalid') ? taskEntry.progress : null
      const showLegacyUnconfirmed = Boolean(taskEntry && taskEntry.status === 'absent' && sess?.contract)
      const taskStage = taskProg
        ? (hasOwnKey(TASK_BADGES, taskProg.stage) ? taskProg.stage : 'progress_unknown')
        : (showLegacyUnconfirmed ? 'progress_unconfirmed' : null)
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
        isFreshForMount && sessFetch.status === 'saved_without_details' && h('div', { className: 'dsho-warn-banner' }, t('task.saved')),
        isFreshForMount && sessFetch.status === 'forbidden' && h('div', { className: 'dsho-err' }, t('task.access')),
        isFreshForMount && sessFetch.status === 'error' && h('div', { className: 'dsho-err' }, t('task.error')),
        isFreshForMount && sessFetch.status === 'empty' && h('div', { className: 'dsho-sub' }, t('task.empty')),
        updateNotice?.status === 'error' && h('div', { className: 'dsho-err' }, t('task.unconfirmed')),
        snap.error && h('div', { className: 'dsho-err' }, snap.error),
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
          ((isValidDetail && sess && !eff.enabled) || isBrandNewDisabled) && sessionId && h('div', { style: { marginTop: 8, padding: '8px 10px', borderRadius: 8, background: 'rgba(128,128,128,.08)' } },
            h('div', { style: { fontWeight: 600, fontSize: 12 } }, t('sidepane.notEnabledTitle')),
            h('div', { className: 'dsho-sub', style: { fontSize: 11, marginTop: 2 } }, t('sidepane.notEnabledBody')),
            h('button', {
              type: 'button',
              className: 'dsho-btn sm primary',
              style: { marginTop: 6 },
              onClick: () => void store.updateSession(sessionId, { enabled: true }),
            }, t('sidepane.enableNow')),
          ),
          isValidDetail && sess && ready && sessionId && h('div', { style: { marginTop: 8 } },
            h('div', { className: 'dsho-pill-group' },
              [
                {
                  id: 'auto',
                  label: t('execMode.auto'),
                  active: activeModeId === 'orch' && execMode === 'auto',
                  patch: (activeModeId === 'direct' || activeModeId === 'once') ? { executionMode: 'auto', directExecutor: false } : { executionMode: 'auto' },
                },
                {
                  id: 'isolated',
                  label: t('execMode.isolated'),
                  active: activeModeId === 'orch' && execMode === 'isolated',
                  patch: (activeModeId === 'direct' || activeModeId === 'once') ? { executionMode: 'isolated', directExecutor: false } : { executionMode: 'isolated' },
                },
                {
                  id: 'inline',
                  label: t('execMode.inline'),
                  active: activeModeId === 'orch' && execMode === 'inline',
                  patch: (activeModeId === 'direct' || activeModeId === 'once') ? { executionMode: 'inline', directExecutor: false } : { executionMode: 'inline' },
                },
                { id: 'direct', label: t('mode.direct'), active: activeModeId === 'direct', patch: { directExecutor: true } },
                { id: 'once', label: t('mode.directOnce'), active: activeModeId === 'once', patch: { directExecutor: 'once' } },
              ].map((m) => h('button', {
                key: m.id,
                type: 'button',
                className: 'dsho-pill' + (m.active ? ' active' : ''),
                disabled: isModePending || undefined,
                onClick: () => {
                  if (isModePending) return
                  void store.updateSession(sessionId, m.patch)
                },
              }, m.label)),
            ),
            isModePending && h('div', { className: 'dsho-sub', style: { fontSize: 11, marginTop: 4 } }, t('task.pending')),
            modeState?.status === 'error' && h('div', { className: 'dsho-err', style: { marginTop: 4 } }, t('task.mode')),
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
          isValidDetail && sess && sessionId && h('div', { style: { marginTop: 8, paddingTop: 8, borderTop: '1px solid var(--dsw-alias-border-l2,rgba(128,128,128,.16))' } },
            h('div', { className: 'dsho-row', style: { justifyContent: 'space-between', gap: 6, flexWrap: 'wrap' } },
              h('span', { style: { fontSize: 11.5, fontWeight: 600 } }, t('policy.contractMode')),
              h('select', {
                className: 'dsho-select',
                style: { width: 'auto', minWidth: 120, fontSize: 11.5, padding: '2px 6px' },
                value: eff.contractMode || 'off',
                onChange: (e) => void store.updateSession(sessionId, { contractMode: e.target.value }),
              },
              h('option', { value: 'off' }, t('policy.contractOff')),
              h('option', { value: 'record' }, t('policy.contractRecord')),
              h('option', { value: 'on' }, t('policy.contractOn')),
              ),
            ),
            eff.executionMode === 'isolated' && eff.contractMode === 'on' && h('p', {
              className: 'dsho-sub',
              style: { fontSize: 11, marginTop: 4, marginBottom: 0, color: 'var(--color-amber-500,#f59e0b)' },
            }, t('contract.isolatedHint')),
            h('div', { className: 'dsho-row', style: { gap: 10, flexWrap: 'wrap', marginTop: 6, fontSize: 11 } },
              h('label', { className: 'dsho-row', style: { gap: 4, cursor: 'pointer' } },
                h('input', {
                  type: 'checkbox',
                  checked: Boolean(eff.stopTurnOnGuardViolation),
                  onChange: (e) => void store.updateSession(sessionId, { stopTurnOnGuardViolation: e.target.checked }),
                }),
                t('policy.stopTurnOnGuard'),
              ),
              h('label', { className: 'dsho-row', style: { gap: 4, cursor: 'pointer' } },
                h('input', {
                  type: 'checkbox',
                  checked: Boolean(eff.hideDisallowedToolsInPlan),
                  onChange: (e) => void store.updateSession(sessionId, { hideDisallowedToolsInPlan: e.target.checked }),
                }),
                t('policy.hideToolsInPlan'),
              ),
            ),
          ),
        ),

        contractReconcile && h('section', { className: 'dsho-card' },
          h('h3', null, t('contract.reconcileTitle'),
            contractReconcile.hasPending && h('span', { className: 'dsho-badge warn' }, t('contract.pendingAction')),
          ),
          contractReconcile.readOnlyProtected && h('div', { className: 'dsho-warn-banner', style: { marginBottom: 6, fontSize: 11 } },
            t('contract.protectedWarn')),
          contractReconcile.taskId && h('div', { className: 'dsho-mono', style: { fontSize: 11, color: 'var(--dsw-alias-label-secondary)', overflowWrap: 'anywhere' } },
            `${contractReconcile.taskId} · gen=${contractReconcile.generation} · cRev=${contractReconcile.contractRev} · wRev=${contractReconcile.workRev} · ${contractReconcile.workStatus || '—'}/${contractReconcile.verificationStatus || '—'}`),
          contractReconcile.hasPending && h('div', { className: 'dsho-sub dsho-mono', style: { fontSize: 11, marginTop: 4, overflowWrap: 'anywhere' } },
            `pending=${contractReconcile.pendingActionId || '—'} · writerStopped=${String(contractReconcile.writerStopped)} · inFlight=${contractReconcile.inFlightCalls} · workers=${contractReconcile.runningWorkers}`),
          !contractReconcile.hasPending && !contractReconcile.readOnlyProtected && h('div', { className: 'dsho-sub', style: { fontSize: 11, marginTop: 4 } },
            t('contract.noPending')),
          h('div', { className: 'dsho-row', style: { marginTop: 6, justifyContent: 'space-between', gap: 6, flexWrap: 'wrap' } },
            h('code', { className: 'dsho-mono', style: { fontSize: 10.5, opacity: 0.85 } },
              contractReconcile.hasPending && contractReconcile.writerStopped
                ? `/orchestrator contract reconcile ${contractReconcile.hasMatchingTerminalEvidence ? '--settle' : '--abandon'} --task "${contractReconcile.taskId}" --gen ${contractReconcile.generation} --action "${contractReconcile.pendingActionId}"`
                : '/orchestrator contract reconcile'),
            typeof navigator !== 'undefined' && navigator?.clipboard?.writeText && h('button', {
              type: 'button',
              className: 'dsho-btn sm',
              onClick: () => {
                const cmd = contractReconcile.hasPending && contractReconcile.writerStopped
                  ? `/orchestrator contract reconcile ${contractReconcile.hasMatchingTerminalEvidence ? '--settle' : '--abandon'} --task "${contractReconcile.taskId}" --gen ${contractReconcile.generation} --action "${contractReconcile.pendingActionId}"`
                  : '/orchestrator contract reconcile'
                void navigator.clipboard.writeText(cmd).catch(() => {})
              },
            }, t('contract.copyCmd')),
          ),
        ),

        quota && h(HostStreamQuota, { quota, t }),

        workers.length > 0 && h('section', { className: 'dsho-card' },
          h('h3', null, t('workers.title'), h('span', { className: 'dsho-badge dsho-mono' }, String(workers.length))),
          h('div', { style: { display: 'flex', flexDirection: 'column', gap: 6 } },
            workers.map((w) => {
              const wDot = w.status === 'running' ? 'exec' : (w.status === 'completed' ? 'plan' : (w.status === 'failed' || w.status === 'stopRequested' || w.status === 'unconfirmed' ? 'warn' : ''))
              const wStatusLabel = t(`workers.${w.status}`) || w.status
              const showLocalRework = Boolean(w && typeof w === 'object' && w.reattached === false && Number.isSafeInteger(w.reworkCount) && w.reworkCount > 0)
              return h('div', { key: w.workerId, className: 'dsho-worker-item' },
                h('div', { className: 'dsho-row', style: { justifyContent: 'space-between', gap: 6 } },
                  h('span', { className: 'dsho-row', style: { gap: 6, minWidth: 0 } },
                    h('span', { className: `dsho-dot ${wDot}` }),
                    h('span', { style: { fontWeight: 600, fontSize: 12, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, w.summary),
                  ),
                  h('div', { className: 'dsho-row', style: { gap: 4, flex: 'none' } },
                    w.reattached && h('span', { className: 'dsho-badge plan' }, t('workers.reattached')),
                    h('span', { className: `dsho-badge ${w.status === 'running' ? 'exec' : (w.status === 'failed' || w.status === 'interrupted_restart' || w.status === 'stopRequested' || w.status === 'unconfirmed' ? 'bad' : 'plan')}` }, wStatusLabel),
                    w.status === 'running' && sessionId && h('button', {
                      type: 'button',
                      className: 'dsho-btn sm',
                      onClick: () => void store.stopWorker(sessionId, w.workerId),
                    }, t('workers.stop')),
                  ),
                ),
                h('div', { className: 'dsho-mono', style: { fontSize: 11, color: 'var(--dsw-alias-label-secondary)' } },
                  t('task.workerStats', { executor: w.executor || t('task.executor'), steps: w.steps || 0, tools: w.toolCalls || 0, files: (w.modifiedFiles || []).length }),
                  w.verifyStatus && w.verifyStatus !== 'not-requested' && ` · ${verificationLabel(t, w.verifyStatus)}`),
                showLocalRework && h('div', { className: 'dsho-sub', style: { fontSize: 11, marginTop: 2 } },
                  t('task.rework', { count: w.reworkCount })),
                Array.isArray(w.outOfBoundsFiles) && w.outOfBoundsFiles.length > 0 && h('div', { className: 'dsho-warn-banner', style: { padding: '4px 7px', fontSize: 11 } },
                  t('workers.outOfBounds', { count: w.outOfBoundsFiles.length, files: w.outOfBoundsFiles.slice(0, 4).join(', ') })),
              )
            }),
          ),
        ),

        (taskStage || sess?.activePlan || sess?.verification?.command || sess?.suggestedVerifyCommand?.command || modFiles.length > 0 || missedTargets.length > 0 || touchedTests.length > 0) && h('section', { className: 'dsho-card' },
          taskStage && h('div', { className: 'dsho-row', style: { gap: 6, flexWrap: 'wrap', marginBottom: 6, overflowWrap: 'anywhere' } },
            h('span', { className: 'dsho-strip-label' }, t('task.title')),
            h('span', { className: `dsho-badge ${TASK_BADGES[taskStage]}`, style: { whiteSpace: 'normal' } }, t(`task.${taskStage}.label`)),
            (taskProg && typeof taskProg.verified === 'number' && typeof taskProg.total === 'number') && h('span', { className: 'dsho-badge dsho-mono', style: { whiteSpace: 'normal' } }, `${taskProg.verified}/${taskProg.total}`),
            taskStage === 'guard_stopped' && taskProg.verified === null && h('span', { className: 'dsho-sub' }, t('task.progress_unconfirmed.label')),
            h('span', { className: 'dsho-sub', style: { fontSize: 11 } }, t(`task.${taskStage}.next`)),
          ),
          sess?.verification?.command && h('div', { className: 'dsho-row', style: { gap: 6, flexWrap: 'wrap', marginBottom: (sess?.activePlan || modFiles.length > 0) ? 6 : 0 } },
            h('span', { className: 'dsho-strip-label' }, t('sessions.verifyEvidence')),
            h('span', { className: `dsho-badge ${sess.verification.status === 'failed' ? 'warn' : 'plan'}` }, verificationLabel(t, sess.verification.status)),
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
              h('span', { className: 'dsho-strip-sub' }, t('task.tokens', { count: fmtNum(tel.total || 0) })),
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
          h('h3', null, t('sessions.timelineTitle'), h('span', { className: 'dsho-badge dsho-mono' }, t('task.events', { count: history.length }))),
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
