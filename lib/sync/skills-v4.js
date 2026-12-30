/**
 * lib/sync/skills-v4.js — skills-global v4 实现（协议三态 / 修订 / 按名三方合并 /
 * 变更边验证 / 事件日志 / 显式命令）。行为契约见
 * openspec/changes/skills-global-tombstone/spec.md（v4）。
 */
import { createHash, randomBytes } from 'node:crypto'
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, hostname, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { runGit } from './repo.js'
import {
  decodeToken, deterministicRevision, encodeToken, genRevision, hashSkillTree, isValidSkillName,
  identityOf, MANIFEST_FILE, mergeLedgers, mergeManifests, movableCheck, parseLedgerText,
  parseManifestStrict, protocolKind, reserveArchiveDir, serializeLedger, serializeManifestV1,
  SKIP_NAMES, TOMBSTONES_FILE,
} from './skills-model.js'
import { readManifest } from './skills-mirror.js'

const DEFAULT_BRANCH = 'skills-global'
const DEFAULT_REMOTE_BRANCH = 'dsh-shared/skills'
const PROBE_REF = 'refs/remotes/origin/_skills_sync_probe'

function sha1(s) { return createHash('sha1').update(s).digest('hex') }
function today() { return new Date().toISOString().slice(0, 10).replace(/-/g, '') }

export function defaultStateDir() { return join(homedir(), '.dsh', 'state', 'skills-sync') }
export function defaultSkillRoot() { return join(homedir(), '.agents', 'skills') }
export function defaultArchiveRoot() { return join(homedir(), '.dsh', '_archive') }

// ── state / journal ────────────────────────────────────────────────────────

function stateFile(stateDir) { return join(stateDir, 'state.json') }
function journalFile(stateDir) { return join(stateDir, 'journal.json') }
function loadJson(file, fallback) {
  try { return JSON.parse(readFileSync(file, 'utf8')) } catch { return fallback }
}
function saveJsonAtomic(file, value) {
  mkdirSync(dirname(file), { recursive: true })
  const tmp = `${file}.tmp.${process.pid}`
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
  renameSync(tmp, file)
}
export function loadState(stateDir) {
  const s = loadJson(stateFile(stateDir), null)
  return s && typeof s === 'object' && s.contexts ? s : { version: 1, contexts: {} }
}
export function saveState(stateDir, state) { saveJsonAtomic(stateFile(stateDir), state) }
async function getRemoteUrl(repoDir) {
  const r = await g(repoDir, ['remote', 'get-url', 'origin'])
  return r.ok ? r.stdout.trim() : ''
}
function ctxKey(memDir, branch, skillRoot, remote = '') {
  return sha1(`${memDir.replace(/\\/g, '/')}|${branch}|${skillRoot.replace(/\\/g, '/')}|${remote}`).slice(0, 16)
}
async function getCtx(state, memDir, branch, skillRoot) {
  const remote = await getRemoteUrl(memDir)
  const k = ctxKey(memDir, branch, skillRoot, remote)
  if (!state.contexts[k]) state.contexts[k] = { epoch: null, protocol: null, confirmed: {}, local: {}, lastVerifiedTip: null }
  return state.contexts[k]
}
/** 分支是否在某个 worktree 被检出（是则不在背后推 ref）。 */
async function branchCheckedOut(repoDir, branch) {
  const r = await g(repoDir, ['worktree', 'list', '--porcelain'])
  if (!r.ok) return false
  const target = `branch refs/heads/${branch}`
  return r.stdout.split('\n').some((l) => l.trim() === target)
}
/** CAS 更新本地分支 ref；分支被检出时拒绝（ok:false, error:'branch-checked-out'）。 */
async function updateRefCAS(repoDir, branch, newOid, oldOid) {
  if (await branchCheckedOut(repoDir, branch)) return { ok: false, error: 'branch-checked-out' }
  const args = oldOid
    ? ['update-ref', `refs/heads/${branch}`, newOid, oldOid]
    : ['update-ref', `refs/heads/${branch}`, newOid]
  const r = await g(repoDir, args)
  return r.ok ? { ok: true } : { ok: false, error: (r.stderr || '').trim().split('\n')[0] || 'update-ref-failed' }
}
function repoScope(memDir, branch) { return sha1(`${memDir.replace(/\\/g, '/')}|${branch}`).slice(0, 16) }
export function loadJournal(stateDir) {
  const j = loadJson(journalFile(stateDir), null)
  return j && typeof j === 'object' && j.repos ? j : { version: 1, repos: {} }
}
function saveJournal(stateDir, j) { saveJsonAtomic(journalFile(stateDir), j) }
function repoOps(stateDir, memDir, branch) {
  const j = loadJournal(stateDir)
  const sc = repoScope(memDir, branch)
  const ops = (j.repos[sc] ?? []).filter((o) => o && o.stage !== 'done')
  return { j, sc, ops }
}
/** 任一名有未完成操作时，任何入口不得推送。 */
function hasPendingOps(stateDir, memDir, branch) {
  return repoOps(stateDir, memDir, branch).ops.length > 0
}

// ── git 基础 ──────────────────────────────────────────────────────────────

async function g(repoDir, args, opts = {}) {
  return runGit(repoDir, args, opts)
}
async function revParse(repoDir, ref) {
  const r = await g(repoDir, ['rev-parse', '--verify', '--quiet', ref])
  return r.ok ? r.stdout.trim() : null
}
async function showText(repoDir, oid, path) {
  if (!oid) return null
  const r = await g(repoDir, ['show', `${oid}:${path}`])
  return r.ok ? r.stdout : null
}
async function mergeBase(repoDir, a, b) {
  if (!a || !b) return null
  const r = await g(repoDir, ['merge-base', a, b])
  return r.ok ? r.stdout.trim() : null
}
async function isAncestor(repoDir, a, b) {
  if (!a || !b) return false
  const r = await g(repoDir, ['merge-base', '--is-ancestor', a, b])
  return r.ok
}
async function commitMeta(repoDir, oid) {
  const r = await g(repoDir, ['log', '-1', '--format=%P%x1f%ct', oid])
  if (!r.ok) return { parents: [], ct: 0 }
  const [ps, ct] = r.stdout.trim().split('\x1f')
  return { parents: ps ? ps.split(' ').filter(Boolean) : [], ct: Number(ct) || 0 }
}

// ── views ─────────────────────────────────────────────────────────────────

async function readView(repoDir, oid, cache) {
  if (!oid) return { oid: null, manifest: { skills: [], revisions: {} }, manifestOk: true, ledger: { version: 1, tombstones: [] }, ledgerOk: true, trees: new Map() }
  const key = `v:${oid}`
  if (cache && cache.has(key)) return cache.get(key)
  const mRaw = await showText(repoDir, oid, MANIFEST_FILE)
  let manifest = { skills: [], revisions: {} }
  let manifestOk = true
  let manifestErr = null
  if (mRaw !== null) {
    const p = parseManifestStrict(mRaw)
    if (p.ok) manifest = { ...p.manifest, revisions: p.manifest.revisions ?? {} }
    else { manifestOk = false; manifestErr = p.error }
  }
  const lRaw = await showText(repoDir, oid, TOMBSTONES_FILE)
  let ledger = { version: 1, tombstones: [] }
  let ledgerOk = true
  let ledgerErr = null
  if (lRaw !== null) {
    const p = parseLedgerText(lRaw)
    if (p.ok) ledger = { version: 1, tombstones: p.ledger.tombstones }
    else { ledgerOk = false; ledgerErr = p.error }
  }
  const trees = new Map()
  const lt = await g(repoDir, ['ls-tree', oid, 'skills/'])
  if (lt.ok) {
    for (const line of lt.stdout.split('\n')) {
      const m = /^\d+ tree ([0-9a-f]+)\t(.+)$/.exec(line.trim())
      if (!m) continue
      const nm = m[2].startsWith('skills/') ? m[2].slice('skills/'.length) : m[2]
      trees.set(nm, m[1])
    }
  }
  const view = { oid, manifest, manifestOk, manifestErr, ledger, ledgerOk, ledgerErr, trees, hasLedger: lRaw !== null }
  if (cache) cache.set(key, view)
  return view
}

