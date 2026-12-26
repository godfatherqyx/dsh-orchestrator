/**
 * Official per-model API pricing table (USD per 1M tokens) + resolver.
 *
 * Covers OpenAI, Google Gemini, Anthropic Claude, DeepSeek, Alibaba Qwen
 * (DashScope/Bailian), Tencent Hunyuan (TokenHub), Workbuddy promos, Zhipu GLM,
 * Moonshot Kimi, MiniMax, and Xiaomi MiMo models.
 *
 * Zero external dependencies so unit tests and client mirrors stay lightweight.
 */

function numOr(v, fallback = 0) {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : fallback
}

export const PRICE_TABLE_VERIFIED_AT = '2026-12-07'
export const PRICING_RATE_MAX_DECIMALS = 6
export const USD_BUDGET_MAX_DECIMALS = 12
const USD_PICO_SCALE = 1_000_000_000_000n

/**
 * Parse a non-negative finite decimal number/string into a BigInt scaled by `10^maxDecimals`.
 * Rejects NaN, Infinity, negative numbers, non-decimal strings, and > `maxDecimals` fractional digits.
 */
export function parseNonNegativeDecimalToScaledBigInt(value, maxDecimals = USD_BUDGET_MAX_DECIMALS) {
  let raw
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value < 0) return null
    raw = Object.is(value, -0) ? '0' : String(value)
  } else if (typeof value === 'string') {
    raw = value.trim()
    if (!raw || raw.startsWith('-') || raw.startsWith('+')) return null
  } else {
    return null
  }
  if (raw.length > 64) return null
  const m = raw.match(/^(?:(\d+)(?:\.(\d*))?|\.(\d+))(?:[eE]([+-]?\d+))?$/)
  if (!m) return null
  const intDigits = m[1] || '0'
  const fracDigits = m[2] ?? m[3] ?? ''
  const exp = m[4] ? Number.parseInt(m[4], 10) : 0
  if (!Number.isSafeInteger(exp) || exp < -32 || exp > 32) return null

  const combined = intDigits + fracDigits
  const decIndex = intDigits.length + exp
  let normInt
  let normFrac
  if (decIndex <= 0) {
    normInt = '0'
    normFrac = '0'.repeat(-decIndex) + combined
  } else if (decIndex >= combined.length) {
    normInt = combined + '0'.repeat(decIndex - combined.length)
    normFrac = ''
  } else {
    normInt = combined.slice(0, decIndex)
    normFrac = combined.slice(decIndex)
  }

  normFrac = normFrac.replace(/0+$/, '')
  if (normFrac.length > maxDecimals) return null
  normInt = normInt.replace(/^0+(?=\d)/, '') || '0'
  if (normInt.length > 24) return null
  return BigInt(normInt + normFrac.padEnd(maxDecimals, '0'))
}

/** Parse a non-negative USD value into exact picodollars (`10^-12 USD`), or null if invalid/over-precision. */
export function parseUsdToPico(value) {
  return parseNonNegativeDecimalToScaledBigInt(value, USD_BUDGET_MAX_DECIMALS)
}

/** Format a non-negative picodollar BigInt as an exact decimal USD string without trailing zeros. */
export function formatScaledUsd(pico) {
  if (typeof pico !== 'bigint' || pico < 0n) return null
  const intPart = pico / USD_PICO_SCALE
  const fracPart = pico % USD_PICO_SCALE
  if (fracPart === 0n) return intPart.toString()
  const fracStr = fracPart.toString().padStart(USD_BUDGET_MAX_DECIMALS, '0').replace(/0+$/, '')
  return `${intPart.toString()}.${fracStr}`
}

/** Convert a non-negative picodollar BigInt to a JS Number via shortest decimal string. */
export function scaledPicoToNumber(pico) {
  const s = formatScaledUsd(pico)
  return s === null ? 0 : Number(s)
}

function freezeRate(entry) {
  const rate = {
    input: numOr(entry.input, 0),
    cacheRead: numOr(entry.cacheRead, 0),
    cacheWrite: entry.cacheWrite !== undefined ? numOr(entry.cacheWrite, 0) : numOr(entry.input, 0),
    output: numOr(entry.output, 0),
    source: entry.source || 'Official API',
    verifiedAt: entry.verifiedAt || PRICE_TABLE_VERIFIED_AT,
    ...(entry.isFree ? { isFree: true } : {}),
    ...(entry.note ? { note: entry.note } : {}),
    ...(Array.isArray(entry.tiers) && entry.tiers.length > 0
      ? {
          tiers: entry.tiers.map((t) => Object.freeze({
            inputTokensAbove: numOr(t.inputTokensAbove, 0),
            input: numOr(t.input, entry.input),
            cacheRead: numOr(t.cacheRead, entry.cacheRead),
            cacheWrite: t.cacheWrite !== undefined ? numOr(t.cacheWrite, 0) : numOr(t.input, entry.input),
            output: numOr(t.output, entry.output),
          })),
        }
      : {}),
  }
  return Object.freeze(rate)
}

export const PROVIDER_MODEL_PRICING = Object.freeze({
  'workbuddy/hy4flash-free': freezeRate({
    input: 0,
    cacheRead: 0,
    cacheWrite: 0,
    output: 0,
    isFree: true,
    source: 'Workbuddy Promo (Free)',
    note: 'Limited-time 0-credit promo',
  }),
})

