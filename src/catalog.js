/** Format a RouteSelection cleanly for prompts, cards, and CLI output. */
export function formatRoute(route) {
  if (!route || !route.provider || !route.model) return '(unconfigured)'
  const base = `${route.provider}/${route.model}`
  return route.reasoningEffort ? `${base} (${route.reasoningEffort})` : base
}

/** Convert a RouteSelection into the exact ModelSelection shape expected by agent.model.select(). */
export function toModelSelection(route) {
  if (!route || !route.provider || !route.model) return undefined
  return route.reasoningEffort
    ? { provider: route.provider, model: route.model, reasoningEffort: route.reasoningEffort }
    : { provider: route.provider, model: route.model }
}

function normalizeModelEntry(raw) {
  if (!raw || typeof raw !== 'object') return null
  const id = typeof raw.id === 'string' ? raw.id : ''
  if (!id) return null
  const name = typeof raw.name === 'string' && raw.name.trim() ? raw.name : id
  const reasoning = raw.reasoning && typeof raw.reasoning === 'object' ? raw.reasoning : undefined
  const rawEfforts = Array.isArray(reasoning?.efforts)
    ? reasoning.efforts
    : (Array.isArray(reasoning?.supportedEfforts)
        ? reasoning.supportedEfforts
        : (Array.isArray(raw.reasoningEfforts)
            ? raw.reasoningEfforts
            : (raw.reasoningEfforts && typeof raw.reasoningEfforts === 'object'
                ? Object.keys(raw.reasoningEfforts).map((k) => ({ id: k, name: k }))
                : [])))
  const efforts = rawEfforts
    .filter((e) => e !== null && e !== undefined)
    .map((e) => (typeof e === 'string' ? { id: e, name: e } : { id: String(e.id ?? ''), name: String(e.name || e.id || '') }))
    .filter((e) => e.id)
  const contextWindow = typeof raw.context?.contextWindow === 'number'
    ? raw.context.contextWindow
    : (typeof raw.contextWindow === 'number' ? raw.contextWindow : undefined)
  const maxTokens = typeof raw.defaultMaxTokens === 'number'
    ? raw.defaultMaxTokens
    : (typeof raw.maxTokens === 'number' ? raw.maxTokens : undefined)
  const inputModalities = Array.isArray(raw.inputModalities)
    ? raw.inputModalities
    : (Array.isArray(raw.input) ? raw.input : undefined)
  return {
    id,
    name,
    ...(typeof raw.description === 'string' && raw.description ? { description: raw.description } : {}),
    ...(contextWindow !== undefined ? { contextWindow } : {}),
    ...(maxTokens !== undefined ? { maxTokens } : {}),
    ...(inputModalities ? { inputModalities } : {}),
    ...(raw.cost && typeof raw.cost === 'object' ? { cost: raw.cost } : {}),
    reasoningEfforts: efforts,
    ...(typeof reasoning?.defaultEffort === 'string' ? { defaultEffort: reasoning.defaultEffort } : {}),
  }
}

async function resolveModelInfoWithTimeout(llm, providerId, modelId, timeoutMs = 3000) {
  if (!llm || typeof llm.resolveModelInfo !== 'function') return null
  let timer = null
  try {
    const info = await Promise.race([
      llm.resolveModelInfo(providerId, modelId),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('resolveModelInfo timeout')), timeoutMs)
      }),
    ])
    return info && typeof info === 'object' ? info : null
  } catch {
    return null
  } finally {
    if (timer) clearTimeout(timer)
  }
}

/**
 * Discover all currently registered LLM providers and their models from DSH's LlmRuntime.
 * Enriches models via `llm.resolveModelInfo()` so reasoning efforts, context window, and
 * modalities populate accurately across providers. Provider errors are isolated in `failures`.
 */
