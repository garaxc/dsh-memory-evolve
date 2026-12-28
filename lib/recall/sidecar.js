/**
 * dsh-memory-evolve — recall sidecar files.
 *
 * Sidecars live under `<memoryDir>/recall/` and never touch canonical memory
 * entries. Missing files mean "no configured metadata"; malformed files throw
 * so the caller can surface the error in both the warning log and the trace
 * instead of silently dropping the provider.
 *
 * @module dsh-memory-evolve/recall/sidecar
 */

import { readFileSync } from 'node:fs'

const ENTRY_ID_RE = /^[0-9a-f]{8}$/

/**
 * Read and parse one JSON sidecar. A missing file returns null.
 * @param {string} file - absolute sidecar path.
 * @returns {unknown | null}
 */
export function readSidecar(file) {
  let text
  try {
    text = readFileSync(file, 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') return null
    throw new Error(`recall sidecar ${file}: ${error?.message ?? String(error)}`)
  }
  try {
    return JSON.parse(text)
  } catch (error) {
    throw new Error(`recall sidecar ${file}: ${error?.message ?? String(error)}`)
  }
}

/**
 * Validate an entry id field in a sidecar.
 * @param {unknown} value - raw value.
 * @param {string} where - location for the error message.
 * @returns {string} eight lowercase hex characters.
 */
export function sidecarEntryId(value, where) {
  if (typeof value !== 'string' || !ENTRY_ID_RE.test(value)) {
    throw new Error(`recall sidecar ${where}: entry id must be 8 lowercase hex characters`)
  }
  return value
}

/**
 * Load `<recallDir>/triggers.json`:
 * `{ "entries": [{ "entryId": "1234abcd", "terms": ["phrase"] }] }`.
 * @param {string} file - absolute path.
 * @returns {{ entries: Array<{ entryId: string, terms: string[] }> }}
 */
export function loadTriggerSidecar(file) {
  const raw = readSidecar(file)
  if (raw === null) return { entries: [] }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw) || !Array.isArray(raw.entries)) {
    throw new Error(`recall sidecar ${file}: expected { entries: [...] }`)
  }
  const entries = raw.entries.map((row, index) => {
    const where = `${file} entries[${index}]`
    if (row === null || typeof row !== 'object' || Array.isArray(row)) {
      throw new Error(`recall sidecar ${where}: expected an object`)
    }
    const entryId = sidecarEntryId(row.entryId, `${where}.entryId`)
    if (!Array.isArray(row.terms) || row.terms.length === 0) {
      throw new Error(`recall sidecar ${where}.terms: expected a non-empty string array`)
    }
    const terms = []
    for (const term of row.terms) {
      if (typeof term !== 'string' || term.trim() === '') {
        throw new Error(`recall sidecar ${where}.terms: every term must be a non-empty string`)
      }
      const clean = term.trim().toLowerCase()
      if (!terms.includes(clean)) terms.push(clean)
    }
    return { entryId, terms }
  })
  return { entries }
}

/**
 * Load `<recallDir>/links.json`:
 * `{ "links": [{ "from": "1234abcd", "to": "5678ef01" }] }`.
 * Links are undirected for retrieval.
 * @param {string} file - absolute path.
 * @returns {{ links: Array<{ from: string, to: string }> }}
 */
export function loadLinkSidecar(file) {
  const raw = readSidecar(file)
  if (raw === null) return { links: [] }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw) || !Array.isArray(raw.links)) {
    throw new Error(`recall sidecar ${file}: expected { links: [...] }`)
  }
  const links = raw.links.map((row, index) => {
    const where = `${file} links[${index}]`
    if (row === null || typeof row !== 'object' || Array.isArray(row)) {
      throw new Error(`recall sidecar ${where}: expected an object`)
    }
    return {
      from: sidecarEntryId(row.from, `${where}.from`),
      to: sidecarEntryId(row.to, `${where}.to`),
    }
  })
  return { links }
}