export const OFFICIAL_MODEL_PRICING = Object.freeze({
  // ---- OpenAI ----
  'gpt-6.3-astra': freezeRate({
    input: 8.0,
    cacheRead: 0.4,
    cacheWrite: 10.0,
    output: 40.0,
    tiers: [{ inputTokensAbove: 272000, input: 16.0, cacheRead: 0.8, cacheWrite: 20.0, output: 60.0 }],
    source: 'OpenAI Official',
    verifiedAt: '2026-12-13',
    note: 'Standard, 30m cache writes; 12h writes cost $20/M (short) or $40/M (long).',
  }),
  'gpt-6.2-sol': freezeRate({
    input: 2.0,
    cacheRead: 0.1,
    cacheWrite: 2.5,
    output: 10.0,
    tiers: [{ inputTokensAbove: 272000, input: 4.0, cacheRead: 0.2, cacheWrite: 5.0, output: 15.0 }],
    source: 'OpenAI Official',
  }),
  'gpt-6.2-astra': freezeRate({
    input: 8.0,
    cacheRead: 0.4,
    cacheWrite: 10.0,
    output: 40.0,
    tiers: [{ inputTokensAbove: 272000, input: 16.0, cacheRead: 0.8, cacheWrite: 20.0, output: 60.0 }],
    source: 'OpenAI Official',
  }),
  'gpt-6.1-sol': freezeRate({
    input: 2.0,
    cacheRead: 0.1,
    cacheWrite: 2.5,
    output: 10.0,
    tiers: [{ inputTokensAbove: 272000, input: 4.0, cacheRead: 0.2, cacheWrite: 5.0, output: 15.0 }],
    source: 'OpenAI Official',
  }),
  'gpt-6-sol': freezeRate({
    input: 2.0,
    cacheRead: 0.2,
    cacheWrite: 2.5,
    output: 10.0,
    tiers: [{ inputTokensAbove: 272000, input: 4.0, cacheRead: 0.4, cacheWrite: 5.0, output: 15.0 }],
    source: 'OpenAI Official',
  }),
  'gpt-6-astra': freezeRate({
    input: 10.0,
    cacheRead: 1.0,
    cacheWrite: 12.5,
    output: 50.0,
    tiers: [{ inputTokensAbove: 272000, input: 20.0, cacheRead: 2.0, cacheWrite: 25.0, output: 75.0 }],
    source: 'OpenAI Official',
  }),
  'gpt-6-luna': freezeRate({
    input: 0.1,
    cacheRead: 0.01,
    cacheWrite: 0.125,
    output: 0.5,
    tiers: [{ inputTokensAbove: 272000, input: 0.2, cacheRead: 0.02, cacheWrite: 0.25, output: 0.75 }],
    source: 'OpenAI Official',
  }),
  'gpt-5.6-sol': freezeRate({
    input: 4.0,
    cacheRead: 0.4,
    cacheWrite: 5.0,
    output: 20.0,
    source: 'OpenAI Official',
  }),
  'gpt-5.6-terra': freezeRate({
    input: 2.0,
    cacheRead: 0.2,
    cacheWrite: 2.5,
    output: 12.0,
    source: 'OpenAI Official',
  }),
  'gpt-5.6-luna': freezeRate({
    input: 0.2,
    cacheRead: 0.02,
    cacheWrite: 0.25,
    output: 1.2,
    source: 'OpenAI Official',
  }),
  'gpt-5.5': freezeRate({ input: 5.0, cacheRead: 0.5, cacheWrite: 5.0, output: 30.0, source: 'OpenAI Official' }),
  'gpt-5.4': freezeRate({ input: 2.5, cacheRead: 0.25, cacheWrite: 2.5, output: 15.0, source: 'OpenAI Official' }),
  'gpt-5.4-mini': freezeRate({ input: 0.75, cacheRead: 0.075, cacheWrite: 0.75, output: 4.5, source: 'OpenAI Official' }),
  'gpt-5.4-nano': freezeRate({ input: 0.2, cacheRead: 0.02, cacheWrite: 0.2, output: 1.25, source: 'OpenAI Official' }),
  'gpt-5.3': freezeRate({ input: 1.75, cacheRead: 0.175, cacheWrite: 1.75, output: 14.0, source: 'OpenAI Official' }),
  'gpt-5.2': freezeRate({ input: 1.75, cacheRead: 0.175, cacheWrite: 1.75, output: 14.0, source: 'OpenAI Official' }),
  'gpt-5': freezeRate({ input: 1.25, cacheRead: 0.125, cacheWrite: 1.25, output: 10.0, source: 'OpenAI Official' }),
  'gpt-5-mini': freezeRate({ input: 0.25, cacheRead: 0.025, cacheWrite: 0.25, output: 2.0, source: 'OpenAI Official' }),
  'gpt-5-nano': freezeRate({ input: 0.05, cacheRead: 0.005, cacheWrite: 0.05, output: 0.4, source: 'OpenAI Official' }),
  'gpt-4.1': freezeRate({ input: 2.0, cacheRead: 0.5, cacheWrite: 2.0, output: 8.0, source: 'OpenAI Official' }),
  'gpt-4.1-mini': freezeRate({ input: 0.4, cacheRead: 0.1, cacheWrite: 0.4, output: 1.6, source: 'OpenAI Official' }),
  'gpt-4.1-nano': freezeRate({ input: 0.1, cacheRead: 0.025, cacheWrite: 0.1, output: 0.4, source: 'OpenAI Official' }),
  o3: freezeRate({ input: 2.0, cacheRead: 0.5, cacheWrite: 2.0, output: 8.0, source: 'OpenAI Official' }),
  'o3-mini': freezeRate({ input: 1.1, cacheRead: 0.275, cacheWrite: 1.1, output: 4.4, source: 'OpenAI Official' }),
  'o3-pro': freezeRate({ input: 20.0, cacheRead: 20.0, cacheWrite: 20.0, output: 80.0, source: 'OpenAI Official' }),
  'o4-mini': freezeRate({ input: 1.1, cacheRead: 0.275, cacheWrite: 1.1, output: 4.4, source: 'OpenAI Official' }),

  // ---- Google Gemini ----
  'gemini-4-neon': freezeRate({ input: 3.0, cacheRead: 0.15, cacheWrite: 3.0, output: 15.0, source: 'Google Gemini Official' }),
  'gemini-4-argon': freezeRate({ input: 2.0, cacheRead: 0.1, cacheWrite: 2.0, output: 10.0, source: 'Google Gemini Official' }),
  'gemini-4-hydrogen': freezeRate({ input: 1.5, cacheRead: 0.075, cacheWrite: 1.5, output: 7.5, source: 'Google Gemini Official' }),
  'gemini-3.8-flash': freezeRate({ input: 0.75, cacheRead: 0.075, cacheWrite: 0.75, output: 3.75, source: 'Google Gemini Official' }),
  'gemini-3.7-flash': freezeRate({ input: 0.75, cacheRead: 0.075, cacheWrite: 0.75, output: 3.75, source: 'Google Gemini Official' }),
  'gemini-3.6-flash': freezeRate({ input: 0.75, cacheRead: 0.075, cacheWrite: 0.75, output: 3.75, source: 'Google Gemini Official' }),
  'gemini-3.5-flash': freezeRate({ input: 1.5, cacheRead: 0.15, cacheWrite: 1.5, output: 9.0, source: 'Google Gemini Official' }),
  'gemini-3.5-flash-lite': freezeRate({ input: 0.3, cacheRead: 0.03, cacheWrite: 0.3, output: 2.5, source: 'Google Gemini Official' }),
  'gemini-3.1-pro': freezeRate({
    input: 2.0,
    cacheRead: 0.2,
    cacheWrite: 2.0,
    output: 12.0,
    tiers: [{ inputTokensAbove: 200000, input: 4.0, cacheRead: 0.4, cacheWrite: 4.0, output: 18.0 }],
    source: 'Google Gemini Official',
  }),
  'gemini-2.5-pro': freezeRate({
    input: 2.0,
    cacheRead: 0.2,
    cacheWrite: 2.0,
    output: 12.0,
    tiers: [{ inputTokensAbove: 200000, input: 4.0, cacheRead: 0.4, cacheWrite: 4.0, output: 18.0 }],
    source: 'Google Gemini Official',
  }),

  // ---- Anthropic Claude ----
  'claude-fable-5-1': freezeRate({ input: 10.0, cacheRead: 1.0, cacheWrite: 12.5, output: 50.0, source: 'Anthropic Official' }),
  'claude-fable-5': freezeRate({ input: 10.0, cacheRead: 1.0, cacheWrite: 12.5, output: 50.0, source: 'Anthropic Official' }),
  'claude-opus-5': freezeRate({ input: 5.0, cacheRead: 0.5, cacheWrite: 6.25, output: 25.0, source: 'Anthropic Official' }),
  'claude-opus-4-8': freezeRate({ input: 5.0, cacheRead: 0.5, cacheWrite: 6.25, output: 25.0, source: 'Anthropic Official' }),
  'claude-opus-4-6': freezeRate({ input: 5.0, cacheRead: 0.5, cacheWrite: 6.25, output: 25.0, source: 'Anthropic Official' }),
  'claude-opus-4-5': freezeRate({ input: 5.0, cacheRead: 0.5, cacheWrite: 6.25, output: 25.0, source: 'Anthropic Official' }),
  'claude-sonnet-4-6': freezeRate({ input: 3.0, cacheRead: 0.3, cacheWrite: 3.75, output: 15.0, source: 'Anthropic Official' }),
  'claude-sonnet-4-5': freezeRate({ input: 3.0, cacheRead: 0.3, cacheWrite: 3.75, output: 15.0, source: 'Anthropic Official' }),
  'claude-sonnet-4': freezeRate({ input: 3.0, cacheRead: 0.3, cacheWrite: 3.75, output: 15.0, source: 'Anthropic Official' }),
  'claude-haiku-4-5': freezeRate({ input: 1.0, cacheRead: 0.1, cacheWrite: 1.25, output: 5.0, source: 'Anthropic Official' }),

  // ---- DeepSeek ----
  'deepseek-v4.1-flash': freezeRate({
    input: 0.3,
    cacheRead: 0.006,
    cacheWrite: 0.3,
    output: 1.2,
    source: 'DeepSeek Official (Peak)',
    note: 'Off-peak 50% off ($0.15/$0.003/$0.60)',
  }),
  'deepseek-v4.1-flash-1017': freezeRate({
    input: 0.3,
    cacheRead: 0.006,
    cacheWrite: 0.3,
    output: 1.2,
    source: 'DeepSeek Official (Peak)',
    note: 'Off-peak 50% off ($0.15/$0.003/$0.60)',
  }),
  'deepseek-flash': freezeRate({
    input: 0.3,
    cacheRead: 0.006,
    cacheWrite: 0.3,
    output: 1.2,
    source: 'DeepSeek Official (Peak)',
    note: 'Off-peak 50% off ($0.15/$0.003/$0.60)',
  }),
  'deepseek-v4-flash': freezeRate({
    input: 0.3,
    cacheRead: 0.006,
    cacheWrite: 0.3,
    output: 1.2,
    source: 'DeepSeek Official (Peak)',
    note: 'Off-peak 50% off ($0.15/$0.003/$0.60)',
  }),
  'deepseek-v4-flash-0731': freezeRate({
    input: 0.3,
    cacheRead: 0.006,
    cacheWrite: 0.3,
    output: 1.2,
    source: 'DeepSeek Official (Peak)',
    note: 'Off-peak 50% off ($0.15/$0.003/$0.60)',
  }),
  'deepseek-v4-pro': freezeRate({ input: 1.32, cacheRead: 0.044, cacheWrite: 1.32, output: 3.96, source: 'DeepSeek Official' }),
  'deepseek-v4-pro-0813': freezeRate({ input: 1.32, cacheRead: 0.044, cacheWrite: 1.32, output: 3.96, source: 'DeepSeek Official' }),
  'deepseek-v3.2': freezeRate({ input: 0.28, cacheRead: 0.028, cacheWrite: 0.28, output: 0.42, source: 'DeepSeek Official' }),
  'deepseek-v3': freezeRate({ input: 0.28, cacheRead: 0.028, cacheWrite: 0.28, output: 0.42, source: 'DeepSeek Official' }),
  'deepseek-chat': freezeRate({ input: 0.28, cacheRead: 0.028, cacheWrite: 0.28, output: 0.42, source: 'DeepSeek Official' }),
  'deepseek-reasoner': freezeRate({ input: 0.55, cacheRead: 0.14, cacheWrite: 0.55, output: 2.19, source: 'DeepSeek Official' }),

  // ---- Alibaba Qwen (DashScope / Bailian) ----
  'qwen4-max': freezeRate({
    input: 1.5,
    cacheRead: 0.075,
    cacheWrite: 1.875,
    output: 4.5,
    source: 'Alibaba DashScope Official',
    note: 'CN region ¥10/¥30 per 1M',
  }),
  'qwen3.8-max': freezeRate({
    input: 2.0,
    cacheRead: 0.25,
    cacheWrite: 2.5,
    output: 6.0,
    source: 'Alibaba DashScope Official',
    note: 'CN region ¥12/¥36 per 1M',
  }),
  'qwen3.7-max': freezeRate({
    input: 2.0,
    cacheRead: 0.25,
    cacheWrite: 2.5,
    output: 6.0,
    source: 'Alibaba DashScope Official',
    note: 'CN region ¥12/¥36 per 1M',
  }),
  'qwen3.8-flash': freezeRate({ input: 0.15, cacheRead: 0.016, cacheWrite: 0.2, output: 0.47, source: 'Alibaba DashScope Official' }),
  'qwen3.7-plus': freezeRate({ input: 0.4, cacheRead: 0.04, cacheWrite: 0.4, output: 1.2, source: 'Alibaba DashScope Official' }),
  'qwen3.6-plus': freezeRate({ input: 0.4, cacheRead: 0.04, cacheWrite: 0.4, output: 1.2, source: 'Alibaba DashScope Official' }),
  'qwen3.6-flash': freezeRate({ input: 0.07, cacheRead: 0.007, cacheWrite: 0.07, output: 0.28, source: 'Alibaba DashScope Official' }),
  'qwen3-max': freezeRate({ input: 1.6, cacheRead: 0.16, cacheWrite: 1.6, output: 6.4, source: 'Alibaba DashScope Official' }),
  'qwen3-coder-plus': freezeRate({ input: 1.0, cacheRead: 0.1, cacheWrite: 1.0, output: 5.0, source: 'Alibaba DashScope Official' }),

  // ---- Tencent Hunyuan ----
  hy4std: freezeRate({
    input: 0.83,
    cacheRead: 0.042,
    cacheWrite: 0.83,
    output: 2.5,
    source: 'Tencent TokenHub Official',
    note: 'CN ¥6/¥0.30/¥18 per 1M',
  }),
  hy4: freezeRate({
    input: 0.83,
    cacheRead: 0.042,
    cacheWrite: 0.83,
    output: 2.5,
    source: 'Tencent TokenHub Official',
    note: 'CN ¥6/¥0.30/¥18 per 1M',
  }),
  'hy4-preview': freezeRate({
    input: 0.83,
    cacheRead: 0.042,
    cacheWrite: 0.83,
    output: 2.5,
    source: 'Tencent TokenHub Official',
    note: 'CN ¥6/¥0.30/¥18 per 1M',
  }),
  hy4flash: freezeRate({
    input: 0.07,
    cacheRead: 0.003,
    cacheWrite: 0.07,
    output: 0.28,
    source: 'Tencent TokenHub Official',
    note: 'CN ¥0.50/¥0.02/¥2.00 per 1M',
  }),
  'hy4-flash': freezeRate({
    input: 0.07,
    cacheRead: 0.003,
    cacheWrite: 0.07,
    output: 0.28,
    source: 'Tencent TokenHub Official',
    note: 'CN ¥0.50/¥0.02/¥2.00 per 1M',
  }),

  // ---- Zhipu GLM ----
  'glm-5.4': freezeRate({
    input: 0.56,
    cacheRead: 0.104,
    cacheWrite: 0.56,
    output: 1.76,
    source: 'GLM-5.4 Reference API (Sub Plan)',
  }),
  'glm-5.3': freezeRate({ input: 1.4, cacheRead: 0.26, cacheWrite: 1.4, output: 4.4, source: 'Zhipu / Z.ai Official' }),
  'glm-5.3-flash': freezeRate({ input: 0.15, cacheRead: 0.03, cacheWrite: 0.15, output: 0.5, source: 'Zhipu / Z.ai Official' }),
  'glm-5.2': freezeRate({ input: 1.0, cacheRead: 0.2, cacheWrite: 1.0, output: 3.2, source: 'Zhipu / Z.ai Official' }),
  'glm-5.1': freezeRate({ input: 1.0, cacheRead: 0.2, cacheWrite: 1.0, output: 3.2, source: 'Zhipu / Z.ai Official' }),
  'glm-5': freezeRate({ input: 1.0, cacheRead: 0.2, cacheWrite: 1.0, output: 3.2, source: 'Zhipu / Z.ai Official' }),

  // ---- Moonshot Kimi ----
  'kimi-k3': freezeRate({ input: 3.0, cacheRead: 0.3, cacheWrite: 3.0, output: 15.0, source: 'Moonshot Official' }),
  'kimi-k3-1': freezeRate({ input: 3.0, cacheRead: 0.3, cacheWrite: 3.0, output: 15.0, source: 'Moonshot Official' }),
  'kimi-k3.1-pro': freezeRate({ input: 3.0, cacheRead: 0.3, cacheWrite: 3.0, output: 15.0, source: 'Moonshot Official' }),
  'kimi-k2.7-code': freezeRate({ input: 0.95, cacheRead: 0.19, cacheWrite: 0.95, output: 4.0, source: 'Moonshot Official' }),
  'kimi-k2.8-preview': freezeRate({ input: 0.95, cacheRead: 0.19, cacheWrite: 0.95, output: 4.0, source: 'Moonshot Official' }),
  'kimi-k2.6': freezeRate({ input: 0.95, cacheRead: 0.16, cacheWrite: 0.95, output: 4.0, source: 'Moonshot Official' }),
  'kimi-k2.5': freezeRate({ input: 0.95, cacheRead: 0.16, cacheWrite: 0.95, output: 4.0, source: 'Moonshot Official' }),

  // ---- MiniMax & Xiaomi MiMo ----
  'minimax-m3': freezeRate({ input: 0.3, cacheRead: 0.06, cacheWrite: 0.375, output: 1.2, source: 'MiniMax Official' }),
  'minimax-m2.7': freezeRate({ input: 0.3, cacheRead: 0.06, cacheWrite: 0.375, output: 1.2, source: 'MiniMax Official' }),
  'minimax-m3.1-flash': freezeRate({ input: 0.15, cacheRead: 0.03, cacheWrite: 0.15, output: 0.6, source: 'MiniMax Official' }),
  'mimo-v2.6-pro': freezeRate({ input: 0.435, cacheRead: 0.0036, cacheWrite: 0.435, output: 0.87, source: 'Xiaomi MiMo Official' }),
  'mimo-v2.5-pro': freezeRate({ input: 0.435, cacheRead: 0.0036, cacheWrite: 0.435, output: 0.87, source: 'Xiaomi MiMo Official' }),
  'mimo-v2.6-flash': freezeRate({ input: 0.14, cacheRead: 0.0028, cacheWrite: 0.14, output: 0.28, source: 'Xiaomi MiMo Official' }),
  'mimo-v2.5': freezeRate({ input: 0.14, cacheRead: 0.0028, cacheWrite: 0.14, output: 0.28, source: 'Xiaomi MiMo Official' }),
  'step-5-preview': freezeRate({ input: 0.6, cacheRead: 0.12, cacheWrite: 0.6, output: 2.4, source: 'StepFun Official' }),
})

