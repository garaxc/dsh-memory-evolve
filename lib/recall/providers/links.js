/**
 * Explicit-link recall provider. Expands one undirected hop from entries
 * already selected by another provider; links never seed themselves.
 *
 * @module dsh-memory-evolve/recall/providers/links
 */

/**
 * Return linked neighbours for the given seed entry ids.
 * @param {string[]} seedIds - entry ids already matched by recall.
 * @param {{ links: Array<{ from: string, to: string }> }} sidecar
 * @returns {Array<{ entryId: string, source: 'link', score: number, reason: string, via: string }>}
 */
export function expandLinks(seedIds, sidecar) {
  const seeds = new Set(seedIds)
  if (seeds.size === 0) return []
  const adjacency = new Map()
  const connect = (a, b) => {
    if (!adjacency.has(a)) adjacency.set(a, new Set())
    adjacency.get(a).add(b)
  }
  for (const link of sidecar?.links ?? []) {
    connect(link.from, link.to)
    connect(link.to, link.from)
  }
  const out = []
  for (const seed of seeds) {
    for (const neighbour of adjacency.get(seed) ?? []) {
      if (neighbour === seed || seeds.has(neighbour)) continue
      out.push({
        entryId: neighbour,
        source: 'link',
        score: 0.95,
        reason: `link:${seed}`,
        via: seed,
      })
    }
  }
  return out
}
