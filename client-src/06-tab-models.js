    function ModelsTab({ store, snap, t }) {
      const [query, setQuery] = useState('')
      const [providerFilter, setProviderFilter] = useState('all')
      const [editingKey, setEditingKey] = useState(null)
      const [draft, setDraft] = useState({ input: '', cacheRead: '', cacheWrite: '', output: '' })
      const [saving, setSaving] = useState(false)
      const [rateError, setRateError] = useState('')

      const providers = snap.catalog?.providers || []
      const q = (query || '').trim().toLowerCase()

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
        const result = await store.updatePricingOverride(key, rates)
        setSaving(false)
        if (result?.ok === true) setEditingKey(null)
      }

      const resetEdit = async (key) => {
        setSaving(true)
        const result = await store.updatePricingOverride(key, null)
        setSaving(false)
        if (result?.ok === true) setEditingKey(null)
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
                          h('div', { className: 'dsho-row', style: { gap: 4, flexWrap: 'wrap' } },
                            h('span', { className: `dsho-badge${pr.isCustom ? ' plan' : ''}` }, pr.source || '—'),
                            h('span', { className: 'dsho-badge' }, pr.isFree ? 'Free' : (/token[-_]?plan|subscription/i.test(p.id || '') ? 'Token Plan' : 'API')),
                          )),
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
