    const TASK_PROGRESS_ALLOWED_KEYS = ['v', 'stage', 'verified', 'total', 'complete']
    const TASK_PROGRESS_UNKNOWN_STAGES = new Set(['progress_unknown', 'evidence_inconsistent'])
    const TASK_PROGRESS_ACTIVE_STAGES = new Set([
      'guard_stopped',
      'interrupted_reconcile',
      'environment_blocked',
      'check_failed',
      'checking',
      'awaiting_review_and_human',
      'awaiting_review',
      'awaiting_human',
      'awaiting_final_review',
      'paused',
      'abandoned',
      'in_progress',
    ])

    function hasOwnKey(obj, key) {
      return Boolean(obj && typeof obj === 'object' && Object.prototype.hasOwnProperty.call(obj, key))
    }

    function ownData(obj, key) {
      return obj && typeof obj === 'object' ? Object.getOwnPropertyDescriptor(obj, key)?.value : undefined
    }

    // Accept only a complete, self-consistent owner projection from one getState.
    function normalizeHostQuota(st) {
      const exact = (obj, keys) => {
        if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return false
        const proto = Object.getPrototypeOf(obj)
        return (proto === Object.prototype || proto === null) && Reflect.ownKeys(obj).length === keys.length
          && keys.every(key => ownData(obj, key) !== undefined)
      }
      if (!st || typeof st !== 'object' || Array.isArray(st) || st.ok === false || st.outcome || st.error) return null
      const counts = ownData(st, 'hostLlmStreamAttempts')
      const events = ownData(st, 'hostLlmStreamEvents')
      if (!exact(counts, ['enabled', 'limit', 'used', 'remaining', 'blocked']) || !Array.isArray(events)
        || events.length > 20 || Reflect.ownKeys(events).length !== events.length + 1) return null
      const { enabled, limit, used, remaining, blocked } = counts
      const health = ownData(st, 'storageHealth')
      const faultLocked = Boolean(
        health && typeof health === 'object'
        && (ownData(health, 'quotaCorruptDetected') === true || ownData(health, 'quotaWriteFaultDetected') === true),
      )
      if (enabled === false) {
        if (events.length || [limit, used, remaining, blocked].some(n => n !== null)) return null
      } else if (enabled !== true || !Number.isSafeInteger(limit) || limit < 1
        || !Number.isSafeInteger(used) || used < 0
        || !Number.isSafeInteger(remaining) || remaining !== (faultLocked ? 0 : Math.max(0, limit - used))
        || !Number.isSafeInteger(blocked) || blocked < 0
        || (faultLocked ? events.length > Math.min(20, used + blocked) : events.length !== Math.min(20, used + blocked))) return null

      // Walk the bounded tail backwards by each event's actual type so dynamic limit
      // changes (e.g. 2 -> 4 -> 2) and fault-locked states remain accurate.
      const recent = []
      let admitted = used, rejected = blocked
      for (let i = events.length - 1; i >= 0; i--) {
        const event = ownData(events, i)
        if (!exact(event, ['code', 'used', 'remaining', 'blocked'])) return null
        const { code, remaining: evRem } = event
        if ((code !== 'ADMITTED' && code !== 'LIMIT_REJECTED') || !Number.isSafeInteger(evRem) || evRem < 0) return null
        if (event.used !== admitted || event.blocked !== rejected) return null
        if (code === 'LIMIT_REJECTED') {
          if (rejected < 1 || evRem !== 0) return null
          rejected--
        } else {
          if (admitted < 1) return null
          admitted--
        }
        recent[i] = { code, used: event.used, remaining: evRem, blocked: event.blocked }
      }
      return { hostLlmStreamAttempts: { enabled, limit, used, remaining, blocked }, hostLlmStreamEvents: recent }
    }

    function isModeSwitchPatch(patch) {
      return Boolean(
        patch && typeof patch === 'object'
        && (hasOwnKey(patch, 'executionMode') || hasOwnKey(patch, 'directExecutor')),
      )
    }

    function isSavedWithoutDetails(res) {
      if (!res || typeof res !== 'object' || Array.isArray(res)) return false
      const proto = Object.getPrototypeOf(res)
      if (proto !== Object.prototype && proto !== null) return false
      if (Object.keys(res).length !== 3) return false
      return (
        hasOwnKey(res, 'ok') && res.ok === true
        && hasOwnKey(res, 'outcome') && res.outcome === 'saved_without_details'
        && hasOwnKey(res, 'notice') && typeof res.notice === 'string'
      )
    }

    function normalizeTaskProgress(raw) {
      if (raw === undefined) return { status: 'absent', progress: null }
      if (raw === null) return { status: 'none', progress: null }
      const invalid = {
        status: 'invalid',
        progress: { v: 1, stage: 'progress_unknown', verified: null, total: null, complete: null },
      }
      if (typeof raw !== 'object' || Array.isArray(raw)) return invalid
      const proto = Object.getPrototypeOf(raw)
      if (proto !== Object.prototype && proto !== null) return invalid
      const keys = Object.keys(raw)
      if (keys.length !== TASK_PROGRESS_ALLOWED_KEYS.length) return invalid
      for (const k of keys) {
        if (!TASK_PROGRESS_ALLOWED_KEYS.includes(k)) return invalid
      }
      if (raw.v !== 1 || typeof raw.stage !== 'string') return invalid
      const { stage, verified, total, complete } = raw
      if (TASK_PROGRESS_UNKNOWN_STAGES.has(stage)) {
        if (verified !== null || total !== null || complete !== null) return invalid
        return { status: 'ok', progress: { v: 1, stage, verified: null, total: null, complete: null } }
      }
      if (stage === 'completed') {
        if (
          complete !== true
          || !Number.isSafeInteger(verified)
          || !Number.isSafeInteger(total)
          || total <= 0
          || verified !== total
        ) return invalid
        return { status: 'ok', progress: { v: 1, stage, verified, total, complete: true } }
      }
      if (TASK_PROGRESS_ACTIVE_STAGES.has(stage)) {
        if (stage === 'guard_stopped' && complete === false && verified === null && total === null) {
          return { status: 'ok', progress: { v: 1, stage, verified, total, complete } }
        }
        if (
          complete !== false
          || !Number.isSafeInteger(verified)
          || !Number.isSafeInteger(total)
          || (stage === 'guard_stopped' && total < 1)
          || verified < 0
          || verified > total
        ) return invalid
        return { status: 'ok', progress: { v: 1, stage, verified, total, complete: false } }
      }
      return invalid
    }

    function createStore(ctx, t = (k) => k) {
      // Session IDs can be ordinary Object.prototype names. Preserve the null
      // prototype on every copy, including replacements after a failed read.
      const sessionMap = (...sources) => Object.assign(Object.create(null), ...sources)
      const isSessionKey = (id) => typeof id === 'string' && id.length > 0
        && id !== '__proto__' && id !== 'constructor' && id !== 'prototype'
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
        sessionSnapshots: sessionMap(),
        sessionFetchStates: sessionMap(),
        sessionTaskProgress: sessionMap(),
        sessionModeStates: sessionMap(),
        sessionUpdateNotices: sessionMap(),
        telemetryDetails: sessionMap(),
        telemetryError: null,
        flash: null,
      }
      const listeners = new Set()
      let disposed = false
      let globalInflight = null
      let globalRefreshSeq = 0
      let catalogInflight = null
      let catalogSeq = 0
      const sessionInflight = Object.create(null)
      const modeWriteSeq = Object.create(null)
      const modeWriteInflight = Object.create(null)
      const sessionRefreshSeq = Object.create(null)
      const sessionObservedSeq = Object.create(null)
      const modeConfirmedThrough = Object.create(null)
      const telemetrySeq = Object.create(null)

      const emit = () => {
        for (const fn of listeners) fn(state)
      }

      const patchState = (next) => {
        state = { ...state, ...next }
        emit()
      }

      // Owner access is host-wide. Fence in-flight projections without invalidating
      // the independent session, task, mode or telemetry sequences.
      let quotaEpoch = 0
      const clearHostQuota = () => {
        quotaEpoch++
        let next
        for (const [id, snap] of Object.entries(state.sessionSnapshots)) {
          if (!hasOwnKey(snap, 'hostLlmStreamAttempts') && !hasOwnKey(snap, 'hostLlmStreamEvents')) continue
          if (!next) next = sessionMap(state.sessionSnapshots)
          const { hostLlmStreamAttempts, hostLlmStreamEvents, ...detail } = snap
          next[id] = detail
        }
        if (next) patchState({ sessionSnapshots: next })
      }
      const writeRpc = (method, args) => callRpc(ctx, method, args).finally(clearHostQuota)
      const clearQuotaOnDenial = (err) => {
        if (disposed) return
        if (err?.code === 'remote-access/denied' || /^Forbidden:/.test(err?.message)) clearHostQuota()
      }

      const refresh = async (sessionId, forceCatalog = false, freshState = false) => {
        if (disposed) return
        if (sessionId != null && sessionId !== '') {
          if (!isSessionKey(sessionId)) return
          if (sessionInflight[sessionId] && !forceCatalog && !freshState) return sessionInflight[sessionId]
          const seq = (sessionRefreshSeq[sessionId] || 0) + 1
          const readEpoch = quotaEpoch
          sessionRefreshSeq[sessionId] = seq
          if (!catalogInflight || forceCatalog) {
            const cSeq = ++catalogSeq
            const cPromise = callRpc(ctx, 'getCatalog', { force: Boolean(forceCatalog) }).then(
              (catalog) => {
                if (disposed || catalogSeq !== cSeq) return
                patchState({ catalog: catalog || state.catalog })
              },
              clearQuotaOnDenial,
            ).finally(() => {
              if (catalogInflight === cPromise) catalogInflight = null
            })
            catalogInflight = cPromise
          }
          const p = (async () => {
            try {
              const st = await callRpc(ctx, 'getState', { sessionId })
              if (disposed) return
              const session = ownData(st, 'session')
              const matched = !Array.isArray(session) && ownData(session, 'sessionId') === sessionId && st.ok !== false
              const quota = matched && normalizeHostQuota(st)
              // Superseded replies cannot publish details, but can still revoke access.
              if (!quota) clearHostQuota()
              if (sessionRefreshSeq[sessionId] !== seq) return
              const nextSnaps = sessionMap(state.sessionSnapshots)
              const nextTask = sessionMap(state.sessionTaskProgress)
              const nextFetch = sessionMap(state.sessionFetchStates)
              const nextTel = sessionMap(state.telemetryDetails)
              const nextMode = sessionMap(state.sessionModeStates)
              const nextUpd = sessionMap(state.sessionUpdateNotices)
              if (!matched) {
                delete nextSnaps[sessionId]
                delete nextTask[sessionId]
                telemetrySeq[sessionId] = (telemetrySeq[sessionId] || 0) + 1
                delete nextTel[sessionId]
                if (!nextMode[sessionId]?.pending) delete nextMode[sessionId]
                if (!nextUpd[sessionId]?.pending) delete nextUpd[sessionId]
                const isBrandNewDisabled = Boolean(
                  st
                  && hasOwnKey(st, 'session') && st.session === null
                  && hasOwnKey(st, 'effective') && st.effective && typeof st.effective === 'object' && st.effective.enabled === false
                  && hasOwnKey(st, 'taskProgress') && st.taskProgress === null,
                )
                sessionObservedSeq[sessionId] = seq
                nextFetch[sessionId] = { seq, status: isBrandNewDisabled ? 'empty_disabled' : 'empty' }
                patchState({
                  loading: false,
                  storageHealth: st?.storageHealth || state.storageHealth,
                  sessionSnapshots: nextSnaps,
                  sessionTaskProgress: nextTask,
                  sessionFetchStates: nextFetch,
                  telemetryDetails: nextTel,
                  sessionModeStates: nextMode,
                  sessionUpdateNotices: nextUpd,
                })
                return
              }
              // This poll may contain the old mode even though the write already succeeded.
              // Recheck only positive detail; an empty or denied read must still hide it.
              if (seq <= (modeConfirmedThrough[sessionId] || 0)) {
                return refresh(sessionId, false, true)
              }
              const sessCaps = hasOwnKey(st, 'hostCapabilities') && st.hostCapabilities && typeof st.hostCapabilities === 'object'
                ? st.hostCapabilities
                : undefined
              const contractReconcile = hasOwnKey(st, 'contractReconcile') && st.contractReconcile && typeof st.contractReconcile === 'object'
                ? st.contractReconcile
                : undefined
              nextSnaps[sessionId] = {
                effective: st.effective,
                session,
                pairEconomics: st.pairEconomics || null,
                ...(sessCaps !== undefined ? { hostCapabilities: sessCaps } : {}),
                ...(contractReconcile !== undefined ? { contractReconcile } : {}),
                ...(readEpoch === quotaEpoch ? quota : null),
              }
              const parsed = normalizeTaskProgress(st.taskProgress)
              nextTask[sessionId] = { seq, status: parsed.status, progress: parsed.progress }
              sessionObservedSeq[sessionId] = seq
              nextFetch[sessionId] = { seq, status: 'ok' }
              if (nextMode[sessionId] && !nextMode[sessionId].pending && nextMode[sessionId].status === 'error') {
                delete nextMode[sessionId]
              }
              if (nextUpd[sessionId] && !nextUpd[sessionId].pending && nextUpd[sessionId].status === 'error') {
                delete nextUpd[sessionId]
              }
              patchState({
                loading: false,
                storageHealth: st?.storageHealth || state.storageHealth,
                sessionSnapshots: nextSnaps,
                sessionTaskProgress: nextTask,
                sessionFetchStates: nextFetch,
                sessionModeStates: nextMode,
                sessionUpdateNotices: nextUpd,
              })
            } catch {
              if (disposed) return
              clearHostQuota()
              if (sessionRefreshSeq[sessionId] !== seq) return
              const nextSnaps = sessionMap(state.sessionSnapshots)
              const nextTask = sessionMap(state.sessionTaskProgress)
              const nextFetch = sessionMap(state.sessionFetchStates)
              const nextTel = sessionMap(state.telemetryDetails)
              const nextMode = sessionMap(state.sessionModeStates)
              const nextUpd = sessionMap(state.sessionUpdateNotices)
              delete nextSnaps[sessionId]
              delete nextTask[sessionId]
              telemetrySeq[sessionId] = (telemetrySeq[sessionId] || 0) + 1
              delete nextTel[sessionId]
              if (!nextMode[sessionId]?.pending) delete nextMode[sessionId]
              if (!nextUpd[sessionId]?.pending) delete nextUpd[sessionId]
              sessionObservedSeq[sessionId] = seq
              nextFetch[sessionId] = { seq, status: 'error' }
              patchState({
                loading: false,
                sessionSnapshots: nextSnaps,
                sessionTaskProgress: nextTask,
                sessionFetchStates: nextFetch,
                telemetryDetails: nextTel,
                sessionModeStates: nextMode,
                sessionUpdateNotices: nextUpd,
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
        const cSeq = ++catalogSeq
        const p = (async () => {
          try {
            // Observe each revocation even if the other RPC hangs or already failed.
            const [catalog, st] = await Promise.all([
              callRpc(ctx, 'getCatalog', { force: Boolean(forceCatalog) }).catch(err => {
                clearQuotaOnDenial(err)
                throw err
              }),
              callRpc(ctx, 'getState', {}).then(result => {
                if (!disposed && !normalizeHostQuota(result)) clearHostQuota()
                return result
              }, err => {
                if (!disposed) clearHostQuota()
                throw err
              }),
            ])
            if (disposed || seq !== globalRefreshSeq) return
            patchState({
              loading: false,
              error: null,
              catalog: (catalogSeq === cSeq && catalog) ? catalog : state.catalog,
              global: st?.global || state.global,
              pairEconomics: st?.pairEconomics || ((catalogSeq === cSeq && catalog?.pairEconomics) ? catalog.pairEconomics : state.pairEconomics),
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
        if (!isSessionKey(sessionId) || disposed) return null
        const seq = (telemetrySeq[sessionId] || 0) + 1
        telemetrySeq[sessionId] = seq
        try {
          const telRes = await callRpc(ctx, 'getTelemetry', { sessionId })
          if (disposed || telemetrySeq[sessionId] !== seq) return null
          const nextDetails = sessionMap(state.telemetryDetails)
          if (telRes?.session) nextDetails[sessionId] = telRes.session
          patchState({ telemetryDetails: nextDetails, telemetryError: null })
          return telRes?.session || null
        } catch (err) {
          clearQuotaOnDenial(err)
          if (disposed || telemetrySeq[sessionId] !== seq) return null
          // Surface the failure instead of silently leaving the waterfall blank.
          patchState({ telemetryError: `Telemetry: ${err instanceof Error ? err.message : String(err)}` })
          return null
        }
      }

      const globalWriteFailed = (err) => {
        const message = err instanceof Error ? err.message : String(err)
        const denied = err?.code === 'remote-access/denied' || /^Forbidden:/.test(message)
        patchState({ error: denied ? t('global.writeDenied') : message, flash: null })
      }

      const updateGlobal = async (patch, flashMsg) => {
        try {
          const res = await writeRpc('updateGlobal', { patch })
          if (res?.ok !== true) throw new Error(res?.error || 'Failed to update global config')
          await refresh()
          if (flashMsg) patchState({ flash: { text: flashMsg, ts: Date.now() } })
        } catch (err) {
          globalWriteFailed(err)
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

      const invalidateDetails = (sessionId, status) => {
        clearHostQuota()
        const invalidatedSeq = (sessionRefreshSeq[sessionId] || 0) + 1
        sessionRefreshSeq[sessionId] = invalidatedSeq
        sessionObservedSeq[sessionId] = invalidatedSeq
        telemetrySeq[sessionId] = (telemetrySeq[sessionId] || 0) + 1
        delete sessionInflight[sessionId]
        const nextSnaps = sessionMap(state.sessionSnapshots)
        const nextTask = sessionMap(state.sessionTaskProgress)
        const nextTel = sessionMap(state.telemetryDetails)
        const nextMode = sessionMap(state.sessionModeStates)
        const nextUpd = sessionMap(state.sessionUpdateNotices)
        const nextFetch = sessionMap(state.sessionFetchStates)
        delete nextSnaps[sessionId]
        delete nextTask[sessionId]
        delete nextTel[sessionId]
        delete nextMode[sessionId]
        delete nextUpd[sessionId]
        nextFetch[sessionId] = { seq: invalidatedSeq, status }
        patchState({
          sessions: state.sessions.filter(item => item?.sessionId !== sessionId),
          error: null,
          flash: null,
          sessionSnapshots: nextSnaps,
          sessionTaskProgress: nextTask,
          telemetryDetails: nextTel,
          sessionModeStates: nextMode,
          sessionUpdateNotices: nextUpd,
          sessionFetchStates: nextFetch,
        })
      }

      const detailsUnavailable = (sessionId, result) => {
        if (disposed) return true
        if (isSavedWithoutDetails(result)) {
          invalidateDetails(sessionId, 'saved_without_details')
          return true
        }
        if (result?.ok === false && /^Forbidden:/.test(result.error)) {
          invalidateDetails(sessionId, 'forbidden')
          return true
        }
        return false
      }

      const updateSession = async (sessionId, patch, flashMsg) => {
        if (disposed || !isSessionKey(sessionId)) return null
        const isMode = isModeSwitchPatch(patch)
        if (isMode && modeWriteInflight[sessionId]) return null
        const startObservedSeq = sessionObservedSeq[sessionId] || 0
        const wasBrandNewDisabled = state.sessionFetchStates?.[sessionId]?.status === 'empty_disabled'
        let wSeq = 0
        if (isMode) {
          wSeq = (modeWriteSeq[sessionId] || 0) + 1
          modeWriteSeq[sessionId] = wSeq
          modeWriteInflight[sessionId] = true
          patchState({
            sessionModeStates: sessionMap(state.sessionModeStates, {
              [sessionId]: { pending: true, seq: wSeq, status: 'pending' },
            }),
          })
        } else {
          patchState({
            sessionUpdateNotices: sessionMap(state.sessionUpdateNotices, {
              [sessionId]: { pending: true, status: 'pending' },
            }),
          })
        }
        const isWriteStale = () => {
          const curObservedSeq = sessionObservedSeq[sessionId] || 0
          const curFetchStatus = state.sessionFetchStates?.[sessionId]?.status
          return curObservedSeq !== startObservedSeq || curFetchStatus === 'error' || curFetchStatus === 'empty'
        }
        const setOutcome = (status) => {
          if (isMode) {
            if (modeWriteSeq[sessionId] !== wSeq) return false
            delete modeWriteInflight[sessionId]
            patchState({
              sessionModeStates: sessionMap(state.sessionModeStates, {
                [sessionId]: { pending: false, seq: wSeq, status },
              }),
            })
            return true
          }
          const nextUpd = sessionMap(state.sessionUpdateNotices)
          if (status === 'error') nextUpd[sessionId] = { pending: false, status: 'error' }
          else delete nextUpd[sessionId]
          patchState({ sessionUpdateNotices: nextUpd })
          return true
        }
        try {
          const res = await writeRpc('updateSession', { sessionId, patch })
          if (disposed || (isMode && modeWriteSeq[sessionId] !== wSeq)) return null
          if (res?.ok === false && /^Forbidden:/.test(res.error)) {
            if (isMode) delete modeWriteInflight[sessionId]
            invalidateDetails(sessionId, 'forbidden')
            return null
          }
          if (isWriteStale()) {
            setOutcome('idle')
            return null
          }
          if (isSavedWithoutDetails(res)) {
            if (isMode) delete modeWriteInflight[sessionId]
            invalidateDetails(sessionId, 'saved_without_details')
            return res
          }
          const isValidRes = Boolean(
            res
            && typeof res === 'object'
            && res.ok === true
            && res.effective && typeof res.effective === 'object' && !Array.isArray(res.effective)
            && res.session && typeof res.session === 'object' && !Array.isArray(res.session)
            && res.session.sessionId === sessionId,
          )
          if (!isValidRes) {
            setOutcome('error')
            return null
          }
          if (isMode) delete modeWriteInflight[sessionId]
          const prevSnap = state.sessionSnapshots[sessionId]
          const nextCaps = hasOwnKey(res, 'hostCapabilities') && res.hostCapabilities && typeof res.hostCapabilities === 'object'
            ? res.hostCapabilities
            : (prevSnap && hasOwnKey(prevSnap, 'hostCapabilities') ? prevSnap.hostCapabilities : undefined)
          const nextSnaps = sessionMap(state.sessionSnapshots, {
            [sessionId]: {
              effective: res.effective,
              session: res.session,
              pairEconomics: res.pairEconomics !== undefined ? res.pairEconomics : (prevSnap?.pairEconomics || null),
              ...(nextCaps !== undefined ? { hostCapabilities: nextCaps } : {}),
            },
          })
          const autoMsg = res.preSwitchCompacted
            ? t('slim.preSwitchDone')
            : (res.preSwitchCompactQueued ? t('slim.preSwitchQueued') : flashMsg)
          const nextPatch = {
            global: res.global || state.global,
            sessions: Array.isArray(res.sessions) ? res.sessions : mergeSessionIntoList(state.sessions, sessionId, res),
            impact: res.impact || state.impact,
            sessionSnapshots: nextSnaps,
            ...(autoMsg ? { flash: { text: autoMsg, ts: Date.now() } } : {}),
          }
          if (isMode) {
            modeConfirmedThrough[sessionId] = sessionRefreshSeq[sessionId] || 0
            nextPatch.sessionModeStates = sessionMap(state.sessionModeStates, {
              [sessionId]: { pending: false, seq: wSeq, status: 'ok' },
            })
          } else {
            const nextUpd = sessionMap(state.sessionUpdateNotices)
            delete nextUpd[sessionId]
            nextPatch.sessionUpdateNotices = nextUpd
          }
          patchState(nextPatch)
          if (!isMode && wasBrandNewDisabled) {
            void refresh(sessionId, false, true)
          }
          return res
        } catch (err) {
          if (disposed || (isMode && modeWriteSeq[sessionId] !== wSeq)) return null
          if (err?.code === 'remote-access/denied') {
            if (isMode) delete modeWriteInflight[sessionId]
            invalidateDetails(sessionId, 'forbidden')
            return null
          }
          setOutcome(isWriteStale() ? 'idle' : 'error')
          return null
        }
      }

      const resetSession = async (sessionId) => {
        if (!isSessionKey(sessionId)) return null
        try {
          const res = await writeRpc('resetSession', { sessionId })
          if (sessionId && detailsUnavailable(sessionId, res)) return null
          if (res && res.ok === false) throw new Error(res.error || 'Failed to reset session')
          const nextSnaps = sessionMap(state.sessionSnapshots, {
            [sessionId]: {
              effective: res.effective,
              session: res.session,
              pairEconomics: res.pairEconomics !== undefined ? res.pairEconomics : null,
            },
          })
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
        if (!isSessionKey(sessionId)) return null
        try {
          const res = await writeRpc('forceHandback', { sessionId })
          if (sessionId && detailsUnavailable(sessionId, res)) return null
          if (res && res.ok === false) throw new Error(res.error || 'Handback failed')
          const nextSnaps = sessionMap(state.sessionSnapshots, {
            [sessionId]: {
              effective: res.effective,
              session: res.session,
              pairEconomics: res.pairEconomics !== undefined ? res.pairEconomics : (state.sessionSnapshots[sessionId]?.pairEconomics || null),
            },
          })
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
          const res = await writeRpc('updatePricingOverride', { modelKey, pricing })
          if (res?.ok !== true) throw new Error(res?.error || 'Failed to save pricing')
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
          globalWriteFailed(err)
          return null
        }
      }

      const stopWorker = async (sessionId, workerId) => {
        if (!isSessionKey(sessionId)) return null
        try {
          const res = await writeRpc('stopWorker', { sessionId, workerId })
          if (sessionId && detailsUnavailable(sessionId, res)) return null
          if (res && res.ok === false) throw new Error(res.error || 'Failed to stop worker')
          const nextSnaps = sessionMap(state.sessionSnapshots, {
            [sessionId]: {
              effective: res.effective,
              session: res.session,
              pairEconomics: res.pairEconomics !== undefined ? res.pairEconomics : (state.sessionSnapshots[sessionId]?.pairEconomics || null),
            },
          })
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
        if (!isSessionKey(sessionId)) return null
        try {
          const res = await writeRpc('compactSession', { sessionId })
          if (sessionId && detailsUnavailable(sessionId, res)) return null
          if (res && res.ok === false) throw new Error(res.error || 'Failed to slim session history')
          const nextSnaps = sessionMap(state.sessionSnapshots, {
            [sessionId]: {
              effective: res.effective,
              session: res.session,
              pairEconomics: res.pairEconomics !== undefined ? res.pairEconomics : (state.sessionSnapshots[sessionId]?.pairEconomics || null),
            },
          })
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
        if (!isSessionKey(sessionId)) return null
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
          clearQuotaOnDenial(err)
          patchState({ error: err instanceof Error ? err.message : String(err) })
          return null
        }
      }

      const exportReport = async (format = 'json', sessionId = '') => {
        if (sessionId != null && sessionId !== '' && !isSessionKey(sessionId)) return null
        try {
          const res = await callRpc(ctx, 'exportReport', { format, sessionId: sessionId || '' })
          if (sessionId && detailsUnavailable(sessionId, res)) return null
          if (!res || res.ok === false) throw new Error(res?.error || 'Failed to export report')
          downloadTextFile(res.filename || `dsh-orchestrator.${format}`, res.content || '', res.mimeType)
          patchState({
            error: null,
            flash: { text: t('impact.exported', { filename: res.filename || `report.${format}` }), ts: Date.now() },
          })
          return res
        } catch (err) {
          clearQuotaOnDenial(err)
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
        getSessionRefreshSeq: (sessionId) => (isSessionKey(sessionId) ? (sessionRefreshSeq[sessionId] || 0) : 0),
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
          clearHostQuota()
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
