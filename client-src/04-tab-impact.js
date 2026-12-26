    function ImpactTab({ store, snap, onInspectSession, t }) {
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
      const isQuotaMode = impact.billingMode === 'token-plan' || impact.billingMode === 'free'
      const hasUnpriced = Array.isArray(impact.unpricedModels) && impact.unpricedModels.length > 0
      const trackRecords = Array.isArray(impact.pairTrackRecords) ? impact.pairTrackRecords : []

      return h('div', { style: { display: 'flex', flexDirection: 'column', gap: 14 } },
        store && h('div', { className: 'dsho-row', style: { justifyContent: 'flex-end', gap: 6 } },
          h('button', { type: 'button', className: 'dsho-btn sm', onClick: () => void store.exportReport('json') }, t('impact.exportJson')),
          h('button', { type: 'button', className: 'dsho-btn sm', onClick: () => void store.exportReport('csv') }, t('impact.exportCsv')),
        ),
        h('div', { className: 'dsho-strip' },
          h('div', { className: 'dsho-strip-item' },
            h('span', { className: 'dsho-strip-label' }, isQuotaMode ? t('impact.quotaOffloaded') : t('impact.totalSaved')),
            h('span', { className: 'dsho-strip-val', style: { color: (hasUnpriced && impact.savedUsd == null) ? 'var(--color-amber-500,#f59e0b)' : ((impact.savedUsd ?? 0) >= 0 ? 'var(--color-emerald-500,#10b981)' : 'var(--color-amber-500,#f59e0b)') } },
              isQuotaMode
                ? `${impact.quotaSavedSteps ?? s.byRole?.executor?.stepCount ?? 0} ${t('sessions.steps')}`
                : (impact.savedUsd != null ? `${fmtUsd(impact.savedUsd)} (${fmtPct(impact.savedPct)})` : (hasUnpriced ? t('impact.savingsUnavailable') : '—'))),
            h('span', { className: 'dsho-strip-sub' }, hasUnpriced && impact.savedUsd == null
              ? `>= ${fmtUsd(impact.actualUsd)} (${impact.pricedStepCount ?? 0}/${impact.totalStepCount ?? s.stepCount ?? 0} ${t('sessions.steps')} priced)`
              : `${fmtUsd(impact.actualUsd)} vs ${fmtUsd(impact.plannerOnlyUsd)}${impact.orchestrationTaxUsd != null ? ` · ${t('impact.orchTax')} ~${fmtUsd(impact.orchestrationTaxUsd)}` : (impact.switchTaxUsd != null ? ` · Switch tax ~${fmtUsd(impact.switchTaxUsd)}` : '')}${impact.costPerPassedTurn != null ? ` · ${t('impact.costPerPassedTurn')} ${fmtUsd(impact.costPerPassedTurn)}` : ''}${impact.singleSteps > 0 ? ` · Direct/Single ${impact.singleSteps}s (${fmtUsd(impact.singleUsd)}) excl.` : ''}`),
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

        trackRecords.length > 0 && h('section', { className: 'dsho-card' },
          h('h3', null, t('impact.trackRecords')),
          h('div', { className: 'dsho-table-wrap' },
            h('table', { className: 'dsho-table' },
              h('thead', null, h('tr', null,
                h('th', null, 'Planner → Executor'),
                h('th', { className: 'num' }, t('impact.sessionsCount')),
                h('th', { className: 'num' }, 'First-Pass'),
                h('th', { className: 'num' }, t('impact.cacheHit')),
                h('th', { className: 'num' }, 'Exec Speed'),
                h('th', { className: 'num' }, t('impact.savedBadge')),
              )),
              h('tbody', null, trackRecords.map((tr) => h('tr', { key: tr.pairKey },
                h('td', { className: 'dsho-mono' },
                  tr.pairKey,
                  !tr.sampleSufficient && h('span', { className: 'dsho-badge', style: { marginLeft: 6, fontSize: 10 } }, t('impact.trackSparse')),
                ),
                h('td', { className: 'num dsho-mono' }, `${tr.sessionCount} (${t('impact.trackSample', { turns: tr.completedTurns })})`),
                h('td', { className: 'num dsho-mono' }, fmtPct(tr.firstPassRate)),
                h('td', { className: 'num dsho-mono' }, fmtPct(tr.avgCacheHitRate)),
                h('td', { className: 'num dsho-mono' }, tr.avgExecutorStepMs ? fmtMs(tr.avgExecutorStepMs) : '—'),
                h('td', { className: 'num dsho-mono' }, fmtUsd(tr.totalSavedUsd)),
              ))),
            ),
          ),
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

