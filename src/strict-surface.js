import { isDeepStrictEqual as equal } from 'node:util'
import { CONTRACT_TOOL } from './contract.js'
import { CREATE_ONLY_TOOLS, NATIVE_FILE_TOOLS } from './create-only.js'
import { HANDBACK_TOOL, HANDOFF_TOOL } from './protocol.js'

const instructions = '## Create-only task\nUse read, glob and grep for local inspection. Only during assigned execution may you use write to create the requested new file at the configured target. Never replace an existing file.'
const contractInstructions = [
  `Use ${CONTRACT_TOOL} only when offered and only for the current role's declared actions.`,
  'Planner: stay read-only. Submit a concise plan with writeTargets, grounded items (id, quote, expect, verifyBy: "reviewer", deliverAt) and review: "required".',
  'Executor: read back the result and stop. Escalate a blocker or scope change; do not approve your own work.',
  'Review only when assigned, read-only. Check the actual result against the request before recording a verdict.',
].join('\n')

// Inspect rendered host instructions, not arbitrary occurrences in user data.
// rc.4 performs one substitution pass, and literal contributions opt out.
const exposure = /(?:^|[^a-z0-9])(?:computer[\s_-]*use|cua(?:runcode)?|orchestrator_handoff_to_executor|orchestrator_handback_to_planner)(?![a-z0-9])/i
function clean(text) {
  return typeof text === 'string' && !exposure.test(text)
}

function cleanAssembly({ sections, contexts, variables, tools }, schemas) {
  if (!Array.isArray(sections) || !Array.isArray(contexts) || !variables || typeof variables !== 'object') return false
  if (tools !== undefined && !matches(tools, schemas, equal)) return false
  return [...sections, ...contexts].every(({ name, text, interpolate, replacement }) => {
    if (!clean(name) || !clean(text) || (replacement !== undefined && !clean(replacement))) return false
    return interpolate === false || clean(text.replace(/{{([a-z][a-z0-9_]*)}}/g, (_, key) => {
      if (!Object.hasOwn(variables, key) || typeof variables[key] !== 'string') throw new Error('Unresolved prompt variable')
      return variables[key]
    }))
  })
}

function cleanMessages(messages) {
  return Array.isArray(messages) && messages.every(({ role, source, content }) => {
    if (role === 'user' && source?.kind === 'user') return true
    if (role === 'assistant' || role === 'tool') return source?.kind !== 'runtime-context'
    if (role !== 'system' && role !== 'developer' && !(role === 'user' && source?.kind)) return false
    if (source?.sections?.some(section => !clean(section.name ?? section))) return false
    if (typeof content === 'string') return clean(content)
    if (!Array.isArray(content)) return false
    let text = ''
    for (const block of content) {
      if (block.type === 'text' && clean(block.text)) text += block.text
      else if (role !== 'developer' || !['tool-addition', 'tool-removal'].includes(block.type)
          || !CREATE_ONLY_TOOLS.includes(block.toolName)) return false
    }
    return clean(text) && !(source?.kind === 'dsh-orchestrator' && /\b(?:apply_patch|run_code|bash|edit\/write|read\/edit|chain(?:ed)? shell)\b/i.test(text))
  })
}

function route({ provider, model, reasoningEffort }) {
  if (![provider, model].every(s => typeof s === 'string' && s.trim())) throw new Error('Missing route')
  return { provider, model, reasoningEffort }
}

// The prompt provider clones this projection *before* the assembly waterfall.
// Keep independent values; comparing two references to a mutated schema is not a check.
function schema({ name, description, parameters, deferLoading }) {
  if (typeof description !== 'string' || !description.trim() || parameters?.type !== 'object'
      || (deferLoading !== undefined && typeof deferLoading !== 'boolean')) throw new Error('Invalid tool schema')
  return { name, description, parameters: structuredClone(parameters), ...(deferLoading ? { deferLoading } : {}) }
}

function matches(list, expected, project) {
  if (!Array.isArray(list) || list.length !== expected.size) return false
  const unseen = new Set(expected.keys())
  for (const item of list) if (!unseen.delete(item.name) || !project(item, expected.get(item.name))) return false
  return true
}

function declared({ agent, toolStep, definitions }) {
  return toolStep.agent === agent && matches(toolStep.declarations, definitions,
    (def, original) => def === original && toolStep.declares(def) === true)
}

