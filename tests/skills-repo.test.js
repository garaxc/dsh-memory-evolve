/**
 * tests/skills-repo.test.js — 技能轨传输层端到端（裸仓模拟两台设备）。
 *
 * 钉住三条契约：
 *   1. 清单为空 → 整条链路跳过（机制常备、默认不生效）；
 *   2. A 推送 → B 拉取得到技能（跨设备真的通了）；
 *   3. B 本地已有的同名技能不被远端覆盖（本机优先）。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { runSkillsSync } from '../lib/sync/skills-repo.js'
import { readManifest, writeManifest } from '../lib/sync/skills-mirror.js'

/** 跑 git，失败时带上 stderr。 */
function g(cwd, ...args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true })
}

/** 建一个可作为记忆仓的目录（init + 一次空提交）。 */
function makeRepo(dir) {
  mkdirSync(dir, { recursive: true })
  g(dir, 'init', '-q', '-b', 'main')
  g(dir, 'config', 'user.name', 'test')
  g(dir, 'config', 'user.email', 'test@example.com')
  g(dir, 'commit', '-q', '--allow-empty', '-m', 'init')
  return dir
}

/** 写一个技能目录。 */
function makeSkill(root, name, body) {
  const dir = join(root, name)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'SKILL.md'), `---\nname: ${name}\ndescription: d\n---\n${body}\n`, 'utf8')
  return dir
}