const SORTED_OFFICIAL_KEYS = Object.keys(OFFICIAL_MODEL_PRICING).sort((a, b) => b.length - a.length)

/** Normalize a pricing override payload, returning null if invalid. */
export function normalizePricingOverride(raw) {
  if (!raw || typeof raw !== 'object') return null
  const input = numOr(raw.input, -1)
  const cacheRead = numOr(raw.cacheRead, -1)
  const output = numOr(raw.output, -1)
  if (input < 0 || cacheRead < 0 || output < 0) return null
  if (raw.cacheWrite !== undefined) {
    if (typeof raw.cacheWrite !== 'number' || !Number.isFinite(raw.cacheWrite) || raw.cacheWrite < 0) {
      return null
    }
  }
  const cacheWrite = raw.cacheWrite !== undefined ? raw.cacheWrite : input
  return {
    input,
    cacheRead,
    cacheWrite,
    output,
  }
}

function stripDynamicSuffix(modelId) {
  let base = String(modelId || '').trim().toLowerCase()
  const slash = base.lastIndexOf('/')
  if (slash >= 0) base = base.slice(slash + 1)
  // Remove trailing @effort if leaked
  const at = base.indexOf('@')
  if (at > 0) base = base.slice(0, at)
  // Strip common snapshot/date suffixes (-20251001, -1017, -0731, -preview)
  const stripped = base
    .replace(/-\d{8}$/, '')
    .replace(/-\d{4}$/, '')
    .replace(/-preview$/, '')
  return { rawLower: base, stripped }
}

