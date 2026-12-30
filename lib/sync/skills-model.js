/**
 * lib/sync/skills-model.js — skills-global v4 纯模型层
 *
 * 纯函数与文件系统工具：manifest v1 严格解析、墓碑账本、按名/按 path 三方合并、
 * 内容哈希与可移动性检查、token 编解码、技能名校验。
 * 规则见 openspec/changes/skills-global-tombstone/spec.md（v4）。
 */
import { createHash, randomBytes } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, rmdirSync, statSync } from 'node:fs'
import { join, relative, sep } from 'node:path'

export const MANIFEST_FILE = 'skills-sync.manifest.json'
export const TOMBSTONES_FILE = 'skills-sync.tombstones.json'
export const SKILLS_DIR = 'skills'

/** 跳过（不属于同步内容）的目录/文件名。 */
export const SKIP_NAMES = new Set(['.git', 'node_modules', '.DS_Store'])
const RESERVED_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i

/** 严格技能名：单段、非隐藏？允许点开头？旧 validName 允许点但在 .hidden 被拒？旧测试拒 '.hidden' */
export function isValidSkillName(name) {
  if (typeof name !== 'string' || name.length === 0 || name.length > 64) return false
  if (name.startsWith('.') || name.endsWith('.') || name.endsWith(' ')) return false
  if (/[\\/:]/.test(name)) return false
  if (RESERVED_RE.test(name)) return false
  return /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name)
}

// ── manifest ──────────────────────────────────────────────────────────────

