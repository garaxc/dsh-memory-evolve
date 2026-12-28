import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { resolveConfig } from '../lib/index.js'
import { MemoryStore, projectDirFor } from '../lib/store.js'
import { createRecallLayer } from '../lib/recall/index.js'
import { extractUserQuery, formatRecallMessage, installRecallHook } from '../lib/recall/hook.js'
import { summarizeRecall } from '../scripts/recall-report.mjs'

const ID_A = 'aaaaaaaa'
const ID_B = 'bbbbbbbb'
const ID_C = 'cccccccc'
const SEP = '\n§\n'

function tempDir() {
  return mkdtempSync(join(tmpdir(), 'dsh-memory-recall-test-'))
}

function writeTrack(dir, file, entries) {
  const target = join(dir, file)
  mkdirSync(join(target, '..'), { recursive: true })
  writeFileSync(target, entries.join(SEP) + '\n', 'utf8')
}

function writeRecall(dir, name, value) {
  const recallDir = join(dir, 'recall')
  mkdirSync(recallDir, { recursive: true })
  writeFileSync(join(recallDir, name), typeof value === 'string' ? value : JSON.stringify(value, null, 2), 'utf8')
}

function setup({ memory = [], user = [], triggers, links, config = {} } = {}) {
  const dir = tempDir()
  writeTrack(dir, 'MEMORY.md', memory.length > 0 ? memory : [
    `[id:${ID_A}] [2026-12-01] 记忆巡检主条目正文A：巡检时先看原始件再下结论。`,
    `[id:${ID_B}] [2026-12-02] 关联条目正文B：与主条目同属召回层证据。`,
    `[id:${ID_C}] [2026-12-03] 反向条目正文C：被关联条目反过来指向主条目。`,
  ])
  if (user.length > 0) writeTrack(dir, 'USER.md', user)
  if (triggers !== undefined) writeRecall(dir, 'triggers.json', triggers)
  if (links !== undefined) writeRecall(dir, 'links.json', links)
  const resolved = resolveConfig({ memoryDir: dir, ...config })
  const store = new MemoryStore(resolved.memoryDir, resolved)
  const warnings = []
  const log = { warn: (message) => warnings.push(String(message)) }
  const layer = createRecallLayer({ getConfig: () => resolved, store, log })
  return { dir, config: resolved, store, layer, warnings, cleanup: () => rmSync(dir, { recursive: true, force: true }) }
}

const DEFAULT_TRIGGERS = {
  entries: [
    { entryId: ID_A, terms: ['记忆巡检'] },
    { entryId: ID_B, terms: ['关联源'] },
    { entryId: ID_C, terms: ['反向查找'] },
  ],
}
const DEFAULT_LINKS = {
  links: [
    { from: ID_B, to: ID_A },
    { from: ID_C, to: ID_B },
  ],
}

test('recall: triggers match and explicit links expand in both directions', () => {
  const env = setup({ triggers: DEFAULT_TRIGGERS, links: DEFAULT_LINKS })
  try {
    const first = env.layer.retrieve('这里讲记忆巡检怎么做', { agent: { id: 'a' }, turn: 1, step: 1 })
    assert.deepEqual(first.injected.map((item) => item.entryId), [ID_B, ID_A])
    assert.equal(first.injected[0].source, 'link')
    assert.equal(first.injected[1].source, 'trigger')
    assert.match(first.injected[0].excerpt, /关联条目正文B/)
    assert.match(first.injected[1].excerpt, /记忆巡检主条目正文A/)

    // Reverse direction: trigger on B reaches A through the undirected edge.
    const reverse = env.layer.retrieve('关联源在哪', { agent: { id: 'a' }, turn: 1, step: 1 })
    assert.deepEqual(reverse.injected.map((item) => item.entryId), [ID_A, ID_C, ID_B])
    assert.equal(reverse.injected[0].source, 'link')
    assert.equal(reverse.injected[0].reason, `link:${ID_B}`)
    assert.equal(reverse.injected[2].source, 'trigger')
  } finally {
    env.cleanup()
  }
})

test('recall: budget, excerpt cap, maxEntries and truncation are enforced', () => {
  const long = '甲'.repeat(200)
  const env = setup({
    memory: [
      `[id:${ID_A}] [2026-12-01] ${long}`,
      `[id:${ID_B}] [2026-12-02] ${long}`,
      `[id:${ID_C}] [2026-12-03] ${long}`,
    ],
    triggers: { entries: [{ entryId: ID_A, terms: ['巡检'] }] },
    links: { links: [{ from: ID_A, to: ID_B }, { from: ID_A, to: ID_C }] },
    config: { recallMaxEntries: 2, recallExcerptChars: 30, recallBudgetChars: 50 },
  })
  try {
    const result = env.layer.retrieve('巡检', { agent: { id: 'a' }, turn: 2, step: 1 })
    assert.equal(result.injected.length, 2)
    assert.equal(result.injected.reduce((sum, item) => sum + item.excerpt.length, 0), 50)
    assert.ok(result.injected[0].excerpt.length <= 30)
    assert.ok(result.injected[1].excerpt.endsWith('…'))
    assert.equal(result.trace.chars, 50)
    assert.equal(result.trace.matched.length, 3)
    assert.equal(result.trace.matched.filter((item) => item.injected).length, 2)
  } finally {
    env.cleanup()
  }
})