/**
 * Resolve model-bound USD/1M pricing with strict precedence:
 * 1. User custom override (provider/model, then model)
 * 2. Provider-specific promo rule (e.g. workbuddy/hy4flash-free or *-free)
 * 3. DSH runtime non-zero cost metadata (if provided)
 * 4. Official vendor pricing table (exact, suffix-stripped, longest-prefix)
 * 5. Unmatched fallback ({ matched: false, ...zeros })
 */
export function resolveModelPricing(provider, model, overrides = {}, runtimeCost = null) {
  const p = String(provider || '').trim()
  const m = String(model || '').trim()
  const fullKey = p && m ? `${p}/${m}` : m

  if (overrides && typeof overrides === 'object') {
    const hasFull = Boolean(fullKey && Object.hasOwn(overrides, fullKey) && overrides[fullKey] !== undefined && overrides[fullKey] !== null)
    const hasModel = Boolean(m && Object.hasOwn(overrides, m) && overrides[m] !== undefined && overrides[m] !== null)
    if (hasFull || hasModel) {
      const customRaw = hasFull ? overrides[fullKey] : overrides[m]
      const custom = normalizePricingOverride(customRaw)
      if (custom) {
        return {
          ...custom,
          matched: true,
          isCustom: true,
          isFree: custom.input === 0 && custom.cacheRead === 0 && custom.cacheWrite === 0 && custom.output === 0,
          source: 'Custom Override',
        }
      }
      return {
        input: 0,
        cacheRead: 0,
        cacheWrite: 0,
        output: 0,
        matched: false,
        invalidOverride: true,
        isCustom: true,
        approximate: false,
        isFree: false,
        source: 'Invalid Override',
      }
    }
  }

  if (fullKey && PROVIDER_MODEL_PRICING[fullKey.toLowerCase()]) {
    return {
      ...PROVIDER_MODEL_PRICING[fullKey.toLowerCase()],
      matched: true,
      isCustom: false,
    }
  }

  const { rawLower, stripped } = stripDynamicSuffix(m)

  if (rawLower.endsWith('-free')) {
    return {
      input: 0,
      cacheRead: 0,
      cacheWrite: 0,
      output: 0,
      matched: true,
      isCustom: false,
      isFree: true,
      source: p ? `${p} Promo (Free)` : 'Free Promo Tier',
    }
  }

  if (runtimeCost && typeof runtimeCost === 'object') {
    const ri = numOr(runtimeCost.input, 0)
    const ro = numOr(runtimeCost.output, 0)
    if (ri > 0 || ro > 0) {
      const rt = freezeRate({
        input: ri,
        cacheRead: numOr(runtimeCost.cacheRead, 0),
        cacheWrite: runtimeCost.cacheWrite !== undefined ? numOr(runtimeCost.cacheWrite, ri) : ri,
        output: ro,
        tiers: Array.isArray(runtimeCost.tiers) ? runtimeCost.tiers : undefined,
        source: 'DSH Runtime Catalog',
      })
      return { ...rt, matched: true, isCustom: false }
    }
  }

  if (rawLower && OFFICIAL_MODEL_PRICING[rawLower]) {
    return { ...OFFICIAL_MODEL_PRICING[rawLower], matched: true, isCustom: false }
  }
  if (stripped && OFFICIAL_MODEL_PRICING[stripped]) {
    return { ...OFFICIAL_MODEL_PRICING[stripped], matched: true, isCustom: false }
  }

  for (const key of SORTED_OFFICIAL_KEYS) {
    if (rawLower === key || rawLower.startsWith(`${key}-`) || rawLower.startsWith(`${key}:`)) {
      return {
        ...OFFICIAL_MODEL_PRICING[key],
        matched: true,
        isCustom: false,
        approximate: rawLower !== key,
        matchedKey: key,
      }
    }
  }

  return {
    input: 0,
    cacheRead: 0,
    cacheWrite: 0,
    output: 0,
    matched: false,
    isCustom: false,
    approximate: false,
    isFree: false,
    source: 'Unpriced',
  }
}

/** Pick active tier pricing when billedInput crosses long-context tier threshold. */
function activeRateForStep(pricing, billedInput) {
  if (!pricing || !Array.isArray(pricing.tiers) || pricing.tiers.length === 0) return pricing
  let chosen = pricing
  for (const tier of pricing.tiers) {
    if (billedInput > (tier.inputTokensAbove || 0)) {
      chosen = { ...pricing, ...tier }
    }
  }
  return chosen
}

function parseSafeTokenCountBigInt(val) {
  if (val === undefined || val === null) return 0n
  if (typeof val !== 'number' || !Number.isSafeInteger(val) || val < 0) return null
  return BigInt(val)
}

function activeRateForStepExact(pricing, billedInputBigInt) {
  if (!pricing || !Array.isArray(pricing.tiers) || pricing.tiers.length === 0) {
    return { ok: true, rate: pricing }
  }
  let chosen = pricing
  for (const tier of pricing.tiers) {
    const threshold = parseSafeTokenCountBigInt(tier?.inputTokensAbove)
    if (threshold === null) return { ok: false, error: 'invalid_tier_threshold' }
    if (billedInputBigInt > threshold) {
      chosen = { ...pricing, ...tier }
    }
  }
  return { ok: true, rate: chosen }
}

/**
 * Calculate exact picodollar (`10^-12 USD`) cost for one recorded step in decimal fixed-point BigInt arithmetic.
 * Fails closed (`{ ok: false, error }`) on unpriced models, invalid/non-integer tokens, or >6-decimal rates.
 */
