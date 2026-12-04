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
          const nextSnaps = {
            ...state.sessionSnapshots,
            [sessionId]: {
              effective: res.effective,
              session: res.session,
              pairEconomics: res.pairEconomics !== undefined ? res.pairEconomics : (state.sessionSnapshots[sessionId]?.pairEconomics || null),
            },
          }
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
          const nextSnaps = {
            ...state.sessionSnapshots,
            [sessionId]: {
              effective: res.effective,
              session: res.session,
              pairEconomics: res.pairEconomics !== undefined ? res.pairEconomics : null,
            },
          }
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
          const nextSnaps = {
            ...state.sessionSnapshots,
            [sessionId]: {
              effective: res.effective,
              session: res.session,
              pairEconomics: res.pairEconomics !== undefined ? res.pairEconomics : (state.sessionSnapshots[sessionId]?.pairEconomics || null),
            },
          }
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
          const sids = Object.keys(state.sessionSnapshots || {})
          if (sids.length > 0) {
            await Promise.all(sids.map((sid) => refresh(sid, false)))
          }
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
          const nextSnaps = {
            ...state.sessionSnapshots,
            [sessionId]: {
              effective: res.effective,
              session: res.session,
              pairEconomics: res.pairEconomics !== undefined ? res.pairEconomics : (state.sessionSnapshots[sessionId]?.pairEconomics || null),
            },
          }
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
          const nextSnaps = {
            ...state.sessionSnapshots,
            [sessionId]: {
              effective: res.effective,
              session: res.session,
              pairEconomics: res.pairEconomics !== undefined ? res.pairEconomics : (state.sessionSnapshots[sessionId]?.pairEconomics || null),
            },
          }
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

      const generateBrief = async (sessionId) => {
        try {
          const res = await callRpc(ctx, 'generateBrief', { sessionId })
          if (!res || res.ok === false) throw new Error(res?.error || 'Failed to generate brief')
          const copied = await copyToClipboard(res.brief || '')
          patchState({
            error: null,
            flash: { text: copied ? t('brief.copied') : t('brief.generated'), ts: Date.now() },
          })
          return res
        } catch (err) {
          patchState({ error: err instanceof Error ? err.message : String(err) })
          return null
        }
      }

      const exportReport = async (format = 'json', sessionId = '') => {
        try {
          const res = await callRpc(ctx, 'exportReport', { format, sessionId: sessionId || '' })
          if (!res || res.ok === false) throw new Error(res?.error || 'Failed to export report')
          downloadTextFile(res.filename || `dsh-orchestrator.${format}`, res.content || '', res.mimeType)
          patchState({
            error: null,
            flash: { text: t('impact.exported', { filename: res.filename || `report.${format}` }), ts: Date.now() },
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
        generateBrief,
        exportReport,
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