test('recall: every retrieval appends a trace with query hash but no raw query', () => {
  const env = setup({ triggers: DEFAULT_TRIGGERS, links: DEFAULT_LINKS })
  try {
    const raw = '完全无关的一句话 SECRET-QUERY-TEXT'
    const result = env.layer.retrieve(raw, { agent: { id: 'agent-a', session: { id: 'session-a' } }, turn: 3, step: 1 })
    assert.equal(result.injected.length, 0)
    const file = join(env.dir, 'recall', 'trace.jsonl')
    const lines = readFileSync(file, 'utf8').trim().split('\n')
    assert.equal(lines.length, 1)
    const trace = JSON.parse(lines[0])
    assert.equal(trace.sessionId, 'session-a')
    assert.equal(trace.turn, 3)
    assert.equal(trace.step, 1)
    assert.equal(trace.chars, 0)
    assert.deepEqual(trace.matched, [])
    assert.match(trace.queryHash, /^[0-9a-f]{16}$/)
    assert.ok(!lines[0].includes('SECRET-QUERY-TEXT'))

    env.layer.retrieve('记忆巡检', { agent: { id: 'agent-a' }, turn: 4, step: 1 })
    assert.equal(readFileSync(file, 'utf8').trim().split('\n').length, 2)
  } finally {
    env.cleanup()
  }
})

test('recall: malformed sidecar or unresolved id is visible in trace and does not throw', () => {
  const env = setup({
    triggers: { entries: [{ entryId: 'deadbeef', terms: ['幽灵条目'] }] },
    links: '{ bad json',
  })
  try {
    const result = env.layer.retrieve('幽灵条目', { agent: { id: 'a' }, turn: 1, step: 1 })
    assert.equal(result.injected.length, 0)
    assert.deepEqual(result.trace.unresolved, ['deadbeef'])
    assert.equal(result.trace.errors[0].provider, 'link')
    assert.ok(env.warnings.some((line) => line.includes('link')))
  } finally {
    env.cleanup()
  }

  const malformed = setup({ triggers: '{ bad json' })
  try {
    const result = malformed.layer.retrieve('记忆巡检', { agent: { id: 'a' }, turn: 1, step: 1 })
    assert.equal(result.injected.length, 0)
    assert.equal(result.trace.errors[0].provider, 'trigger')
    assert.ok(malformed.warnings.some((line) => line.includes('trigger')))
  } finally {
    malformed.cleanup()
  }
})

