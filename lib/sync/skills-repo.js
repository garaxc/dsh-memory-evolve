/**
 * lib/sync/skills-repo.js — 技能轨的传输层（用户技能库 ↔ 共享记忆仓）。
 *
 * 为什么独立于四轨：记忆轨用 `runSync`（条目三元合并、临时 index 双父提交），
 * 技能是任意深度文件树，条目合并对它无效。这里改成**独立工作树 + 标准 git**：
 *
 *   1. 为技能轨开一个 linked worktree（不切主仓 HEAD，主工作树与其他四轨零干扰）；
 *   2. 出向镜像：清单内技能整目录复制进 worktree 的 `skills/`；
 *   3. 正常 `git add/commit`；
 *   4. `git fetch` + `git merge -X ours` 合远端（**本机优先**：技能是人工资产，
 *      自动覆盖会静默丢改动；要取远端版本，删掉本地目录再同步一次）；
 *   5. 入向镜像：把 merge 后 worktree 里**本地还没有的**技能补回技能库；
 *   6. `push` 仅在显式要求时执行（与四轨同一纪律：推送要人点头）；
 *   7. 移除 worktree。
 *
 * 清单为空时整条链路跳过——机制常备、默认不生效。
 */

import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'

import { MANIFEST_FILE, mirrorIn, mirrorOut, readManifest, REPO_SKILLS_DIR } from './skills-mirror.js'
import { runGit } from './repo.js'
import {
  formatSkillsResult, resolveProtocolState, runSkillsSyncV1,
  runSkillsRemove, runSkillsVerifyRemove, runSkillsRestore, runSkillsAlign,
  runSkillsMigrate, runSkillsDowngrade, runSkillsStatus,
} from './skills-v4.js'

/** 技能轨本地分支名。 */
export const SKILLS_LOCAL_BRANCH = 'skills-global'

/** 技能轨远端分支名（`git push origin HEAD:dsh-shared/skills`）。 */
export const SKILLS_REMOTE_BRANCH = 'dsh-shared/skills'

/**
 * 在指定仓库目录跑一条 git 命令。
 * @param {string} cwd - 执行目录（仓库或其 worktree）。
 * @param {string[]} args - git 参数。
 * @returns {Promise<{ok: boolean, stdout: string, stderr: string, code: number}>}
 */
async function git(cwd, args) {
  const network = args[0] === 'fetch' || args[0] === 'push'
  return runGit(cwd, args, { network })
}

