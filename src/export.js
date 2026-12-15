/**
 * Deterministic JSON / CSV telemetry & cost-audit report exporter.
 * Zero host dependencies; safe for both RPC responses and CLI output.
 */
import { readFileSync } from 'node:fs'

const PKG_VERSION = (() => {
  try {
    return JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version || '0.0.0'
  } catch {
    return '0.0.0'
  }
})()

export function csvEscape(val) {
  if (val === null || val === undefined) return ''
  const str = String(val)
  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`
  }
  return str
}

function fmtRouteShort(r) {
  if (!r || !r.model) return ''
  return r.provider ? `${r.provider}/${r.model}` : r.model
}

function fmtNum(v, digits = 4) {
  return typeof v === 'number' && Number.isFinite(v) ? Number(v.toFixed(digits)) : ''
}

export function exportTelemetryReport({
  format = 'json',
  scope = 'all',
  sessionId = '',
  impact = null,
  sessions = [],
  sessionDetail = null,
  observationHealth = null,
} = {}) {
  const fmt = String(format || 'json').trim().toLowerCase() === 'csv' ? 'csv' : 'json'
  const exportedAt = new Date().toISOString()
  const safeSid = String(sessionId || '').replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 48)

  if (fmt === 'csv') {
    if (scope === 'session' && sessionDetail) {
      const headers = [
        'ts',
        'turn',
        'step',
        'role',
        'provider',
        'model',
        'billingMode',
        'billedInput',
        'uncachedInput',
        'cacheRead',
        'cacheWrite',
        'output',
        'cacheHitRate',
        'durationMs',
      ]
      const billingMode = sessionDetail.billingMode || 'api'
      const lines = [headers.join(',')]
      for (const st of (sessionDetail.steps || [])) {
        lines.push([
          st.ts ? new Date(st.ts).toISOString() : '',
          st.turn ?? '',
          st.step ?? '',
          st.role || '',
          st.provider || '',
          st.model || '',
          billingMode,
          st.billedInput ?? 0,
          st.uncachedInput ?? 0,
          st.cacheRead ?? 0,
          st.cacheWrite ?? 0,
          st.output ?? 0,
          fmtNum(st.cacheHitRate, 4),
          st.durationMs ?? 0,
        ].map(csvEscape).join(','))
      }
      return {
        ok: true,
        format: 'csv',
        filename: `dsh-orchestrator-${safeSid || 'session'}.csv`,
        mimeType: 'text/csv;charset=utf-8',
        content: lines.join('\n'),
      }
    }

    const headers = [
      'sessionId',
      'updatedAt',
      'planner',
      'executor',
      'billingMode',
      'steps',
      'executorSteps',
      'offloadRate',
      'completedTurns',
      'firstPassRate',
      'actualUsd',
      'plannerOnlyUsd',
      'switchTaxUsd',
      'orchestrationTaxUsd',
      'savedUsd',
      // Legacy CSV column name retained for backward compatibility; equals `actualUsd / completedTurns` (blank when `completedTurns === 0`; USD spend still accumulates).
      // `completedTurns` excludes zero-handoff `self` turns and unverified (`paused`/`partial`/aborted) contract turns: non-pure-`self` turns entering contract execution require `deliver_done` (`verified`), whereas legacy-path turns (including fallback when `contractMode: "on"` does not activate) count finalized non-`self` turns without external acceptance guarantee. CSV and per-session RPC expose `costPerPassedTurn`; `impact` JSON exposes both `costPerCompletedTurn` and `costPerPassedTurn`.
      'costPerPassedTurn',
    ]
    const lines = [headers.join(',')]
    for (const s of (sessions || [])) {
      const tel = s.telemetry || null
      const sav = s.savings || null
      const completed = s.completedTurns || 0
      const fpRate = completed > 0 ? (s.firstPassTurns || 0) / completed : null
      lines.push([
        s.sessionId || '',
        s.updatedAt ? new Date(s.updatedAt).toISOString() : '',
        fmtRouteShort(s.planner),
        fmtRouteShort(s.executor),
        s.billingMode || 'api',
        tel?.stepCount ?? 0,
        tel?.byRole?.executor?.stepCount ?? 0,
        fmtNum(tel?.executorOffloadRate, 4),
        completed,
        fmtNum(fpRate, 4),
        fmtNum(sav?.actualUsd, 4),
        fmtNum(sav?.plannerOnlyUsd, 4),
        fmtNum(sav?.switchTaxUsd, 4),
        fmtNum(sav?.orchestrationTaxUsd, 4),
        fmtNum(sav?.savedUsd, 4),
        fmtNum(s.costPerPassedTurn, 4),
      ].map(csvEscape).join(','))
    }
    return {
      ok: true,
      format: 'csv',
      filename: 'dsh-orchestrator-report.csv',
      mimeType: 'text/csv;charset=utf-8',
      content: lines.join('\n'),
    }
  }

  const payload = scope === 'session' && sessionDetail
    ? {
        version: PKG_VERSION,
        exportedAt,
        scope: 'session',
        sessionId,
        session: sessionDetail,
        ...(observationHealth ? { observationHealth } : {}),
      }
    : {
        version: PKG_VERSION,
        exportedAt,
        scope: 'all',
        impact,
        sessions,
        ...(observationHealth ? { observationHealth } : {}),
      }

  return {
    ok: true,
    format: 'json',
    filename: scope === 'session' && safeSid
      ? `dsh-orchestrator-${safeSid}.json`
      : 'dsh-orchestrator-report.json',
    mimeType: 'application/json;charset=utf-8',
    content: JSON.stringify(payload, null, 2),
  }
}