export function calculateStepCostPico(step, pricing) {
  if (!step || typeof step !== 'object') return { ok: false, error: 'invalid_step' }
  if (!pricing || !pricing.matched) {
    return { ok: false, error: pricing?.invalidOverride ? 'invalid_override' : 'unpriced_model' }
  }
  const uncachedInput = parseSafeTokenCountBigInt(step.uncachedInput)
  const cacheRead = parseSafeTokenCountBigInt(step.cacheRead)
  const cacheWrite = parseSafeTokenCountBigInt(step.cacheWrite)
  const output = parseSafeTokenCountBigInt(step.output)
  if (uncachedInput === null || cacheRead === null || cacheWrite === null || output === null) {
    return { ok: false, error: 'invalid_token_count' }
  }
  const billedInput = (step.billedInput === undefined || step.billedInput === null)
    ? (uncachedInput + cacheRead + cacheWrite)
    : parseSafeTokenCountBigInt(step.billedInput)
  if (billedInput === null) {
    return { ok: false, error: 'invalid_billed_input' }
  }

  // Fail closed if a retroactively introduced tier threshold falls strictly inside a bucket's token range.
  if (step.isBucket && Array.isArray(pricing.tiers) && pricing.tiers.length > 0
      && typeof step.minBilledInput === 'number' && typeof step.maxBilledInput === 'number') {
    for (const tier of pricing.tiers) {
      const th = parseSafeTokenCountBigInt(tier?.inputTokensAbove)
      if (th === null) return { ok: false, error: 'invalid_tier_threshold' }
      if (BigInt(Math.trunc(step.minBilledInput)) <= th && BigInt(Math.trunc(step.maxBilledInput)) > th) {
        return { ok: false, error: 'retroactive_tier_straddle' }
      }
    }
  }

  const tierBilledInput = (step.isBucket && typeof step.maxBilledInput === 'number' && Number.isSafeInteger(Math.trunc(step.maxBilledInput)))
    ? BigInt(Math.trunc(step.maxBilledInput))
    : billedInput
  const tierRes = activeRateForStepExact(pricing, tierBilledInput)
  if (!tierRes.ok) return { ok: false, error: tierRes.error }
  const rate = tierRes.rate

  const rIn = parseNonNegativeDecimalToScaledBigInt(rate.input, PRICING_RATE_MAX_DECIMALS)
  const rawWrite = rate.cacheWrite !== undefined ? rate.cacheWrite : rate.input
  const rWrite = parseNonNegativeDecimalToScaledBigInt(rawWrite, PRICING_RATE_MAX_DECIMALS)
  const rRead = parseNonNegativeDecimalToScaledBigInt(rate.cacheRead, PRICING_RATE_MAX_DECIMALS)
  const rOut = parseNonNegativeDecimalToScaledBigInt(rate.output, PRICING_RATE_MAX_DECIMALS)
  if (rIn === null || rWrite === null || rRead === null || rOut === null) {
    return { ok: false, error: 'unsupported_rate_precision_or_value' }
  }

  const pico = (uncachedInput * rIn) + (cacheWrite * rWrite) + (cacheRead * rRead) + (output * rOut)
  return { ok: true, pico }
}

/** Calculate exact USD cost for one recorded step using its bound model pricing. */
export function calculateStepCost(step, pricing) {
  if (!step || !pricing || !pricing.matched) return 0
  const exact = calculateStepCostPico(step, pricing)
  if (exact.ok) return scaledPicoToNumber(exact.pico)
  const uncachedInput = numOr(step.uncachedInput, 0)
  const cacheRead = numOr(step.cacheRead, 0)
  const cacheWrite = numOr(step.cacheWrite, 0)
  const billedInput = numOr(step.billedInput, uncachedInput + cacheRead + cacheWrite)
  const tierBilledInput = (step.isBucket && typeof step.maxBilledInput === 'number') ? step.maxBilledInput : billedInput
  const output = numOr(step.output, 0)

  const rate = activeRateForStep(pricing, tierBilledInput)
  const inputCost = uncachedInput * numOr(rate.input, 0)
  const cacheWriteCost = cacheWrite * (rate.cacheWrite !== undefined ? numOr(rate.cacheWrite, 0) : numOr(rate.input, 0))
  const cacheReadCost = cacheRead * numOr(rate.cacheRead, 0)
  const outputCost = output * numOr(rate.output, 0)
  return (inputCost + cacheWriteCost + cacheReadCost + outputCost) / 1_000_000
}

/**
 * Calculate total, per-role, and per-model USD cost with internal BigInt picodollar metadata
 * separated from the JSON-safe numeric DTO.
 */
export function calculateStepsCostExact(steps, overrides = {}, runtimeCostsByKey = {}) {
  const list = Array.isArray(steps) ? steps : []
  let totalUsdFloat = 0
  let totalPico = 0n
  let exactValid = true
  const exactErrors = []
  const byRoleFloat = { planner: 0, executor: 0, reviewer: 0, single: 0 }
  const byRolePico = { planner: 0n, executor: 0n, reviewer: 0n, single: 0n }
  const byModel = {}
  const byModelPico = Object.create(null)
  const byRoleModel = { planner: {}, executor: {}, reviewer: {}, single: {} }
  const byRoleModelPico = {
    planner: Object.create(null),
    executor: Object.create(null),
    reviewer: Object.create(null),
    single: Object.create(null),
  }
  const unpricedSet = new Set()
  const approximateSet = new Set()
  const unsafe = new Set(['__proto__', 'constructor', 'prototype'])

  for (const s of list) {
    const provider = String(s?.provider || '').trim()
    const model = String(s?.model || '').trim()
    const rawKey = provider && model ? `${provider}/${model}` : (model || provider || 'unknown')
    const key = unsafe.has(rawKey) ? 'unknown' : rawKey
    const pricing = resolveModelPricing(provider, model, overrides, runtimeCostsByKey[key] || null)
    const hasUsage = numOr(s?.uncachedInput, 0) > 0
      || numOr(s?.cacheRead, 0) > 0
      || numOr(s?.cacheWrite, 0) > 0
      || numOr(s?.output, 0) > 0
      || numOr(s?.billedInput, 0) > 0
    if (!pricing.matched && (key !== 'unknown' || hasUsage)) unpricedSet.add(key)
    else if (pricing.approximate && key !== 'unknown') approximateSet.add(key)

    const exactStep = calculateStepCostPico(s, pricing)
    const usd = exactStep.ok ? scaledPicoToNumber(exactStep.pico) : calculateStepCost(s, pricing)
    if (exactStep.ok) {
      totalPico += exactStep.pico
    } else {
      exactValid = false
      exactErrors.push(exactStep.error)
    }
    totalUsdFloat += usd
    const role = s?.role === 'planner' || s?.role === 'executor' || s?.role === 'reviewer' ? s.role : 'single'
    byRoleFloat[role] += usd
    if (exactStep.ok) byRolePico[role] += exactStep.pico

    if (!byModel[key]) {
      byModel[key] = {
        key,
        provider,
        model,
        usd: 0,
        stepCount: 0,
        pricing,
      }
      byModelPico[key] = 0n
    }
    const entryCount = s?.isBucket ? Math.max(1, Math.trunc(Number(s.attemptCount || s.stepCount) || 1)) : 1
    byModel[key].usd += usd
    byModel[key].stepCount += entryCount
    if (exactStep.ok) byModelPico[key] += exactStep.pico

    if (!byRoleModel[role][key]) {
      byRoleModel[role][key] = {
        key,
        provider,
        model,
        usd: 0,
        stepCount: 0,
        pricing,
      }
      byRoleModelPico[role][key] = 0n
    }
    byRoleModel[role][key].usd += usd
    byRoleModel[role][key].stepCount += entryCount
    if (exactStep.ok) byRoleModelPico[role][key] += exactStep.pico
  }

  const byRole = {
    planner: exactValid ? scaledPicoToNumber(byRolePico.planner) : byRoleFloat.planner,
    executor: exactValid ? scaledPicoToNumber(byRolePico.executor) : byRoleFloat.executor,
    reviewer: exactValid ? scaledPicoToNumber(byRolePico.reviewer) : byRoleFloat.reviewer,
    single: exactValid ? scaledPicoToNumber(byRolePico.single) : byRoleFloat.single,
  }
  if (exactValid) {
    for (const key of Object.keys(byModel)) {
      byModel[key].usd = scaledPicoToNumber(byModelPico[key])
    }
    for (const role of Object.keys(byRoleModel)) {
      for (const key of Object.keys(byRoleModel[role])) {
        byRoleModel[role][key].usd = scaledPicoToNumber(byRoleModelPico[role][key])
      }
    }
  }

  const dto = {
    totalUsd: exactValid ? scaledPicoToNumber(totalPico) : totalUsdFloat,
    byRole,
    byModel,
    byRoleModel,
    unpricedModels: [...unpricedSet],
    approximateModels: [...approximateSet],
  }

  return {
    exact: exactValid,
    totalUsdPico: exactValid ? totalPico : null,
    totalUsdDecimal: exactValid ? formatScaledUsd(totalPico) : null,
    byRolePico: exactValid ? byRolePico : null,
    exactErrors,
    dto,
  }
}