/** 严格解析 manifest 文本。返回 {ok:true, manifest:{skills,protocol?,revisions}} 或 {ok:false, error}。 */
export function parseManifestStrict(raw) {
  if (raw === undefined || raw === null) return { ok: false, error: 'manifest-missing' }
  let parsed
  try {
    parsed = JSON.parse(String(raw))
  } catch {
    return { ok: false, error: 'manifest-json' }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { ok: false, error: 'manifest-object' }
  if (!Array.isArray(parsed.skills)) return { ok: false, error: 'manifest-skills-array' }
  const seen = new Set()
  for (const n of parsed.skills) {
    if (typeof n !== 'string' || !isValidSkillName(n)) return { ok: false, error: 'manifest-bad-name' }
    if (seen.has(n)) return { ok: false, error: 'manifest-duplicate' }
    seen.add(n)
  }
  const out = { skills: [...parsed.skills] }
  if ('protocol' in parsed) out.protocol = parsed.protocol
  if (parsed.root !== undefined) out.root = parsed.root
  if (parsed.revisions !== undefined) {
    if (!parsed.revisions || typeof parsed.revisions !== 'object' || Array.isArray(parsed.revisions)) {
      return { ok: false, error: 'manifest-revisions' }
    }
    const revs = {}
    for (const [k, v] of Object.entries(parsed.revisions)) {
      if (!isValidSkillName(k)) return { ok: false, error: 'manifest-revisions-name' }
      if (typeof v !== 'string' || v.length === 0 || v.length > 64) return { ok: false, error: 'manifest-revisions-value' }
      revs[k] = v
    }
    out.revisions = revs
  }
  return { ok: true, manifest: out }
}

/** protocol 判定：'v1' | 'legacy' | 'unknown'。 */
export function protocolKind(manifest) {
  if (!manifest || manifest.protocol === undefined) return 'legacy'
  const p = manifest.protocol
  if (!Number.isInteger(p) || p < 1) return Number.isInteger(p) ? 'legacy' : 'unknown'
  return p === 1 ? 'v1' : 'unknown'
}

export function serializeManifestV1({ skills, revisions, protocol = 1 }) {
  const revs = {}
  for (const s of skills) {
    if (revisions && typeof revisions[s] === 'string' && revisions[s]) revs[s] = revisions[s]
  }
  return `${JSON.stringify({ skills: [...skills], protocol, revisions: revs }, null, 2)}\n`
}

export function genRevision() {
  return `r${randomBytes(6).toString('hex')}`
}

export function deterministicRevision(parentOid, name, treeOid) {
  return `r${createHash('sha1').update(`${parentOid}:${name}:${treeOid ?? ''}`).digest('hex').slice(0, 12)}`
}

// ── ledger ────────────────────────────────────────────────────────────────

const OID_RE = /^[0-9a-f]{40,64}$/
const HASH_RE = /^sha256:[0-9a-f]{64}$/

/** 校验单条墓碑；返回 {ok:true} 或 {ok:false}。 */
export function validateTombstone(t) {
  if (!t || typeof t !== 'object' || Array.isArray(t)) return { ok: false, error: 'tombstone-object' }
  if (typeof t.path !== 'string' || !t.path.startsWith('skills/')) return { ok: false, error: 'tombstone-path' }
  const name = t.path.slice('skills/'.length)
  if (!isValidSkillName(name) || name.includes('/')) return { ok: false, error: 'tombstone-path' }
  if (t.kind !== 'skill') return { ok: false, error: 'tombstone-kind' }
  if (typeof t.deletedRevision !== 'string' || t.deletedRevision.length === 0) return { ok: false, error: 'tombstone-revision' }
  if (typeof t.treeOid !== 'string' || !OID_RE.test(t.treeOid)) return { ok: false, error: 'tombstone-tree' }
  if (typeof t.fromCommit !== 'string' || !OID_RE.test(t.fromCommit)) return { ok: false, error: 'tombstone-from' }
  if (typeof t.contentHash !== 'string' || !HASH_RE.test(t.contentHash)) return { ok: false, error: 'tombstone-hash' }
  if (typeof t.deletedAt !== 'string' || Number.isNaN(Date.parse(t.deletedAt))) return { ok: false, error: 'tombstone-date' }
  return { ok: true }
}

/** 解析账本文本。返回 {ok:true, ledger, invalid:[...]} 或 {ok:false, error}。 */
export function parseLedgerText(raw) {
  if (raw === undefined || raw === null) return { ok: false, error: 'ledger-missing' }
  let parsed
  try {
    parsed = JSON.parse(String(raw))
  } catch {
    return { ok: false, error: 'ledger-json' }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { ok: false, error: 'ledger-object' }
  if (parsed.version !== 1) return { ok: false, error: 'ledger-version' }
  if (!Array.isArray(parsed.tombstones)) return { ok: false, error: 'ledger-tombstones' }
  const invalid = []
  const tombstones = []
  for (const t of parsed.tombstones) {
    const v = validateTombstone(t)
    if (!v.ok) { invalid.push({ entry: t, error: v.error }); continue }
    tombstones.push({ ...t })
  }
  return { ok: true, ledger: { version: 1, tombstones: normalizeTombstones(tombstones) }, invalid }
}

export function normalizeTombstones(list) {
  const byPath = new Map()
  for (const t of list) {
    if (!byPath.has(t.path)) byPath.set(t.path, [])
    byPath.get(t.path).push(t)
  }
  const out = []
  for (const path of [...byPath.keys()].sort()) {
    const arr = byPath.get(path)
    // 同 path 同身份去重（确定性：较早 deletedAt、再按 deletedBy）
    arr.sort((a, b) => identityOf(a).localeCompare(identityOf(b)) || String(a.deletedAt).localeCompare(String(b.deletedAt)) || String(a.deletedBy ?? '').localeCompare(String(b.deletedBy ?? '')))
    for (const t of arr) {
      if (out.length > 0 && out[out.length - 1].path === t.path && identityOf(out[out.length - 1]) === identityOf(t)) continue
      out.push(t)
    }
  }
  return out
}

export function serializeLedger(ledger) {
  return `${JSON.stringify({ version: 1, tombstones: normalizeTombstones(ledger.tombstones ?? []) }, null, 2)}\n`
}

/** 同代身份：path + deletedRevision + treeOid + contentHash。 */
export function identityOf(t) {
  return `${t.path}|${t.deletedRevision}|${t.treeOid}|${t.contentHash}`
}
function sameTombstone(a, b) {
  return a !== undefined && b !== undefined && identityOf(a) === identityOf(b)
}
function pickDeterministic(a, b) {
  if (String(a.deletedAt) < String(b.deletedAt)) return a
  if (String(a.deletedAt) > String(b.deletedAt)) return b
  return String(a.deletedBy ?? '') <= String(b.deletedBy ?? '') ? a : b
}

/**
 * 账本按 path 三方合并。
 * 返回 { tomsbtone... } 实际为 { tombstones: [], conflicts: [] }。
 */
export function mergeLedgers(base, ours, theirs) {
  const idx = (list) => {
    const m = new Map()
    for (const t of list ?? []) {
      if (!m.has(t.path)) m.set(t.path, [])
      m.get(t.path).push(t)
    }
    return m
  }
  const b = idx(base), o = idx(ours), t = idx(theirs)
  const paths = new Set([...b.keys(), ...o.keys(), ...t.keys()])
  const out = []
  const conflicts = []
  for (const path of [...paths].sort()) {
    const bl = b.get(path) ?? [], ol = o.get(path) ?? [], tl = t.get(path) ?? []
    // 同 path 多条目：先按身份看是否一致
    const allSame = (arr) => arr.every((x) => identityOf(x) === identityOf(arr[0]))
    const one = (arr) => {
      if (arr.length === 0) return undefined
      // 多个不同身份：判断是否含冲突
      return arr.slice().sort((x, y) => identityOf(x).localeCompare(identityOf(y)))[0]
    }
    const multiDiff = (arr) => arr.length > 1 && !allSame(arr)
    if (multiDiff(bl) || multiDiff(ol) || multiDiff(tl)) { conflicts.push({ path, reason: 'ledger-multi' }); continue }
    const be = one(bl), oe = one(ol), te = one(tl)
    if (be === undefined && oe === undefined && te === undefined) continue
    if (be === undefined) {
      if (oe !== undefined && te !== undefined) {
        if (sameTombstone(oe, te)) out.push(pickDeterministic(oe, te))
        else conflicts.push({ path, reason: 'ledger-both-added-different' })
      } else if (oe !== undefined) out.push(oe)
      else if (te !== undefined) out.push(te)
      continue
    }
    const oChanged = oe === undefined || !sameTombstone(be, oe)
    const tChanged = te === undefined || !sameTombstone(be, te)
    if (!oChanged && !tChanged) { out.push(be); continue }
    if (oChanged && !tChanged) { if (oe !== undefined) out.push(oe); continue }
    if (!oChanged && tChanged) { if (te !== undefined) out.push(te); continue }
    if (oe === undefined && te === undefined) continue
    if (oe === undefined || te === undefined) { conflicts.push({ path, reason: 'ledger-modify-delete' }); continue }
    if (sameTombstone(oe, te)) out.push(pickDeterministic(oe, te))
    else conflicts.push({ path, reason: 'ledger-different' })
  }
  return { tombstones: normalizeTombstones(out), conflicts }
}

// ── manifest 合并 ─────────────────────────────────────────────────────────

export function mergeManifests(base, ours, theirs) {
  const bs = new Set(base.skills ?? [])
  const os = new Set(ours.skills ?? [])
  const ts = new Set(theirs.skills ?? [])
  const names = new Set([...bs, ...os, ...ts])
  const skills = []
  const revisions = {}
  const conflicts = []
  const revOf = (m, n) => (m.revisions && typeof m.revisions[n] === 'string' ? m.revisions[n] : undefined)
  for (const n of [...names].sort()) {
    const b = bs.has(n), o = os.has(n), t = ts.has(n)
    let res
    if (o === t) res = o
    else if (o === b) res = t
    else if (t === b) res = o
    else { conflicts.push({ name: n, reason: 'manifest-conflict' }); continue }
    if (!res) continue
    const br = revOf(base, n), orv = revOf(ours, n), trv = revOf(theirs, n)
    let rev
    if (o && t && orv && trv) {
      if (orv === trv) rev = orv
      else if (orv === br) rev = trv
      else if (trv === br) rev = orv
      else { conflicts.push({ name: n, reason: 'revision-conflict' }); continue }
    } else if (o) rev = orv
    else rev = trv
    skills.push(n)
    if (rev) revisions[n] = rev
  }
  // 保持 base 顺序优先，其次新名字字典序
  const order = [...new Set([...(base.skills ?? []), ...skills])]
  const ordered = order.filter((n) => skills.includes(n))
  return { skills: ordered, revisions, conflicts }
}

// ── 内容哈希 / 可移动性 ────────────────────────────────────────────────────

function walkFiles(dir, out, relBase = dir) {
  const entries = readdirSync(dir, { withFileTypes: true })
  for (const e of entries) {
    if (SKIP_NAMES.has(e.name)) continue
    const p = join(dir, e.name)
    let st
    try { st = lstatSync(p) } catch { continue }
    if (st.isSymbolicLink()) continue
    if (st.isDirectory()) walkFiles(p, out, relBase)
    else if (st.isFile()) out.push({ p, rel: relative(relBase, p).split(sep).join('/'), mode: st.mode })
  }
}

/** 技能树同步内容哈希（跳过 SKIP_NAMES/符号链接；含 execFlag）。 */
export function hashSkillTree(dir) {
  try {
    if (!existsSync(dir) || !statSync(dir).isDirectory()) return { ok: false, unprovable: true, reason: 'not-dir' }
    const files = []
    walkFiles(dir, files)
    files.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0))
    const h = createHash('sha256')
    for (const f of files) {
      const bytes = readFileSync(f.p)
      h.update(f.rel)
      h.update('\0')
      h.update(f.mode & 0o111 ? '1' : '0')
      h.update('\0')
      h.update(bytes)
      h.update('\0')
    }
    return { ok: true, hash: `sha256:${h.digest('hex')}` }
  } catch (error) {
    return { ok: false, unprovable: true, reason: error?.message ?? String(error) }
  }
}

