    const verificationStatuses = new Set(['not-requested', 'criteria-only', 'not-observed', 'observed-pending', 'failed', 'passed', 'unconfirmed'])
    function verificationLabel(t, status) {
      return t(`task.verification.${verificationStatuses.has(status) ? status : 'unconfirmed'}`)
    }

    function routeKey(route) {
      if (!route || !route.provider || !route.model) return ''
      return `${route.provider}/${route.model}`
    }

    function shortModelName(route) {
      if (!route || !route.model) return ''
      return route.model
    }

    function PairEconomicsBadge({ economics, planner, executor, catalog, allowCatalogFallback = true, t }) {
      const eco = economics !== undefined ? economics : (allowCatalogFallback ? (catalog?.pairEconomics || null) : null)
      if (!eco || !planner?.model || !executor?.model) return null
      if (!eco.matched) {
        if (Array.isArray(eco.unpricedModels) && eco.unpricedModels.length > 0) {
          return h('div', { style: { marginTop: 6 } },
            h('span', { className: 'dsho-badge', style: { fontSize: 11 } }, t('pair.unpriced', { models: eco.unpricedModels.join(', ') })),
          )
        }
        return null
      }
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
        const reworkAdj = eco.reworkAdjustedBreakEvenSteps != null && eco.breakEvenSteps != null && eco.reworkAdjustedBreakEvenSteps > eco.breakEvenSteps
          ? t('pair.reworkBreakEven', { steps: eco.reworkAdjustedBreakEvenSteps })
          : ''
        if (eco.tier === 'optimal') {
          text = t('pair.optimal', { ratio: r, steps: `${s}${coldS}` }) + reworkAdj
        } else if (eco.tier === 'moderate') {
          text = t('pair.moderate', { ratio: r, steps: `${s}${coldS}` }) + reworkAdj
          cls = 'plan'
        } else {
          text = t('pair.weak', { ratio: r })
          cls = 'warn'
        }
      }
      const modeTag = eco.empirical ? t('pair.measuredTag') : t('pair.defaultTag')
      return h('div', { style: { marginTop: 6 } },
        h('span', { className: `dsho-badge ${cls}`, style: { fontSize: 11 } }, `${text} (${modeTag})`),
      )
    }

    function BudgetStatusBadge({ budgetStatus, t }) {
      if (!budgetStatus || (!budgetStatus.warning && !budgetStatus.exceeded && !budgetStatus.incomplete)) return null
      const maxPct = Math.max(budgetStatus.usdPct || 0, budgetStatus.stepsPct || 0)
      const pct = Math.round(maxPct * 100)
      const text = budgetStatus.incomplete
        ? t('budget.incomplete')
        : (budgetStatus.exceeded
          ? t('budget.exceeded', { reason: budgetStatus.reason || '' })
          : t('budget.warn', { pct, reason: budgetStatus.reason || '' }))
      return h('div', {
        className: (budgetStatus.exceeded || budgetStatus.incomplete) ? 'dsho-err' : 'dsho-warn-banner',
        style: { marginBottom: 6, fontSize: 11 },
      }, text)
    }

    function downloadTextFile(filename, content, mimeType = 'text/plain;charset=utf-8') {
      if (typeof document === 'undefined' || typeof Blob === 'undefined' || typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') {
        return false
      }
      try {
        const blob = new Blob([content], { type: mimeType })
        const url = URL.createObjectURL(blob)
        const a = document.createElement('a')
        a.href = url
        a.download = filename
        a.style && (a.style.display = 'none')
        document.body?.appendChild?.(a)
        a.click?.()
        a.remove?.()
        setTimeout(() => URL.revokeObjectURL(url), 1000)
        return true
      } catch {
        return false
      }
    }

    async function copyToClipboard(text) {
      try {
        if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
          await navigator.clipboard.writeText(text)
          return true
        }
      } catch { /* ignore */ }
      return false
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
        if (err?.code === 'remote-access/denied') {
          throw Object.assign(new Error('Forbidden: access denied.'), { code: err.code })
        }
        throw new Error((err && (err.message || err.code)) || 'RPC call failed')
      } finally {
        if (timeoutId) clearTimeout(timeoutId)
      }
    }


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