/** 分支是否已存在。 */
async function branchExists(repoDir, branch) {
  const r = await git(repoDir, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`])
  return r.ok
}

/**
 * 同步技能轨。
 * @param {object} p - 参数。
 * @param {string} p.memDir - 共享记忆仓目录（含 `skills-sync.manifest.json`）。
 * @param {boolean} [p.push=false] - 是否推送远端（需调用方已取得用户同意）。
 * @param {string} [p.worktreeDir] - 自定义 worktree 路径（测试用）。
 * @returns {Promise<{ok: boolean, skipped?: string, message: string, copied?: string[],
 *   pulled?: string[], keptLocal?: string[], pushed?: boolean, commit?: string}>}
 */
export async function runSkillsSync(p) {
  const resolved = await resolveProtocolState(p.memDir, p)
  if (resolved.state === 'conflict') {
    return formatSkillsResult({ ok: false, protocol: 'conflict', protocolConflict: resolved.reason })
  }
  if (resolved.state === 'legacy') return runSkillsSyncLegacy(p)
  return runSkillsSyncV1(p, resolved)
}

async function runSkillsSyncLegacy({ memDir, push = false, worktreeDir }) {
  // 清单来源（2026-12-17）：以 skills-global 分支里的 skills-sync.manifest.json
  // 为权威。主工作树停在 memory-global 等别的分支时，仓库根那份
  // skills-sync.manifest.json 是被 .gitignore 忽略的未跟踪文件，内容会随
  // 本机历史漂移（实测旧版含 codex-cli-calling、缺 teleagent-session），
  // 照它出向镜像会把错清单推回分支。分支没有清单（首次同步 / 老仓库）时
  // 才退回主工作树那份作种子。
  const hadBranch = await branchExists(memDir, SKILLS_LOCAL_BRANCH)
  if (!hadBranch) {
    const seed = readManifest(memDir)
    if (seed.skills.length === 0) {
      return { ok: true, skipped: 'empty-manifest', message: '技能同步清单为空（skills-sync.manifest.json 未点名任何技能）' }
    }
  }

  const wt = worktreeDir ?? join(tmpdir(), `dsh-skills-sync-${process.pid}-${Date.now()}`)
  // 首次同步必须从**孤立分支**起步（PR #4 审查发现）：`git branch skills-global`
  // 会继承当前 HEAD（记忆仓主分支），随后 `git add -f -- skills` + `push
  // HEAD:dsh-shared/skills` 会把主分支里的全部记忆文件推到技能轨远端。
  // `worktree add --orphan -b` 生成空工作树，从根上避免记忆内容被继承。
  const added = hadBranch
    ? await git(memDir, ['worktree', 'add', wt, SKILLS_LOCAL_BRANCH])
    : await git(memDir, ['worktree', 'add', '--orphan', '-b', SKILLS_LOCAL_BRANCH, wt])
  if (!added.ok) {
    return { ok: false, message: `创建技能轨工作树失败：${added.stderr.trim().split('\n')[0]}` }
  }

  try {
    let manifest
    if (existsSync(join(wt, MANIFEST_FILE))) {
      // 分支自带清单：权威版本。主工作树那份仅作镜像回写（失败不阻断同步）。
      manifest = readManifest(wt)
      try {
        const branchText = readFileSync(join(wt, MANIFEST_FILE), 'utf8')
        const mirrorPath = join(memDir, MANIFEST_FILE)
        if (!existsSync(mirrorPath) || readFileSync(mirrorPath, 'utf8') !== branchText) {
          writeFileSync(mirrorPath, branchText, 'utf8')
        }
      } catch { /* 镜像回写失败不阻断：清单以分支为准 */ }
    } else {
      // 分支无清单：首次同步或老仓库，退回主工作树那份。
      manifest = readManifest(memDir)
    }
    if (manifest.skills.length === 0) {
      return { ok: true, skipped: 'empty-manifest', message: '技能同步清单为空（skills-sync.manifest.json 未点名任何技能）' }
    }

    // 出向镜像：本地技能库 → worktree/skills/
    //
    // 不要整棵清空 REPO_SKILLS_DIR：清单是跨机共享的，本机缺失的清单项
    // 仍需留在仓里等另一台机推上来。整棵 rm + `-X ours` 合并会把「本机没有」
    // 当成「要删除」，于是后同步的那台机静默抹掉前一台刚推的技能。
    // mirrorOut 自己会对本机 present 的目录逐个 rmSync，覆盖语义已足够。
    mkdirSync(join(wt, REPO_SKILLS_DIR), { recursive: true })
    const out = mirrorOut(wt, manifest.root, manifest.skills)

    // 提交（`-f` 绕过 deny-all 白名单：技能树是显式放行对象）
    const add = await git(wt, ['add', '-f', '--', REPO_SKILLS_DIR])
    if (!add.ok) return { ok: false, message: `stage 技能树失败：${add.stderr.trim().split('\n')[0]}`, copied: out.copied }
    const dirty = await git(wt, ['status', '--porcelain', '--', REPO_SKILLS_DIR])
    let commit = ''
    if (dirty.ok && dirty.stdout.trim() !== '') {
      const c = await git(wt, ['commit', '-q', '-m', `chore(skills): 同步 ${out.copied.length} 个技能（${out.copied.join(', ')}）`])
      if (!c.ok) return { ok: false, message: `提交技能树失败：${c.stderr.trim().split('\n')[0]}`, copied: out.copied }
      const head = await git(wt, ['rev-parse', '--short', 'HEAD'])
      commit = head.ok ? head.stdout.trim() : ''
    }

    // 合远端（本机优先）；远端不存在＝首次推送场景，跳过
    let pulled = []
    let keptLocal = []
    const fetch = await git(wt, ['fetch', '-q', 'origin', SKILLS_REMOTE_BRANCH])
    if (fetch.ok) {
      // `--allow-unrelated-histories` 是必需的：技能 worktree 与远端
      // dsh-shared/skills 常常是两条独立起步的历史（每台设备各自 init 技能轨），
      // 没有共同祖先。git 默认拒绝这种 merge（refusing to merge unrelated
      // histories），症状是「新设备第一次拉技能轨就失败（已回滚）」——入向
      // 同步整体不可用（2026-11-18 实测：skills-repo 用例 + 本机实跑）。
      // 语义不变：-X ours 让双方都有的技能保留本机版本，远端独有文件照常带入。
      const merge = await git(wt, ['merge', '--no-edit', '--allow-unrelated-histories', '-X', 'ours', 'FETCH_HEAD'])
      if (!merge.ok) {
        await git(wt, ['merge', '--abort'])
        return { ok: false, message: `合并远端技能失败（已回滚）：${merge.stderr.trim().split('\n')[0]}`, copied: out.copied, commit }
      }
      const back = mirrorIn(wt, manifest.root, manifest.skills)
      pulled = back.written
      keptLocal = back.keptLocal
    }

    let pushed = false
    if (push) {
      const p = await git(wt, ['push', '-q', 'origin', `HEAD:${SKILLS_REMOTE_BRANCH}`])
      if (!p.ok) return { ok: false, message: `推送技能轨失败：${p.stderr.trim().split('\n')[0]}`, copied: out.copied, pulled, keptLocal, commit }
      pushed = true
    }

    const parts = [`技能轨：${out.copied.length} 个出向`]
    if (out.missing.length > 0) parts.push(`${out.missing.length} 个清单项本地缺失（${out.missing.join(', ')}）`)
    if (pulled.length > 0) parts.push(`${pulled.length} 个从远端补入（${pulled.join(', ')}）`)
    if (keptLocal.length > 0) parts.push(`${keptLocal.length} 个本地已存在未覆盖（${keptLocal.join(', ')}）`)
    if (commit !== '') parts.push(`提交 ${commit}`)
    parts.push(pushed ? '已推送' : '未推送（加 --push 才上远端）')
    return { ok: true, message: parts.join('，'), copied: out.copied, pulled, keptLocal, pushed, commit }
  } finally {
    await git(memDir, ['worktree', 'remove', '--force', wt])
    if (existsSync(wt)) rmSync(wt, { recursive: true, force: true })
  }
}

/** 技能库默认根（导出给调用方拼清单用）。 */
export const DEFAULT_SKILL_ROOT = join(homedir(), '.agents', 'skills')

export {
  resolveProtocolState, runSkillsSyncV1,
  runSkillsRemove, runSkillsVerifyRemove, runSkillsRestore, runSkillsAlign,
  runSkillsMigrate, runSkillsDowngrade, runSkillsStatus, formatSkillsResult,
}