/**
 * 整个活动目录是否可安全移走（与同步内容哈希分开判断）。
 * 私有项 / 符号链接 / 重解析点 / 空目录 / 特殊文件 → 不可移动。
 */
export function movableCheck(dir) {
  try {
    const stack = ['']
    while (stack.length > 0) {
      const rel = stack.pop()
      const abs = rel === '' ? dir : join(dir, rel)
      const entries = readdirSync(abs, { withFileTypes: true })
      if (rel !== '' && entries.length === 0) return { ok: false, reason: `empty-dir:${rel}` }
      for (const e of entries) {
        if (SKIP_NAMES.has(e.name)) return { ok: false, reason: `private:${e.name}` }
        const p = join(abs, e.name)
        const st = lstatSync(p)
        if (st.isSymbolicLink()) return { ok: false, reason: `symlink:${rel ? `${rel}/` : ''}${e.name}` }
        if (st.isDirectory()) stack.push(rel === '' ? e.name : `${rel}/${e.name}`)
        else if (!st.isFile()) return { ok: false, reason: `special:${e.name}` }
      }
    }
    return { ok: true }
  } catch (error) {
    return { ok: false, reason: `scan-failed:${error?.message ?? error}` }
  }
}

// ── token ─────────────────────────────────────────────────────────────────

