/**
 * dsh-memory-evolve — recall layer.
 *
 * One `retrieve(query, ctx)` entry point fans out to index providers, merges
 * candidates by entry id, budgets excerpts, and writes one append-only trace.
 * First providers: trigger words and explicit one-hop links (bidirectional).
 * Full snapshot injection remains the separate k=infinity strategy.
 *
 * @module dsh-memory-evolve/recall
 */

import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { extractEntryId, legacyIdFor, stripEntryId } from '../sync/entryid.js'
import { gitBranch, parseEntryBranches, stripEntrySummary } from '../store.js'
import { loadLinkSidecar, loadTriggerSidecar } from './sidecar.js'
import { matchTriggers } from './providers/triggers.js'
import { expandLinks } from './providers/links.js'
import { appendRecallTrace } from './trace.js'

const PROVIDER_PRIORITY = { link: 0, trigger: 1 }

function cwdOf(store, agent) {
  if (store !== null && typeof store === 'object' && typeof store.cwdOf === 'function') {
    return store.cwdOf(agent)
  }
  return agent?.session?.header?.cwd
}

function hashQuery(query) {
  const normalized = String(query ?? '').toLowerCase().replace(/\s+/g, ' ').trim()
  return createHash('sha256').update(normalized).digest('hex').slice(0, 16)
}

function collectEntries(config, store, agent) {
  const result = new Map()
  const errors = []
  for (const track of ['memory', 'user', 'key']) {
    if (track === 'key' && (cwdOf(store, agent) ?? '') === '') continue
    let entries
    try {
      entries = store.entriesOf(track, agent)
    } catch (error) {
      errors.push({ provider: `store:${track}`, message: error?.message ?? String(error) })
      continue
    }
    if (!Array.isArray(entries)) continue
    let visible = entries
    if (track === 'key' && config.keyBranchFilter !== false) {
      const branch = gitBranch(cwdOf(store, agent) ?? '')
      if (branch !== undefined) {
        visible = entries.filter((entry) => {
          const scope = parseEntryBranches(entry)
          return scope === null || scope.includes(branch)
        })
      }
    }
    for (const entry of visible) {
      const id = extractEntryId(entry) ?? legacyIdFor(entry)
      if (!result.has(id)) result.set(id, { id, entry, track })
    }
  }
  return { entries: result, errors }
}

function excerptOf(entry, maxChars) {
  let text = stripEntrySummary(stripEntryId(entry)).replace(/\s+/g, ' ').trim()
  text = text.replace(/<\/?system-reminder[^>]*>/gi, '')
  if (maxChars <= 0) return ''
  if (text.length <= maxChars) return text
  return text.slice(0, Math.max(0, maxChars - 1)).trimEnd() + '…'
}

function mergeCandidates(found) {
  const merged = new Map()
  for (const candidate of found) {
    const existing = merged.get(candidate.entryId)
    if (existing === undefined) {
      merged.set(candidate.entryId, {
        entryId: candidate.entryId,
        sources: [candidate.source],
        source: candidate.source,
        score: candidate.score,
        reasons: candidate.reason === undefined ? [] : [candidate.reason],
        matchedTerms: candidate.matchedTerms ? [...candidate.matchedTerms] : [],
      })
      continue
    }
    if (!existing.sources.includes(candidate.source)) existing.sources.push(candidate.source)
    for (const term of candidate.matchedTerms ?? []) {
      if (!existing.matchedTerms.includes(term)) existing.matchedTerms.push(term)
    }
    if (candidate.reason !== undefined && !existing.reasons.includes(candidate.reason)) existing.reasons.push(candidate.reason)
    const better = PROVIDER_PRIORITY[candidate.source] < PROVIDER_PRIORITY[existing.source]
      || (candidate.source === existing.source && candidate.score > existing.score)
    if (better) {
      existing.source = candidate.source
      existing.score = candidate.score
    }
  }
  return [...merged.values()].map((candidate) => ({
    ...candidate,
    reason: candidate.reasons.join('; '),
  }))
}

/**
 * Build a recall layer bound to a store and a runtime config getter.
 * @param {object} options
 * @param {() => object} options.getConfig - returns the active plugin config.
 * @param {object} options.store - MemoryStore.
 * @param {Pick<Console, 'warn'>} [options.log] - warning sink.
 */
