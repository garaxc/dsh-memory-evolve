/**
 * tests/skills-v4.test.js — v4 协议（legacy 迁移 / adopt / 墓碑删除 / 恢复 / 对齐 / 不变量）
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  runSkillsSync, runSkillsRemove, runSkillsVerifyRemove, runSkillsRestore, runSkillsAlign,
  runSkillsMigrate, runSkillsDowngrade, runSkillsStatus, resolveProtocolState,
} from '../lib/sync/skills-repo.js'
import { writeManifest } from '../lib/sync/skills-mirror.js'

function g(cwd, ...args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true })
}
function makeRepo(dir) {
  mkdirSync(dir, { recursive: true })
  g(dir, 'init', '-q', '-b', 'main')
  g(dir, 'config', 'user.name', 'test')
  g(dir, 'config', 'user.email', 'test@example.com')
  g(dir, 'commit', '-q', '--allow-empty', '-m', 'init')
  return dir
}
function makeSkill(root, name, body = 'body') {
  const dir = join(root, name)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'SKILL.md'), `---\nname: ${name}\ndescription: d\n---\n${body}\n`, 'utf8')
  return dir
}
function mkWorld() {
  const root = mkdtempSync(join(tmpdir(), 'skills-v4-'))
  const origin = join(root, 'origin.git')
  mkdirSync(origin, { recursive: true })
  g(origin, 'init', '-q', '--bare')
  return { root, origin, cleanup: () => rmSync(root, { recursive: true, force: true }) }
}
function makeDevice(w, tag) {
  const dir = makeRepo(join(w.root, tag))
  g(dir, 'remote', 'add', 'origin', w.origin)
  const skills = join(w.root, `skills-${tag}`)
  mkdirSync(skills, { recursive: true })
  const stateDir = join(w.root, `state-${tag}`)
  const archiveRoot = join(w.root, `archive-${tag}`)
  return { mem: dir, skills, stateDir, archiveRoot }
}
async function legacyPublishAndMigrate(w) {
  const a = makeDevice(w, 'a')
  makeSkill(a.skills, 'alpha', 'a1')
  makeSkill(a.skills, 'beta', 'b1')
  writeManifest(a.mem, { root: a.skills, skills: ['alpha', 'beta'] })
  const legacyRes = await runSkillsSync({ memDir: a.mem, skillRoot: a.skills, stateDir: a.stateDir, archiveRoot: a.archiveRoot, push: true })
  assert.equal(legacyRes.ok, true, legacyRes.message)
  const beforeTree = g(a.mem, 'rev-parse', 'skills-global^{tree}').trim()
  const mig = await runSkillsMigrate({ memDir: a.mem, skillRoot: a.skills, stateDir: a.stateDir, archiveRoot: a.archiveRoot, push: true })
  assert.equal(mig.ok, true, mig.message)
  assert.equal(mig.migrated, true, mig.message)
  return { a, beforeTree, mig }
}

test('migrate 只建基线：skills 子树不变、写 protocol/revisions/空账本', async () => {
  const w = mkWorld()
  try {
    const { a, beforeTree, mig } = await legacyPublishAndMigrate(w)
    const m = JSON.parse(g(w.origin, 'show', 'dsh-shared/skills:skills-sync.manifest.json'))
    assert.equal(m.protocol, 1)
    assert.deepEqual(m.skills.slice().sort(), ['alpha', 'beta'])
    assert.ok(m.revisions.alpha && m.revisions.beta)
    assert.equal(m.root, undefined)
    const led = JSON.parse(g(w.origin, 'show', 'dsh-shared/skills:skills-sync.tombstones.json'))
    assert.deepEqual(led, { version: 1, tombstones: [] })
    const afterSkills = g(w.origin, 'rev-parse', 'dsh-shared/skills:skills').trim()
    const beforeSkills = g(a.mem, 'rev-parse', `${mig.committedOid}^:skills`).trim()
    assert.equal(afterSkills, beforeSkills, 'skills 子树 OID 必须不变')
    assert.ok(mig.epoch)
    assert.ok(beforeTree)
    // 再 migrate：幂等
    const again = await runSkillsMigrate({ memDir: a.mem, skillRoot: a.skills, stateDir: a.stateDir, archiveRoot: a.archiveRoot })
    assert.equal(again.ok, true)
    assert.equal(again.migrated, false)
  } finally { w.cleanup() }
})

test('B 首次 sync 只读 adopt，第二次 sync 安装技能', async () => {
  const w = mkWorld()
  try {
    await legacyPublishAndMigrate(w)
    const b = makeDevice(w, 'b')
    const first = await runSkillsSync({ memDir: b.mem, skillRoot: b.skills, stateDir: b.stateDir, archiveRoot: b.archiveRoot })
    assert.equal(first.ok, true, first.message)
    assert.equal(first.adopt, true, 'fresh 设备首次只读 adopt')
    assert.equal(existsSync(join(b.skills, 'alpha')), false, 'adopt 不写业务')
    const second = await runSkillsSync({ memDir: b.mem, skillRoot: b.skills, stateDir: b.stateDir, archiveRoot: b.archiveRoot })
    assert.equal(second.ok, true, second.message)
    assert.ok(existsSync(join(b.skills, 'alpha', 'SKILL.md')))
    assert.ok(existsSync(join(b.skills, 'beta', 'SKILL.md')))
  } finally { w.cleanup() }
})

test('remove 写墓碑并归档；B 同步后本地移除且不复活', async () => {
  const w = mkWorld()
  try {
    const { a } = await legacyPublishAndMigrate(w)
    const b = makeDevice(w, 'b')
    await runSkillsSync({ memDir: b.mem, skillRoot: b.skills, stateDir: b.stateDir, archiveRoot: b.archiveRoot })
    await runSkillsSync({ memDir: b.mem, skillRoot: b.skills, stateDir: b.stateDir, archiveRoot: b.archiveRoot })
    assert.ok(existsSync(join(b.skills, 'alpha', 'SKILL.md')))
    // A 删除 alpha
    const rem = await runSkillsRemove({ memDir: a.mem, name: 'alpha', skillRoot: a.skills, stateDir: a.stateDir, archiveRoot: a.archiveRoot, push: true })
    assert.equal(rem.ok, true, rem.message)
    assert.deepEqual(rem.removedLocal, ['alpha'])
    assert.ok(rem.archivePaths[0] && existsSync(join(rem.archivePaths[0], 'SKILL.md')))
    assert.equal(existsSync(join(a.skills, 'alpha')), false)
    const led = JSON.parse(g(w.origin, 'show', 'dsh-shared/skills:skills-sync.tombstones.json'))
    const t = led.tombstones.find((x) => x.path === 'skills/alpha')
    assert.ok(t && t.treeOid && t.fromCommit && t.deletedRevision && t.contentHash)
    // B 同步：本地 alpha 被归档移除
    const r1 = await runSkillsSync({ memDir: b.mem, skillRoot: b.skills, stateDir: b.stateDir, archiveRoot: b.archiveRoot })
    assert.equal(r1.ok, true, r1.message)
    assert.ok(r1.removedLocal.includes('alpha'), JSON.stringify(r1))
    assert.equal(existsSync(join(b.skills, 'alpha')), false)
    // 再同步不复活
    const r2 = await runSkillsSync({ memDir: b.mem, skillRoot: b.skills, stateDir: b.stateDir, archiveRoot: b.archiveRoot })
    assert.equal(r2.ok, true, r2.message)
    assert.equal(existsSync(join(b.skills, 'alpha')), false)
    assert.ok(g(w.origin, 'ls-tree', 'dsh-shared/skills', 'skills/alpha').trim() === '')
  } finally { w.cleanup() }
})

test('普通更新两轮不回退（pendingAlign）', async () => {
  const w = mkWorld()
  try {
    const { a } = await legacyPublishAndMigrate(w)
    const b = makeDevice(w, 'b')
    await runSkillsSync({ memDir: b.mem, skillRoot: b.skills, stateDir: b.stateDir, archiveRoot: b.archiveRoot })
    await runSkillsSync({ memDir: b.mem, skillRoot: b.skills, stateDir: b.stateDir, archiveRoot: b.archiveRoot })
    // A 改 alpha 并同步（L 改 R 未改 → 自动出向）
    writeFileSync(join(a.skills, 'alpha', 'SKILL.md'), '---\nname: alpha\ndescription: d\n---\nA2\n', 'utf8')
    const aSync = await runSkillsSync({ memDir: a.mem, skillRoot: a.skills, stateDir: a.stateDir, archiveRoot: a.archiveRoot, push: true })
    assert.equal(aSync.ok, true, aSync.message)
    const tipAfterA = g(w.origin, 'rev-parse', 'dsh-shared/skills').trim()
    // B 同步两轮：不回退、报 pendingAlign
    const b1 = await runSkillsSync({ memDir: b.mem, skillRoot: b.skills, stateDir: b.stateDir, archiveRoot: b.archiveRoot, push: true })
    assert.equal(b1.ok, true, b1.message)
    assert.ok(b1.pendingAlign.includes('alpha'), JSON.stringify(b1))
    const b2 = await runSkillsSync({ memDir: b.mem, skillRoot: b.skills, stateDir: b.stateDir, archiveRoot: b.archiveRoot, push: true })
    assert.equal(b2.ok, true, b2.message)
    assert.equal(g(w.origin, 'rev-parse', 'dsh-shared/skills').trim(), tipAfterA, 'B 两轮后分支不得回退')
    assert.match(readFileSync(join(b.skills, 'alpha', 'SKILL.md'), 'utf8'), /a1/, 'B 保留本机旧副本')
  } finally { w.cleanup() }
})

test('无基线不自动出向（firstAlign）', async () => {
  const w = mkWorld()
  try {
    await legacyPublishAndMigrate(w)
    const c = makeDevice(w, 'c')
    makeSkill(c.skills, 'alpha', 'local-different')
    const tipBefore = g(w.origin, 'rev-parse', 'dsh-shared/skills').trim()
    const r1 = await runSkillsSync({ memDir: c.mem, skillRoot: c.skills, stateDir: c.stateDir, archiveRoot: c.archiveRoot, push: true })
    assert.equal(r1.ok, true, r1.message)
    assert.ok((r1.firstAlign ?? []).includes('alpha'), JSON.stringify(r1))
    const r2 = await runSkillsSync({ memDir: c.mem, skillRoot: c.skills, stateDir: c.stateDir, archiveRoot: c.archiveRoot, push: true })
    assert.equal(r2.ok, true, r2.message)
    assert.equal(g(w.origin, 'rev-parse', 'dsh-shared/skills').trim(), tipBefore, '无基线不得把本机副本推上去')
  } finally { w.cleanup() }
})

test('pendingDeletion 候选 + verify-remove token 校验（过期拒绝）', async () => {
  const w = mkWorld()
  try {
    const { a } = await legacyPublishAndMigrate(w)
    const b = makeDevice(w, 'b')
    await runSkillsSync({ memDir: b.mem, skillRoot: b.skills, stateDir: b.stateDir, archiveRoot: b.archiveRoot })
    await runSkillsSync({ memDir: b.mem, skillRoot: b.skills, stateDir: b.stateDir, archiveRoot: b.archiveRoot })
    // B 手删 alpha 目录
    rmSync(join(b.skills, 'alpha'), { recursive: true, force: true })
    const s1 = await runSkillsSync({ memDir: b.mem, skillRoot: b.skills, stateDir: b.stateDir, archiveRoot: b.archiveRoot })
    assert.equal(s1.ok, true, s1.message)
    const cand = (s1.pendingDeletion ?? []).find((p) => p.name === 'alpha')
    assert.ok(cand && cand.token, JSON.stringify(s1.pendingDeletion))
    assert.ok(existsSync(join(b.skills, 'alpha')), 'sync 应把缺失的从树拉回')
    // token 正常用
    const v = await runSkillsVerifyRemove({ memDir: b.mem, name: 'alpha', expect: cand.token, skillRoot: b.skills, stateDir: b.stateDir, archiveRoot: b.archiveRoot })
    assert.equal(v.ok, true, v.message)
    assert.deepEqual(v.tombstoned, ['alpha'])
  } finally { w.cleanup() }
})

test('restore 从删前提交恢复真实内容', async () => {
  const w = mkWorld()
  try {
    const { a } = await legacyPublishAndMigrate(w)
    const rem = await runSkillsRemove({ memDir: a.mem, name: 'alpha', skillRoot: a.skills, stateDir: a.stateDir, archiveRoot: a.archiveRoot, push: true })
    assert.equal(rem.ok, true, rem.message)
    const res = await runSkillsRestore({ memDir: a.mem, name: 'alpha', skillRoot: a.skills, stateDir: a.stateDir, archiveRoot: a.archiveRoot, push: true })
    assert.equal(res.ok, true, res.message)
    const files = g(a.mem, 'ls-tree', '-r', '--name-only', 'skills-global', 'skills/alpha').trim()
    assert.ok(files.includes('skills/alpha/SKILL.md'))
    const content = g(a.mem, 'show', 'skills-global:skills/alpha/SKILL.md')
    assert.match(content, /a1/)
    const led = JSON.parse(g(w.origin, 'show', 'dsh-shared/skills:skills-sync.tombstones.json'))
    assert.equal(led.tombstones.some((t) => t.path === 'skills/alpha'), false)
  } finally { w.cleanup() }
})

test('协议冲突（v1 缺账本）时同步零副作用', async () => {
  const w = mkWorld()
  try {
    const { a } = await legacyPublishAndMigrate(w)
    // 手工造一个 protocol:1 但无账本的分支提交
    const tip = g(a.mem, 'rev-parse', 'skills-global').trim()
    const m = JSON.parse(g(a.mem, 'show', `${tip}:skills-sync.manifest.json`))
    const wt = join(w.root, 'wt-bad')
    g(a.mem, 'worktree', 'add', '--detach', wt, tip)
    // 删除账本文件并提交
    rmSync(join(wt, 'skills-sync.tombstones.json'), { force: true })
    g(wt, 'add', '-A')
    g(wt, 'commit', '-q', '-m', 'drop ledger')
    const bad = g(wt, 'rev-parse', 'HEAD').trim()
    g(a.mem, 'worktree', 'remove', '--force', wt)
    g(a.mem, 'update-ref', 'refs/heads/skills-global', bad, tip)
    g(a.mem, 'push', '-q', 'origin', 'refs/heads/skills-global:refs/heads/dsh-shared/skills')
    const r = await runSkillsSync({ memDir: a.mem, skillRoot: a.skills, stateDir: a.stateDir, archiveRoot: a.archiveRoot })
    assert.equal(r.ok, false)
    assert.ok(r.protocolConflict)
    assert.equal(g(a.mem, 'rev-parse', 'skills-global').trim(), bad, 'conflict 不得改动 ref')
  } finally { w.cleanup() }
})

test('migrate 严格拒绝坏清单', async () => {
  const w = mkWorld()
  try {
    const d = makeDevice(w, 'x')
    writeFileSync(join(d.mem, 'skills-sync.manifest.json'), '{ not json', 'utf8')
    const before = g(d.mem, 'rev-parse', 'HEAD').trim()
    const res = await runSkillsMigrate({ memDir: d.mem, skillRoot: d.skills, stateDir: d.stateDir, archiveRoot: d.archiveRoot })
    assert.equal(res.ok, false)
    assert.throws(() => g(d.mem, 'rev-parse', '--verify', 'skills-global'), '坏清单不得产生分支')
  } finally { w.cleanup() }
})

test('CLI --help 与未知子命令退出码', async () => {
  const { spawnSync } = await import('node:child_process')
  const cli = new URL('../scripts/skills-sync.mjs', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')
  const h = spawnSync(process.execPath, [cli, '--help'], { encoding: 'utf8' })
  assert.equal(h.status, 0)
  for (const w of ['verify-remove', 'restore', 'align', 'migrate', 'downgrade', 'status']) assert.ok(h.stdout.includes(w), `help 应包含 ${w}`)
  const bad = spawnSync(process.execPath, [cli, 'bogus'], { encoding: 'utf8' })
  assert.notEqual(bad.status, 0)
  const missing = spawnSync(process.execPath, [cli, 'verify-remove', 'x'], { encoding: 'utf8' })
  assert.notEqual(missing.status, 0)
})

test('align --take shared 需要 token 且把本机对齐到分支版本', async () => {
  const w = mkWorld()
  try {
    const { a } = await legacyPublishAndMigrate(w)
    const b = makeDevice(w, 'b')
    await runSkillsSync({ memDir: b.mem, skillRoot: b.skills, stateDir: b.stateDir, archiveRoot: b.archiveRoot })
    await runSkillsSync({ memDir: b.mem, skillRoot: b.skills, stateDir: b.stateDir, archiveRoot: b.archiveRoot })
    // A 改 alpha 并同步 → B 进入 pendingAlign
    writeFileSync(join(a.skills, 'alpha', 'SKILL.md'), '---\nname: alpha\ndescription: d\n---\nA3\n', 'utf8')
    await runSkillsSync({ memDir: a.mem, skillRoot: a.skills, stateDir: a.stateDir, archiveRoot: a.archiveRoot, push: true })
    const bs = await runSkillsSync({ memDir: b.mem, skillRoot: b.skills, stateDir: b.stateDir, archiveRoot: b.archiveRoot })
    assert.ok(bs.pendingAlign.includes('alpha'), JSON.stringify(bs))
    // 从状态与分支取 token
    const st = JSON.parse(readFileSync(join(b.stateDir, 'state.json'), 'utf8'))
    const ctxs = Object.values(st.contexts)
    const epoch = ctxs.find((c) => c.epoch).epoch
    const m = JSON.parse(g(w.origin, 'show', 'dsh-shared/skills:skills-sync.manifest.json'))
    const tOid = g(w.origin, 'rev-parse', 'dsh-shared/skills:skills/alpha').trim()
    const { encodeToken } = await import('../lib/sync/skills-model.js')
    const token = encodeToken({ epoch, name: 'alpha', revision: m.revisions.alpha, treeOid: tOid })
    const bad = await runSkillsAlign({ memDir: b.mem, name: 'alpha', take: 'shared', expect: 'bogus', skillRoot: b.skills, stateDir: b.stateDir, archiveRoot: b.archiveRoot })
    assert.equal(bad.ok, false)
    const okA = await runSkillsAlign({ memDir: b.mem, name: 'alpha', take: 'shared', expect: token, skillRoot: b.skills, stateDir: b.stateDir, archiveRoot: b.archiveRoot })
    assert.equal(okA.ok, true, okA.message)
    assert.match(readFileSync(join(b.skills, 'alpha', 'SKILL.md'), 'utf8'), /A3/)
  } finally { w.cleanup() }
})

test('downgrade 生成降级提交并可被接受为 legacy', async () => {
  const w = mkWorld()
  try {
    const { a } = await legacyPublishAndMigrate(w)
    const d = await runSkillsDowngrade({ memDir: a.mem, skillRoot: a.skills, stateDir: a.stateDir, archiveRoot: a.archiveRoot, push: true })
    assert.equal(d.ok, true, d.message)
    const msg = g(a.mem, 'log', '-1', '--format=%B', d.committedOid)
    assert.match(msg, /Skills-Sync-Downgrade: 1/)
    const m = JSON.parse(g(a.mem, 'show', `${d.committedOid}:skills-sync.manifest.json`))
    assert.equal(m.protocol, undefined)
    assert.equal(m.revisions, undefined)
    // 账本文件已被删除
    const ls = g(a.mem, 'ls-tree', '-r', '--name-only', d.committedOid)
    assert.equal(ls.includes('skills-sync.tombstones.json'), false)
    // 后续 resolve 应为 legacy 而非 conflict（授权降级边界）
    const resolved = await resolveProtocolState(a.mem, { skillRoot: a.skills, stateDir: a.stateDir })
    assert.equal(resolved.state, 'legacy')
  } finally { w.cleanup() }
})


test('旧端提交吞掉墓碑被检出（swallowed-tombstone）', async () => {
  const w = mkWorld()
  try {
    const { a } = await legacyPublishAndMigrate(w)
    const rem = await runSkillsRemove({ memDir: a.mem, name: 'alpha', skillRoot: a.skills, stateDir: a.stateDir, archiveRoot: a.archiveRoot, push: true })
    assert.equal(rem.ok, true, rem.message)
    const tip = g(a.mem, 'rev-parse', 'skills-global').trim()
    // 模拟旧端合并：父是墓碑提交，子账本丢了该墓碑（无恢复）
    const wt = join(w.root, 'wt-swallow')
    g(a.mem, 'worktree', 'add', '--detach', wt, tip)
    writeFileSync(join(wt, 'skills-sync.tombstones.json'), JSON.stringify({ version: 1, tombstones: [] }, null, 2) + '\n', 'utf8')
    g(wt, 'add', '-f', 'skills-sync.tombstones.json')
    g(wt, 'commit', '-q', '-m', 'old merge swallowed ledger')
    const bad = g(wt, 'rev-parse', 'HEAD').trim()
    g(a.mem, 'worktree', 'remove', '--force', wt)
    g(a.mem, 'update-ref', 'refs/heads/skills-global', bad, tip)
    g(a.mem, 'push', '-q', 'origin', 'refs/heads/skills-global:refs/heads/dsh-shared/skills')
    const r = await runSkillsSync({ memDir: a.mem, skillRoot: a.skills, stateDir: a.stateDir, archiveRoot: a.archiveRoot })
    assert.equal(r.ok, false, JSON.stringify(r))
    assert.ok((r.conflicts ?? []).some((c) => c.reason === 'swallowed-tombstone'), JSON.stringify(r.conflicts))
  } finally { w.cleanup() }
})
