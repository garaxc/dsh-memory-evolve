#!/usr/bin/env node
/**
 * 技能跨设备同步 CLI（skills-global 轨）。
 *
 * 用法：
 *   node scripts/skills-sync.mjs [--push] [--mem-dir <dir>]
 *
 * 默认 memDir = ~/.dsh/memories（与插件共享记忆仓库一致）。
 * 同步范围由 <memDir>/skills-sync.manifest.json 决定；推送必须显式加 --push。
 */
import { homedir } from 'node:os'
import { join } from 'node:path'
import { runSkillsSync } from '../lib/sync/skills-repo.js'

const args = process.argv.slice(2)
let push = false
let memDir = join(homedir(), '.dsh', 'memories')
for (let i = 0; i < args.length; i += 1) {
  if (args[i] === '--push') push = true
  else if (args[i] === '--mem-dir' && args[i + 1]) { memDir = args[i + 1]; i += 1 }
  else if (args[i] === '--help' || args[i] === '-h') {
    console.log('usage: node scripts/skills-sync.mjs [--push] [--mem-dir <dir>]')
    process.exit(0)
  }
}

const res = await runSkillsSync({ memDir, push })
console.log(res.message)
process.exit(res.ok ? 0 : 1)