function nativeTool(def, name) {
  if (def?.name !== name || def.origin !== undefined || def.resolveHost !== undefined) return false
  const fields = def.parameters?.properties
  if (name === 'write') return def.host === 'bound' && def.guidance?.order === 'TOOL_WRITE'
    && fields?.file_path?.type === 'string' && fields?.content?.type === 'string'
  return fields?.[name === 'read' ? 'file_path' : 'pattern']?.type === 'string'
}

// rc.4 may build provider declarations from the historical baseline plus
// additions even when options.tools itself is clean. Reject stale schemas and
// removals that could leave a different tool set on another update mode.
function cleanHistory({ messages, toolHistory }, schemas) {
  if (toolHistory === undefined) return true
  const { tools, updates } = toolHistory
  if (!Array.isArray(tools) || !Array.isArray(updates)) return false
  const definitions = list => {
    const result = new Set()
    for (const tool of list) {
      if (result.has(tool.name) || !equal(tool, schemas.get(tool.name))) throw new Error('Unexpected tool history')
      result.add(tool.name)
    }
    return result
  }
  const offered = definitions(tools)
  const changes = new Map()
  for (const message of messages) {
    if (message.role !== 'developer') continue
    if (changes.has(message.id)) return false
    changes.set(message.id, message.content)
  }
  for (const { messageId, additions } of updates) {
    if (!messageId || !changes.has(messageId) || !Array.isArray(additions)) return false
    const added = definitions(additions)
    for (const { type, toolName } of changes.get(messageId)) {
      if (type === 'tool-addition') {
        if (!added.delete(toolName)) return false
        offered.add(toolName)
      } else if (type === 'tool-removal') offered.delete(toolName)
    }
    if (added.size) return false
    changes.delete(messageId)
  }
  return offered.size === schemas.size
}

function approvedConfig(options, proposed, session) {
  const actual = Object.fromEntries(Object.entries(options).filter(([k]) => !['tools', 'toolHistory', 'messages', 'signal', 'sessionId'].includes(k)))
  if (equal(actual, proposed)) return true
  // prepareCall can supply these two adapter defaults after agent/request.
  // Require proof from the committed header, never accept arbitrary drift.
  const header = session.requestHeader()
  if (!equal(header?.config, actual)) return false
  for (const key of ['maxTokens', 'reasoningEffort']) {
    if (proposed[key] === undefined && header.adapterDefaults?.[key] === true) delete actual[key]
  }
  return equal(actual, proposed)
}

