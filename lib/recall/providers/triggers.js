/**
 * Trigger-word recall provider. Pure string matching over manually maintained
 * sidecar metadata; deterministic and zero model cost.
 *
 * @module dsh-memory-evolve/recall/providers/triggers
 */

/**
 * Match configured trigger terms against the current direct user input.
 * @param {string} query - direct user message text.
 * @param {{ entries: Array<{ entryId: string, terms: string[] }> }} sidecar
 * @returns {Array<{ entryId: string, source: 'trigger', score: number, reason: string, matchedTerms: string[] }>}
 */
export function matchTriggers(query, sidecar) {
  const text = String(query ?? '').toLowerCase()
  if (text.trim() === '') return []
  const out = []
  for (const row of sidecar?.entries ?? []) {
    const matchedTerms = []
    let longest = 0
    for (const term of row.terms) {
      if (term !== '' && text.includes(term)) {
        matchedTerms.push(term)
        longest = Math.max(longest, term.length)
      }
    }
    if (matchedTerms.length === 0) continue
    out.push({
      entryId: row.entryId,
      source: 'trigger',
      score: Math.min(0.9, 0.5 + longest / 100),
      reason: `trigger:${matchedTerms.join('|')}`,
      matchedTerms,
    })
  }
  return out
}
