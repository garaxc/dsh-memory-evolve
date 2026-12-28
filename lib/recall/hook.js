/**
 * Host wiring for the recall layer. Runs inside the required `agent/pre-step`
 * path for every model call, but only retrieves when that step carries a
 * direct user message. A hit is appended as a small plugin-sourced user
 * message; the large runtime-context snapshot stays byte-stable.
 *
 * @module dsh-memory-evolve/recall/hook
 */

import { randomUUID } from 'node:crypto'
import { PLUGIN_SOURCE_KIND } from '../coi/source.js'
import { createRecallLayer } from './index.js'

/**
 * Extract direct human prompt text from the messages claimed for one step.
 * Plugin/runtime-context injections are excluded.
 * @param {Array<object>} messages - messages entering the step.
 * @returns {string} combined direct user text, empty when none.
 */
export function extractUserQuery(messages) {
  const texts = []
  for (const message of Array.isArray(messages) ? messages : []) {
    if (message?.source?.kind !== 'user') continue
    const content = Array.isArray(message.content) ? message.content : []
    const joined = content
      .filter((block) => block?.type === 'text' && typeof block.text === 'string')
      .map((block) => block.text)
      .join('\n')
      .trim()
    if (joined !== '') texts.push(joined)
  }
  return texts.join('\n').trim()
}

/**
 * Render recalled excerpts for the model. Entry ids stay internal (matching
 * the snapshot's rule that canonical ids are not exposed in prompt text).
 * @param {Array<{ excerpt: string, source: string }>} injected
 * @returns {string}
 */
export function formatRecallMessage(injected) {
  const rows = injected.map((item) => `- ${item.source === 'link' ? '链接' : '触发词'}：${item.excerpt}`)
  return `【记忆召回】以下条目由触发词或显式链接自动匹配，供本轮参考：\n${rows.join('\n')}`
}

/**
 * Install the recall pre-step hook.
 * @param {object} ctx - plugin context.
 * @param {object} options
 * @param {() => object} options.getConfig - active config getter.
 * @param {object} options.store - MemoryStore.
 * @param {(agent: object) => boolean} [options.shouldSkip] - per-agent skip gate.
 * @param {Console} [options.log] - warning sink.
 * @returns {() => void} effect disposer.
 */
export function installRecallHook(ctx, { getConfig, store, shouldSkip = () => false, log = console }) {
  const layer = createRecallLayer({ getConfig, store, log })
  return ctx.effect(() => ctx.on('agent/pre-step', async (payload, next) => {
    const decision = await next()
    if (decision?.kind !== 'enter') return decision
    const config = getConfig()
    if (config.recallEnabled === false) return decision
    let query
    try {
      query = extractUserQuery(decision.messages)
    } catch (error) {
      log.warn(`[memory-evolve] recall query 读取失败：${error?.message ?? String(error)}`)
      return decision
    }
    if (query === '') return decision
    try {
      if (shouldSkip(payload.agent)) return decision
      const result = layer.retrieve(query, {
        agent: payload.agent,
        sessionId: payload.agent?.session?.id ?? payload.agent?.session?.header?.id ?? payload.agent?.id,
        turn: payload.turn,
        step: payload.step,
      })
      if (result.injected.length === 0) return decision
      return {
        ...decision,
        messages: [
          ...decision.messages,
          {
            role: 'user',
            id: randomUUID(),
            content: [{ type: 'text', text: formatRecallMessage(result.injected) }],
            source: { kind: PLUGIN_SOURCE_KIND },
          },
        ],
      }
    } catch (error) {
      log.warn(`[memory-evolve] recall 执行失败（已跳过，不影响本轮）：${error?.message ?? String(error)}`)
      return decision
    }
  }), 'dsh-memory-evolve: recall pre-step')
}