export function createStrictSurface(ctx, controller, resolveContractTool, variants) {
  const agents = new WeakMap()
  const trusted = new Map(variants.map(def => [def, schema(def)]))
  const native = new Map()

  function registered(agent) {
    const identity = agents.get(agent)
    return identity && typeof agent.id === 'string' && agent.id.trim() && identity.id === agent.id
      && identity.context === agent.ctx && identity.session === agent.session && agent.session.id === agent.id
      && agent.session.header?.origin !== 'subagent' && ctx.agents.get(agent.id) === agent
      && controller.isSubagentSession(agent) === false && !controller.resolveParentSessionId(agent.session)
  }

  function contract(agent) {
    const admitted = controller.isToolAdmitted(CONTRACT_TOOL, agent)
    if (typeof admitted !== 'boolean') throw new Error('Unknown contract admission')
    return admitted ? resolveContractTool(agent) : undefined
  }

  function attach(agent) {
    const disposers = []
    const dispose = () => {
      agents.delete(agent)
      for (const off of disposers.reverse()) { try { off() } catch { /* release the remaining effects */ } }
    }
    try {
      const tools = agent.ctx.tools
      const restrict = tools.restrict({ allow: NATIVE_FILE_TOOLS })
      if (typeof restrict !== 'function') throw new Error('Missing restriction disposer')
      disposers.push(restrict)
      for (const name of NATIVE_FILE_TOOLS) {
        const def = ctx.tools.get(name)
        if (!nativeTool(def, name) || (native.has(name) && native.get(name) !== def)) throw new Error('Unknown native tool')
        if (!native.has(name)) {
          trusted.set(def, schema(def))
          native.set(name, def)
        }
      }
      // No registry lookups from this inclusion: those would re-enter ToolsService.
      const resolve = scope => {
        if (scope !== agent) return undefined
        try { return registered(agent) ? contract(agent) : undefined } catch { return undefined }
      }
      const include = tools.include({
        get: (name, scope) => name === CONTRACT_TOOL ? resolve(scope) : undefined,
        getAll(scope) { const def = resolve(scope); return def ? [def] : [] },
      })
      if (typeof include !== 'function') throw new Error('Missing inclusion disposer')
      disposers.push(include)
      if (typeof ctx.agents.list === 'function' && typeof agent.cancel === 'function') {
        agents.set(agent, { id: agent.id, context: agent.ctx, session: agent.session })
      }
    } catch { /* leave unregistered: global pre-step and dispatch gates still deny */ }
    return dispose
  }

  function visible(agent) {
    if (!registered(agent) || typeof agent.cancel !== 'function' || typeof agent.ctx.tools.restrict !== 'function'
        || typeof agent.ctx.tools.include !== 'function') throw new Error('Inactive Agent')
    const expected = new Map(native)
    const role = contract(agent)
    if (role) expected.set(CONTRACT_TOOL, role)
    for (const [name, def] of expected) {
      if (def.name !== name || !equal(schema(def), trusted.get(def))
          || (name !== CONTRACT_TOOL && (ctx.tools.get(name) !== def || !nativeTool(def, name)))) throw new Error('Changed declaration')
    }
    const lookups = new Set([...CREATE_ONLY_TOOLS, 'cua_run_code', 'run_code', HANDOFF_TOOL, HANDBACK_TOOL])
    for (const def of ctx.tools.getAll()) {
      if (def.name === CONTRACT_TOOL) throw new Error('Unscoped contract')
      lookups.add(def.name)
    }
    for (const tools of [agent.ctx.tools, ctx.tools]) {
      if (tools.get(CONTRACT_TOOL) !== undefined || !matches(tools.getAll(agent), expected, Object.is)) throw new Error('Unexpected scope')
      for (const name of lookups) {
        if (tools.get(name, agent) !== expected.get(name)) throw new Error('Unexpected lookup')
      }
    }
    return expected
  }

  function intact(candidate) {
    return declared(candidate) && matches([...visible(candidate.agent).values()], candidate.definitions, Object.is)
      && cleanAssembly(candidate.assembly, candidate.schemas)
  }

  return {
    attach,
    prompt({ agent }) {
      try {
        if (!registered(agent)) return ''
        return contract(agent) ? `${instructions}\n${contractInstructions}` : instructions
      } catch { return '' }
    },
    capture(candidate, context, raw) {
      const definitions = visible(candidate.agent)
      Object.assign(candidate, { definitions, route: route(context.modelSelection), assembly: raw,
        schemas: new Map([...definitions].map(([name, def]) => [name, trusted.get(def)])) })
      return intact(candidate) && equal(route(candidate.agent.model.current()), candidate.route)
    },
    assembled(candidate, context, result, assembly) {
      if (!intact(candidate) || !equal(route(context.modelSelection), candidate.route) || !cleanAssembly(result, candidate.schemas)) return false
      candidate.assembly = assembly
      return cleanAssembly(assembly, candidate.schemas)
    },
    preStep(candidate, payload, decision) {
      // onPreStep may select the *next* step's model for a scheduled review.
      return intact(candidate) && equal(route(payload.modelSelection), candidate.route) && cleanMessages(payload.messages)
        && (decision?.kind !== 'enter' || cleanMessages(decision.messages))
    },
    request(candidate, config) {
      return intact(candidate) && equal(route(config), candidate.route)
    },
    stream(candidate, config, options) {
      return Object.isFrozen(options) && options.sessionId === candidate.agent.id && options.signal === candidate.signal
        && approvedConfig(options, config, candidate.agent.session) && intact(candidate)
        && matches(options.tools, candidate.schemas, equal) && cleanMessages(options.messages) && options.messages.length > 0
        && cleanHistory(options, candidate.schemas)
    },
    dispatch(candidate, exec) {
      const def = candidate.definitions.get(exec.name)
      if (!def || def !== exec.definition || candidate.agent !== exec.agent) return false
      // Inline submit can change the contract role without changing native
      // write. Only a fresh step may use that authority; reads can finish.
      if (exec.name === 'write') return intact(candidate)
      return declared(candidate) && visible(exec.agent).get(exec.name) === def
    },
  }
}