/** Calculate total, per-role, and per-model USD cost for an ordered step list (JSON-safe DTO). */
export function calculateStepsCost(steps, overrides = {}, runtimeCostsByKey = {}) {
  return calculateStepsCostExact(steps, overrides, runtimeCostsByKey).dto
}

function stepRouteKeyForPricing(step) {
  const p = String(step?.provider || '').trim()
  const m = String(step?.model || '').trim()
  const base = p && m ? `${p}/${m}` : (m || p || '')
  if (!base) return ''
  const effort = String(step?.reasoningEffort || '').trim()
  return effort ? `${base}@${effort}` : base
}

/** Extract a flat `provider/model -> cost` lookup map from an enriched catalog. */
export function extractRuntimeCostsByKey(catalog) {
  const out = Object.create(null)
  for (const p of catalog?.providers || []) {
    for (const m of p?.models || []) {
      if (m?.cost && typeof m.cost === 'object' && p?.id && m?.id) {
        out[`${p.id}/${m.id}`] = m.cost
      }
    }
  }
  return out
}

/** Return the lowest long-context tier cliff threshold (tokens) for a model, or null if flat-priced. */
export function getLongContextTierThreshold(provider, model, overrides = {}, runtimeCost = null) {
  const p = resolveModelPricing(provider, model, overrides, runtimeCost)
  if (!p || !p.matched || !Array.isArray(p.tiers) || p.tiers.length === 0) return null
  let lowest = Infinity
  for (const t of p.tiers) {
    if (typeof t?.inputTokensAbove === 'number' && t.inputTokensAbove > 0 && t.inputTokensAbove < lowest) {
      lowest = t.inputTokensAbove
    }
  }
  return Number.isFinite(lowest) ? lowest : null
}

/** Estimate cold-prefill cost of switching to a new Planner at `contextTokens` vs staying warm or slimming first. */
export function estimateSwitchColdCost(currentPlannerRoute, newPlannerRoute, contextTokens, overrides = {}, runtimeCostsByKey = {}) {
  const ctx = typeof contextTokens === 'number' && contextTokens > 0 ? contextTokens : 0
  if (!ctx) return null
  const np = String(newPlannerRoute?.provider || '').trim()
  const nm = String(newPlannerRoute?.model || '').trim()
  const nKey = np && nm ? `${np}/${nm}` : nm
  const newPricing = nKey ? resolveModelPricing(np, nm, overrides, runtimeCostsByKey[nKey] || null) : null
  if (!newPricing || !newPricing.matched) return null

  const cp = String(currentPlannerRoute?.provider || '').trim()
  const cm = String(currentPlannerRoute?.model || '').trim()
  const cKey = cp && cm ? `${cp}/${cm}` : cm
  const curPricing = cKey ? resolveModelPricing(cp, cm, overrides, runtimeCostsByKey[cKey] || null) : null

  const coldPrefillUsd = calculateStepCost({
    uncachedInput: ctx,
    cacheRead: 0,
    cacheWrite: 0,
    billedInput: ctx,
    output: 500,
  }, newPricing)
  const stayWarmStepUsd = curPricing && curPricing.matched
    ? calculateStepCost({
      uncachedInput: Math.round(ctx * 0.05),
      cacheRead: Math.round(ctx * 0.95),
      cacheWrite: 0,
      billedInput: ctx,
      output: 500,
    }, curPricing)
    : null
  const slimCtx = Math.min(ctx, 25000)
  const afterSlimUsd = calculateStepCost({
    uncachedInput: slimCtx,
    cacheRead: 0,
    cacheWrite: 0,
    billedInput: slimCtx,
    output: 500,
  }, newPricing)
  return {
    contextTokens: ctx,
    coldPrefillUsd,
    stayWarmStepUsd,
    afterSlimUsd,
    slimSavingsUsd: Math.max(0, coldPrefillUsd - afterSlimUsd),
  }
}

/**
 * Detect billing perspective (`'api' | 'token-plan' | 'free'`) for a model route.
 */
export function detectBillingMode(provider, model, pricing = null, configuredMode = 'auto') {
  const mode = typeof configuredMode === 'string' ? configuredMode.trim().toLowerCase() : 'auto'
  if (mode === 'api' || mode === 'token-plan' || mode === 'free') return mode
  if (pricing?.isFree) return 'free'
  if (/(?:^|[-_/])free(?:$|[-_/])/i.test(String(model || ''))) return 'free'
  if (/token[-_]?plan|subscription|coding[-_]?plan|pro[-_]?plan/i.test(String(provider || ''))) return 'token-plan'
  return 'api'
}

/**
 * Quantify Orchestrator ROI for a session's recorded steps (or an array of per-session
 * step lists so independent worker caches are never interleaved) by comparing actual cost
 * against a cold-start-adjusted counterfactual Planner-only run.
 */
