#!/usr/bin/env node
/**
 * Summarize the recall trace for the weekly memory inspection.
 *
 * Usage:
 *   node scripts/recall-report.mjs [--days 7] [--trace <file>] [--json]
 *
 * Default trace: <DSH_HOME or ~/.dsh>/memories/recall/trace.jsonl
 */

import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { loadTriggerSidecar } from '../lib/recall/sidecar.js'

/**
 * Summarize parsed trace records.
 * @param {object[]} records - trace objects.
 * @param {{ since?: number, triggerTerms?: string[] }} [options]
 */
export function summarizeRecall(records, { since = 0, triggerTerms = [] } = {}) {
  const kept = records.filter((record) => {
    const ts = Date.parse(record?.ts ?? '')
    return Number.isFinite(ts) && ts >= since
  })
  const providers = { trigger: { candidates: 0, injected: 0 }, link: { candidates: 0, injected: 0 } }
  const uniqueMatched = new Set()
  const hitTerms = new Set()
  const unresolved = new Set()
  let hitCalls = 0
  let injectedCalls = 0
  let charsTotal = 0
  let charsMax = 0
  let errorRecords = 0
  let lastTs = null
  for (const record of kept) {
    const matched = Array.isArray(record.matched) ? record.matched : []
    if (matched.length > 0) hitCalls += 1
    const injected = matched.filter((item) => item?.injected === true)
    if (injected.length > 0) injectedCalls += 1
    const chars = Number.isFinite(record.chars) ? record.chars : 0
    charsTotal += chars
    charsMax = Math.max(charsMax, chars)
    if (record.ts && (lastTs === null || record.ts > lastTs)) lastTs = record.ts
    if ((Array.isArray(record.errors) && record.errors.length > 0) || record.traceError) errorRecords += 1
    for (const id of Array.isArray(record.unresolved) ? record.unresolved : []) unresolved.add(id)
    for (const candidate of matched) {
      uniqueMatched.add(candidate.entryId)
      const sources = Array.isArray(candidate.sources) ? candidate.sources : [candidate.source]
      for (const source of sources) {
        if (!providers[source]) providers[source] = { candidates: 0, injected: 0 }
        providers[source].candidates += 1
        if (candidate.injected === true) providers[source].injected += 1
      }
      const reason = String(candidate.reason ?? '')
      for (const match of reason.matchAll(/trigger:([^;]+)/g)) {
        for (const term of match[1].split('|')) {
          if (term.trim() !== '') hitTerms.add(term.trim().toLowerCase())
        }
      }
    }
  }
  const configuredTerms = [...new Set(triggerTerms.map((term) => String(term).trim().toLowerCase()).filter(Boolean))]
  const deadTerms = configuredTerms.filter((term) => !hitTerms.has(term))
  return {
    calls: kept.length,
    hitCalls,
    injectedCalls,
    zeroHitCalls: kept.length - hitCalls,
    charsTotal,
    charsMax,
    charsAvg: kept.length === 0 ? 0 : Math.round(charsTotal / kept.length),
    providers,
    uniqueMatched: uniqueMatched.size,
    hitTerms: [...hitTerms].sort(),
    deadTerms,
    unresolved: [...unresolved].sort(),
    errorRecords,
    lastTs,
  }
}

function parseArgs(argv) {
  const out = {
    days: 7,
    trace: join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'memories', 'recall', 'trace.jsonl'),
    json: false,
  }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--json') out.json = true
    else if (arg === '--days' || arg === '--trace') {
      const value = argv[i + 1]
      if (value === undefined) throw new Error(`${arg} requires a value`)
      i += 1
      if (arg === '--days') {
        out.days = Number(value)
        if (!Number.isFinite(out.days) || out.days <= 0) throw new Error('--days must be a positive number')
      } else out.trace = value
    } else throw new Error(`unknown argument: ${arg}`)
  }
  return out
}

function renderText(summary, days) {
  const lines = [
    `记忆召回读数（最近 ${days} 天）：调用 ${summary.calls} | 命中 ${summary.hitCalls} | 注入 ${summary.injectedCalls} | 零命中 ${summary.zeroHitCalls}`,
    `  注入字符 ${summary.charsTotal}（均 ${summary.charsAvg}/调用，最大 ${summary.charsMax}）`,
    `  来源：trigger 候选 ${summary.providers.trigger?.candidates ?? 0} / 注入 ${summary.providers.trigger?.injected ?? 0}；link 候选 ${summary.providers.link?.candidates ?? 0} / 注入 ${summary.providers.link?.injected ?? 0}`,
    `  唯一命中条目 ${summary.uniqueMatched} | 命中的触发词：${summary.hitTerms.length > 0 ? summary.hitTerms.join('、') : '无'}`,
  ]
  if (summary.deadTerms.length > 0) lines.push(`  未命中触发词：${summary.deadTerms.join('、')}`)
  if (summary.unresolved.length > 0) lines.push(`  未解析条目 id：${summary.unresolved.join('、')}`)
  if (summary.errorRecords > 0) lines.push(`  含错误的 trace：${summary.errorRecords}`)
  if (summary.lastTs !== null) lines.push(`  最近一次：${summary.lastTs}`)
  return lines.join('\n')
}

if (process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1]) {
  try {
    const args = parseArgs(process.argv.slice(2))
    const since = Date.now() - args.days * 86400000
    let text = ''
    try {
      text = readFileSync(args.trace, 'utf8')
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error
    }
    const records = []
    for (const line of text.split('\n')) {
      if (line.trim() === '') continue
      try {
        const record = JSON.parse(line)
        if (record !== null && typeof record === 'object') records.push(record)
      } catch {
        // Malformed trace lines are skipped in the summary; callers can inspect the file.
      }
    }
    let triggerTerms = []
    try {
      triggerTerms = loadTriggerSidecar(join(dirname(args.trace), 'triggers.json')).entries.flatMap((entry) => entry.terms)
    } catch (error) {
      if (args.json) console.error(String(error?.message ?? error))
    }
    const summary = summarizeRecall(records, { since, triggerTerms })
    console.log(args.json ? JSON.stringify(summary, null, 2) : renderText(summary, args.days))
  } catch (error) {
    console.error(`recall-report: ${error?.message ?? String(error)}`)
    process.exitCode = 1
  }
}
