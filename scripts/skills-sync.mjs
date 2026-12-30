#!/usr/bin/env node
/**
 * 技能跨设备同步 CLI（skills-global 轨，v4 协议）。
 *
 * 用法：
 *   node scripts/skills-sync.mjs [sync] [--push] [--mem-dir <dir>] [--skill-root <dir>] [--archive-root <dir>] [--state-dir <dir>]
 *   node scripts/skills-sync.mjs remove <name> [...]            # v1 显式删除（写墓碑）
 *   node scripts/skills-sync.mjs verify-remove <name> --expect <token> [...]
 *   node scripts/skills-sync.mjs restore <name> [--from <commit>] [...]
 *   node scripts/skills-sync.mjs align <name> --take shared|local --expect <token> [...]
 *   node scripts/skills-sync.mjs migrate [...]                  # legacy → protocol 1
 *   node scripts/skills-sync.mjs downgrade [...]                # 授权降级回 legacy
 *   node scripts/skills-sync.mjs status                         # 只读
 *
 * 推送必须显式加 --push。清单以分支为权威。
 */
import { homedir } from 'node:os'
import { join } from 'node:path'
import {
  runSkillsSync, runSkillsRemove, runSkillsVerifyRemove, runSkillsRestore,
  runSkillsAlign, runSkillsMigrate, runSkillsDowngrade, runSkillsStatus,
  resolveProtocolState,
} from '../lib/sync/skills-repo.js'

const HELP = `usage: skills-sync.mjs <command> [options]

commands:
  sync (default)                 同步技能轨（legacy 走旧流程；v1 走新流程）
  remove <name>                  v1：删除一个技能并写墓碑（先归档本机副本）
  verify-remove <name> --expect <token>   v1：按候选 token 验证并删除
  restore <name> [--from <commit>]        v1：从删前提交恢复技能（带内容）
  align <name> --take shared|local --expect <token>   v1：显式对齐（含发布本机版本）
  migrate                        旧协议 → protocol 1（只建基线）
  downgrade                      停写后生成的授权降级提交
  status                         只读状态（protocol / epoch / pending ops）

options:
  --push               显式推送到远端
  --mem-dir <dir>      记忆仓根（默认 ~/.dsh/memories）
  --skill-root <dir>   本机技能根（默认 ~/.agents/skills）
  --archive-root <dir> 归档根（默认 ~/.dsh/_archive）
  --state-dir <dir>    设备状态目录（默认 ~/.dsh/state/skills-sync）
  --expect <token>     verify-remove / align 的版本凭据
  --from <commit>      restore 的显式内容源
  --take shared|local  align 的方向
  --help, -h           显示帮助
`

const argv = process.argv.slice(2)
const opts = { push: false, memDir: join(homedir(), '.dsh', 'memories') }
let command = 'sync'
let name = null
let i = 0
let help = false
const positionals = []
while (i < argv.length) {
  const a = argv[i]
  if (a === '--push') { opts.push = true; i += 1; continue }
  if (a === '--help' || a === '-h') { help = true; i += 1; continue }
  if (a === '--mem-dir' || a === '--skill-root' || a === '--archive-root' || a === '--state-dir' || a === '--expect' || a === '--from' || a === '--take') {
    const v = argv[i + 1]
    if (v === undefined) { console.error(`缺少参数值：${a}`); process.exit(1) }
    const key = { '--mem-dir': 'memDir', '--skill-root': 'skillRoot', '--archive-root': 'archiveRoot', '--state-dir': 'stateDir', '--expect': 'expect', '--from': 'from', '--take': 'take' }[a]
    opts[key] = v
    i += 2
    continue
  }
  if (a.startsWith('-')) { console.error(`未知参数：${a}`); console.error(HELP); process.exit(1) }
  positionals.push(a)
  i += 1
}

if (help && positionals.length === 0) { console.log(HELP); process.exit(0) }
if (help && positionals.length > 0) { /* 子命令 --help 也显示帮助 */ console.log(HELP); process.exit(0) }

if (positionals.length > 0) {
  command = positionals[0]
  if (positionals.length > 1) name = positionals[1]
}

const KNOWN = new Set(['sync', 'remove', 'verify-remove', 'restore', 'align', 'migrate', 'downgrade', 'status'])
if (!KNOWN.has(command)) {
  console.error(`未知子命令：${command}`)
  console.error(HELP)
  process.exit(1)
}

const base = { memDir: opts.memDir, push: opts.push, skillRoot: opts.skillRoot, archiveRoot: opts.archiveRoot, stateDir: opts.stateDir }

let res
try {
  switch (command) {
    case 'sync':
      res = await runSkillsSync(base)
      break
    case 'remove':
      if (!name) { console.error('remove 需要 <name>'); process.exit(1) }
      res = await runSkillsRemove({ ...base, name })
      break
    case 'verify-remove':
      if (!name) { console.error('verify-remove 需要 <name>'); process.exit(1) }
      if (!opts.expect) { console.error('verify-remove 需要 --expect <token>'); process.exit(1) }
      res = await runSkillsVerifyRemove({ ...base, name, expect: opts.expect })
      break
    case 'restore':
      if (!name) { console.error('restore 需要 <name>'); process.exit(1) }
      res = await runSkillsRestore({ ...base, name, from: opts.from })
      break
    case 'align':
      if (!name) { console.error('align 需要 <name>'); process.exit(1) }
      if (!opts.take) { console.error('align 需要 --take shared|local'); process.exit(1) }
      if (!opts.expect) { console.error('align 需要 --expect <token>'); process.exit(1) }
      res = await runSkillsAlign({ ...base, name, take: opts.take, expect: opts.expect })
      break
    case 'migrate':
      res = await runSkillsMigrate(base)
      break
    case 'downgrade':
      res = await runSkillsDowngrade(base)
      break
    case 'status':
      res = await runSkillsStatus(base)
      break
  }
} catch (error) {
  console.error(`执行失败：${error?.message ?? String(error)}`)
  process.exit(1)
}
console.log(res.message ?? JSON.stringify(res))
if (res.ok === false) process.exit(1)
process.exit(0)