export async function fetchModelCatalog(llm) {
  if (!llm || typeof llm.listProviders !== 'function') {
    return { providers: [], failures: [{ id: 'llm', name: 'LLM Runtime', message: 'LLM service unavailable' }] }
  }
  const rawProviders = llm.listProviders() || []
  const providers = []
  const failures = []
  await Promise.all(rawProviders.map(async (p) => {
    const pid = String(p.id)
    const pname = typeof p.name === 'string' && p.name.trim() ? p.name : pid
    try {
      const list = typeof llm.listModels === 'function' ? await llm.listModels(pid) : []
      const rawList = Array.isArray(list) ? list : []
      const enrichedList = typeof llm.resolveModelInfo === 'function'
        ? await Promise.all(rawList.map(async (m) => {
            if (!m || typeof m !== 'object' || !m.id) return m
            const info = await resolveModelInfoWithTimeout(llm, pid, m.id, 3000)
            if (!info) return m
            return {
              ...m,
              ...info,
              reasoning: info.reasoning ?? m.reasoning,
              context: info.context ?? m.context,
              inputModalities: info.inputModalities ?? m.inputModalities,
              defaultMaxTokens: info.defaultMaxTokens ?? m.defaultMaxTokens,
            }
          }))
        : rawList
      const models = enrichedList.map(normalizeModelEntry).filter(Boolean)
      providers.push({ id: pid, name: pname, models })
    } catch (err) {
      // Keep a placeholder so classification can distinguish "listing failed"
      // (unverified) from "provider does not exist" (invalid).
      providers.push({ id: pid, name: pname, models: [], listingFailed: true })
      failures.push({
        id: pid,
        name: pname,
        message: err instanceof Error ? err.message : String(err),
      })
    }
  }))
  providers.sort((a, b) => a.id.localeCompare(b.id))
  return { providers, failures }
}

/**
 * Parse a user-supplied model string (`provider/model` or bare `model`) plus optional effort.
 * Returns `{ ok: true, route }` or `{ ok: false, error }`.
 */