export function encodeToken({ epoch, name, revision, treeOid }) {
  return Buffer.from(JSON.stringify({ e: epoch, n: name, r: revision, t: treeOid }), 'utf8').toString('base64url')
}

export function decodeToken(token) {
  try {
    const o = JSON.parse(Buffer.from(String(token ?? ''), 'base64url').toString('utf8'))
    if (!o || typeof o !== 'object') return null
    if (typeof o.e !== 'string' || typeof o.n !== 'string' || typeof o.r !== 'string' || typeof o.t !== 'string') return null
    return { epoch: o.e, name: o.n, revision: o.r, treeOid: o.t }
  } catch {
    return null
  }
}

/** 归档目标：独占预留唯一目录。返回 {ok, path} 或 {ok:false}。 */
export function reserveArchiveDir(archiveRoot, dateStr, name) {
  try {
    const baseDir = join(archiveRoot, `skills-${dateStr}`)
    mkdirSync(baseDir, { recursive: true })
    for (let i = 0; i < 1000; i += 1) {
      const leaf = i === 0 ? name : `${name}-${i + 1}`
      const target = join(baseDir, leaf)
      try {
        mkdirSync(target, { recursive: false })
        // 独占确认未存在后立刻释放，由调用方 rename 占位（Windows 不能 rename 到已存在目录）
        rmdirSync(target)
        return { ok: true, path: target }
      } catch (error) {
        if (error?.code === 'EEXIST') continue
        return { ok: false, reason: error?.message ?? String(error) }
      }
    }
    return { ok: false, reason: 'too-many-collisions' }
  } catch (error) {
    return { ok: false, reason: error?.message ?? String(error) }
  }
}

/** 路径上任意一级是否存在符号链接/重解析点。 */
export function hasSymlinkComponent(p, stopAt) {
  const parts = []
  let cur = p
  for (;;) {
    parts.push(cur)
    const parent = join(cur, '..')
    if (parent === cur) break
    if (stopAt && cur === stopAt) break
    cur = parent
    if (parts.length > 64) break
  }
  for (const q of parts) {
    try {
      const st = lstatSync(q)
      if (st.isSymbolicLink()) return true
    } catch { /* missing is fine */ }
  }
  return false
}

export { rmSync }