test('清单为空 → 跳过（不建分支、不动技能库）', async () => {
  const root = mkdtempSync(join(tmpdir(), 'skills-repo-empty-'))
  try {
    const repo = makeRepo(join(root, 'repo'))
    const skills = join(root, 'skills')
    mkdirSync(skills, { recursive: true })
    const res = await runSkillsSync({ memDir: repo })
    assert.equal(res.ok, true)
    assert.equal(res.skipped, 'empty-manifest')
    assert.throws(() => g(repo, 'rev-parse', '--verify', '--quiet', 'refs/heads/skills-global'))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('A 推送 → B 拉取：技能跨设备到达', async () => {
  const root = mkdtempSync(join(tmpdir(), 'skills-repo-e2e-'))
  try {
    const origin = join(root, 'origin.git')
    mkdirSync(origin, { recursive: true })
    g(origin, 'init', '-q', '--bare')

    const a = makeRepo(join(root, 'a'))
    g(a, 'remote', 'add', 'origin', origin)
    const skillsA = join(root, 'skills-a')
    mkdirSync(skillsA, { recursive: true })
    makeSkill(skillsA, 'alpha', 'from-device-a')
    writeManifest(a, { root: skillsA, skills: ['alpha'] })

    const pushRes = await runSkillsSync({ memDir: a, push: true })
    assert.equal(pushRes.ok, true, pushRes.message)
    assert.deepEqual(pushRes.copied, ['alpha'])
    assert.equal(pushRes.pushed, true)

    const b = makeRepo(join(root, 'b'))
    g(b, 'remote', 'add', 'origin', origin)
    const skillsB = join(root, 'skills-b')
    mkdirSync(skillsB, { recursive: true })
    writeManifest(b, { root: skillsB, skills: ['alpha'] })

    const pullRes = await runSkillsSync({ memDir: b })
    assert.equal(pullRes.ok, true, pullRes.message)
    assert.deepEqual(pullRes.pulled, ['alpha'], 'B 应从远端补入 alpha')
    assert.ok(existsSync(join(skillsB, 'alpha', 'SKILL.md')))
    assert.match(readFileSync(join(skillsB, 'alpha', 'SKILL.md'), 'utf8'), /from-device-a/)
    assert.equal(readManifest(b).skills.length, 1, '清单不被同步过程改写')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('B 本地已有同名技能 → 保留本地版本（不覆盖人工编辑）', async () => {
  const root = mkdtempSync(join(tmpdir(), 'skills-repo-keep-'))
  try {
    const origin = join(root, 'origin.git')
    mkdirSync(origin, { recursive: true })
    g(origin, 'init', '-q', '--bare')

    const a = makeRepo(join(root, 'a'))
    g(a, 'remote', 'add', 'origin', origin)
    const skillsA = join(root, 'skills-a')
    mkdirSync(skillsA, { recursive: true })
    makeSkill(skillsA, 'alpha', 'remote-version')
    writeManifest(a, { root: skillsA, skills: ['alpha'] })
    assert.equal((await runSkillsSync({ memDir: a, push: true })).ok, true)

    const b = makeRepo(join(root, 'b'))
    g(b, 'remote', 'add', 'origin', origin)
    const skillsB = join(root, 'skills-b')
    mkdirSync(skillsB, { recursive: true })
    makeSkill(skillsB, 'alpha', 'local-version')
    writeManifest(b, { root: skillsB, skills: ['alpha'] })

    const res = await runSkillsSync({ memDir: b })
    assert.equal(res.ok, true, res.message)
    assert.deepEqual(res.keptLocal, ['alpha'])
    assert.deepEqual(res.pulled, [])
    assert.match(readFileSync(join(skillsB, 'alpha', 'SKILL.md'), 'utf8'), /local-version/,
      '本地已有技能不得被远端版本覆盖')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('首次技能轨从孤立分支起步：不把记忆仓主分支的内容推到技能轨远端', async () => {
  const root = mkdtempSync(join(tmpdir(), 'skills-repo-orphan-'))
  try {
    const origin = join(root, 'origin.git')
    mkdirSync(origin, { recursive: true })
    g(origin, 'init', '-q', '--bare')

    const a = makeRepo(join(root, 'a'))
    writeFileSync(join(a, 'MEMORY.md'), '私有记忆内容\n', 'utf8')
    writeFileSync(join(a, 'secret.txt'), 'top-secret\n', 'utf8')
    g(a, 'add', 'MEMORY.md', 'secret.txt')
    g(a, 'commit', '-q', '-m', 'memory content')
    g(a, 'remote', 'add', 'origin', origin)

    const skillsA = join(root, 'skills-a')
    mkdirSync(skillsA, { recursive: true })
    makeSkill(skillsA, 'alpha', 'from-device-a')
    writeManifest(a, { root: skillsA, skills: ['alpha'] })

    const res = await runSkillsSync({ memDir: a, push: true })
    assert.equal(res.ok, true, res.message)
    assert.equal(res.pushed, true)

    const remoteFiles = g(origin, 'ls-tree', '-r', '--name-only', 'dsh-shared/skills')
      .trim().split('\n').filter(Boolean)
    assert.deepEqual(remoteFiles, ['skills/alpha/SKILL.md'],
      '技能轨远端分支只能包含 skills/ 下的文件')
    assert.ok(!remoteFiles.includes('MEMORY.md'))
    assert.ok(!remoteFiles.includes('secret.txt'))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('清单以 skills-global 分支为权威：主工作树的旧清单不覆盖分支清单', async () => {
  const root = mkdtempSync(join(tmpdir(), 'skills-repo-manifest-src-'))
  try {
    const origin = join(root, 'origin.git')
    mkdirSync(origin, { recursive: true })
    g(origin, 'init', '-q', '--bare')

    const a = makeRepo(join(root, 'a'))
    g(a, 'remote', 'add', 'origin', origin)
    const skillsA = join(root, 'skills-a')
    mkdirSync(skillsA, { recursive: true })
    makeSkill(skillsA, 'alpha', 'a-alpha')
    makeSkill(skillsA, 'beta', 'a-beta')
    writeManifest(a, { root: skillsA, skills: ['alpha'] })
    assert.equal((await runSkillsSync({ memDir: a, push: true })).ok, true)

    // 分支上把清单更新成新版（alpha + beta），提交回 skills-global
    const wt = join(root, 'wt-manifest')
    g(a, 'worktree', 'add', wt, 'skills-global')
    writeFileSync(join(wt, 'skills-sync.manifest.json'),
      `${JSON.stringify({ root: skillsA, skills: ['alpha', 'beta'] }, null, 2)}\n`, 'utf8')
    g(wt, 'add', '-f', 'skills-sync.manifest.json')
    g(wt, 'commit', '-q', '-m', 'update manifest on branch')
    g(a, 'worktree', 'remove', '--force', wt)

    // 主工作树那份漂移回旧清单（旧版只点名 alpha）
    writeManifest(a, { root: skillsA, skills: ['alpha'] })

    const res = await runSkillsSync({ memDir: a, push: true })
    assert.equal(res.ok, true, res.message)
    assert.deepEqual(res.copied.slice().sort(), ['alpha', 'beta'], '应按分支清单出向镜像（含 beta）')

    const remoteFiles = g(origin, 'ls-tree', '-r', '--name-only', 'dsh-shared/skills')
      .trim().split('\n').filter(Boolean)
    assert.ok(remoteFiles.includes('skills/beta/SKILL.md'), 'beta 应随分支清单进入技能轨')
    // 主工作树那份被回写成镜像（与分支一致）
    assert.deepEqual(readManifest(a).skills.slice().sort(), ['alpha', 'beta'],
      '主工作树的清单镜像应被回写为分支版本')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('分支清单为空 = 不同步：主工作树的残留清单不再让同步复活', async () => {
  const root = mkdtempSync(join(tmpdir(), 'skills-repo-manifest-empty-'))
  try {
    const origin = join(root, 'origin.git')
    mkdirSync(origin, { recursive: true })
    g(origin, 'init', '-q', '--bare')

    const a = makeRepo(join(root, 'a'))
    g(a, 'remote', 'add', 'origin', origin)
    const skillsA = join(root, 'skills-a')
    mkdirSync(skillsA, { recursive: true })
    makeSkill(skillsA, 'alpha', 'a-alpha')
    writeManifest(a, { root: skillsA, skills: ['alpha'] })
    assert.equal((await runSkillsSync({ memDir: a, push: true })).ok, true)

    const wt = join(root, 'wt-manifest-empty')
    g(a, 'worktree', 'add', wt, 'skills-global')
    writeFileSync(join(wt, 'skills-sync.manifest.json'), `${JSON.stringify({ skills: [] }, null, 2)}\n`, 'utf8')
    g(wt, 'add', '-f', 'skills-sync.manifest.json')
    g(wt, 'commit', '-q', '-m', 'empty manifest')
    g(a, 'worktree', 'remove', '--force', wt)

    const res = await runSkillsSync({ memDir: a, push: true })
    assert.equal(res.ok, true)
    assert.equal(res.skipped, 'empty-manifest', '分支上的空清单是权威 → 跳过同步')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('技能轨的 git 调用走统一 runGit（环境变量白名单）并使用 --orphan', () => {
  const src = readFileSync(new URL('../lib/sync/skills-repo.js', import.meta.url), 'utf8')
  assert.ok(src.includes("from './repo.js'"), '必须复用 runGit/白名单环境')
  assert.ok(src.includes("'--orphan'"), '首次建技能轨必须使用孤立分支')
  assert.ok(!src.includes('execFile'), '不得绕过 runGit 自行 exec git')
})