export function parseRouteInput(rawInput, catalog, optionalEffort, options = {}) {
  const trimmed = String(rawInput || '').trim()
  if (!trimmed) {
    return { ok: false, error: 'Model specification cannot be empty. Use <provider>/<model> or <model>.' }
  }

  let provider = ''
  let model = ''
  let effort = typeof optionalEffort === 'string' && optionalEffort.trim() ? optionalEffort.trim() : undefined

  // Allow optional "@effort" suffix when suffix is a known/intended effort,
  // preserving versioned model IDs like Vertex AI "claude-3-7-sonnet@20250219".
  const STANDARD_EFFORTS = new Set(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'auto'])
  let mainPart = trimmed
  const atIdx = trimmed.lastIndexOf('@')
  if (atIdx > 0 && !effort) {
    const candidateBase = trimmed.slice(0, atIdx).trim()
    const candidateSuffix = trimmed.slice(atIdx + 1).trim()
    const ciBase = candidateBase.toLowerCase()
    const providersList = catalog?.providers || []
    const exactFullMatch = providersList.some((p) => (p.models || []).some((m) => m.id.toLowerCase() === trimmed.toLowerCase() || `${p.id}/${m.id}`.toLowerCase() === trimmed.toLowerCase()))
    if (!exactFullMatch) {
      let matchedModel = null
      const slashInBase = candidateBase.indexOf('/')
      if (slashInBase > 0) {
        const pId = candidateBase.slice(0, slashInBase).trim()
        const mId = candidateBase.slice(slashInBase + 1).trim().toLowerCase()
        matchedModel = providersList.find((p) => p.id === pId)?.models?.find((m) => m.id.toLowerCase() === mId) || null
      } else {
        for (const p of providersList) {
          const hit = (p.models || []).find((m) => m.id.toLowerCase() === ciBase)
          if (hit) { matchedModel = hit; break }
        }
      }
      const supportedByModel = Boolean(matchedModel?.reasoningEfforts?.some((e) => e.id === candidateSuffix))
      const looksLikeVersion = /^(?:\d{4,8}|v\d[\w.-]*|latest|preview)$/i.test(candidateSuffix)
      if (supportedByModel || STANDARD_EFFORTS.has(candidateSuffix.toLowerCase()) || (matchedModel && !looksLikeVersion)) {
        mainPart = candidateBase
        effort = candidateSuffix || undefined
      }
    }
  }

  const slashIdx = mainPart.indexOf('/')
  const providers = catalog?.providers || []

  if (slashIdx > 0) {
    provider = mainPart.slice(0, slashIdx).trim()
    model = mainPart.slice(slashIdx + 1).trim()
    if (!provider || !model) {
      return { ok: false, error: `Invalid model route "${trimmed}". Expected <provider>/<model>.` }
    }
    if (providers.length > 0) {
      const pEntry = providers.find((p) => p.id === provider)
      if (!pEntry) {
        if (options.allowLiveProvider === true) {
          // Let classifyRoute() consult the live runtime instead of the catalog.
          return { ok: true, route: effort ? { provider, model, reasoningEffort: effort } : { provider, model } }
        }
        const available = providers.map((p) => p.id).join(', ') || '(none)'
        return { ok: false, error: `Provider "${provider}" is not registered. Available providers: ${available}` }
      }
      if (pEntry.models.length === 0) {
        // Registered provider whose model listing failed: cannot verify, but
        // that is not evidence the model is wrong. Gated later as 'unverified'.
        return { ok: true, route: effort ? { provider, model, reasoningEffort: effort } : { provider, model }, unverified: true }
      }
      if (pEntry.models.length > 0) {
        const mEntry = pEntry.models.find((m) => m.id === model)
        if (!mEntry) {
          // Allow custom model IDs if provider advertises dynamic models, unless exact catalog check is desired.
          // Check case-insensitive hint if close match exists.
          const ci = pEntry.models.find((m) => m.id.toLowerCase() === model.toLowerCase())
          if (ci) model = ci.id
        } else if (effort && mEntry.reasoningEfforts.length > 0 && !mEntry.reasoningEfforts.some((e) => e.id === effort)) {
          const valid = mEntry.reasoningEfforts.map((e) => e.id).join(', ')
          return { ok: false, error: `Reasoning effort "${effort}" is not supported by ${provider}/${model}. Supported: ${valid}` }
        }
      }
    }
  } else {
    model = mainPart
    const matches = []
    for (const p of providers) {
      for (const m of p.models) {
        if (m.id === model || m.id.toLowerCase() === model.toLowerCase()) {
          matches.push({ provider: p.id, model: m.id, entry: m })
        }
      }
    }
    if (matches.length === 0) {
      return {
        ok: false,
        error: `Model "${model}" was not found in any registered provider. Specify <provider>/<model> explicitly or run /orchestrator models.`,
      }
    }
    if (matches.length > 1) {
      const choices = matches.map((m) => `${m.provider}/${m.model}`).join(', ')
      return { ok: false, error: `Model "${model}" exists in multiple providers (${choices}). Specify <provider>/<model>.` }
    }
    provider = matches[0].provider
    model = matches[0].model
    if (effort && matches[0].entry.reasoningEfforts.length > 0 && !matches[0].entry.reasoningEfforts.some((e) => e.id === effort)) {
      const valid = matches[0].entry.reasoningEfforts.map((e) => e.id).join(', ')
      return { ok: false, error: `Reasoning effort "${effort}" is not supported by ${provider}/${model}. Supported: ${valid}` }
    }
  }

  const route = effort ? { provider, model, reasoningEffort: effort } : { provider, model }
  if (options.requireCustom !== true) return { ok: true, route }

  const catalogProvider = providers.find((p) => p.id === provider)
  if (catalogProvider && (catalogProvider.listingFailed || catalogProvider.models.length === 0)) {
    return { ok: true, route, unverified: true }
  }
  const modelEntry = catalogProvider?.models?.find((m) => m.id === model
    || m.id.toLowerCase() === String(model).toLowerCase())
  if (!modelEntry) {
    return {
      ok: false,
      status: 'custom-requires-confirmation',
      route,
      error: `${provider}/${model} is not in the current model catalog. Re-run with --custom to use it explicitly.`,
    }
  }
  return { ok: true, route }
}

/**
 * Validate a route against the live LLM runtime and, when provided, the discovered
 * model catalog. Provider registration is always checked; model and reasoning
 * effort are checked when a matching catalog entry exists. Custom model IDs that
 * are not in the catalog are accepted (vendors can advertise dynamic models),
 * but a known model's unsupported effort is rejected so the UI and CLI apply the
 * same rule.
 */
export function validateRouteAvailable(llm, route, catalog = null) {
  const classified = classifyRoute(llm, route, catalog)
  if (!classified.ok) return { ok: false, error: classified.error, status: classified.status }
  return { ok: true, status: classified.status, modelEntry: classified.modelEntry, catalogAvailable: classified.catalogAvailable }
}