export function createRecallLayer({ getConfig, store, log = console }) {
  /**
   * Retrieve one turn's memory candidates and record the trace.
   * @param {string} query - direct user message text; never persisted in trace.
   * @param {{ agent?: object, sessionId?: string, turn?: number, step?: number }} [call]
   * @returns {{ injected: Array<{ entryId: string, excerpt: string, source: string, sources: string[], reason?: string }>, trace: object }}
   */
  function retrieve(query, call = {}) {
    const config = getConfig()
    const started = Date.now()
    const recallDir = join(config.memoryDir, 'recall')
    const errors = []
    const { entries, errors: storeErrors } = collectEntries(config, store, call.agent)
    errors.push(...storeErrors)
    let candidates = []
    let seedIds = []

    try {
      const triggers = loadTriggerSidecar(join(recallDir, 'triggers.json'))
      const matched = matchTriggers(query, triggers)
      candidates.push(...matched)
      seedIds = [...new Set(matched.map((candidate) => candidate.entryId))]
    } catch (error) {
      errors.push({ provider: 'trigger', message: error?.message ?? String(error) })
    }
    try {
      const links = loadLinkSidecar(join(recallDir, 'links.json'))
      candidates.push(...expandLinks(seedIds, links))
    } catch (error) {
      errors.push({ provider: 'link', message: error?.message ?? String(error) })
    }

    const unresolved = []
    candidates = candidates.filter((candidate) => {
      if (entries.has(candidate.entryId)) return true
      unresolved.push(candidate.entryId)
      return false
    })
    const merged = mergeCandidates(candidates)
    merged.sort((a, b) => {
      const priority = PROVIDER_PRIORITY[a.source] - PROVIDER_PRIORITY[b.source]
      return priority !== 0 ? priority : b.score - a.score || a.entryId.localeCompare(b.entryId)
    })

    const budget = Number.isFinite(config.recallBudgetChars) ? config.recallBudgetChars : 600
    const maxEntries = Number.isFinite(config.recallMaxEntries) ? config.recallMaxEntries : 5
    const excerptLimit = Number.isFinite(config.recallExcerptChars) ? config.recallExcerptChars : 160
    let remaining = budget
    const injected = []
    for (const candidate of merged) {
      if (injected.length >= maxEntries || remaining <= 0) break
      const { entry } = entries.get(candidate.entryId)
      const excerpt = excerptOf(entry, Math.min(excerptLimit, remaining))
      if (excerpt === '') continue
      candidate.injected = true
      candidate.chars = excerpt.length
      injected.push({
        entryId: candidate.entryId,
        excerpt,
        source: candidate.source,
        sources: candidate.sources,
        reason: candidate.reason,
      })
      remaining -= excerpt.length
    }

    const trace = {
      ts: new Date(started).toISOString(),
      sessionId: call.sessionId ?? call.agent?.session?.id ?? call.agent?.session?.header?.id ?? call.agent?.id ?? '',
      turn: call.turn ?? null,
      step: call.step ?? null,
      queryHash: hashQuery(query),
      matched: merged.map((candidate) => ({
        entryId: candidate.entryId,
        source: candidate.source,
        sources: candidate.sources,
        score: Number(candidate.score.toFixed(4)),
        reason: candidate.reason,
        injected: candidate.injected === true,
        chars: candidate.chars ?? 0,
      })),
      chars: injected.reduce((sum, item) => sum + item.excerpt.length, 0),
      elapsedMs: Math.max(0, Date.now() - started),
    }
    if (unresolved.length > 0) trace.unresolved = [...new Set(unresolved)]
    if (errors.length > 0) trace.errors = errors

    const traceError = appendRecallTrace(join(recallDir, 'trace.jsonl'), trace)
    if (traceError !== null) {
      trace.traceError = traceError
      log.warn(`[memory-evolve] recall trace 写入失败（检索结果不受影响）：${traceError}`)
    }
    for (const item of errors) {
      log.warn(`[memory-evolve] recall provider ${item.provider} 失败：${item.message}`)
    }
    return { injected, trace }
  }

  return { retrieve }
}

export { appendRecallTrace }
