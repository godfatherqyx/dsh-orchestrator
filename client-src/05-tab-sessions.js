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
                  onClick: () => void store.exportReport('json', activeSession.sessionId),
                }, t('impact.exportJson')),
                h('button', {
                  type: 'button',
                  className: 'dsho-btn sm',
                  onClick: () => void store.exportReport('csv', activeSession.sessionId),
                }, t('impact.exportCsv')),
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
                h('span', { className: 'dsho-strip-sub' }, sv ? `Actual ${fmtUsd(sv.actualUsd)}${sv.orchestrationTaxUsd != null ? ` · ${t('impact.orchTax')} ~${fmtUsd(sv.orchestrationTaxUsd)}` : (sv.switchTaxUsd != null ? ` · Tax ~${fmtUsd(sv.switchTaxUsd)}` : '')}${activeSession.costPerPassedTurn != null ? ` · ${t('impact.costPerPassedTurn')} ${fmtUsd(activeSession.costPerPassedTurn)}` : ''}` : '—'),
              ),
            ),
            h(BudgetStatusBadge, { budgetStatus: activeSession.budgetStatus, t }),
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
              h('span', { className: `dsho-badge ${activeSession.verification.status === 'failed' ? 'warn' : 'plan'}` }, verificationLabel(t, activeSession.verification.status)),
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