export function calculateOrchestratorSavings(stepsOrGroups, plannerRoute, overrides = {}, runtimeCostsByKey = {}, _options = {}) {
  const sessionGroups = (Array.isArray(stepsOrGroups) && stepsOrGroups.length > 0 && Array.isArray(stepsOrGroups[0]))
    ? stepsOrGroups.map((g) => (Array.isArray(g) ? g : []))
    : [Array.isArray(stepsOrGroups) ? stepsOrGroups : []]
  const list = sessionGroups.flat()
  const actual = calculateStepsCost(list, overrides, runtimeCostsByKey)
  const orchSteps = list.filter((s) => s?.role !== 'single')
  const orchActual = calculateStepsCost(orchSteps, overrides, runtimeCostsByKey)
  const singleUsd = actual.byRole?.single || 0
  let pricedStepCount = 0
  let totalStepCount = 0
  for (const s of orchSteps) {
    const entryCount = s?.isBucket ? Math.max(1, Math.trunc(Number(s.attemptCount || s.stepCount) || 1)) : 1
    totalStepCount += entryCount
    const sp = String(s?.provider || '').trim()
    const sm = String(s?.model || '').trim()
    const sk = sp && sm ? `${sp}/${sm}` : (sm || sp || '')
    const pr = resolveModelPricing(sp, sm, overrides, sk ? (runtimeCostsByKey[sk] || null) : null)
    if (pr && pr.matched) pricedStepCount += entryCount
  }
  const hasUnpricedUsage = Array.isArray(orchActual.unpricedModels) && orchActual.unpricedModels.length > 0

  const pProv = String(plannerRoute?.provider || '').trim()
  const pModel = String(plannerRoute?.model || '').trim()
  const pKey = pProv && pModel ? `${pProv}/${pModel}` : pModel
  const fallbackPlannerPricing = pKey
    ? resolveModelPricing(pProv, pModel, overrides, runtimeCostsByKey[pKey] || null)
    : null

  const plannerTimeline = []
  for (const s of orchSteps) {
    if (s?.role !== 'planner') continue
    const sp = String(s?.provider || '').trim()
    const sm = String(s?.model || '').trim()
    const sk = sp && sm ? `${sp}/${sm}` : (sm || sp || '')
    const pr = sk ? resolveModelPricing(sp, sm, overrides, runtimeCostsByKey[sk] || null) : null
    if (pr && pr.matched) plannerTimeline.push({ ts: s?.ts || 0, pricing: pr })
  }
  plannerTimeline.sort((a, b) => a.ts - b.ts)

  const hasAnyPlannerPricing = Boolean((fallbackPlannerPricing && fallbackPlannerPricing.matched) || plannerTimeline.length > 0)
  if (orchSteps.length === 0 || !hasAnyPlannerPricing) {
    return {
      actualUsd: orchActual.totalUsd,
      singleUsd,
      plannerOnlyUsd: null,
      savedUsd: null,
      savedPct: null,
      switchTaxUsd: null,
      orchestrationTaxUsd: null,
      orchestrationTaxBreakdown: null,
      steadyHitAssumed: null,
      steadyHitEstimated: null,
      byRole: actual.byRole,
      byModel: actual.byModel,
      byRoleModel: actual.byRoleModel,
      unpricedModels: actual.unpricedModels,
      approximateModels: actual.approximateModels,
      pricedStepCount,
      totalStepCount,
      fullyPriced: false,
    }
  }

  let sameBilled = 0
  let sameRead = 0
  let sameCacheWrite = 0
  let samePlannerBilled = 0
  let samePlannerRead = 0
  let samePlannerCacheWrite = 0
  let plannerOutSum = 0
  let plannerOutCount = 0
  for (const s of orchSteps) {
    if (s?.role === 'planner') {
      const out = numOr(s?.output, 0)
      if (out > 0) {
        plannerOutSum += out
        plannerOutCount += 1
      }
    }
  }
  const plannerAvgOutput = plannerOutCount >= 3 ? plannerOutSum / plannerOutCount : 0
  const executorCfOutputCap = plannerAvgOutput > 0 ? Math.round(plannerAvgOutput * 1.5) : Infinity

  for (const group of sessionGroups) {
    const gOrch = group.filter((s) => s?.role !== 'single')
    for (let i = 1; i < gOrch.length; i += 1) {
      const cur = gOrch[i]
      const prev = gOrch[i - 1]
      const ck = stepRouteKeyForPricing(cur)
      const pk = stepRouteKeyForPricing(prev)
      if (ck && pk && ck === pk) {
        const bi = numOr(cur?.billedInput, numOr(cur?.uncachedInput, 0) + numOr(cur?.cacheRead, 0) + numOr(cur?.cacheWrite, 0))
        const cr = numOr(cur?.cacheRead, 0)
        const cw = numOr(cur?.cacheWrite, 0)
        sameBilled += bi
        sameRead += cr
        sameCacheWrite += cw
        if (cur?.role === 'planner') {
          samePlannerBilled += bi
          samePlannerRead += cr
          samePlannerCacheWrite += cw
        }
      }
    }
  }
  const steadyHitEstimated = sameBilled === 0
  const steadyHit = sameBilled > 0 ? Math.min(0.98, Math.max(0, sameRead / sameBilled)) : 0.90
  const steadyWriteRatio = sameBilled > 0 ? Math.min(Math.max(0, 1 - steadyHit), Math.max(0, sameCacheWrite / sameBilled)) : 0
  const plannerSteadyHit = samePlannerBilled > 0 ? Math.min(0.98, Math.max(0, samePlannerRead / samePlannerBilled)) : 0
  const plannerSteadyWriteRatio = samePlannerBilled > 0 ? Math.min(Math.max(0, 1 - plannerSteadyHit), Math.max(0, samePlannerCacheWrite / samePlannerBilled)) : 0

  const resolveCounterfactualPlannerPricing = (step) => {
    if (step?.role === 'planner') {
      const sp = String(step?.provider || '').trim()
      const sm = String(step?.model || '').trim()
      const sk = sp && sm ? `${sp}/${sm}` : (sm || sp || '')
      const own = sk ? resolveModelPricing(sp, sm, overrides, runtimeCostsByKey[sk] || null) : null
      if (own && own.matched) return own
    }
    const ts = step?.ts || 0
    for (let i = plannerTimeline.length - 1; i >= 0; i -= 1) {
      if (plannerTimeline[i].ts <= ts) return plannerTimeline[i].pricing
    }
    if (fallbackPlannerPricing && fallbackPlannerPricing.matched) return fallbackPlannerPricing
    return plannerTimeline[0]?.pricing || null
  }

  let plannerOnlyUsd = 0
  let switchTaxUsd = 0
  let reworkUsd = 0
  for (const group of sessionGroups) {
    const gOrch = group.filter((s) => s?.role !== 'single')
    const turnSawExecThenPlanner = new Map()
    const turnInRework = new Map()
    for (let i = 0; i < gOrch.length; i += 1) {
      const s = gOrch[i]
      const prev = i > 0 ? gOrch[i - 1] : null
      const prov = String(s?.provider || '').trim()
      const mod = String(s?.model || '').trim()
      const curModelKey = prov && mod ? `${prov}/${mod}` : (mod || prov || '')
      const curRouteKey = stepRouteKeyForPricing(s)
      const prevRouteKey = stepRouteKeyForPricing(prev)
      const hasBothKeys = Boolean(curRouteKey && prevRouteKey)
      const isSwitch = i > 0 && (hasBothKeys ? curRouteKey !== prevRouteKey : Boolean(s?.role && prev?.role && s.role !== prev.role))
      const stepPlannerPricing = resolveCounterfactualPlannerPricing(s)
      const actualStepPricing = resolveModelPricing(prov, mod, overrides, runtimeCostsByKey[curModelKey] || null)
      const actualStepUsd = calculateStepCost(s, actualStepPricing)

      const turnKey = s?.turn ?? 0
      if (s?.role === 'executor') {
        if (turnSawExecThenPlanner.get(turnKey)) turnInRework.set(turnKey, true)
        if (turnInRework.get(turnKey)) reworkUsd += actualStepUsd
      } else if (s?.role === 'planner' || s?.role === 'reviewer') {
        if (prev && prev.role === 'executor' && (prev?.turn ?? 0) === turnKey) {
          turnSawExecThenPlanner.set(turnKey, true)
        }
      }

      const bi = numOr(s?.billedInput, numOr(s?.uncachedInput, 0) + numOr(s?.cacheRead, 0) + numOr(s?.cacheWrite, 0))
      const curHit = bi > 0 ? numOr(s?.cacheRead, 0) / bi : 1
      const rawOut = numOr(s?.output, 0)
      const cfOutput = s?.role === 'executor' ? Math.min(rawOut, executorCfOutputCap) : rawOut
      const cfHit = plannerSteadyHit > 0 ? plannerSteadyHit : steadyHit
      const cfWriteRatio = plannerSteadyHit > 0 ? plannerSteadyWriteRatio : steadyWriteRatio

      if (isSwitch && bi > 0 && curHit < steadyHit) {
        const swCacheRead = Math.round(bi * steadyHit)
        const swCacheWrite = Math.round(bi * steadyWriteRatio)
        const swUncached = Math.max(0, bi - swCacheRead - swCacheWrite)
        const steadyActualUsd = calculateStepCost({
          uncachedInput: swUncached,
          cacheRead: swCacheRead,
          cacheWrite: swCacheWrite,
          billedInput: bi,
          output: rawOut,
        }, actualStepPricing)
        switchTaxUsd += Math.max(0, actualStepUsd - steadyActualUsd)
      }

      if ((isSwitch || s?.role === 'executor') && bi > 0 && cfHit > 0 && curHit < cfHit) {
        const cfCacheRead = Math.round(bi * cfHit)
        const cfCacheWrite = Math.round(bi * cfWriteRatio)
        const cfUncached = Math.max(0, bi - cfCacheRead - cfCacheWrite)
        plannerOnlyUsd += calculateStepCost({
          uncachedInput: cfUncached,
          cacheRead: cfCacheRead,
          cacheWrite: cfCacheWrite,
          billedInput: bi,
          output: cfOutput,
        }, stepPlannerPricing)
      } else if (s?.role === 'executor' && cfOutput !== rawOut) {
        plannerOnlyUsd += calculateStepCost({ ...s, output: cfOutput }, stepPlannerPricing)
      } else {
        plannerOnlyUsd += calculateStepCost(s, stepPlannerPricing)
      }
    }
  }

  const reviewerUsd = orchActual.byRole?.reviewer || 0
  const orchestrationTaxUsd = switchTaxUsd + reviewerUsd + reworkUsd
  const orchestrationTaxBreakdown = {
    total: orchestrationTaxUsd,
    switchTaxUsd,
    reviewerUsd,
    reworkUsd,
  }
  const fullyPriced = !hasUnpricedUsage && hasAnyPlannerPricing
  const savedUsd = fullyPriced ? (plannerOnlyUsd - orchActual.totalUsd) : null
  const savedPct = (fullyPriced && plannerOnlyUsd > 0) ? savedUsd / plannerOnlyUsd : null
  return {
    actualUsd: orchActual.totalUsd,
    singleUsd,
    plannerOnlyUsd,
    savedUsd,
    savedPct,
    switchTaxUsd,
    orchestrationTaxUsd,
    orchestrationTaxBreakdown,
    steadyHitAssumed: steadyHit,
    steadyHitEstimated,
    byRole: actual.byRole,
    byModel: actual.byModel,
    byRoleModel: actual.byRoleModel,
    unpricedModels: actual.unpricedModels,
    approximateModels: actual.approximateModels,
    pricedStepCount,
    totalStepCount,
    fullyPriced,
  }
}

