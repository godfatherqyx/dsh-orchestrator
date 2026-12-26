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
        const onKey = (ev) => {
          if (ev.key === 'Escape') {
            ev.preventDefault()
            ev.stopPropagation()
            setOpen(false)
            if (typeof requestAnimationFrame === 'function') {
              requestAnimationFrame(() => btnRef.current?.focus?.())
            } else {
              btnRef.current?.focus?.()
            }
          }
        }
        document.addEventListener('mousedown', onDoc)
        document.addEventListener('keydown', onKey)
        return () => {
          document.removeEventListener('mousedown', onDoc)
          document.removeEventListener('keydown', onKey)
        }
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
            id: 'dsho-composer-popover',
            role: 'dialog',
            'aria-modal': 'false',
            'aria-label': t('panel'),
            tabIndex: -1,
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
                'aria-pressed': Boolean(m.active),
                className: 'dsho-pill' + (m.active ? ' active' : ''),
                onClick: () => {
                  setOptimisticMode(m.opt)
                  if (Object.keys(m.patch).length > 0) void store.updateSession(sessionId, m.patch)
                },
              }, m.label)),
            ),
            phase === 'direct' && h('p', { className: 'dsho-sub', style: { fontSize: 11, marginTop: 4, marginBottom: 0 } }, t('mode.directHint')),
          ),
          h(BudgetStatusBadge, { budgetStatus: sess?.budgetStatus, t }),
          ready && sess?.stallRisk?.stalled && h('div', {
            className: 'dsho-warn-banner',
            style: { marginBottom: 8, display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6, flexWrap: 'wrap' },
          },
          h('span', { style: { fontSize: 11 } }, t('stall.banner', { reason: sess.stallRisk.reason || '' })),
          h('button', {
            type: 'button',
            className: 'dsho-btn sm primary',
            onClick: () => void store.generateBrief(sessionId),
          }, t('brief.btn')),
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
          ready && ctxHealth?.canCompact && ctxHealth.suggestSlimOnCooling && !ctxHealth.recommendSlim && !ctxHealth.approachingCliff && h('div', {
            className: 'dsho-sub',
            style: { marginBottom: 8, padding: '5px 8px', borderRadius: 6, background: 'rgba(128,128,128,.08)', display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6, flexWrap: 'wrap', fontSize: 11 },
          },
          h('span', null, t('cooling.banner', { mins: Math.max(5, Math.round((ctxHealth.coolingIdleSec || 300) / 60)), k: ctxK })),
          h('button', {
            type: 'button',
            className: 'dsho-btn sm',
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
          h(PairEconomicsBadge, {
            economics: sessSnap ? sessSnap.pairEconomics : undefined,
            allowCatalogFallback: !sessSnap,
            planner: eff.planner,
            executor: eff.executor,
            catalog: snap.catalog,
            t,
          }),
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
              h('div', { className: 'dsho-switch' },
                h('span', null, t('policy.contractMode')),
                h('select', {
                  className: 'dsho-select',
                  style: { width: 'auto', minWidth: 138 },
                  value: eff.contractMode || 'off',
                  onChange: (e) => void store.updateSession(sessionId, { contractMode: e.target.value }),
                },
                h('option', { value: 'off' }, t('policy.contractOff')),
                h('option', { value: 'record' }, t('policy.contractRecord')),
                h('option', { value: 'on' }, t('policy.contractOn')),
                ),
              ),
              h('label', { className: 'dsho-switch' },
                h('span', null, t('policy.stopTurnOnGuard')),
                h('input', {
                  type: 'checkbox',
                  checked: Boolean(eff.stopTurnOnGuardViolation),
                  onChange: (e) => void store.updateSession(sessionId, { stopTurnOnGuardViolation: e.target.checked }),
                }),
              ),
              h('label', { className: 'dsho-switch' },
                h('span', null, t('policy.hideToolsInPlan')),
                h('input', {
                  type: 'checkbox',
                  checked: Boolean(eff.hideDisallowedToolsInPlan),
                  onChange: (e) => void store.updateSession(sessionId, { hideDisallowedToolsInPlan: e.target.checked }),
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
                    contractMode: eff.contractMode || 'off',
                    stopTurnOnGuardViolation: Boolean(eff.stopTurnOnGuardViolation),
                    hideDisallowedToolsInPlan: Boolean(eff.hideDisallowedToolsInPlan),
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
          'aria-haspopup': 'dialog',
          'aria-expanded': Boolean(open),
          'aria-controls': open ? 'dsho-composer-popover' : undefined,
          className: chipClass,
          title: ready ? `${routeKey(eff.planner)} → ${routeKey(eff.executor)}` : t('chip.tooltip'),
          onClick: toggleOpen,
        },
        h('span', { className: 'dsho-dot' }),
        h('span', null, chipLabel)),
        popover)
    }

