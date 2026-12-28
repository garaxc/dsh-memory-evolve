/**
 * Append-only recall trace. One JSON object per retrieval call; no raw user
 * query is written (only its hash), so review needs the session log for text.
 *
 * @module dsh-memory-evolve/recall/trace
 */

import { appendFileSync, mkdirSync } from 'node:fs'
import { dirname } from 'node:path'

/**
 * Append one trace record.
 * @param {string} file - absolute JSONL path.
 * @param {object} trace - trace record.
 * @returns {string | null} error message when the append failed.
 */
export function appendRecallTrace(file, trace) {
  try {
    mkdirSync(dirname(file), { recursive: true })
    appendFileSync(file, JSON.stringify(trace) + '\n', 'utf8')
    return null
  } catch (error) {
    return error?.message ?? String(error)
  }
}