/** Enrich a fetched catalog with resolved model pricing + tables for the UI. */
export function attachCatalogPricing(catalog, overrides = {}) {
  const providers = (catalog?.providers || []).map((p) => ({
    ...p,
    models: (p.models || []).map((m) => ({
      ...m,
      pricing: resolveModelPricing(p.id, m.id, overrides, m.cost || null),
    })),
  }))
  return {
    ...catalog,
    providers,
    pricingOverrides: { ...(overrides || {}) },
    officialPricing: OFFICIAL_MODEL_PRICING,
    providerModelPricing: PROVIDER_MODEL_PRICING,
  }
}

/**
 * Evaluate price-ratio economics and round-trip break-even steps (Planner -> Executor -> Planner)
 * for a Planner <-> Executor pair.
 */
export function evaluatePairEconomics(plannerRoute, executorRoute, overrides = {}, runtimeCostsByKey = {}, contextTokens = 100000, options = {}) {
  const pProv = String(plannerRoute?.provider || '').trim()
  const pModel = String(plannerRoute?.model || '').trim()
  const eProv = String(executorRoute?.provider || '').trim()
  const eModel = String(executorRoute?.model || '').trim()
  if (!pModel || !eModel) return { matched: false }

  const pKey = pProv ? `${pProv}/${pModel}` : pModel
  const eKey = eProv ? `${eProv}/${eModel}` : eModel
  const pEff = String(plannerRoute?.reasoningEffort || '').trim()
  const eEff = String(executorRoute?.reasoningEffort || '').trim()

  const steadyHit = (typeof options.steadyHitRate === 'number' && Number.isFinite(options.steadyHitRate))
    ? Math.min(0.99, Math.max(0.2, options.steadyHitRate))
    : 0.95
  const avgOut = (typeof options.avgOutputTokens === 'number' && Number.isFinite(options.avgOutputTokens) && options.avgOutputTokens >= 50)
    ? Math.round(options.avgOutputTokens)
    : 600
  const firstPassRate = (typeof options.firstPassRate === 'number' && Number.isFinite(options.firstPassRate) && options.firstPassRate > 0.1 && options.firstPassRate <= 1)
    ? options.firstPassRate
    : null
  const empirical = Boolean(options.empirical)
  const pPrice = resolveModelPricing(pProv, pModel, overrides, runtimeCostsByKey[pKey] || null)
  const billingMode = detectBillingMode(pProv, pModel, pPrice, options.billingMode || 'auto')

  if (pKey === eKey && pEff && eEff && pEff !== eEff) {
    return {
      matched: true,
      mode: 'effort-tier',
      tier: 'optimal',
      isFreeExecutor: false,
      inputRatio: 1,
      outputRatio: 1,
      blendedRatio: 1,
      breakEvenSteps: 1,
      reworkAdjustedBreakEvenSteps: 1,
      coldReturnBreakEvenSteps: 1,
      contextTokens,
      empirical,
      steadyHitRateUsed: steadyHit,
      avgOutputTokensUsed: avgOut,
      billingMode,
      assumptions: { contextTokens, executorDeltaTokens: 0, warmReturnUsd: 0, coldReturnUsd: 0 },
    }
  }

  const ePrice = resolveModelPricing(eProv, eModel, overrides, runtimeCostsByKey[eKey] || null)
  const ctx = Math.max(1000, numOr(contextTokens, 100000))
  if (ePrice.matched && ePrice.isFree && !pPrice.isFree && !pPrice.matched) {
    return {
      matched: true,
      mode: 'model-tier',
      tier: 'optimal',
      isFreeExecutor: true,
      inputRatio: Infinity,
      outputRatio: Infinity,
      blendedRatio: Infinity,
      breakEvenSteps: 1,
      reworkAdjustedBreakEvenSteps: 1,
      coldReturnBreakEvenSteps: 1,
      contextTokens: ctx,
      empirical,
      steadyHitRateUsed: steadyHit,
      avgOutputTokensUsed: avgOut,
      billingMode,
      assumptions: { contextTokens: ctx, executorDeltaTokens: 0, warmReturnUsd: 0, coldReturnUsd: 0 },
    }
  }
  if (!pPrice.matched || !ePrice.matched) {
    return {
      matched: false,
      unpricedModels: [
        ...(!pPrice.matched ? [pModel] : []),
        ...(!ePrice.matched ? [eModel] : []),
      ],
    }
  }

  const isFreeExecutor = Boolean(ePrice.isFree)
  const inputRatio = ePrice.input > 0 ? pPrice.input / ePrice.input : (pPrice.input > 0 ? Infinity : 1)
  const outputRatio = ePrice.output > 0 ? pPrice.output / ePrice.output : (pPrice.output > 0 ? Infinity : 1)
  const blendedRatio = (isFreeExecutor || !Number.isFinite(inputRatio) || !Number.isFinite(outputRatio))
    ? Infinity
    : (0.6 * outputRatio + 0.4 * inputRatio)

  const executorDeltaTokens = Math.max(0, numOr(options.executorDeltaTokens, Math.round(ctx * 0.12)))
  const eRate = activeRateForStep(ePrice, ctx)
  const pRate = activeRateForStep(pPrice, ctx + executorDeltaTokens)

  const outboundColdUsd = (ctx * Math.max(numOr(eRate.input, 0), numOr(eRate.cacheWrite, 0))) / 1_000_000
  const warmReturnUsd = (executorDeltaTokens * Math.max(numOr(pRate.input, 0), numOr(pRate.cacheWrite, 0))) / 1_000_000
  const coldReturnUsd = ((ctx + executorDeltaTokens) * Math.max(numOr(pRate.input, 0), numOr(pRate.cacheWrite, 0))) / 1_000_000

  const steadyStep = {
    cacheRead: Math.round(ctx * steadyHit),
    uncachedInput: Math.max(0, ctx - Math.round(ctx * steadyHit)),
    cacheWrite: 0,
    billedInput: ctx,
    output: avgOut,
  }
  const perStepSavingUsd = calculateStepCost(steadyStep, pPrice) - calculateStepCost(steadyStep, ePrice)
  const breakEvenSteps = perStepSavingUsd > 0
    ? Math.max(1, Math.ceil((outboundColdUsd + warmReturnUsd) / perStepSavingUsd))
    : null
  const reworkAdjustedBreakEvenSteps = (breakEvenSteps !== null && firstPassRate !== null && firstPassRate < 1)
    ? Math.max(breakEvenSteps, Math.ceil(breakEvenSteps / Math.max(0.25, firstPassRate)))
    : breakEvenSteps
  const coldReturnBreakEvenSteps = perStepSavingUsd > 0
    ? Math.max(1, Math.ceil((outboundColdUsd + coldReturnUsd) / perStepSavingUsd))
    : null

  const tier = (isFreeExecutor || blendedRatio >= 8)
    ? 'optimal'
    : (blendedRatio >= 3 ? 'moderate' : 'weak')

  return {
    matched: true,
    mode: 'model-tier',
    tier,
    isFreeExecutor,
    inputRatio,
    outputRatio,
    blendedRatio,
    breakEvenSteps,
    reworkAdjustedBreakEvenSteps,
    coldReturnBreakEvenSteps,
    contextTokens: ctx,
    empirical,
    steadyHitRateUsed: steadyHit,
    avgOutputTokensUsed: avgOut,
    billingMode,
    assumptions: {
      contextTokens: ctx,
      executorDeltaTokens,
      warmReturnUsd,
      coldReturnUsd,
    },
  }
}