/**
 * Classify a route without rejecting unverified custom models.
 *
 * - `known`: provider and model are in the catalog; effort is checked.
 * - `custom`: provider registered but model absent; caller must confirm custom use.
 * - `unverified`: runtime cannot safely enumerate models; caller must confirm.
 * - `invalid` / `unavailable`: hard failures.
 */
export function classifyRoute(llm, route, catalog = null) {
  if (!route || !route.provider || !route.model) {
    return { ok: false, status: 'invalid', error: 'Route is incomplete (provider and model are required).' }
  }
  if (!llm || typeof llm.listProviders !== 'function') {
    return { ok: false, status: 'unavailable', error: 'LLM runtime is unavailable.' }
  }
  const providers = llm.listProviders() || []
  const providerEntry = providers.find((p) => p.id === route.provider)
  if (!providerEntry) {
    const names = providers.map((p) => p.id).join(', ') || '(none)'
    return {
      ok: false,
      status: 'invalid',
      error: `Provider "${route.provider}" for route "${route.provider}/${route.model}" is not currently registered (available: ${names}).`,
    }
  }
  const providersFromCatalog = catalog?.providers || []
  const catalogProvider = providersFromCatalog.find((p) => p.id === route.provider)
  if (!catalogProvider) {
    return { ok: true, status: 'unverified', catalogAvailable: false, modelEntry: null }
  }
  const models = catalogProvider.models || []
  if (models.length === 0) {
    return { ok: true, status: 'unverified', catalogAvailable: false, modelEntry: null }
  }
  const modelEntry = models.find((m) => m.id === route.model
    || m.id.toLowerCase() === String(route.model).toLowerCase())
  if (!modelEntry) {
    return { ok: true, status: 'custom', catalogAvailable: true, modelEntry: null }
  }
  if (route.reasoningEffort && Array.isArray(modelEntry.reasoningEfforts)
      && modelEntry.reasoningEfforts.length > 0
      && !modelEntry.reasoningEfforts.some((e) => e.id === route.reasoningEffort)) {
    const valid = modelEntry.reasoningEfforts.map((e) => e.id).join(', ')
    return {
      ok: false,
      status: 'invalid',
      error: `Reasoning effort "${route.reasoningEffort}" is not supported by ${route.provider}/${route.model}. Supported: ${valid}`,
    }
  }
  return { ok: true, status: 'known', catalogAvailable: true, modelEntry }
}

/** Suggest a sensible initial Planner + Executor pair from the discovered catalog (for UI quick-fill). */
export function suggestDefaultPair(catalog) {
  const all = []
  for (const p of catalog?.providers || []) {
    for (const m of p.models || []) {
      const pr = m.pricing || null
      const blended = pr?.matched
        ? (pr.isFree ? 0 : (0.6 * (pr.output || 0) + 0.4 * (pr.input || 0)))
        : null
      all.push({ provider: p.id, model: m.id, name: m.name, blended })
    }
  }
  if (all.length === 0) return { planner: null, executor: null }

  const priced = all.filter((x) => typeof x.blended === 'number')
  let planner = null
  let executor = null
  if (priced.length >= 2) {
    const sorted = [...priced].sort((a, b) => b.blended - a.blended)
    if (sorted[0].blended > sorted[sorted.length - 1].blended) {
      planner = { provider: sorted[0].provider, model: sorted[0].model }
      executor = { provider: sorted[sorted.length - 1].provider, model: sorted[sorted.length - 1].model }
    }
  }

  const findPreferred = (patterns) => {
    for (const pat of patterns) {
      const hit = all.find((x) => pat.test(`${x.provider}/${x.model}`))
      if (hit) return { provider: hit.provider, model: hit.model }
    }
    return null
  }

  if (!planner) {
    planner = findPreferred([
      /\b(?:opus|pro|max|sol|neon|reasoner|r1)\b/i,
    ]) || { provider: all[0].provider, model: all[0].model }
  }

  if (!executor) {
    executor = findPreferred([
      /deepseek.*flash/i,
      /\b(?:flash|mini|lite|fast|haiku|luna|nano)\b/i,
    ]) || { provider: all[all.length - 1].provider, model: all[all.length - 1].model }
  }

  const plannerKey = `${planner.provider}/${planner.model}`
  const executorKey = `${executor.provider}/${executor.model}`
  if (plannerKey === executorKey) return { planner: null, executor: null }

  return { planner, executor }
}