/** 把 git tree 物化到临时目录并算内容哈希（用于对比本机内容）。 */
async function hashTreeOid(repoDir, treeOid) {
  if (!treeOid) return { ok: false, unprovable: true }
  const tmp = mkdtempSync(join(tmpdir(), 'skills-v4-hash-'))
  try {
    const idx = join(tmp, '.index')
    const env = { GIT_INDEX_FILE: idx }
    const dest = join(tmp, 'd')
    mkdirSync(dest, { recursive: true })
    const rt = await g(repoDir, ['read-tree', '--prefix=x/', treeOid], { env })
    if (!rt.ok) return { ok: false, unprovable: true }
    const ci = await g(repoDir, ['-c', 'core.autocrlf=false', '--work-tree', dest, 'checkout-index', '-a', '-f'], { env })
    if (!ci.ok) return { ok: false, unprovable: true }
    return hashSkillTree(join(dest, 'x'))
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
}

/** 从 git tree 安装技能目录到 skillRoot；返回 {ok}。 */
async function installTreeToLocal(repoDir, treeOid, name, skillRoot) {
  const dest = join(skillRoot, name)
  if (existsSync(dest)) return { ok: false, reason: 'exists' }
  const tmp = mkdtempSync(join(tmpdir(), 'skills-v4-install-'))
  try {
    const idx = join(tmp, '.index')
    const env = { GIT_INDEX_FILE: idx }
    const prefix = `${name}/`
    const rt = await g(repoDir, ['read-tree', `--prefix=${prefix}`, treeOid], { env })
    if (!rt.ok) return { ok: false, reason: 'read-tree' }
    mkdirSync(skillRoot, { recursive: true })
    const ci = await g(repoDir, ['-c', 'core.autocrlf=false', '--work-tree', skillRoot, 'checkout-index', '-a', '-f'], { env })
    if (!ci.ok) return { ok: false, reason: 'checkout-index' }
    return { ok: true }
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
}

// ── 协议判定 ──────────────────────────────────────────────────────────────

async function historyProtocolInfo(repoDir, tipOid) {
  // 返回 {hasV1:boolean, downgradeOid:null|string}
  if (!tipOid) return { hasV1: false, downgradeOid: null }
  const r = await g(repoDir, ['log', '-n', '60', '--format=%H', tipOid, '--', MANIFEST_FILE])
  if (!r.ok) return { hasV1: false, downgradeOid: null }
  const oids = r.stdout.split('\n').map((s) => s.trim()).filter(Boolean)
  let hasV1 = false
  let downgradeOid = null
  for (const oid of oids) {
    const raw = await showText(repoDir, oid, MANIFEST_FILE)
    if (raw === null) continue
    const p = parseManifestStrict(raw)
    if (!p.ok) continue
    if (p.manifest.protocol === 1) { hasV1 = true; break }
  }
  if (hasV1) {
    // 找授权降级边界：commit 带 trailer、父有 protocol:1、本提交无 protocol、
    // 变更仅限 manifest/ledger
    const lg = await g(repoDir, ['log', '-n', '60', '--format=%H%x1f%B%x1e', tipOid])
    if (lg.ok) {
      for (const chunk of lg.stdout.split('\x1e')) {
        const [oid, body] = chunk.trim().split('\x1f')
        if (!oid || !body) continue
        const lines = body.split('\n').map((s) => s.trim())
        if (!lines.includes('Skills-Sync-Downgrade: 1')) continue
        const meta = await commitMeta(repoDir, oid)
        let okParent = false
        for (const p of meta.parents) {
          const pm = await showText(repoDir, p, MANIFEST_FILE)
          if (pm === null) continue
          const pp = parseManifestStrict(pm)
          if (pp.ok && pp.manifest.protocol === 1) { okParent = true; break }
        }
        if (!okParent) continue
        // diff 仅 manifest / ledger
        const parent = meta.parents[0]
        const rd = await g(repoDir, ['diff-tree', '--no-commit-id', '--name-only', '-r', parent, oid])
        const names = rd.ok ? rd.stdout.split('\n').map((s) => s.trim()).filter(Boolean) : []
        const allowed = new Set([MANIFEST_FILE, TOMBSTONES_FILE])
        if (names.length > 0 && names.every((n) => allowed.has(n))) { downgradeOid = oid; break }
      }
    }
  }
  return { hasV1, downgradeOid }
}

async function findMigrationBoundary(repoDir, tipOid) {
  if (!tipOid) return null
  const r = await g(repoDir, ['log', '-n', '60', '--format=%H', tipOid, '--', MANIFEST_FILE])
  if (!r.ok) return null
  const oids = r.stdout.split('\n').map((s) => s.trim()).filter(Boolean) // newest → oldest
  for (let i = 0; i < oids.length; i += 1) {
    const raw = await showText(repoDir, oids[i], MANIFEST_FILE)
    const p = raw !== null ? parseManifestStrict(raw) : { ok: false }
    if (p.ok && p.manifest.protocol === 1) {
      // 它是边界若其父（前一版）不是 v1
      const prevRaw = i + 1 < oids.length ? await showText(repoDir, oids[i + 1], MANIFEST_FILE) : null
      const prev = prevRaw !== null ? parseManifestStrict(prevRaw) : { ok: false }
      if (!(prev.ok && prev.manifest.protocol === 1)) return oids[i]
      return oids[i] // 最新含 protocol 的入口（近似边界）
    }
  }
  return null
}

async function classifyTip(repoDir, oid, stateCtx) {
  // 返回 {kind:'legacy'|'v1'|'conflict', reason?, manifest?, ledger?}
  if (!oid) return { kind: 'legacy' }
  const mRaw = await showText(repoDir, oid, MANIFEST_FILE)
  if (mRaw === null) {
    // 分支存在但无清单：legacy（保持旧形态）
    return { kind: 'legacy' }
  }
  const p = parseManifestStrict(mRaw)
  if (!p.ok) return { kind: 'conflict', reason: `manifest-${p.error}` }
  const pk = protocolKind(p.manifest)
  if (pk === 'unknown') return { kind: 'conflict', reason: 'protocol-unknown' }
  if (pk === 'v1') {
    const lRaw = await showText(repoDir, oid, TOMBSTONES_FILE)
    if (lRaw === null) return { kind: 'conflict', reason: 'ledger-missing' }
    const lp = parseLedgerText(lRaw)
    if (!lp.ok) return { kind: 'conflict', reason: `ledger-${lp.error}` }
    return { kind: 'v1', manifest: p.manifest, ledger: lp.ledger }
  }
  // legacy (protocol missing/<1): 检查曾启用证据
  const hist = await historyProtocolInfo(repoDir, oid)
  const stateEvidence = Boolean(stateCtx?.epoch)
  if ((hist.hasV1 || stateEvidence) && !hist.downgradeOid) return { kind: 'conflict', reason: 'protocol-lost' }
  return { kind: 'legacy', downgradeOid: hist.downgradeOid }
}

async function fetchRemote(repoDir, remoteBranch) {
  const r = await g(repoDir, ['fetch', 'origin', `refs/heads/${remoteBranch}:${PROBE_REF}`], { network: true })
  if (r.ok) { const oid = await revParse(repoDir, PROBE_REF); return { ok: true, oid } }
  if (/couldn't find remote ref|not our ref|no such ref/i.test(r.stderr)) return { ok: true, oid: null, missing: true }
  return { ok: false, error: (r.stderr || '').trim().split('\n')[0] || 'fetch-failed' }
}

/**
 * 协议判定（只读）。返回 {state:'legacy'|'v1'|'conflict', reason?, localOid, remoteOid, epoch?}
 */
export async function resolveProtocolState(memDir, opts = {}) {
  const branch = opts.localBranch ?? DEFAULT_BRANCH
  const remoteBranch = opts.remoteBranch ?? DEFAULT_REMOTE_BRANCH
  const stateDir = opts.stateDir ?? defaultStateDir()
  const skillRoot = opts.skillRoot ?? defaultSkillRoot()
  const localOid = await revParse(memDir, `refs/heads/${branch}`)
  let remote = { ok: true, oid: null }
  if (opts.probeRemote !== false) {
    const hasOrigin = await g(memDir, ['remote', 'get-url', 'origin'])
    if (!hasOrigin.ok) remote = { ok: true, oid: null }
    else remote = await fetchRemote(memDir, remoteBranch)
  } else remote = { ok: true, oid: null }
  if (remote.ok === false) {
    // fetch 失败：仍可用本地信息判定（网络失败时由调用方决定拒绝）
    return { state: 'conflict', reason: `fetch-failed:${remote.error}`, localOid, remoteOid: null, remoteError: remote.error }
  }
  const remoteOid = remote.oid ?? null
  const st = loadState(stateDir)
  const ctx = await getCtx(st, memDir, branch, skillRoot)
  const lc = await classifyTip(memDir, localOid, ctx)
  const rc = await classifyTip(memDir, remoteOid, ctx)
  if (lc.kind === 'conflict') return { state: 'conflict', reason: lc.reason, localOid, remoteOid }
  if (rc.kind === 'conflict') return { state: 'conflict', reason: rc.reason, localOid, remoteOid }
  if (lc.kind === 'v1' || rc.kind === 'v1') {
    const tip = remoteOid ?? localOid
    const epoch = ctx.epoch ?? (await findMigrationBoundary(memDir, tip ?? localOid))
    return { state: 'v1', localOid, remoteOid, epoch, adopt: !ctx.epoch }
  }
  return { state: 'legacy', localOid, remoteOid, epoch: lc.downgradeOid ?? rc.downgradeOid ?? null }
}

// ── 提交构造 ──────────────────────────────────────────────────────────────

/**
 * 组装一棵只含 skills/<name> 子树 + manifest + ledger 的提交树并提交。
 * trees: [{name, treeOid}|{name, localDir}]；返回 {ok, commit, tree}
 */
async function buildCommit(repoDir, { parents, manifestText, ledgerText, trees, message }) {
  const tmp = mkdtempSync(join(tmpdir(), 'skills-v4-build-'))
  try {
    const idx = join(tmp, '.index')
    const env = { GIT_INDEX_FILE: idx }
    let r = await g(repoDir, ['read-tree', '--empty'], { env })
    if (!r.ok) return { ok: false, error: 'read-tree-empty' }
    for (const t of trees) {
      if (t.treeOid) {
        r = await g(repoDir, ['read-tree', `--prefix=skills/${t.name}/`, t.treeOid], { env })
        if (!r.ok) return { ok: false, error: `read-tree-prefix:${t.name}` }
      }
    }
    // 元数据文件写进临时工作树
    const metaFiles = []
    if (manifestText !== null && manifestText !== undefined) {
      writeFileSync(join(tmp, MANIFEST_FILE), manifestText, 'utf8')
      metaFiles.push(MANIFEST_FILE)
    }
    if (ledgerText !== null && ledgerText !== undefined) {
      writeFileSync(join(tmp, TOMBSTONES_FILE), ledgerText, 'utf8')
      metaFiles.push(TOMBSTONES_FILE)
    }
    if (metaFiles.length > 0) {
      r = await g(repoDir, ['--work-tree', tmp, 'add', '-f', '--', ...metaFiles], { env })
      if (!r.ok) return { ok: false, error: 'add-meta' }
    }
    // 本机内容直接发布/恢复的技能
    for (const t of trees) {
      if (!t.treeOid && t.localDir) {
        const dest = join(tmp, 'skills', t.name)
        mkdirSync(dirname(dest), { recursive: true })
        cpSync(t.localDir, dest, { recursive: true, filter: (src) => {
          const nm = src.split(/[\\/]/).pop()
          if (SKIP_NAMES.has(nm)) return false
          try { return !lstatSync(src).isSymbolicLink() } catch { return false }
        } })
        r = await g(repoDir, ['--work-tree', tmp, 'add', '-f', '--', `skills/${t.name}`], { env })
        if (!r.ok) return { ok: false, error: `add-local:${t.name}` }
      }
    }
    r = await g(repoDir, ['write-tree'], { env })
    if (!r.ok) return { ok: false, error: 'write-tree' }
    const tree = r.stdout.trim()
    const args = ['commit-tree', tree]
    for (const p of parents.filter(Boolean)) args.push('-p', p)
    args.push('-m', message)
    r = await g(repoDir, args)
    if (!r.ok) return { ok: false, error: `commit-tree:${(r.stderr || '').trim().split('\n')[0]}` }
    return { ok: true, commit: r.stdout.trim(), tree }
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
}

// ── 变更边验证 ────────────────────────────────────────────────────────────

/**
 * 从 fromOid 到 toOid 的新提交逐边核对（含所有父）。返回 {ok, repairs:[], conflicts:[]}
 * repairs：可证明的删除（父有成员 → 子删名删树无墓碑）。
 * conflicts：父有墓碑 → 子账本丢失且非恢复。
 */
async function verifyEdges(repoDir, fromOid, toOid, cache) {
  const repairs = []
  const conflicts = []
  if (!toOid) return { ok: true, repairs, conflicts }
  if (!fromOid || !(await isAncestor(repoDir, fromOid, toOid))) return { ok: true, repairs, conflicts, skipped: true }
  const rl = await g(repoDir, ['rev-list', '--parents', `${fromOid}..${toOid}`])
  if (!rl.ok) return { ok: true, repairs, conflicts }
  const commits = rl.stdout.split('\n').map((s) => s.trim()).filter(Boolean).map((line) => line.split(' '))
  for (const [c, ...parents] of commits) {
    const vc = await readView(repoDir, c, cache)
    for (const p of parents) {
      if (p === fromOid) { /* boundary parent still useful? skip */ }
      const vp = await readView(repoDir, p, cache)
      const cSkills = new Set(vc.manifest.skills ?? [])
      const cTombs = new Map((vc.ledger.tombstones ?? []).map((t) => [t.path, t]))
      const pTombs = new Map((vp.ledger.tombstones ?? []).map((t) => [t.path, t]))
      // 父成员被删（名+树都没）却无墓碑 → 修复
      for (const name of vp.manifest.skills ?? []) {
        if (cSkills.has(name)) continue
        if (vc.trees.has(name)) continue
        const tOid = vp.trees.get(name)
        if (!tOid) continue // 待发布成员：无树不可修复
        const path = `skills/${name}`
        if (cTombs.has(path)) continue
        const meta = await commitMeta(repoDir, c)
        const hh = await hashTreeOid(repoDir, tOid)
        if (!hh.ok) { conflicts.push({ name, reason: 'repair-unprovable' }); continue }
        repairs.push({
          path, kind: 'skill',
          deletedRevision: vp.manifest.revisions?.[name] ?? deterministicRevision(p, name, tOid),
          treeOid: tOid, fromCommit: p, contentHash: hh.hash,
          deletedAt: new Date((meta.ct || 0) * 1000).toISOString(), deletedBy: 'repair',
        })
      }
      // 父有墓碑，子丢失
      for (const [path, t] of pTombs) {
        if (cTombs.has(path)) continue
        const name = path.slice('skills/'.length)
        const restored = cSkills.has(name) && vc.trees.has(name)
        if (!restored) conflicts.push({ name, reason: 'swallowed-tombstone' })
      }
    }
  }
  // 去重
  const seen = new Set()
  const uniq = []
  for (const t of repairs) {
    const k = `${t.path}|${t.treeOid}|${t.fromCommit}`
    if (seen.has(k)) continue
    seen.add(k); uniq.push(t)
  }
  return { ok: conflicts.length === 0, repairs: uniq, conflicts }
}

// ── 出向与基线 ────────────────────────────────────────────────────────────

function threeWay(b, o, t) {
  if (o === t) return { ok: true, value: o }
  if (o === b) return { ok: true, value: t }
  if (t === b) return { ok: true, value: o }
  return { ok: false }
}

function baseTools() { return { now: () => new Date(), host: hostname() } }

// ── 归档执行 ──────────────────────────────────────────────────────────────

function copyDirAndVerify(src, dest) {
  const tmp = `${dest}.tmp-${process.pid}-${Date.now()}`
  try {
    cpSync(src, tmp, { recursive: true })
    const hs = hashSkillTree(src)
    const ht = hashSkillTree(tmp)
    if (!hs.ok || !ht.ok || hs.hash !== ht.hash) {
      try { rmSync(tmp, { recursive: true, force: true }) } catch { /* ignore */ }
      return { ok: false, reason: 'verify-failed' }
    }
    renameSync(tmp, dest)
    rmSync(src, { recursive: true, force: true })
    return { ok: true }
  } catch (error) {
    try { rmSync(tmp, { recursive: true, force: true }) } catch { /* ignore */ }
    return { ok: false, reason: error?.message ?? String(error) }
  }
}

/** 把目录移动到归档位置；同卷 rename，跨卷（EXDEV/EPERM）则拷贝+校验+删源。 */
function moveDirToArchive(srcDir, archiveRoot, name) {
  const res = reserveArchiveDir(archiveRoot, today(), name)
  if (!res.ok) return { ok: false, code: 'archive', reason: res.reason }
  try {
    renameSync(srcDir, res.path)
    return { ok: true, path: res.path }
  } catch (error) {
    if (error?.code === 'EXDEV' || error?.code === 'EPERM' || error?.code === 'EACCES') {
      const cp = copyDirAndVerify(srcDir, res.path)
      if (cp.ok) return { ok: true, path: res.path }
      return { ok: false, code: 'archive', reason: cp.reason }
    }
    return { ok: false, code: 'archive', reason: error?.message ?? String(error) }
  }
}

function archiveLocalSkill(skillRoot, archiveRoot, name, expectedHash, contentAdd, contentHash) {
  const dir = join(skillRoot, name)
  if (!existsSync(dir)) return { ok: true, skipped: true }
  const h = hashSkillTree(dir)
  if (!h.ok) return { ok: false, code: 'unprovable', reason: h.reason }
  if (expectedHash && h.hash !== expectedHash) return { ok: false, code: 'modified', hash: h.hash }
  const mv = movableCheck(dir)
  if (!mv.ok) return { ok: false, code: 'private', reason: mv.reason }
  return moveDirToArchive(dir, archiveRoot, name)
}

// ── 结果 formatter ────────────────────────────────────────────────────────

export function formatSkillsResult(r) {
  if (r.message) return r
  const bits = []
  if (r.ok === false) bits.push('失败')
  if (r.skipped) bits.push(`跳过(${r.skipped})`)
  if (r.protocol) bits.push(`protocol=${r.protocol}`)
  if (r.protocolConflict) bits.push(`协议冲突:${r.protocolConflict}`)
  if (r.committedOid) bits.push(`commit=${r.committedOid.slice(0, 10)}`)
  if (r.pendingDeletion?.length) bits.push(`候选=${r.pendingDeletion.map((p) => p.name).join(',')}`)
  if (r.removedLocal?.length) bits.push(`本地移除=${r.removedLocal.join(',')}`)
  if (r.keptLocalModified?.length) bits.push(`本地已改=${r.keptLocalModified.join(',')}`)
  if (r.keptLocalPrivate?.length) bits.push(`本地私有项=${r.keptLocalPrivate.join(',')}`)
  if (r.tombstoned?.length) bits.push(`墓碑=${r.tombstoned.join(',')}`)
  if (r.tombstoneWin?.length) bits.push(`墓碑收敛=${r.tombstoneWin.join(',')}`)
  if (r.pendingAlign?.length) bits.push(`待对齐=${r.pendingAlign.join(',')}`)
  if (r.firstAlign?.length) bits.push(`首次对齐=${r.firstAlign.join(',')}`)
  if (r.conflicts?.length) bits.push(`冲突=${r.conflicts.map((c) => c.name ?? c.path ?? c).join(',')}`)
  if (r.pendingOps?.length) bits.push(`待办=${r.pendingOps.length}`)
  if (r.pushed) bits.push('已推送')
  if (r.archivePaths?.length) bits.push(`归档=${r.archivePaths.join(',')}`)
  if (bits.length === 0) bits.push('无变化')
  const out = { ...r, message: bits.join('；') }
  return out
}

// ── 同步主流程（v1） ──────────────────────────────────────────────────────

export async function runSkillsSyncV1(opts, resolved) {
  const { memDir, push = false } = opts
  const branch = opts.localBranch ?? DEFAULT_BRANCH
  const stateDir = opts.stateDir ?? defaultStateDir()
  const skillRoot = opts.skillRoot ?? defaultSkillRoot()
  const archiveRoot = opts.archiveRoot ?? defaultArchiveRoot()
  const now = new Date()
  const baseResult = { ok: true, protocol: 1, pendingDeletion: [], removedLocal: [], keptLocalModified: [], keptLocalPrivate: [], tombstoned: [], tombstoneWin: [], pendingAlign: [], firstAlign: [], conflicts: [], pendingOps: [], archivePaths: [], pushed: false }
  const st = loadState(stateDir)
  const ctx = await getCtx(st, memDir, branch, skillRoot)
  const cache = new Map()
  const localOid = resolved.localOid
  const remoteOid = resolved.remoteOid
  const tip = remoteOid ?? localOid
  // ── adopt（只读接入） ──
  if (!ctx.epoch) {
    const boundary = resolved.epoch ?? (await findMigrationBoundary(memDir, tip))
    ctx.epoch = boundary || tip || 'unknown'
    ctx.protocol = 1
    const tv = await readView(memDir, tip, cache)
    ctx.confirmed = {}
    const firstAlign = []
    for (const name of tv.manifest.skills ?? []) {
      const tOid = tv.trees.get(name)
      if (!tOid) continue
      const hh = await hashTreeOid(memDir, tOid)
      if (!hh.ok) continue
      const ldir = join(skillRoot, name)
      if (existsSync(ldir)) {
        const lh = hashSkillTree(ldir)
        if (lh.ok && lh.hash === hh.hash) {
          ctx.confirmed[name] = { revision: tv.manifest.revisions?.[name] ?? null, treeOid: tOid, contentHash: hh.hash }
        } else {
          firstAlign.push(name) // 本机副本未比对，不登记为已同步
        }
      }
    }
    ctx.lastVerifiedTip = tip
    saveState(stateDir, st)
    return formatSkillsResult({ ...baseResult, adopt: true, epoch: ctx.epoch, firstAlign })
  }
  // ── 恢复未完成操作 ──
  const rec = await recoverPendingOps({ memDir, branch, stateDir, skillRoot, archiveRoot, push: false })
  baseResult.pendingOps = rec.remaining
  if (rec.remaining.length > 0) {
    return formatSkillsResult({ ...baseResult, ok: false, message: undefined, pushed: false })
  }
  if (!localOid && !remoteOid) return formatSkillsResult({ ...baseResult, skipped: 'empty-manifest' })

  // ── 视图与验证 ──
  const baseOid = await mergeBase(memDir, localOid, remoteOid)
  const vBase = await readView(memDir, baseOid, cache)
  const vOurs = await readView(memDir, localOid, cache)
  const vTheirs = await readView(memDir, remoteOid, cache)
  // 协议复核（合并输入若损坏）
  for (const v of [vBase, vOurs, vTheirs]) {
    if (!v.manifestOk || !v.ledgerOk) {
      return formatSkillsResult({ ...baseResult, ok: false, protocolConflict: 'view-invalid', conflicts: [{ name: 'protocol', reason: 'view-invalid' }] })
    }
  }
  const fromOid = ctx.lastVerifiedTip && (await isAncestor(memDir, ctx.lastVerifiedTip, remoteOid ?? localOid)) ? ctx.lastVerifiedTip : baseOid
  const edge = await verifyEdges(memDir, fromOid, remoteOid ?? localOid, cache)
  if (edge.conflicts.length > 0) {
    return formatSkillsResult({ ...baseResult, ok: false, conflicts: edge.conflicts, message: undefined })
  }
  // ── 三方合并 ──
  const mm = mergeManifests(vBase.manifest, vOurs.manifest, vTheirs.manifest)
  const ml = mergeLedgers(vBase.ledger.tombstones, [...vOurs.ledger.tombstones, ...edge.repairs], vTheirs.ledger.tombstones)
  const conflicts = [
    ...mm.conflicts.map((c) => ({ name: c.name, reason: c.reason })),
    ...ml.conflicts.map((c) => ({ name: c.path, reason: c.reason })),
  ]
  // 名字集合
  const names = new Set([
    ...(vBase.manifest.skills ?? []), ...(vOurs.manifest.skills ?? []), ...(vTheirs.manifest.skills ?? []),
    ...vBase.trees.keys(), ...vOurs.trees.keys(), ...vTheirs.trees.keys(),
  ])
  const tombByPath = new Map(ml.tombstones.map((t) => [t.path, t]))
  const chosenTrees = new Map() // name → treeOid | null (delete) | {localDir}
  for (const name of names) {
    const bT = vBase.trees.get(name), oT = vOurs.trees.get(name), tT = vTheirs.trees.get(name)
    const tomb = tombByPath.get(`skills/${name}`)
    if (tomb) {
      const extra = [bT, oT, tT].filter((x) => x && x !== tomb.treeOid)
      // 若树与墓碑一致或都不存在 → 删除；有其它内容 → 冲突
      const distinct = [...new Set(extra)]
      if (distinct.length > 0) {
        // 旧端写回同名旧树（同 tomb.treeOid）→ 收敛（tombstoneWin）
        conflicts.push({ name, reason: 'tombstone-vs-content' })
        continue
      }
      chosenTrees.set(name, null)
      continue
    }
    const tw = threeWay(bT, oT, tT)
    if (!tw.ok) { conflicts.push({ name, reason: 'tree-conflict' }); continue }
    if (tw.value !== undefined) chosenTrees.set(name, tw.value)
  }
  // 墓碑与清单冲突：墓碑 active 而 mm.skills 含名 → 以墓碑为准删名（tombstoneWin）
  let skills = [...mm.skills]
  const tombstoneWin = new Set()
  for (const t of ml.tombstones) {
    const name = t.path.slice('skills/'.length)
    if (skills.includes(name)) { skills = skills.filter((x) => x !== name); tombstoneWin.add(name) }
  }
  const revisions = { ...mm.revisions }
  if (conflicts.length > 0) {
    return formatSkillsResult({ ...baseResult, ok: false, protocol: 1, conflicts })
  }
  // ── 本地出向 / 首对齐 / pendingDeletion ──
  const confirmed = ctx.confirmed ?? {}
  const localSnapshot = ctx.local ?? {}
  const outbound = [] // names to publish from local dir
  const installs = [] // names to install from branch
  const pendingAlign = new Set()
  const firstAlign = new Set()
  const pendingDeletion = []
  for (const t of ml.tombstones) {
    const name = t.path.slice('skills/'.length)
    const ldir = join(skillRoot, name)
    if (existsSync(ldir)) {
      const h = hashSkillTree(ldir)
      if (h.ok && h.hash === t.contentHash) {
        // 计划归档移除
      }
    }
  }
  for (const name of skills) {
    const treeOid = chosenTrees.get(name) ?? null
    const rev = revisions[name]
    const ldir = join(skillRoot, name)
    const localExists = existsSync(ldir)
    const conf = confirmed[name]
    if (!conf) {
      // 无基线：不出向；缺则安装；有则 firstAlign
      if (localExists) { firstAlign.add(name) }
      else if (treeOid) { installs.push(name) }
      continue
    }
    if (!localExists) {
      if (treeOid) installs.push(name)
      if (localSnapshot[name]?.pendingAlign) pendingAlign.add(name)
      continue
    }
    const h = hashSkillTree(ldir)
    if (!h.ok) { conflicts.push({ name, reason: 'local-unprovable' }); continue }
    const R = treeOid !== conf.treeOid || rev !== conf.revision
    const L = h.hash !== conf.contentHash
    if (!L && !R) continue
    if (!L && R) {
      pendingAlign.add(name)
      localSnapshot[name] = { ...(localSnapshot[name] ?? {}), pendingAlign: true, keptHash: h.hash }
      continue
    }
    if (L && !R) {
      if (localSnapshot[name]?.pendingAlign) { conflicts.push({ name, reason: 'pending-align-modified' }); continue }
      outbound.push(name)
      continue
    }
    // L && R
    const branchHash = treeOid ? await hashTreeOid(memDir, treeOid) : null
    if (branchHash && branchHash.ok && branchHash.hash === h.hash) {
      // 已对齐
      confirmed[name] = { revision: rev ?? null, treeOid, contentHash: h.hash }
      delete localSnapshot[name]
    } else {
      conflicts.push({ name, reason: 'both-changed' })
    }
  }
  if (conflicts.length > 0) return formatSkillsResult({ ...baseResult, ok: false, protocol: 1, conflicts })
  // pendingDeletion 候选（mirrorIn 之前）：清单有、本机缺
  for (const name of skills) {
    if (!existsSync(join(skillRoot, name)) && chosenTrees.get(name)) {
      const treeOid = chosenTrees.get(name)
      pendingDeletion.push({
        name,
        token: encodeToken({ epoch: ctx.epoch, name, revision: revisions[name] ?? '', treeOid }),
        expectedHash: confirmed[name]?.contentHash ?? null,
      })
    }
  }
  // ── 构造提交 ──
  // 结果 manifest/ledger 文本
  for (const name of outbound) {
    revisions[name] = genRevision()
  }
  const manifestText = serializeManifestV1({ skills, revisions, protocol: 1 })
  const ledgerText = serializeLedger({ tombstones: ml.tombstones })
  const trees = []
  for (const [name, v] of chosenTrees) {
    if (v === null) continue
    if (outbound.includes(name)) trees.push({ name, localDir: join(skillRoot, name) })
    else trees.push({ name, treeOid: v })
  }
  // 是否与我们的外显状态相同
  const wantOurs = localOid && vOurs
  const manifestSame = wantOurs && serializeManifestV1({ skills: [...(vOurs.manifest.skills ?? [])], revisions: vOurs.manifest.revisions ?? {}, protocol: 1 }) === manifestText
  const ledgerSame = wantOurs && serializeLedger({ tombstones: vOurs.ledger.tombstones }) === ledgerText
  // 父集合
  let parents = []
  if (localOid && remoteOid) {
    if (await isAncestor(memDir, localOid, remoteOid)) parents = [remoteOid]
    else if (await isAncestor(memDir, remoteOid, localOid)) parents = [localOid]
    else parents = [localOid, remoteOid]
  } else if (localOid) parents = [localOid]
  else if (remoteOid) parents = [remoteOid]
  let newCommit = parents.length === 1 ? parents[0] : (parents[0] ?? null)
  let built = null
  // 需要提交的条件：本地有出向，或相对所选父有元数据差异，或合并树不同（two parents 分叉）
  const needCommit = outbound.length > 0 || !manifestSame || !ledgerSame || (parents.length === 2)
  if (needCommit) {
    built = await buildCommit(memDir, {
      parents,
      manifestText, ledgerText, trees,
      message: `chore(skills): sync (${skills.length} skills${ml.tombstones.length ? `, ${ml.tombstones.length} tombstones` : ''})`,
    })
    if (!built.ok) return formatSkillsResult({ ...baseResult, ok: false, protocol: 1, message: `提交构造失败：${built.error}` })
    newCommit = built.commit
    if (parents.length === 1) {
      const pt = await g(memDir, ['rev-parse', `${parents[0]}^{tree}`])
      if (pt.ok && pt.stdout.trim() === built.tree) {
        newCommit = parents[0]
        built = null
      }
    }
  }
  // ── actions：归档移除 + 安装 ──
  const actions = []
  for (const t of ml.tombstones) {
    const name = t.path.slice('skills/'.length)
    if (existsSync(join(skillRoot, name))) actions.push({ type: 'archive', name, expectedHash: t.contentHash })
  }
  for (const name of installs) actions.push({ type: 'install', name, treeOid: chosenTrees.get(name) })
  // 写 journal prepared（CAS 前）
  if (newCommit !== localOid && newCommit) {
    const j = loadJournal(stateDir)
    const sc = repoScope(memDir, branch)
    if (!Array.isArray(j.repos[sc])) j.repos[sc] = []
    j.repos[sc].push({ id: sha1(`${newCommit}:${Date.now()}`), kind: 'sync', expectedOld: localOid ?? '', targetCommit: newCommit, root: skillRoot, archiveRoot, actions, stage: 'prepared', pushed: false })
    saveJournal(stateDir, j)
    // CAS
    const u = await updateRefCAS(memDir, branch, newCommit, localOid ?? '')
    if (!u.ok) {
      // CAS 失败：删掉 prepared 记录，不改本机
      const j2 = loadJournal(stateDir)
      j2.repos[sc] = j2.repos[sc].filter((o) => o.id !== j.repos[sc][j.repos[sc].length - 1].id)
      saveJournal(stateDir, j2)
      return formatSkillsResult({ ...baseResult, ok: false, protocol: 1, conflicts: [{ name: 'cas', reason: 'cas-failed' }] })
    }
  }
  // 执行本机动作
  const actionRes = { removedLocal: [], keptLocalModified: [], keptLocalPrivate: [], archivePaths: [] }
  for (const a of actions) {
    if (a.type === 'archive') {
      const r = archiveLocalSkill(skillRoot, archiveRoot, a.name, a.expectedHash)
      if (r.ok && !r.skipped) { actionRes.removedLocal.push(a.name); actionRes.archivePaths.push(r.path) }
      else if (r.ok && r.skipped) { /* already gone */ }
      else if (r.code === 'modified') actionRes.keptLocalModified.push(a.name)
      else if (r.code === 'private' || r.code === 'unprovable') actionRes.keptLocalPrivate.push(a.name)
      else actionRes.keptLocalPrivate.push(a.name)
    } else if (a.type === 'install') {
      const res = await installTreeToLocal(memDir, a.treeOid, a.name, skillRoot)
      if (!res.ok) { /* leave */ }
    }
  }
  // 标记 journal done
  if (newCommit && newCommit !== localOid) {
    const j = loadJournal(stateDir)
    j.repos[repoScope(memDir, branch)] = (j.repos[repoScope(memDir, branch)] ?? []).map((o) => (o.targetCommit === newCommit ? { ...o, stage: 'done' } : o))
    saveJournal(stateDir, j)
  }
  // 更新状态
  for (const name of skills) {
    const treeOid = chosenTrees.get(name)
    if (!treeOid) continue
    const ldir = join(skillRoot, name)
    if (!existsSync(ldir)) continue
    if (pendingAlign.has(name)) continue
    const h = hashSkillTree(ldir)
    if (!h.ok) continue
    const branchHash = (outbound.includes(name)) ? h.hash : (await hashTreeOid(memDir, treeOid))
    if (branchHash && branchHash.ok && branchHash.hash === h.hash) {
      confirmed[name] = { revision: revisions[name] ?? null, treeOid, contentHash: h.hash }
      delete localSnapshot[name]
    }
  }
  ctx.local = localSnapshot
  ctx.epoch = ctx.epoch ?? resolved.epoch
  ctx.lastVerifiedTip = newCommit ?? remoteOid ?? localOid
  saveState(stateDir, st)
  // push
  let pushed = false
  if (push && newCommit) {
    const pend = hasPendingOps(stateDir, memDir, branch)
    if (!pend) {
      const p = await g(memDir, ['push', 'origin', `refs/heads/${branch}:refs/heads/${resolvedRemoteBranch(opts)}`], { network: true })
      pushed = p.ok
      if (!p.ok) {
        return formatSkillsResult({ ...baseResult, ...actionRes, ok: false, protocol: 1, pendingDeletion, tombstoneWin: [...tombstoneWin], pendingAlign: [...pendingAlign], firstAlign: [...firstAlign], committedOid: newCommit, pushed: false, message: undefined, conflicts: [{ name: 'push', reason: (p.stderr || '').trim().split('\n')[0] || 'push-failed' }] })
      }
    }
  }
  return formatSkillsResult({
    ...baseResult, ...actionRes,
    pendingDeletion,
    tombstoneWin: [...tombstoneWin],
    pendingAlign: [...pendingAlign],
    firstAlign: [...firstAlign],
    committedOid: newCommit,
    pushed,
    tombstoned: [],
  })
}

function resolvedRemoteBranch(opts) { return opts.remoteBranch ?? DEFAULT_REMOTE_BRANCH }

async function recoverPendingOps({ memDir, branch, stateDir, skillRoot, archiveRoot, push }) {
  const j = loadJournal(stateDir)
  const sc = repoScope(memDir, branch)
  const ops = j.repos[sc] ?? []
  const remaining = []
  for (const op of ops) {
    if (op.stage === 'done') continue
    if (op.stage === 'prepared') {
      // CAS 是否已发生？
      const tip = await revParse(memDir, `refs/heads/${branch}`)
      if (tip === op.targetCommit) { op.stage = 'committed' } else { op.stage = 'done'; continue }
    }
    if (op.stage === 'committed') {
      let allOk = true
      for (const a of op.actions ?? []) {
        if (a.type === 'archive') {
          const dir = join(op.root ?? skillRoot, a.name)
          if (!existsSync(dir)) continue
          const r = archiveLocalSkill(op.root ?? skillRoot, op.archiveRoot ?? archiveRoot, a.name, a.expectedHash)
          if (!r.ok) allOk = false
        } else if (a.type === 'install') {
          const dest = join(op.root ?? skillRoot, a.name)
          if (!existsSync(dest)) {
            const r = await installTreeToLocal(memDir, a.treeOid, a.name, op.root ?? skillRoot)
            if (!r.ok) allOk = false
          }
        }
      }
      op.stage = allOk ? 'done' : 'committed'
    }
    if (op.stage !== 'done') remaining.push(op)
  }
  j.repos[sc] = ops.filter((o) => o.stage !== 'done')
  saveJsonAtomic(journalFile(stateDir), j)
  return { remaining }
}

/** 显式命令入口先重放未完成的本机处置；仍有遗留则阻断后续操作。 */
async function guardPending(opts, branch, stateDir, skillRoot, archiveRoot) {
  const rec = await recoverPendingOps({ memDir: opts.memDir, branch, stateDir, skillRoot, archiveRoot, push: false })
  return rec.remaining.length > 0 ? { blocked: true, remaining: rec.remaining } : { blocked: false }
}

// ── 显式命令 ──────────────────────────────────────────────────────────────

function failResult(protocol, message, extra = {}) {
  return { ok: false, protocol, message, ...extra }
}

async function currentV1(memDir, branch) {
  return revParse(memDir, `refs/heads/${branch}`)
}

async function v1Context(opts, { requireV1 = true } = {}) {
  const branch = opts.localBranch ?? DEFAULT_BRANCH
  const stateDir = opts.stateDir ?? defaultStateDir()
  const skillRoot = opts.skillRoot ?? defaultSkillRoot()
  const resolved = await resolveProtocolState(opts.memDir, opts)
  if (resolved.state === 'conflict') return { error: 'conflict', resolved }
  if (requireV1 && resolved.state !== 'v1') return { error: 'legacy', resolved }
  const state = loadState(stateDir)
  const ctx = await getCtx(state, opts.memDir, branch, skillRoot)
  const oid = resolved.localOid ?? resolved.remoteOid
  const cache = new Map()
  const view = await readView(opts.memDir, oid, cache)
  return { resolved, state, ctx, oid, view, branch, stateDir, skillRoot, archiveRoot: opts.archiveRoot ?? defaultArchiveRoot(), cache }
}

export async function runSkillsStatus(opts) {
  const branch = opts.localBranch ?? DEFAULT_BRANCH
  const stateDir = opts.stateDir ?? defaultStateDir()
  const skillRoot = opts.skillRoot ?? defaultSkillRoot()
  const resolved = await resolveProtocolState(opts.memDir, opts)
  const state = loadState(stateDir)
  const ctx = await getCtx(state, opts.memDir, branch, skillRoot)
  const st = { ops: repoOps(stateDir, opts.memDir, branch).ops }
  const res = { ok: true, protocol: resolved.state, protocolConflict: resolved.state === 'conflict' ? resolved.reason : undefined, epoch: ctx.epoch ?? null, pendingOps: st.ops.length, pushed: false }
  return formatSkillsResult({ ...res, message: `protocol=${resolved.state}${res.epoch ? `；epoch=${res.epoch}` : ''}；pendingOps=${st.ops.length}${res.protocolConflict ? `；${res.protocolConflict}` : ''}` })
}

export async function runSkillsRemove(opts) {
  const c = await v1Context(opts)
  if (c.error === 'conflict') return failResult('conflict', `协议冲突：${c.resolved.reason}`)
  if (c.error === 'legacy') return failResult('legacy', '当前为 legacy（protocol 缺失）；请先运行 skills-sync.mjs migrate')
  return removeInternal(opts, c, { expectToken: null })
}

export async function runSkillsVerifyRemove(opts) {
  const c = await v1Context(opts)
  if (c.error === 'conflict') return failResult('conflict', `协议冲突：${c.resolved.reason}`)
  if (c.error === 'legacy') return failResult('legacy', '当前为 legacy；请先 migrate')
  if (!opts.expect) return failResult(1, 'verify-remove 需要 --expect <token>')
  const tok = decodeToken(opts.expect)
  if (!tok) return failResult(1, '无效的 --expect token')
  const view = c.view
  const name = opts.name
  if (tok.name !== name) return failResult(1, `token 的名字不匹配（token=${tok.name} name=${name}）`)
  if (tok.epoch !== c.ctx.epoch) return failResult(1, 'token 的周期不匹配（已过期）')
  if (!(view.manifest.skills ?? []).includes(name)) return failResult(1, '技能不在清单中')
  if ((view.manifest.revisions ?? {})[name] !== tok.revision) return failResult(1, 'token 版本已过期（revision 不符）')
  if (view.trees.get(name) !== tok.treeOid) return failResult(1, 'token 版本已过期（treeOid 不符）')
  return removeInternal(opts, c, { expectToken: tok })
}

async function removeInternal(opts, c, { expectToken }) {
  const { memDir, push = false } = opts
  const branch = c.branch
  const gd = await guardPending(opts, branch, c.stateDir, c.skillRoot, c.archiveRoot)
  if (gd.blocked) return failResult(1, '存在未完成的本机处置（pending），请先重试/处理后再试')
  const name = opts.name
  if (!isValidSkillName(name)) return failResult(1, '非法技能名')
  const view = c.view
  if (!(view.manifest.skills ?? []).includes(name)) return failResult(1, `技能 ${name} 不在清单中`)
  const tOid = view.trees.get(name)
  if (!tOid) return failResult(1, `树中不存在 skills/${name}`)
  const rev = view.manifest.revisions?.[name] ?? deterministicRevision(c.oid, name, tOid)
  // 本机校验
  const ldir = join(c.skillRoot, name)
  const bh = await hashTreeOid(memDir, tOid)
  if (!bh.ok) return failResult(1, '无法计算分支内容哈希')
  if (existsSync(ldir)) {
    const lh = hashSkillTree(ldir)
    if (!lh.ok) return failResult(1, '本机副本不可判定，拒绝删除')
    if (lh.hash !== bh.hash) return failResult(1, '本机副本已修改，与分支不一致；请先同步或处理本机改动')
  }
  // 同代重试幂等：已有当前墓碑则返回既有结果
  const existing = (view.ledger.tombstones ?? []).find((t) => t.path === `skills/${name}`)
  if (existing) return formatSkillsResult({ ok: true, protocol: 1, tombstoned: [name], committedOid: c.oid })
  const skills = (view.manifest.skills ?? []).filter((n) => n !== name)
  const revisions = { ...(view.manifest.revisions ?? {}) }
  delete revisions[name]
  const tomb = {
    path: `skills/${name}`, kind: 'skill', deletedRevision: rev, treeOid: tOid, fromCommit: c.oid,
    contentHash: bh.hash, deletedAt: new Date().toISOString(), deletedBy: hostname(),
  }
  const manifestText = serializeManifestV1({ skills, revisions, protocol: 1 })
  const ledgerText = serializeLedger({ tombstones: [...(view.ledger.tombstones ?? []), tomb] })
  const trees = []
  for (const [n, o] of view.trees) { if (n !== name) trees.push({ name: n, treeOid: o }) }
  const built = await buildCommit(memDir, { parents: [c.oid], manifestText, ledgerText, trees, message: `chore(skills): remove ${name}` })
  if (!built.ok) return failResult(1, `提交构造失败：${built.error}`)
  // journal prepared
  const actions = existsSync(ldir) ? [{ type: 'archive', name, expectedHash: bh.hash }] : []
  const j = loadJournal(c.stateDir)
  const sc = repoScope(memDir, branch)
  if (!Array.isArray(j.repos[sc])) j.repos[sc] = []
  const opId = sha1(`${built.commit}:${Date.now()}:${name}`)
  j.repos[sc].push({ id: opId, kind: 'remove', expectedOld: c.oid, targetCommit: built.commit, root: c.skillRoot, archiveRoot: c.archiveRoot, actions, stage: 'prepared', pushed: false })
  saveJournal(c.stateDir, j)
  const u = await updateRefCAS(memDir, branch, built.commit, c.oid)
  if (!u.ok) {
    const j2 = loadJournal(c.stateDir)
    j2.repos[sc] = j2.repos[sc].filter((o) => o.id !== opId)
    saveJournal(c.stateDir, j2)
    return failResult(1, 'CAS 失败（分支已被推进），请重试')
  }
  // actions
  const res = { ok: true, protocol: 1, tombstoned: [name], committedOid: built.commit, removedLocal: [], keptLocalModified: [], keptLocalPrivate: [], archivePaths: [], pushed: false }
  let allOk = true
  for (const a of actions) {
    const r = archiveLocalSkill(c.skillRoot, c.archiveRoot, name, a.expectedHash)
    if (r.ok && !r.skipped) { res.removedLocal.push(name); res.archivePaths.push(r.path) }
    else if (!r.ok) { allOk = false; if (r.code === 'modified') res.keptLocalModified.push(name); else res.keptLocalPrivate.push(name) }
  }
  const j3 = loadJournal(c.stateDir)
  j3.repos[sc] = (j3.repos[sc] ?? []).map((o) => (o.id === opId ? { ...o, stage: allOk ? 'done' : 'committed' } : o))
  saveJournal(c.stateDir, j3)
  // state update
  const st = loadState(c.stateDir)
  const ctx = await getCtx(st, memDir, branch, c.skillRoot)
  delete ctx.confirmed?.[name]
  ctx.lastVerifiedTip = built.commit
  saveState(c.stateDir, st)
  res.pendingOps = allOk ? [] : [{ id: opId }]
  if (push && allOk && !hasPendingOps(c.stateDir, memDir, branch)) {
    const p = await g(memDir, ['push', 'origin', `refs/heads/${branch}:refs/heads/${resolvedRemoteBranch(opts)}`], { network: true })
    res.pushed = p.ok
    if (!p.ok) res.ok = false
  }
  return formatSkillsResult(res)
}

export async function runSkillsRestore(opts) {
  const c = await v1Context(opts)
  if (c.error === 'conflict') return failResult('conflict', `协议冲突：${c.resolved.reason}`)
  if (c.error === 'legacy') return failResult('legacy', '当前为 legacy；请先 migrate')
  const gd = await guardPending(opts, c.branch, c.stateDir, c.skillRoot, c.archiveRoot)
  if (gd.blocked) return failResult(1, '存在未完成的本机处置（pending），请先重试/处理后再试')
  const name = opts.name
  if (!isValidSkillName(name)) return failResult(1, '非法技能名')
  const view = c.view
  const tomb = (view.ledger.tombstones ?? []).find((t) => t.path === `skills/${name}`)
  if (!tomb) return failResult(1, `技能 ${name} 没有活动墓碑`)
  const source = opts.from ?? tomb.fromCommit
  if (source !== tomb.fromCommit && opts.from) {
    // 显式来源必须与当前墓碑等价
    const lt = await g(opts.memDir, ['rev-parse', '--verify', '--quiet', `${source}:skills/${name}`])
    if (!lt.ok || lt.stdout.trim() !== tomb.treeOid) return failResult(1, '指定的恢复来源与当前墓碑不等价')
  }
  const lt = await g(opts.memDir, ['rev-parse', '--verify', '--quiet', `${source}:skills/${name}`])
  if (!lt.ok) return failResult(1, '墓碑的删前来源不可达，无法恢复')
  const treeOid = lt.stdout.trim()
  if (treeOid !== tomb.treeOid) return failResult(1, '恢复来源的树 OID 与墓碑不符')
  const skills = [...(view.manifest.skills ?? [])]
  if (!skills.includes(name)) skills.push(name)
  const revisions = { ...(view.manifest.revisions ?? {}), [name]: genRevision() }
  const manifestText = serializeManifestV1({ skills, revisions, protocol: 1 })
  const ledgerText = serializeLedger({ tombstones: (view.ledger.tombstones ?? []).filter((t) => t.path !== `skills/${name}`) })
  const trees = []
  for (const [n, o] of view.trees) trees.push({ name: n, treeOid: o })
  if (!view.trees.has(name)) trees.push({ name, treeOid })
  const built = await buildCommit(opts.memDir, { parents: [c.oid], manifestText, ledgerText, trees, message: `chore(skills): restore ${name}` })
  if (!built.ok) return failResult(1, `提交构造失败：${built.error}`)
  const u = await updateRefCAS(opts.memDir, c.branch, built.commit, c.oid)
  if (!u.ok) return failResult(1, `CAS 失败（${u.error}）`)
  const ldirR = join(c.skillRoot, name)
  let installedLocal = false
  if (!existsSync(ldirR)) {
    const ins = await installTreeToLocal(opts.memDir, treeOid, name, c.skillRoot)
    if (ins.ok) installedLocal = true
  }
  const st = loadState(c.stateDir)
  const ctx = await getCtx(st, opts.memDir, c.branch, c.skillRoot)
  const hh = await hashTreeOid(opts.memDir, treeOid)
  const lh = existsSync(ldirR) ? hashSkillTree(ldirR) : null
  if (hh.ok && lh && lh.ok && lh.hash === hh.hash) {
    ctx.confirmed = { ...(ctx.confirmed ?? {}), [name]: { revision: revisions[name], treeOid, contentHash: hh.hash } }
  }
  ctx.lastVerifiedTip = built.commit
  saveState(c.stateDir, st)
  const res = { ok: true, protocol: 1, committedOid: built.commit, tombstoned: [], installedLocal, pushed: false }
  if (opts.push) {
    const p = await g(opts.memDir, ['push', 'origin', `refs/heads/${c.branch}:refs/heads/${resolvedRemoteBranch(opts)}`], { network: true })
    res.pushed = p.ok; if (!p.ok) res.ok = false
  }
  return formatSkillsResult(res)
}

export async function runSkillsAlign(opts) {
  const c = await v1Context(opts)
  if (c.error === 'conflict') return failResult('conflict', `协议冲突：${c.resolved.reason}`)
  if (c.error === 'legacy') return failResult('legacy', '当前为 legacy；请先 migrate')
  const gd = await guardPending(opts, c.branch, c.stateDir, c.skillRoot, c.archiveRoot)
  if (gd.blocked) return failResult(1, '存在未完成的本机处置（pending），请先重试/处理后再试')
  const name = opts.name
  const take = opts.take
  if (!['shared', 'local'].includes(take)) return failResult(1, 'align 需要 --take shared|local')
  if (!opts.expect) return failResult(1, 'align 需要 --expect <token>')
  const tok = decodeToken(opts.expect)
  if (!tok || tok.name !== name) return failResult(1, '无效的 --expect token')
  if (tok.epoch !== c.ctx.epoch) return failResult(1, 'token 周期不匹配')
  const view = c.view
  if ((view.manifest.revisions ?? {})[name] !== tok.revision || view.trees.get(name) !== tok.treeOid) return failResult(1, 'token 版本已过期，请重新确认')
  const ldir = join(c.skillRoot, name)
  if (take === 'shared') {
    if (!view.trees.get(name)) return failResult(1, '分支没有该技能的树')
    // 先安全留存本机
    if (existsSync(ldir)) {
      const mv = movableCheck(ldir)
      if (!mv.ok) return failResult(1, `本机副本不可安全留存：${mv.reason}`)
      const res = moveDirToArchive(ldir, c.archiveRoot, name)
      if (!res.ok) return failResult(1, `无法归档本机副本：${res.reason}`)
    }
    const ins = await installTreeToLocal(opts.memDir, tok.treeOid, name, c.skillRoot)
    if (!ins.ok) return failResult(1, '安装分支版本失败')
    const st = loadState(c.stateDir)
    const ctx = await getCtx(st, opts.memDir, c.branch, c.skillRoot)
    const h = hashSkillTree(ldir)
    if (h.ok) ctx.confirmed = { ...(ctx.confirmed ?? {}), [name]: { revision: tok.revision, treeOid: tok.treeOid, contentHash: h.hash } }
    if (ctx.local?.[name]) delete ctx.local[name]
    saveState(c.stateDir, st)
    return formatSkillsResult({ ok: true, protocol: 1, aligned: name, take })
  }
  // local：显式以本机版本发布
  if (!existsSync(ldir)) return failResult(1, '本机没有该技能')
  const h = hashSkillTree(ldir)
  if (!h.ok) return failResult(1, '本机副本不可判定')
  const skills = [...(view.manifest.skills ?? [])]
  if (!skills.includes(name)) skills.push(name)
  const rev = genRevision()
  const revisions = { ...(view.manifest.revisions ?? {}), [name]: rev }
  const manifestText = serializeManifestV1({ skills, revisions, protocol: 1 })
  const ledgerText = serializeLedger({ tombstones: (view.ledger.tombstones ?? []).filter((t) => t.path !== `skills/${name}`) })
  const trees = []
  for (const [n, o] of view.trees) { if (n !== name) trees.push({ name: n, treeOid: o }) }
  trees.push({ name, localDir: ldir })
  const built = await buildCommit(opts.memDir, { parents: [c.oid], manifestText, ledgerText, trees, message: `chore(skills): align ${name} (take local)` })
  if (!built.ok) return failResult(1, `提交构造失败：${built.error}`)
  const u = await updateRefCAS(opts.memDir, c.branch, built.commit, c.oid)
  if (!u.ok) return failResult(1, 'CAS 失败')
  const st = loadState(c.stateDir)
  const ctx = await getCtx(st, opts.memDir, c.branch, c.skillRoot)
  ctx.confirmed = { ...(ctx.confirmed ?? {}), [name]: { revision: rev, treeOid: built.tree, contentHash: h.hash } }
  if (ctx.local?.[name]) delete ctx.local[name]
  ctx.lastVerifiedTip = built.commit
  saveState(c.stateDir, st)
  const res = { ok: true, protocol: 1, committedOid: built.commit, pushed: false }
  if (opts.push) {
    const p = await g(opts.memDir, ['push', 'origin', `refs/heads/${c.branch}:refs/heads/${resolvedRemoteBranch(opts)}`], { network: true })
    res.pushed = p.ok; if (!p.ok) res.ok = false
  }
  return formatSkillsResult(res)
}

export async function runSkillsMigrate(opts) {
  const { memDir, push = false } = opts
  const branch = opts.localBranch ?? DEFAULT_BRANCH
  const stateDir = opts.stateDir ?? defaultStateDir()
  const skillRoot = opts.skillRoot ?? defaultSkillRoot()
  const archiveRoot = opts.archiveRoot ?? defaultArchiveRoot()
  const resolved = await resolveProtocolState(memDir, opts)
  if (resolved.state === 'conflict') return failResult('conflict', `协议冲突：${resolved.reason}`)
  const gd = await guardPending(opts, branch, stateDir, skillRoot, archiveRoot)
  if (gd.blocked) return failResult(1, '存在未完成的本机处置（pending），请先重试/处理后再试')
  const st = loadState(stateDir)
  const ctx = await getCtx(st, memDir, branch, skillRoot)
  if (resolved.state === 'v1') {
    // 只读核对 / adopt
    const tip = resolved.remoteOid ?? resolved.localOid
    if (!ctx.epoch) {
      ctx.epoch = resolved.epoch ?? (await findMigrationBoundary(memDir, tip)) ?? tip
      ctx.protocol = 1
      const tv = await readView(memDir, tip, new Map())
      for (const name of tv.manifest.skills ?? []) {
        const tOid = tv.trees.get(name)
        if (!tOid) continue
        const hh = await hashTreeOid(memDir, tOid)
        if (!hh.ok) continue
        const ldir = join(skillRoot, name)
        if (existsSync(ldir)) {
          const lh = hashSkillTree(ldir)
          if (!lh.ok || lh.hash !== hh.hash) continue
        }
        ctx.confirmed[name] = { revision: tv.manifest.revisions?.[name] ?? null, treeOid: tOid, contentHash: hh.hash }
      }
      ctx.lastVerifiedTip = tip
      saveState(stateDir, st)
      return formatSkillsResult({ ok: true, protocol: 1, adopted: true, epoch: ctx.epoch, migrated: false })
    }
    return formatSkillsResult({ ok: true, protocol: 1, migrated: false, epoch: ctx.epoch })
  }
  // legacy → v1
  const localOid = resolved.localOid
  const view = await readView(memDir, localOid, new Map())
  // 有效清单：分支清单优先，其次本机种子（readManifest(memDir)）
  let seedSkills = view.manifest.skills
  if (!view.oid) {
    const seed = readManifest(memDir)
    seedSkills = seed.skills
  }
  if (!Array.isArray(seedSkills)) seedSkills = []
  // 严格读本机种子文件（若分支无清单）以防损坏
  if (!localOid || !(await showText(memDir, localOid, MANIFEST_FILE))) {
    const mf = join(memDir, MANIFEST_FILE)
    if (existsSync(mf)) {
      const raw = readFileSync(mf, 'utf8')
      const p = parseManifestStrict(raw)
      if (!p.ok) return failResult('legacy', `清单损坏（${p.error}），拒绝迁移`)
      seedSkills = p.manifest.skills
    }
  }
  const treeNames = [...view.trees.keys()]
  if (seedSkills.length === 0 && treeNames.length === 0) return failResult('legacy', '无可迁移内容（清单为空且树无技能）')
  // revisions 确定性
  const revisions = {}
  for (const n of seedSkills) {
    const tOid = view.trees.get(n) ?? ''
    revisions[n] = deterministicRevision(localOid ?? 'root', n, tOid)
  }
  const manifestText = serializeManifestV1({ skills: seedSkills, revisions, protocol: 1 })
  const ledgerText = serializeLedger({ tombstones: [] })
  const trees = treeNames.map((n) => ({ name: n, treeOid: view.trees.get(n) }))
  const parents = localOid ? [localOid] : []
  const built = await buildCommit(memDir, { parents, manifestText, ledgerText, trees, message: 'chore(skills): migrate to protocol 1' })
  if (!built.ok) return failResult('legacy', `提交构造失败：${built.error}`)
  const u = await updateRefCAS(memDir, branch, built.commit, localOid ?? '')
  if (!u.ok) return failResult('legacy', 'CAS 失败（分支被推进），请重试')
  // adopt state
  ctx.epoch = built.commit
  ctx.protocol = 1
  ctx.confirmed = {}
  for (const n of seedSkills) {
    const tOid = view.trees.get(n)
    if (!tOid) continue
    const hh = await hashTreeOid(memDir, tOid)
    if (hh.ok) ctx.confirmed[n] = { revision: revisions[n], treeOid: tOid, contentHash: hh.hash }
  }
  ctx.lastVerifiedTip = built.commit
  saveState(stateDir, st)
  const unlistedTree = treeNames.filter((n) => !seedSkills.includes(n))
  const unlistedMember = seedSkills.filter((n) => !view.trees.has(n))
  const res = { ok: true, protocol: 1, migrated: true, committedOid: built.commit, epoch: ctx.epoch, unlistedTree, unlistedMember, pushed: false }
  if (push) {
    const p = await g(memDir, ['push', 'origin', `refs/heads/${branch}:refs/heads/${resolvedRemoteBranch(opts)}`], { network: true })
    if (p.ok) {
      res.pushed = true
    } else {
      // 并发迁移：重取远端，看是否已有一个等价迁移（同父 / 同源清单 / 同 skills 子树 / 空账本）
      const rBranch = resolvedRemoteBranch(opts)
      const probe = await fetchRemote(memDir, rBranch)
      const remoteOid = probe.ok ? probe.oid : null
      let accepted = false
      if (remoteOid) {
        const rv = await readView(memDir, remoteOid, new Map())
        if (rv.manifest.protocol === 1 && (rv.ledger.tombstones ?? []).length === 0) {
          const meta = await commitMeta(memDir, remoteOid)
          const sameParent = (meta.parents[0] ?? '') === (localOid ?? '')
          const sameSkills = JSON.stringify(rv.manifest.skills ?? []) === JSON.stringify(seedSkills)
          const ourTree = await g(memDir, ['rev-parse', `${built.commit}:skills`])
          const remoteTree = await g(memDir, ['rev-parse', `${remoteOid}:skills`])
          const sameTree = ourTree.ok && remoteTree.ok && ourTree.stdout.trim() === remoteTree.stdout.trim()
          if (sameParent && sameSkills && sameTree) {
            const u2 = await updateRefCAS(memDir, branch, remoteOid, built.commit)
            if (u2.ok) {
              ctx.epoch = remoteOid
              ctx.lastVerifiedTip = remoteOid
              saveState(stateDir, st)
              res.committedOid = remoteOid
              res.epoch = remoteOid
              res.adoptedRemote = true
              accepted = true
            }
          }
        }
      }
      if (!accepted) {
        res.ok = false
        res.conflicts = [{ name: 'migrate', reason: 'concurrent-migrate-conflict' }]
      }
    }
  }
  return formatSkillsResult(res)
}

export async function runSkillsDowngrade(opts) {
  const c = await v1Context(opts)
  if (c.error === 'conflict') return failResult('conflict', `协议冲突：${c.resolved.reason}`)
  if (c.error === 'legacy') return failResult('legacy', '当前已是 legacy')
  const gd = await guardPending(opts, c.branch, c.stateDir, c.skillRoot, c.archiveRoot)
  if (gd.blocked) return failResult(1, '存在未完成的本机处置（pending），请先重试/处理后再试')
  const view = c.view
  const skills = [...(view.manifest.skills ?? [])]
  const manifestText = `${JSON.stringify({ skills }, null, 2)}\n`
  const trees = []
  for (const [n, o] of view.trees) trees.push({ name: n, treeOid: o })
  const built = await buildCommit(opts.memDir, { parents: [c.oid], manifestText, ledgerText: null, trees, message: `chore(skills): downgrade to legacy\n\nSkills-Sync-Downgrade: 1` })
  if (!built.ok) return failResult(1, `提交构造失败：${built.error}`)
  const u = await updateRefCAS(opts.memDir, c.branch, built.commit, c.oid)
  if (!u.ok) return failResult(1, `CAS 失败（${u.error}）`)
  const st = loadState(c.stateDir)
  const ctx = await getCtx(st, opts.memDir, c.branch, c.skillRoot)
  ctx.epoch = built.commit
  ctx.protocol = null
  ctx.lastVerifiedTip = built.commit
  delete ctx.confirmed
  saveState(c.stateDir, st)
  const res = { ok: true, protocol: 'legacy', committedOid: built.commit, pushed: false }
  if (opts.push) {
    const p = await g(opts.memDir, ['push', 'origin', `refs/heads/${c.branch}:refs/heads/${resolvedRemoteBranch(opts)}`], { network: true })
    res.pushed = p.ok; if (!p.ok) res.ok = false
  }
  return formatSkillsResult(res)
}