test('recall: only current project key entries are visible to key-track candidates', () => {
  const dir = tempDir()
  try {
    const config = resolveConfig({ memoryDir: dir })
    writeTrack(dir, 'MEMORY.md', [])
    const otherAgent = { id: 'other', session: { header: { cwd: '/proj/other' } } }
    const hereAgent = { id: 'here', session: { header: { cwd: '/proj/here' } } }
    const otherDir = projectDirFor(dir, '/proj/other')
    mkdirSync(otherDir, { recursive: true })
    writeFileSync(join(otherDir, 'KEY.md'), `[id:${ID_A}] [2026-12-01] 别的项目专用秘密\n`, 'utf8')
    writeRecall(dir, 'triggers.json', { entries: [{ entryId: ID_A, terms: ['项目秘密'] }] })
    const store = new MemoryStore(config.memoryDir, config)
    const layer = createRecallLayer({ getConfig: () => config, store, log: { warn: () => {} } })

    const outside = layer.retrieve('项目秘密', { agent: hereAgent, turn: 1, step: 1 })
    assert.deepEqual(outside.injected, [])
    assert.deepEqual(outside.trace.unresolved, [ID_A])
    const inside = layer.retrieve('项目秘密', { agent: otherAgent, turn: 1, step: 1 })
    assert.equal(inside.injected.length, 1)
    assert.match(inside.injected[0].excerpt, /别的项目专用秘密/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('recall hook: appends a small plugin message only for direct user text, never re-runs on tool steps', async () => {
  const env = setup({ triggers: DEFAULT_TRIGGERS, links: DEFAULT_LINKS })
  try {
    const listeners = {}
    const ctx = {
      on: (name, handler) => {
        listeners[name] = handler
        return () => {}
      },
      effect: (fn) => fn() ?? (() => {}),
    }
    const dispose = installRecallHook(ctx, { getConfig: () => env.config, store: env.store, log: { warn: () => {} } })
    assert.equal(typeof listeners['agent/pre-step'], 'function')
    const handler = listeners['agent/pre-step']
    const userMsg = { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '请按记忆巡检的判据来' }] }

    const entered = await handler(
      { agent: { id: 'a', session: { id: 's1', header: { cwd: '/proj/x' } } }, turn: 5, step: 1 },
      async () => ({ kind: 'enter', messages: [userMsg] }),
    )
    assert.equal(entered.kind, 'enter')
    assert.equal(entered.messages.length, 2)
    const injected = entered.messages[1]
    assert.equal(injected.source.kind, 'plugin:dsh-memory-evolve')
    const text = injected.content.map((block) => block.text).join('\n')
    assert.match(text, /【记忆召回】/)
    assert.match(text, /记忆巡检主条目正文A/)
    assert.match(text, /关联条目正文B/)
    assert.ok(!text.includes(ID_A), 'entry id stays internal')
    assert.ok(!text.includes(ID_B), 'entry id stays internal')
    assert.equal(readFileSync(join(env.dir, 'recall', 'trace.jsonl'), 'utf8').trim().split('\n').length, 1)

    // A tool-result step carries no direct user message: no recall, no second trace.
    const toolStep = await handler(
      { agent: { id: 'a', session: { id: 's1', header: { cwd: '/proj/x' } } }, turn: 5, step: 2 },
      async () => ({ kind: 'enter', messages: [] }),
    )
    assert.deepEqual(toolStep.messages, [])
    assert.equal(readFileSync(join(env.dir, 'recall', 'trace.jsonl'), 'utf8').trim().split('\n').length, 1)

    // Reject decisions pass through untouched.
    const rejected = { kind: 'reject', reason: 'blocked' }
    assert.equal(await handler({}, async () => rejected), rejected)
    dispose()
  } finally {
    env.cleanup()
  }
})

test('recall helpers: direct-user filtering and no-id message format', () => {
  assert.equal(extractUserQuery([
    { source: { kind: 'user' }, content: [{ type: 'text', text: ' 第一句 ' }] },
    { source: { kind: 'runtime-context' }, content: [{ type: 'text', text: '系统注入' }] },
    { source: { kind: 'user' }, content: [{ type: 'text', text: '第二句' }] },
  ]), '第一句\n第二句')
  assert.equal(extractUserQuery([{ source: { kind: 'plugin:dsh-memory-evolve' }, content: [{ type: 'text', text: '插件注入' }] }]), '')
  const text = formatRecallMessage([{ source: 'trigger', excerpt: '摘要' }, { source: 'link', excerpt: '邻居' }])
  assert.match(text, /触发词：摘要/)
  assert.match(text, /链接：邻居/)
  assert.ok(!text.includes('id:'))
})

test('recall config: defaults enabled and rejects non-positive budgets', () => {
  const dir = tempDir()
  try {
    const config = resolveConfig({ memoryDir: dir })
    assert.equal(config.recallEnabled, true)
    assert.equal(config.recallMaxEntries, 5)
    assert.equal(config.recallExcerptChars, 160)
    assert.equal(config.recallBudgetChars, 600)
    assert.throws(() => resolveConfig({ memoryDir: dir, recallBudgetChars: 0 }), /正数|正整数/)
    assert.throws(() => resolveConfig({ memoryDir: dir, recallMaxEntries: 1.5 }), /正整数/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('recall report: counts calls, hits, chars, provider contribution and dead terms', () => {
  const now = new Date().toISOString()
  const records = [
    {
      ts: now,
      matched: [
        { entryId: ID_A, source: 'link', sources: ['link'], injected: true, reason: `link:${ID_B}` },
        { entryId: ID_B, source: 'trigger', sources: ['trigger'], injected: true, reason: 'trigger:巡检|记忆' },
      ],
      chars: 12,
    },
    { ts: now, matched: [], chars: 0 },
    { ts: '2000-01-01T00:00:00.000Z', matched: [{ entryId: ID_C, source: 'trigger', sources: ['trigger'], injected: true, reason: 'trigger:旧' }], chars: 99 },
  ]
  const summary = summarizeRecall(records, { since: Date.now() - 86400000, triggerTerms: ['巡检', '死词'] })
  assert.equal(summary.calls, 2)
  assert.equal(summary.hitCalls, 1)
  assert.equal(summary.injectedCalls, 1)
  assert.equal(summary.zeroHitCalls, 1)
  assert.equal(summary.charsTotal, 12)
  assert.equal(summary.providers.trigger.candidates, 1)
  assert.equal(summary.providers.link.injected, 1)
  assert.deepEqual(summary.hitTerms, ['巡检', '记忆'])
  assert.deepEqual(summary.deadTerms, ['死词'])
})
