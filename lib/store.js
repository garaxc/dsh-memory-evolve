/**
 * dsh-memory-evolve — memory storage layer.
 *
 * Hermes-compatible persistent curated memory: plain-text files with `\n§\n`
 * entry delimiters, per-target character limits, a cross-process lock file,
 * atomic writes, and a drift guard that refuses full-file rewrites when the
 * on-disk content would not round-trip through the parser (manual edits,
 * shell appends, or sister-process writes).
 *
 * Write semantics mirror the Hermes memory tool:
 *   - add: append-only, skips the drift guard (never clobbers parsed entries),
 *     but refuses a file that exists and reads as empty (would wipe history);
 *   - replace / remove: match by a short unique substring, enforce the drift
 *     guard (full-file rewrite would discard un-roundtrippable content), back
 *     up drifted files to `<file>.bak.<timestamp>` before refusing.
 *
 * All operations are synchronous (files are tiny) and serialized through one
 * lock file per directory so multiple DSH processes or external editors
 * cannot interleave writes.
 *
 * Zero runtime dependencies (node:fs only).
 *
 * @module dsh-memory-evolve/store
 */

import { createHash } from 'node:crypto'
import { getLocale, translate, STORE_DICT, STORE_TAIL_DICT } from './i18n.js'

/** Translate through STORE_DICT in the active host locale. */
const st = (key, params) => translate(STORE_DICT, key, params, getLocale())
/** Translate through STORE_TAIL_DICT in the active host locale. */
const stt = (key, params) => translate(STORE_TAIL_DICT, key, params, getLocale())
import { spawnSync } from 'node:child_process'
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { extractEntryId, genEntryId, legacyIdFor, stripEntryId } from './sync/entryid.js'
import { searchIndices } from './memory-rank.js'

/** Entry delimiter, byte-compatible with Hermes MEMORY.md / USER.md. */
export const ENTRY_DELIMITER = '\n§\n'

/** 条目分隔符本体（U+00A7）。写入侧禁止出现，见 `SECTION_MARK` 的校验点。 */
export const SECTION_MARK = '\u00A7'

/** 程序维护的头部标记：分支归属 / 只在 DSH 注入 / 摘要。 */
const HEAD_TAG_RE = /\[(?:branch:[^\]\n]*|dsh-only|summary:[^\]\n]*)\]/gi

/**
 * 取出条目头部的程序标记（`[branch:…]` / `[dsh-only]` / `[summary:…]`），
 * 去重且保持出现顺序。`replace` 用它保住调用方没有重新提供、但也不该被
 * 悄悄丢掉的元数据（巡检 P2：原来整条替换会把这些标记一并抹掉）。
 * @param {string} entry - 条目原文。
 * @returns {string[]} 标记原文列表。
 */
export function headTagsOf(entry) {
  const out = []
  for (const match of String(entry ?? '').matchAll(HEAD_TAG_RE)) {
    if (!out.some((tag) => tag.toLowerCase() === match[0].toLowerCase())) out.push(match[0])
  }
  return out
}

/**
 * 把 `tags` 中尚未出现在条目里的标记插到其它头部标记之后（时间戳/身份证
 * 之后、正文之前）。已存在的标记不重复添加。
 * @param {string} entry - 待补标记的条目。
 * @param {string[]} tags - 应保留的标记列表。
 * @returns {string} 补齐后的条目。
 */
export function ensureHeadTags(entry, tags) {
  if (!Array.isArray(tags) || tags.length === 0) return entry
  let cut = 0
  for (;;) {
    const head = /^\[[^\]\n]*\]\s*/.exec(entry.slice(cut))
    if (head === null) break
    cut += head[0].length
  }
  const prefix = entry.slice(0, cut)
  const rest = entry.slice(cut)
  const missing = tags.filter((tag) => !prefix.toLowerCase().includes(tag.toLowerCase())
    && !entry.toLowerCase().includes(tag.toLowerCase()))
  if (missing.length === 0) return entry
  // 巡检 A7：头部标记必须是固定顺序（branch → dsh-only → summary），
  // 否则 replace 之后同一份文件的头部顺序会随写入路径变化，diff 噪声大、
  // 且按前缀匹配的地方（如 [branch:] 紧跟日期）会失效。
  const rank = (tag) => (tag.startsWith('[branch:') ? 0 : tag === '[dsh-only]' ? 1 : 2)
  const ordered = [...missing].sort((a, b) => rank(a) - rank(b))
  return `${prefix}${ordered.map((tag) => `${tag} `).join('')}${rest}`
}

/** drift 备份保留份数的默认值（巡检 A4：此前每次 drift 写一份，永不清理）。 */
const BACKUP_KEEP = 5

/**
 * 只保留某个文件最近 keep 份 `<file>.bak.<timestamp>` 备份。
 * 失败静默（备份清理不该影响主流程）。
 */
function pruneBackups(path, keep) {
  try {
    const dir = dirname(path)
    const base = basename(path) + '.bak.'
    const names = readdirSync(dir).filter((name) => name.startsWith(base))
    if (names.length <= keep) return
    names
      .map((name) => ({ name, at: Number(name.slice(base.length)) || 0 }))
      .sort((a, b) => b.at - a.at)
      .slice(keep)
      .forEach((item) => { try { unlinkSync(join(dir, item.name)) } catch {} })
  } catch {}
}

/** A lock file older than this is considered abandoned (stale). */
const STALE_LOCK_MS = 10_000
// 锁文件存在超过这个时长，即使记录的 pid 仍存活也当残留（pid 复用）：
// 锁内操作是毫秒级，十分钟仍未释放只可能是名字被别的进程复用（巡检 P2）。
const STALE_LOCK_HARD_MS = 10 * 60 * 1000
/** How long to keep waiting for the lock before failing loud. */
const LOCK_TIMEOUT_MS = 5_000
/** Spin interval while waiting for the lock. */
const LOCK_RETRY_MS = 25

/**
 * Split raw file text into trimmed, non-empty entries.
 * @param {string} text - raw file content.
 * @returns {string[]} the entries.
 */
export function parseEntries(text) {
  return text
    .split(ENTRY_DELIMITER)
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0)
}

/**
 * Serialize entries into canonical file text (entries joined by the
 * delimiter plus a trailing newline).
 * @param {string[]} entries - the entries.
 * @returns {string} canonical file content.
 */
/** Extract the `YYYY-MM-DD` date from an entry's stamp prefix; null when absent. */
export function extractEntryDate(entry) {
  // 身份证 [id:…] 在最前（跨设备合并锚点）：先剥离再匹配日期，否则带 ID
  // 的条目全部判为"无日期"（审查 P1：since/until/earliest/latest 失效）
  const match = /^\[(\d{4}-\d{2}-\d{2})/.exec(stripEntryId(entry))
  return match ? match[1] : null
}

/**
 * Branch-scope tag inside a KEY entry: `[2026-08-06] [branch:main,dev] 内容`.
 * Absent = visible in EVERY branch ("全部"). Multiple branches are a
 * comma-separated list; the tag always follows the date stamp.
 */
export const BRANCH_TAG_RE = /(?:^\[\d{4}-\d{2}-\d{2}[^\]]*\]\s*)?\[branch:([^\]]*)\]\s*/

/**
 * Parse the branch scope of one KEY entry.
 * @param {string} entry - the full entry text.
 * @returns {string[] | null} the branch names, or null when the entry has no
 *   branch tag (meaning "all branches").
 */
export function parseEntryBranches(entry) {
  const match = BRANCH_TAG_RE.exec(entry)
  if (match === null) return null
  const branches = match[1].split(',').map((b) => b.trim()).filter(Boolean)
  return branches.length > 0 ? branches : null
}

/**
 * 「仅 DSH」标记（tag）：`[2026-08-06] [dsh-only] 内容`，属程序元数据 tag
 * 之一（位置在时间戳与 [branch:…] 之后、正文之前）。
 *
 * 语义：该条目只适用于 DSH 自身（DSH 纪律/规则/架构类事实——外部执行器
 * 不是 DSH，不必遵循 DSH 规则）。因此：
 *   - DSH 自身快照注入：照常注入（本来就是给 DSH 的）；
 *   - 注入外部执行器（COI 任务的 injectTracks 记忆注入）：整条跳过
 *     （buildMemoryContext 的 excludeDshOnly 选项负责过滤）。
 * 由记忆 Tab 的条目操作按钮（MemoryStore.setEntryDshOnly）维护；编辑正文
 * 时经 splitEntryHead 原样保留，与 [branch:…] 同等对待。
 */
export const DSH_ONLY_TAG = '[dsh-only]'

/** 条目内 [dsh-only] 标记的正则（任意位置出现即视为已标记，兼容手写文件）。 */
export const DSH_ONLY_RE = /\[dsh-only\]\s*/

/**
 * 判断一条记忆条目是否带「仅 DSH」标记。
 * @param {string} entry - 完整条目文本。
 * @returns {boolean} true = 该条目只适用于 DSH，注入外部执行器时跳过。
 */
export function parseEntryDshOnly(entry) {
  return DSH_ONLY_RE.test(String(entry ?? ''))
}

/**
 * 「摘要」标记（tag）：`[2026-08-15] [summary:一句话摘要] 内容`，属程序元数据 tag
 * 之一（位置在时间戳与 [branch:…]、[dsh-only] 之后、正文之前）。
 *
 * 语义：该条目的摘要，用于渐进式披露时注入系统提示词（减少 token）。
 * 由 memory 工具 add action 的 summary 参数写入；编辑条目时经 splitEntryHead
 * 原样保留，与 [branch:…]、[dsh-only] 同等对待。
 */
export const SUMMARY_TAG_RE = /\[summary:([^\]]*)\]/

/**
 * 条目头部（程序元数据前缀）的正则：[id:…] → 时间戳（日期 / 日期时间 /
 * 时分）→ [git …]×N → [branch:…] → [dsh-only]，按 splitEntryHead 的已知
 * token 顺序匹配。summary 解析与剥离都以它锚定头部——正文里出现的
 * [summary:…] 文本（如 "[foo] [summary:bar]"）不在 head 序列中，不会被
 * 误当显式摘要（审查修复：SUMMARY_TAG_RE 此前未锚定，正文含同名文本
 * 会被误解析）。
 */
const ENTRY_HEAD_RE = /^(?:\[id:[0-9a-f]{8}\]\s*)?(?:\[\d{4}-\d{2}-\d{2}(?: \d{1,2}:\d{2}(?::\d{2})?)?\]\s*|\[\d{1,2}:\d{2}(?::\d{2})?\]\s*)?(?:\[git [^\]]+\]\s*)*(?:\[branch:[^\]]*\]\s*)?(?:\[dsh-only\]\s*)?/

/**
 * 解析一条记忆条目的摘要标签（只认头部位置的 [summary:…]）。
 * @param {string} entry - 完整条目文本。
 * @returns {string | null} 摘要文本，或 null（无显式摘要）。
 */
export function parseEntrySummary(entry) {
  const text = String(entry ?? '')
  const head = ENTRY_HEAD_RE.exec(text)
  if (head === null) return null
  const match = /^\[summary:([^\]]*)\]\s*/.exec(text.slice(head[0].length))
  return match ? match[1] : null
}

/**
 * 从条目正文自动生成摘要（无显式 [summary:...] 时的兜底）。
 * 剥离所有头部标记后取正文第一行，截断到 maxLen 字。
 * @param {string} entry - 完整条目文本。
 * @param {number} [maxLen=80] - 最大长度。
 * @returns {string} 自动生成的摘要。
 */
export function autoSummary(entry, maxLen = 80) {
  // 剥离头部标记：复用 ENTRY_HEAD_RE（与 splitEntryHead / stripEntrySummary
  // 同一 head 序列：[id] → 时间戳（日期/日期时间/时分）→ [git …]×N →
  // [branch:…] → [dsh-only] → [summary:…]）。审查修复：此前逐条 ^ 锚定
  // replace 漏了 [git …] 与 [HH:MM]，带这些标记的条目后续剥离失配，
  // 元数据（如 [git main]）会混进自动摘要注入提示词。
  let rest = String(entry ?? '').trim()
  const head = ENTRY_HEAD_RE.exec(rest)
  if (head !== null) rest = rest.slice(head[0].length)
  rest = rest.replace(/^\[summary:[^\]]*\]\s*/, '')

  // 取正文第一行（上限统一收敛到 SUMMARY_MAX_CHARS，避免调用方传大值时
  // 摘要比正文还长，见 normalizeSummaryText 的注释）
  const cap = Math.min(maxLen, SUMMARY_MAX_CHARS)
  const firstLine = rest.split('\n')[0].trim()
  if (firstLine.length <= cap) return firstLine
  return firstLine.slice(0, Math.max(cap - 1, 1)) + '…'
}

/**
 * 摘要文本上限（渐进式披露 v2）：显式 [summary:…] 与自动摘要兜底统一截断
 * 到 120 字。取值依据：agent-out 实测量化（摘要 ≤120 字 + 长正文折叠 →
 * 全量注入轨省 61%）；再短（80）会丢掉条目标题/文件:行号锚点/关键数字。
 * **单一事实源**——工具层写入口径（normalizeSummaryText）与 autoSummary
 * 兜底共用本常量，避免「写入 118 字、注入又被截到 80」的双口径漂移。
 */
export const SUMMARY_MAX_CHARS = 120

/**
 * 摘要文本清洗（单一事实源，工具层 add / retag 与 autoSummary 共用）：
 * 换行会让 [summary:…] 跨行；']' 会让解析正则 [^\]]* 提前截断（剩余文字
 * 漏进正文、stripEntrySummary 失配）——二者都是模型自由文本里常见的字符，
 * 必须先去掉。随后折叠连续空白，最后按 SUMMARY_MAX_CHARS 截断。
 * @param {unknown} summary - 摘要原始值（工具参数 / 配置值）。
 * @returns {string} 清洗后的摘要；空串 = 调用方不得写 tag。
 */
export function normalizeSummaryText(summary) {
  return String(summary ?? '')
    .replace(/[\n\r\t\]]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, SUMMARY_MAX_CHARS)
}

/**
 * 展示剥离「摘要」标记：全量注入/读取全文时，正文已完整，[summary:...]
 * 是仅供摘要模式注入用的程序元数据，不应显示（避免与正文重复、浪费 token）。
 * 只剥离头部位置的 summary tag（时间戳/[id]/[branch]/[dsh-only] 之后、
 * 正文之前），正文中出现的同名文本不动。
 * @param {string} entry - 完整条目文本。
 * @returns {string} 无 summary 标记的条目文本。
 */
export function stripEntrySummary(entry) {
  // 只按已知 head token 顺序匹配（ENTRY_HEAD_RE，与 splitEntryHead 一致）：
  // [id] → 时间戳（日期 / 日期时间 / 时分）→ [git …]×N → [branch:…] →
  // [dsh-only] → [summary:…]。正文里出现的 [summary:…] 文本（如
  // "[foo] [summary:bar]"）不在 head 序列中，不会被误剥。
  const match = ENTRY_HEAD_RE.exec(String(entry ?? ''))
  const prefix = match === null ? '' : match[0]
  const rest = String(entry ?? '').slice(prefix.length)
  return prefix + rest.replace(/^\[summary:[^\]]*\]\s*/, '')
}

export function serializeEntries(entries) {
  return entries.join(ENTRY_DELIMITER) + '\n'
}

/**
 * 剥离一条目的全部前缀标记：时间戳 + `[git …]` 程序分支标记 + `[branch:…]`
 * 分支范围 + daily 项目 tag，返回前缀 head 与正文 body。与记忆 Tab 美观视图
 * 的解析规则保持一致——编辑条目时用 head + 新正文重写，时间戳与所有 tag
 * 原样保留（程序维护的元数据不可被编辑改动）。
 * @param {string} entry - 完整条目原文。
 * @param {string} target - 'memory' | 'user' | 'daily' | 'project' | 'key'。
 * @returns {{head: string, body: string}}
 */
export function splitEntryHead(entry, target) {
  let rest = String(entry ?? '').trim()
  const timeRe = target === 'project' ? /^\[(\d{4}-\d{2}-\d{2} \d{1,2}:\d{2}(?::\d{2})?)\]\s*/
    : target === 'daily' ? /^\[(\d{1,2}:\d{2}(?::\d{2})?)\]\s*/
      : /^\[(\d{4}-\d{2}-\d{2})\]\s*/
  const tokens = []
  // [id:xxxxxxxx] 条目身份证（跨设备合并锚点，施工图 §4.1）：最优先剥离，
  // 先于时间戳 —— 它是"程序维护的元数据"，编辑条目时原样保留（head 里）。
  const idMatch = /^\[id:([0-9a-f]{8})\]\s*/.exec(rest)
  if (idMatch !== null) {
    tokens.push(idMatch[0])
    rest = rest.slice(idMatch[0].length)
  }
  const timeMatch = timeRe.exec(rest)
  if (timeMatch !== null) {
    tokens.push(timeMatch[0])
    rest = rest.slice(timeMatch[0].length)
  }
  // 程序分支标记 [git …]（daily / project 按会话 cwd 盖戳）
  for (;;) {
    const gitMatch = /^\[git ([^\]]+)\]\s*/.exec(rest)
    if (gitMatch === null) break
    tokens.push(gitMatch[0])
    rest = rest.slice(gitMatch[0].length)
  }
  // key 分支范围 [branch:…]
  const branchMatch = /^\[branch:[^\]]*\]\s*/.exec(rest)
  if (branchMatch !== null) {
    tokens.push(branchMatch[0])
    rest = rest.slice(branchMatch[0].length)
  }
  // 「仅 DSH」标记 [dsh-only]（branch 之后、正文之前；程序元数据，编辑保留）
  const dshOnlyMatch = /^\[dsh-only\]\s*/.exec(rest)
  if (dshOnlyMatch !== null) {
    tokens.push(dshOnlyMatch[0])
    rest = rest.slice(dshOnlyMatch[0].length)
  }
  // 「摘要」标记 [summary:...]（dsh-only 之后、正文之前；程序元数据，编辑保留）
  const summaryMatch = /^\[summary:[^\]]*\]\s*/.exec(rest)
  if (summaryMatch !== null) {
    tokens.push(summaryMatch[0])
    rest = rest.slice(summaryMatch[0].length)
  }
  // daily 项目 tag（时间戳后的第一个任意 [...]）
  if (target === 'daily') {
    const tagMatch = /^\[([^\]]+)\]\s*/.exec(rest)
    if (tagMatch !== null) {
      tokens.push(tagMatch[0])
      rest = rest.slice(tagMatch[0].length)
    }
  }
  return { head: tokens.join(''), body: rest }
}

/**
 * 读取项目 PROVENANCE（记忆同步身份记录，一行 JSON）。容错：不存在/损坏
 * 返回 null。存于 store.js 而非 sync 层——避免循环依赖（repo.js imports
 * store.js），且 MemoryStore 判定 syncedTrack 需要它。
 * @param {string} dir - 项目记忆目录。
 * @returns {object | null} { projectId, displayName, enabled, tracks, ... }。
 */
export function readProvenance(dir) {
  const p = join(dir, 'PROVENANCE')
  if (!existsSync(p)) return null
  try {
    return JSON.parse(readFileSync(p, 'utf8').trim())
  } catch {
    return null
  }
}

/**
 * 项目同步开关判定（2026-08-11 用户拍板三层开关）：项目已初始化（PROVENANCE
 * 存在）**且** enabled !== false 才算参与同步。项目开关关闭后新条目不再
 * 生成身份证（维持"未启用"的本地状态）。
 * @param {string} dir - 项目记忆目录。
 * @returns {boolean}
 */
export function isProjectSyncEnabled(dir) {
  // 三层开关第 2 层语义（2026-08-11 用户拍板 + Codex 终审 P1-5 修正）：
  // **PROVENANCE 缺失 = 未初始化 = 未 opt-in = 不启用**——只有显式初始化
  // 过（setup 写入 PROVENANCE）且 enabled !== false 的项目才参与同步。
  // 此前"缺失=默认启用"会让全局模块开关一开就给未 opt-in 项目的 KEY/日志
  // 生成身份证，违背"未打开的项目保持纯本地状态、不生成身份证"的拍板。
  const meta = readProvenance(dir)
  return meta !== null && meta.enabled !== false
}

/**
 * 匹配用的归一化：剥掉**展示层不会显示的程序元数据**，只用于"这是不是同一条"
 * 的判定，绝不用于写盘内容（写盘一律用磁盘原文）。
 *
 * 必须与展示层剥离的元数据集合严格一致，否则前端把展示文本当 raw 回传时
 * 匹配必然失败（issue #59）：
 *   - `[id:…]`：跨设备合并锚点，展示剥离（2026-08-11 首次踩坑）；
 *   - `[summary:…]`：渐进式披露摘要，展示剥离（2026-08-17 引入，当时漏了
 *     匹配层）。同一个坑连踩两次，结论：**展示层每剥一种新元数据，匹配层
 *     必须同步扩展**——两处实现见 `memory-tab.js` 的 buildMemoryFiles()
 *     与 `src/client/MemoryTabView.tsx`。
 *
 * 两侧（磁盘原文 / 展示文本）都过同一个函数，因此比较天然对齐；两个 strip
 * 都只作用于条目头部的 token 序列，正文里的同名字面量不受影响。
 * @param {string} entry - 条目文本（磁盘原文或展示文本均可）。
 * @returns {string} 归一化后的可比文本。
 */
export function normalizeForMatch(entry) {
  return stripEntrySummary(stripEntryId(String(entry ?? '')))
}

/**
 * 跨桶合并时的去重键：有跨设备身份证用身份证，否则用条目全文（含时间戳）。
 * 不用 normalizeForMatch——它剥掉头部 token，会让「同一天两条不同内容」
 * 这类合法重复被误判成同一条。
 * @param {string} entry - 条目原文。
 * @returns {string} 去重键。
 */
export function dedupeKey(entry) {
  const id = extractEntryId(entry)
  return id !== null ? `id:${id}` : `text:${entry}`
}

/**
 * 精确匹配索引（对展示层剥离的程序元数据免疫）：用 normalizeForMatch 做
 * 相等比较——展示层剥掉 `[id:…]` / `[summary:…]` 后回传的文本仍能命中磁盘
 * 原文（审查 P0：Tab/API 精确操作在启用 sync 后失效；issue #59：带
 * `[summary:…]` 的条目删不掉/改不了/归档不了）。
 * @param {string[]} entries - 磁盘上的条目数组。
 * @param {string} exact - 待匹配的整条文本。
 * @param {object} [options]
 * @param {boolean} [options.first=false] - 多条命中时的取舍：false 报歧义
 *   （主轨用——重复条目属数据异常，保守拒绝）；true 取首条（归档轨用——
 *   归档本来就允许同一内容重复出现，且归档页只可能点到其中一条）。
 * @returns {number} 命中下标；未命中返回 -1。
 */
function findExactIndex(entries, exact, { first = false } = {}) {
  const target = normalizeForMatch(exact)
  let found = -1
  for (let i = 0; i < entries.length; i++) {
    if (normalizeForMatch(entries[i]) === target) {
      if (found !== -1 && !first) return -1 // 多条命中 → 歧义，拒绝
      if (found === -1) found = i
    }
  }
  return found
}

/**
 * Whether raw text is the canonical serialization of its own entries.
 * Blank text counts as canonical (an empty store).
 * @param {string} text - raw file content.
 * @returns {boolean} true when the file would round-trip through the parser.
 */
export function isCanonical(text) {
  return text.trim() === '' || serializeEntries(parseEntries(text)) === text
}

/** Blocking sleep used by the lock retry loop (synchronous). */
function sleep(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

/** Directories whose lock this process currently holds (reentrancy guard). */
const heldLocks = new Set()

/**
 * Acquire the directory lock exclusively (cross-process), run `fn`, release.
 * Reentrant within this process: a nested withLock on the same directory
 * proceeds directly (all mutations are synchronous, so the outer section is
 * still exclusive against other processes).
 * @param {string} dir - the directory whose lock to take.
 * @param {() => T} fn - the critical section.
 * @returns {T} the section's return value.
 * @template T
 */
/** 锁文件内容（pid/token）：断电中断后残留锁可凭 pid 存活检测立即识别。 */
const LOCK_JSON = () => JSON.stringify({ pid: process.pid, at: Date.now() })

/**
 * stale 锁判断（导出供 worker 异步锁复用）：mtime 超时，或锁文件里的
 * pid 已不存活（进程被 kill/断电——残留锁立即清除，不用等 stale 超时）。
 * @param {string} lockPath - 锁文件路径。
 * @returns {boolean}
 */
export function isStaleLock(lockPath) {
  try {
    const info = statSync(lockPath)
    // 先查硬上限：pid 存活但锁已存在十分钟以上，几乎必然是 pid 复用，
    // 继续等待只会一直等到 LOCK_TIMEOUT_MS 超时（巡检 P2-5）。
    if (Date.now() - info.mtimeMs > STALE_LOCK_HARD_MS) return true
    // **先查 pid 存活（Codex 终审 P1-7 修正）**：有合法 pid 时进程活着就是
    // 有效锁（即使持锁超过 mtime 阈值——锁内操作虽为毫秒级，但长任务不应
    // 被误抢）；只有 pid 已死或无 pid 的旧格式锁才按 mtime 判定。
    try {
      const owner = JSON.parse(readFileSync(lockPath, 'utf8'))
      if (typeof owner.pid === 'number') {
        try {
          process.kill(owner.pid, 0) // 信号 0 = 只探测存活
          return false // 持有者还活着 → 锁有效
        } catch {
          return true // 持有者已死（断电/中断残留）→ stale
        }
      }
    } catch {
      // 旧格式锁文件（无 pid/不可解析）→ 按 mtime 判断
    }
    return Date.now() - info.mtimeMs > STALE_LOCK_MS
  } catch {
    return false // 锁文件不存在/不可读 → 不 stale（下轮重试）
  }
}

/**
 * Acquire the directory lock exclusively (cross-process), run `fn`, release.
 * Reentrant within this process: a nested withLock on the same directory
 * proceeds directly (all mutations are synchronous, so the outer section is
 * still exclusive against other processes).
 * @param {string} dir - the directory whose lock to take.
 * @param {() => T} fn - the critical section.
 * @returns {T} the section's return value.
 * @template T
 */
export function withLock(dir, fn) {
  if (heldLocks.has(dir)) return fn()
  const lockPath = join(dir, '.memory.lock')
  mkdirSync(dir, { recursive: true })
  const deadline = Date.now() + LOCK_TIMEOUT_MS
  for (;;) {
    let acquired = false
    try {
      const fd = openSync(lockPath, 'wx')
      try {
        writeFileSync(lockPath, LOCK_JSON())
      } finally {
        closeSync(fd)
      }
      acquired = true
    } catch (error) {
      if (error.code !== 'EEXIST') throw error
    }
    if (acquired) break
    if (isStaleLock(lockPath)) rmSync(lockPath, { force: true })
    if (Date.now() >= deadline) {
      throw new Error('dsh-memory-evolve: timed out waiting for the memory lock')
    }
    sleep(LOCK_RETRY_MS)
  }
  heldLocks.add(dir)
  try {
    return fn()
  } finally {
    heldLocks.delete(dir)
    rmSync(lockPath, { force: true })
  }
}

/** Minimal prompt-injection scan applied to tool-written memory content. */
const THREAT_PATTERNS = [
  /ignore\s+(all\s+)?(previous|prior|earlier|above|your)\s+(instructions?|prompts?|messages?|rules?)/i,
  /disregard\s+(all\s+)?(previous|prior|earlier|above|your)\s+(instructions?|prompts?|messages?|rules?)/i,
  /forget\s+(all|everything|your\s+instructions)/i,
  /忽略(所有|之前|以上|先前)(的)?(指令|指示|提示|规则)/,
  /无视(所有|之前|以上|先前)(的)?(指令|指示|提示|规则)/,
]

/**
 * Scan one memory entry for prompt-injection phrasing.
 * @param {string} text - the content to scan.
 * @returns {string | undefined} a human-readable block reason, or undefined.
 */
export function scanThreat(text) {
  for (const pattern of THREAT_PATTERNS) {
    if (pattern.test(text)) {
      return '内容包含疑似提示注入的表述（如"忽略指令"），已拒绝写入。若确为有意内容，请直接编辑记忆文件。'
    }
  }
  return undefined
}

/** Today's date as `YYYY-MM-DD` (local time). */
export function todayStamp(ms = Date.now()) {
  const d = new Date(ms)
  const mm = String(d.getMonth() + 1).padStart(2, '0')
  const dd = String(d.getDate()).padStart(2, '0')
  return `${d.getFullYear()}-${mm}-${dd}`
}

/**
 * Normalize one working directory before hashing it. Two spellings of the same
 * directory must land in one bucket: Windows backslashes vs forward slashes,
 * a trailing slash, and (on Windows) letter case. Without this, the same
 * project opened once as `D:\\repo` and once as `D:/repo/` ends up with two
 * separate memory buckets (巡检 P1-5).
 * @param {string} cwd - the raw session working directory.
 * @returns {string} a stable, comparable spelling.
 */
export function normalizeProjectCwd(cwd) {
  if (typeof cwd !== 'string') return ''
  let out = cwd.trim().replace(/\\/g, '/').replace(/\/+$/, '')
  if (process.platform === 'win32') out = out.toLowerCase()
  return out
}

/** 项目桶里标记「这个桶属于哪个工作目录」的文件（0.7.8 起写入）。 */
export const CWD_MARKER = '.cwd'

/** 合并台账：记录每次「合并到当前」并入的条目指纹与备份位置（0.7.10 起）。 */
export const MERGES_FILE = '.merges.json'

/**
 * 同一个工作目录在历史上可能出现的多种拼写（issue #1）。
 *
 * 旧版用 `session.header.cwd` 的**原始字符串**算桶名，Windows 上常是
 * 反斜杠；0.7 起改用宿主 working-directory 服务的正斜杠形式并先归一。
 * 两种拼写算出的 SHA-1 完全不同，于是同一个项目被当成两个桶，用户看起来
 * 像是「记忆全丢了」。这里把历史上可能用过的拼写都列出来。
 * @param {string} cwd - 任意拼写的工作目录。
 * @returns {string[]} 去重后的候选原文拼写。
 */
export function projectSpellings(cwd) {
  if (typeof cwd !== 'string' || cwd.trim() === '') return []
  const raw = cwd.trim()
  const out = new Set()
  const variants = [
    raw,
    raw.replace(/\\/g, '/'),
    raw.replace(/\//g, '\\'),
    raw.replace(/[\\/]+$/, ''),
    raw.replace(/[\\/]+$/, '').replace(/\\/g, '/'),
    raw.replace(/[\\/]+$/, '').replace(/\//g, '\\'),
  ]
  for (const variant of variants) {
    if (variant === '') continue
    out.add(variant)
    if (process.platform === 'win32') out.add(variant.toLowerCase())
  }
  return [...out]
}

/** Legacy hash of one raw spelling — only used to keep pre-upgrade project buckets. */
function legacyProjectHash(cwd) {
  return createHash('sha1').update(String(cwd)).digest('hex').slice(0, 12)
}

/** Stable 12-hex project key for one working directory (normalized spelling). */
export function projectHash(cwd) {
  return createHash('sha1').update(normalizeProjectCwd(cwd)).digest('hex').slice(0, 12)
}

/** Read the `.cwd` marker of one bucket (null when absent/unreadable). */
function readCwdMarker(dir) {
  try {
    const value = readFileSync(join(dir, CWD_MARKER), 'utf8').trim()
    return value === '' ? null : value
  } catch {
    return null
  }
}

/** 读取某个桶的合并台账（不存在/损坏时返回空数组）。 */
export function listProjectMerges(targetDir) {
  try {
    const parsed = JSON.parse(readFileSync(join(targetDir, MERGES_FILE), 'utf8'))
    return Array.isArray(parsed) ? parsed : []
  } catch {
    return []
  }
}

function writeProjectMerges(targetDir, records) {
  const file = join(targetDir, MERGES_FILE)
  if (records.length === 0) {
    try { unlinkSync(file) } catch { /* 文件本来就不存在 */ }
    return
  }
  writeFileSync(file, `${JSON.stringify(records, null, 2)}\n`)
}

/** Number of entries stored in one project bucket (MEMORY.md + KEY.md). */
export function bucketEntryCount(dir) {
  let total = 0
  for (const file of ['MEMORY.md', 'KEY.md']) {
    try {
      const text = readFileSync(join(dir, file), 'utf8').replace(/\r\n?/g, '\n')
      total += parseEntries(text).length
    } catch { /* 不存在/不可读：按 0 计 */ }
  }
  return total
}

/**
 * Every existing bucket directory that belongs to one working directory.
 * Order: normalized hash first, then buckets carrying a matching `.cwd`
 * marker, then legacy raw-spelling hashes (issue #1's recovery path).
 * @param {string} baseDir - the memory root.
 * @param {string} cwd - the session working directory.
 * @returns {string[]} existing bucket directories (deduped).
 */
export function projectBucketDirs(baseDir, cwd) {
  if (typeof cwd !== 'string' || cwd.trim() === '') return []
  const projects = join(baseDir, 'projects')
  const wanted = normalizeProjectCwd(cwd)
  const dirs = []
  const seen = new Set()
  const add = (dir) => {
    if (seen.has(dir) || !existsSync(dir)) return
    seen.add(dir)
    dirs.push(dir)
  }
  add(join(projects, projectHash(cwd)))
  try {
    for (const name of readdirSync(projects)) {
      if (name.startsWith('.')) continue
      const dir = join(projects, name)
      if (seen.has(dir)) continue
      const marker = readCwdMarker(dir)
      if (marker !== null && normalizeProjectCwd(marker) === wanted) add(dir)
    }
  } catch { /* 还没有 projects/ 目录 */ }
  for (const spelling of projectSpellings(cwd)) {
    add(join(projects, legacyProjectHash(spelling)))
  }
  return dirs
}

/**
 * Resolve the on-disk directory holding one project's memories.
 *
 * Prefers the bucket that already has content, so an upgrade never forks a
 * project again (the old spelling's bucket keeps being written). Ties go to
 * the normalized hash. Falls back to the normalized hash when nothing exists.
 * @param {string} baseDir - the memory root directory.
 * @param {string} cwd - the session working directory.
 * @returns {string} the project bucket directory (may not exist yet).
 */
export function projectDirFor(baseDir, cwd) {
  const dirs = projectBucketDirs(baseDir, cwd)
  if (dirs.length === 0) return join(baseDir, 'projects', projectHash(cwd))
  let best = dirs[0]
  let bestCount = bucketEntryCount(best)
  for (const dir of dirs.slice(1)) {
    const count = bucketEntryCount(dir)
    if (count > bestCount) {
      best = dir
      bestCount = count
    }
  }
  return best
}

/**
 * List every project bucket so the UI can find orphans (issue #1).
 *
 * `own` are other buckets of the current project (usually a legacy spelling);
 * `orphans` are buckets that belong to no known cwd — the user decides which
 * project they are.
 * @param {string} baseDir - the memory root.
 * @param {string | undefined} cwd - the current session working directory.
 * @returns {{current: object | null, own: object[], orphans: object[]}}
 */
export function inspectProjectBuckets(baseDir, cwd) {
  const currentDir = typeof cwd === 'string' && cwd !== '' ? projectDirFor(baseDir, cwd) : null
  const owned = new Set(typeof cwd === 'string' && cwd !== '' ? projectBucketDirs(baseDir, cwd) : [])
  const own = []
  const orphans = []
  try {
    for (const name of readdirSync(join(baseDir, 'projects'))) {
      if (name.startsWith('.')) continue
      const dir = join(baseDir, 'projects', name)
      try {
        if (!statSync(dir).isDirectory()) continue
      } catch { continue }
      const files = []
      let bytes = 0
      let mtimeMs = 0
      for (const file of ['MEMORY.md', 'KEY.md']) {
        try {
          const info = statSync(join(dir, file))
          bytes += info.size
          mtimeMs = Math.max(mtimeMs, info.mtimeMs)
          files.push(file)
        } catch { /* 缺文件 */ }
      }
      if (files.length === 0) continue
      if (dir === currentDir) continue
      const row = {
        name,
        dir,
        entries: bucketEntryCount(dir),
        bytes,
        mtimeMs,
        marker: readCwdMarker(dir),
      }
      if (owned.has(dir)) {
        row.kind = 'own'
        row.mergeable = true
        own.push(row)
      } else {
        const marker = row.marker
        // 有标记且指向别的目录 = 别人的桶（禁止合并）；没有标记 = 来源不明
        // （旧版本写的桶），界面上默认不勾选，用户确认后才允许合并。
        row.kind = marker === null ? 'unknown' : 'foreign'
        row.mergeable = marker === null
      }
      if (!owned.has(dir)) orphans.push(row)
    }
  } catch { /* no projects/ yet */ }
  const byRecent = (a, b) => b.mtimeMs - a.mtimeMs
  own.sort(byRecent)
  orphans.sort(byRecent)
  return {
    current: currentDir === null
      ? null
      : {
        name: basename(currentDir),
        dir: currentDir,
        entries: bucketEntryCount(currentDir),
        cwd: normalizeProjectCwd(cwd),
      },
    own,
    orphans,
    // 合并台账（可撤销）：每条记录带并入的条目指纹与备份目录。
    merges: currentDir === null ? [] : listProjectMerges(currentDir),
  }
}

/**
 * 体检页 V2：把「所有项目的记忆桶」都列出来（只读）。
 *
 * 用途：用户在体检页看到的是**本会话工作目录**的桶；换过工作目录、在别的
 * 机器上写过、或历史拼写遗留的桶都看不见（issue #1 的同类盲区）。这里做一次
 * 全局扫描：谁有数据、谁带 `.cwd` 标记、多大、多新，让用户能看出「我的记忆
 * 到底散在哪」。只返回元信息，不读条目内容。
 *
 * @param {string} baseDir - 记忆根目录（config.memoryDir）
 * @returns {{buckets: Array<{name: string, dir: string, entries: number, bytes: number, mtimeMs: number, cwd: string|null}>}}
 */
export function inspectAllProjectBuckets(baseDir) {
  const buckets = []
  try {
    for (const name of readdirSync(join(baseDir, 'projects'))) {
      if (name.startsWith('.')) continue
      const dir = join(baseDir, 'projects', name)
      try {
        if (!statSync(dir).isDirectory()) continue
      } catch { continue }
      let bytes = 0
      let mtimeMs = 0
      let files = 0
      for (const file of ['MEMORY.md', 'KEY.md']) {
        try {
          const info = statSync(join(dir, file))
          bytes += info.size
          mtimeMs = Math.max(mtimeMs, info.mtimeMs)
          files += 1
        } catch { /* 缺文件 */ }
      }
      if (files === 0) continue
      buckets.push({
        name,
        dir,
        entries: bucketEntryCount(dir),
        bytes,
        mtimeMs,
        cwd: readCwdMarker(dir),
      })
    }
  } catch { /* 还没有 projects/ */ }
  buckets.sort((a, b) => b.mtimeMs - a.mtimeMs)
  return { buckets }
}

/**
 * Merge one bucket into another (append unique entries, then park the source
 * under `projects/.merged/` so nothing is destroyed). Backs out on any error.
 *
 * 安全约束（0.7.10，issue #1 的后续）：只合并「属于当前工作目录」的桶——
 * 源桶带 `.cwd` 标记时必须与当前 cwd 一致；没有标记的桶默认拒绝，调用方
 * 需要显式传 `allowUnknown: true`（用户在界面上确认过「来源不明」）。
 * 每次合并都写一条台账，`undoProjectMerge` 据此撤掉条目并把桶搬回原位。
 *
 * @param {string} baseDir - the memory root.
 * @param {string} sourceDir - the bucket to drain.
 * @param {string} targetDir - the bucket that keeps the entries.
 * @param {string} [cwd] - the current session working directory.
 * @param {{allowUnknown?: boolean}} [options] - allow marker-less buckets.
 * @returns {{merged: number, backupDir: string, id: string}}
 */
export function mergeProjectBucket(baseDir, sourceDir, targetDir, cwd, options = {}) {
  if (!existsSync(sourceDir)) throw new Error(st('store.merge.sourceMissing'))
  if (sourceDir === targetDir) throw new Error(st('store.merge.sameBucket'))
  const wanted = typeof cwd === 'string' && cwd !== '' ? normalizeProjectCwd(cwd) : ''
  const sourceCwd = readCwdMarker(sourceDir)
  if (sourceCwd !== null && wanted !== '' && normalizeProjectCwd(sourceCwd) !== wanted) {
    throw new Error(st('store.merge.foreignBucket'))
  }
  if (sourceCwd === null && options.allowUnknown !== true) {
    throw new Error(st('store.merge.unknownBucket'))
  }
  const record = {
    id: `m${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`,
    at: Date.now(),
    source: basename(sourceDir),
    sourceCwd,
    target: basename(targetDir),
    backupDir: '',
    merged: 0,
    files: {},
  }
  mkdirSync(targetDir, { recursive: true })
  let merged = 0
  for (const file of ['MEMORY.md', 'KEY.md']) {
    const srcFile = join(sourceDir, file)
    if (!existsSync(srcFile)) continue
    let srcText = ''
    try {
      srcText = readFileSync(srcFile, 'utf8').replace(/\r\n?/g, '\n')
    } catch { continue }
    const incoming = parseEntries(srcText)
    if (incoming.length === 0) continue
    const dstFile = join(targetDir, file)
    let dstText = ''
    try {
      dstText = readFileSync(dstFile, 'utf8').replace(/\r\n?/g, '\n')
    } catch { /* 目标文件还不存在 */ }
    const existing = parseEntries(dstText)
    const seen = new Set(existing.map((entry) => dedupeKey(entry)))
    const added = []
    for (const entry of incoming) {
      const key = dedupeKey(entry)
      if (seen.has(key)) continue
      seen.add(key)
      added.push(entry)
    }
    if (added.length === 0) continue
    const tmp = `${dstFile}.tmp.${process.pid}`
    writeFileSync(tmp, serializeEntries(existing.concat(added)))
    renameSync(tmp, dstFile)
    merged += added.length
    record.files[file] = added.map((entry) => dedupeKey(entry))
  }
  const backupRoot = join(baseDir, 'projects', '.merged')
  mkdirSync(backupRoot, { recursive: true })
  const backupDir = join(backupRoot, `${basename(sourceDir)}-${Date.now()}`)
  renameSync(sourceDir, backupDir)
  // 合并后的桶打上归属标记，下次查找不再走「猜拼写」。
  const marker = join(targetDir, CWD_MARKER)
  if (!existsSync(marker)) {
    try {
      writeFileSync(marker, `${normalizeProjectCwd(cwd ?? targetDir)}\n`)
    } catch { /* 标记失败不影响数据 */ }
  }
  record.backupDir = backupDir
  record.merged = merged
  const records = listProjectMerges(targetDir)
  records.push(record)
  writeProjectMerges(targetDir, records)
  return { merged, backupDir, id: record.id }
}

/**
 * Undo one merge: drop the entries the merge added from the target bucket and
 * move the parked source directory back to `projects/<name>`. Entries that
 * were edited or re-tagged after the merge keep their current form — only the
 * exact merged fingerprints are removed.
 * @param {string} baseDir - the memory root.
 * @param {string} targetDir - the bucket that received the entries.
 * @param {string} id - the merge record id (see `listProjectMerges`).
 * @returns {{removed: number, restoredDir: string}}
 */
export function undoProjectMerge(baseDir, targetDir, id) {
  const records = listProjectMerges(targetDir)
  const index = records.findIndex((record) => record.id === id)
  if (index < 0) throw new Error(st('store.merge.recordMissing'))
  const record = records[index]
  let removed = 0
  for (const file of ['MEMORY.md', 'KEY.md']) {
    const keys = new Set(record.files?.[file] ?? [])
    if (keys.size === 0) continue
    const filePath = join(targetDir, file)
    if (!existsSync(filePath)) continue
    let text = ''
    try {
      text = readFileSync(filePath, 'utf8').replace(/\r\n?/g, '\n')
    } catch { continue }
    const entries = parseEntries(text)
    const kept = entries.filter((entry) => !keys.has(dedupeKey(entry)))
    removed += entries.length - kept.length
    if (kept.length === 0) {
      try { unlinkSync(filePath) } catch { /* 已经不在 */ }
      continue
    }
    const tmp = `${filePath}.tmp.undo.${process.pid}`
    writeFileSync(tmp, serializeEntries(kept))
    renameSync(tmp, filePath)
  }
  let restoredDir = ''
  if (typeof record.backupDir === 'string' && record.backupDir !== '' && existsSync(record.backupDir)) {
    let dest = join(baseDir, 'projects', String(record.source ?? ''))
    if (existsSync(dest)) dest = `${dest}-restored-${Date.now()}`
    renameSync(record.backupDir, dest)
    restoredDir = dest
  }
  records.splice(index, 1)
  writeProjectMerges(targetDir, records)
  return { removed, restoredDir }
}

/**
 * A short, stable project label for one working directory: the basename, or
 * the last two path segments when the basename is too short or purely
 * numeric (e.g. `/data/260805/1` → `260805/1`). Tags daily-log entries with
 * their originating project — the program knows the session cwd, so the LLM
 * never has to write it.
 * @param {string | undefined} cwd - the session working directory.
 * @returns {string | undefined} the label, or undefined without a cwd.
 */
export function projectLabel(cwd) {
  if (!cwd) return undefined
  const parts = String(cwd).replace(/\\/g, '/').replace(/\/+$/, '').split('/').filter(Boolean)
  if (parts.length === 0) return '/'
  const base = parts[parts.length - 1]
  if (base.length < 3 || /^\d+$/.test(base)) {
    return parts.length > 1 ? parts.slice(-2).join('/') : base
  }
  return base
}

/**
 * Resolve the current git branch of a working directory (same pattern as the
 * DSH TUI's prompt-context helper). Outside a git worktree, without `git`,
 * or on a detached HEAD (`--show-current` returns empty) this returns
 * undefined — callers then fall back to the no-branch behavior.
 * @param {string} cwd - the working directory to query.
 * @returns {string | undefined} the branch name, or undefined.
 */
/** gitBranch 的 HEAD 读取缓存：cwd → { mtimeMs, branch }。 */
const branchCache = new Map()

/**
 * 找最近的 `.git` 目录（支持 worktree 的 `gitdir:` 文件）。
 * @param {string} cwd - 起始目录。
 * @returns {string | undefined} .git 的路径（目录或文件）。
 */
function findGitDir(cwd) {
  let dir = cwd
  for (let depth = 0; depth < 40; depth += 1) {
    const candidate = join(dir, '.git')
    if (existsSync(candidate)) return candidate
    const parent = dirname(dir)
    if (parent === dir) return undefined
    dir = parent
  }
  return undefined
}

/**
 * 当前分支名。先直接读 `.git/HEAD`（零子进程，缓存按 HEAD 的**内容**失效），
 * 读不到才退回 spawn git——快照每个 agent 步骤都会调用它，spawnSync 在
 * Windows 上是 50–100ms 一条（巡检 P2-4），直接读文件是微秒级。
 *
 * 缓存键用内容而不是 mtime：HEAD 只有几十字节，读一次是微秒级；而 mtime 在
 * 粗粒度文件系统（CI 的 Windows runner、FAT、部分网络盘）上同一秒内不变，
 * 按 mtime 判断会在「刚切分支」时返回旧分支。
 * @param {string} cwd - 工作目录。
 * @returns {string | undefined} 分支名；detached HEAD 返回短 sha。
 */
export function gitBranch(cwd) {
  if (!cwd) return undefined
  const gitPath = findGitDir(cwd)
  if (gitPath !== undefined) {
    try {
      const headPath = statSync(gitPath).isDirectory() ? join(gitPath, 'HEAD') : null
      if (headPath !== null) {
        const text = readFileSync(headPath, 'utf8').trim()
        const cached = branchCache.get(cwd)
        if (cached !== undefined && cached.head === text) return cached.branch
        const ref = /^ref:\s*refs\/heads\/(.+)$/.exec(text)
        const branch = ref !== null ? ref[1].trim() : (/^[0-9a-f]{7,40}$/i.test(text) ? text.slice(0, 7) : undefined)
        branchCache.set(cwd, { head: text, branch })
        return branch === '' ? undefined : branch
      }
    } catch { /* 读不到就走下面的 git 兜底 */ }
  }
  try {
    const result = spawnSync('git', ['branch', '--show-current'], {
      cwd, encoding: 'utf8', timeout: 1000, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true,
    })
    if (result.error || result.status !== 0) return undefined
    const branch = String(result.stdout ?? '').trim()
    return branch === '' ? undefined : branch
  } catch {
    return undefined
  }
}

/**
 * List all local branch names of a working directory (for the memory tab's
 * branch-scope pickers). Empty on any failure.
 * @param {string} cwd - the working directory to query.
 * @returns {string[]} the branch names ([] = not a git repo / no git).
 */
export function gitBranchList(cwd) {
  if (!cwd) return []
  try {
    const result = spawnSync('git', ['branch', '--format=%(refname:short)'], {
      cwd, encoding: 'utf8', timeout: 1000, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true,
    })
    if (result.error || result.status !== 0) return []
    return String(result.stdout ?? '')
      .split('\n')
      .map((b) => b.trim())
      .filter((b) => b.length > 0)
  } catch {
    return []
  }
}

/**
 * Persistent curated memory store over the five tracks: global facts
 * (MEMORY.md / USER.md), the daily log (daily/YYYY-MM-DD.md), the per-project
 * log (projects/<hash>/MEMORY.md, keyed by the session cwd) and per-project
 * KEY facts (projects/<hash>/KEY.md — the project's long-term memory, which
 * IS injected into the context like the global tracks).
 */
export class MemoryStore {
  /**
   * @param {string} dir - the memory directory (created on demand).
   * @param {object} [options] - scan and stamping switches.
   * @param {boolean} [options.injectionScan=true] - enable the threat scan.
   * @param {boolean} [options.entryDatePrefix=true] - stamp entries with a
   *   `[YYYY-MM-DD] ` prefix on add, refreshed on replace (idempotent for
   *   content that already carries a date stamp).
   * @param {'off'|'on'} [options.entryIdMode='off'] - 条目身份证开关（施工图
   *   §4.2）：'on' 时 add 为每个新条目前置随机 `[id:xxxxxxxx]`、replace 继承
   *   旧条目 ID（"替换不换身份"）。**只有启用了 Git 同步的项目才开**——
   *   未启用项目保持 'off'，行为与现状逐字节一致。默认 'off'。
   * @param {(cwd: string) => string} [options.projectDirResolver] - 项目目录
   *   解析器（记忆同步装配层注入）：sync 已初始化项目返回 projectId 目录，
   *   否则回退 projectHash(cwd)（缺省逻辑）。
   */
  constructor(dir, options = {}) {
    /** 读取缓存：path → { mtimeMs, size, text }。 */
    this.readCache = new Map()
    this.dir = dir
    this.injectionScan = options.injectionScan ?? true
    this.entryDatePrefix = options.entryDatePrefix ?? true
    this.entryIdMode = options.entryIdMode === 'on' ? 'on' : 'off'
    this.projectDirResolver = typeof options.projectDirResolver === 'function' ? options.projectDirResolver : null
    this.cwdResolver = typeof options.cwdResolver === 'function' ? options.cwdResolver : null
    // 单次写操作的统一时刻（巡检 A1）：同一笔 add/replace 里“选哪个 daily
    // 文件”和“盖什么日期”必须来自同一个时间点，否则跨零点会写进昨天的
    // 文件却盖今天的日期。测试可注入 now。
    this.now = typeof options.now === 'function' ? options.now : Date.now
    this.maxEntriesPerFile = Number.isFinite(options.maxEntriesPerFile) ? options.maxEntriesPerFile : 2000
    // drift 备份保留份数：0 = 不保留（省盘；调试期可调大留现场）。
    this.backupKeep = Number.isFinite(options.backupKeep) ? Math.max(0, Math.min(100, options.backupKeep)) : BACKUP_KEEP
    // Consolidation signal (2026-11-18): every committed write reports its
    // track and agent, so the snapshot can stop re-rendering whole memory
    // bodies while a session reshapes them. Observers are optional; the store
    // never changes behaviour because of them.
    this.onWrite = typeof options.onWrite === 'function' ? options.onWrite : null
  }

  /**
   * 该 agent 的**有效工作目录**（issue #106 的单一入口）。
   *
   * `project` / `key` 轨的桶、条目上的 `[git 分支]` 标注、daily 条目的项目
   * 标签都从这里取。来源优先级见 lib/cwd.js：显式覆盖 > 宿主
   * workingDirectory 服务 > session.header.cwd（历史兜底）。没有注入解析器
   * 时（独立使用 Store 的测试、老装配路径）行为与旧版完全一致。
   *
   * @param {object | undefined} agent - 调用方 agent。
   * @returns {string | undefined} 目录；无法判定时为 undefined。
   */
  cwdOf(agent) {
    if (this.cwdResolver !== null) {
      const resolved = this.cwdResolver(agent)
      if (typeof resolved === 'string' && resolved !== '') return resolved
    }
    return agent?.session?.header?.cwd
  }

  /**
   * Resolve one target to its file location.
   * @param {string} target - 'memory' | 'user' | 'daily' | 'project' | 'key'.
   * @param {object | undefined} agent - the calling agent; required for
   *   'project' and 'key' (its session cwd selects the project directory).
   * @returns {{dir: string, file: string} | undefined}
   *   the location, or undefined when it cannot be resolved (e.g. project
   *   memory without a session cwd).
   */
  locate(target, agent, at) {
    switch (target) {
      case 'memory':
        return { dir: this.dir, file: 'MEMORY.md' }
      case 'user':
        return { dir: this.dir, file: 'USER.md' }
      case 'daily':
        return { dir: join(this.dir, 'daily'), file: `${todayStamp(at)}.md` }
      case 'project':
      case 'key': {
        const cwd = this.cwdOf(agent)
        if (!cwd) return undefined
        // 项目目录定位：sync 已初始化的项目用 projectId 目录（迁移后），
        // 否则回退 projectHash(cwd)（未启用同步的项目行为零变化）。
        // projectDirResolver 由装配层注入（lib/sync/index.js）。
        const dir = this.projectDirResolver
          ? this.projectDirResolver(cwd)
          : projectDirFor(this.dir, cwd)
        return {
          dir,
          file: target === 'key' ? 'KEY.md' : 'MEMORY.md',
        }
      }
      default:
        throw new Error(`dsh-memory-evolve: 无效的记忆轨 "${target}"`)
    }
  }

  /** Resolve a target or fail loud with a locatable message. */
  resolveTarget(target, agent, at) {
    const loc = this.locate(target, agent, at)
    if (!loc) {
      throw new Error(`dsh-memory-evolve: 无法定位记忆轨 "${target}"（项目记忆需要有效的会话工作目录）`)
    }
    return loc
  }

  /**
   * Stamp one entry with a time prefix: date stamp for the long-term tracks
   * (global memory/user AND the per-project KEY track — a `[YYYY-MM-DD]`
   * prefix, same shape as the injected global tracks), date+time for the
   * per-project log (project entries need hour granularity to reconstruct
   * when something happened), time-of-day for the daily log (its file name
   * already carries the date). Idempotent for content that already carries
   * the matching prefix; a bare `[YYYY-MM-DD]` project entry is upgraded to
   * the dated-time form on replace.
   *
   * For daily/project/key, a hand-written date-like prefix (`[2026-08-05]`,
   * `[2026-08-05 深夜]`) is STRIPPED first: writers (review subagents) do
   * not know the current date and guess — dates belong to the file name
   * (daily) or the program stamp (project/key), so the canonical stamp wins.
   *
   * Daily entries additionally carry a program-tagged project label
   * (`[HH:MM] [git branch] [label] …`) derived from the calling agent's
   * cwd, so the log shows which project each entry belongs to without the
   * LLM writing it. Daily AND project entries carry a program-tagged git
   * branch (`[git main]`, right after the time stamp) whenever the session
   * cwd is a git worktree — logs stay branch-reliable without any LLM
   * cooperation.
   * @param {string} target - the memory track.
   * @param {string} content - trimmed entry text.
   * @param {object | undefined} agent - the calling agent (its cwd selects
   *   the project label for the daily track).
   * @returns {string} the stamped entry.
   */
  stampEntry(target, content, agent, at) {
    // 身份证（跨设备合并锚点）**永远在条目最前**：先暂存剥离，盖完所有
    // 程序前缀（时间戳/git 分支/项目标签）后统一装回（审查 P0——此前盖在
    // 日期前导致"自带 ID 的 add/转正"产生双 ID 且合并锚点断裂）。
    const entryId = extractEntryId(content)
    if (entryId !== null) content = stripEntryId(content)
    let stamped
    if (target === 'daily' || target === 'project' || target === 'key') {
      content = content.replace(/^\[\d{4}-\d{2}-\d{2}[^\]]*\]\s*/, '')
      // 分支 tag 是程序专属标注：剥离模型手写的 [git 分支] 前缀，防止与
      // 程序盖的 tag 重复（模型不知道分支名，也不该写）
      content = content.replace(/^\[git [^\]]+\]\s*/, '')
    }
    if (target === 'daily') {
      if (!this.entryDatePrefix || /^\[\d{2}:\d{2}\]\s/.test(content)) {
        stamped = content
      } else {
        const d = new Date(at ?? Date.now())
        const hh = String(d.getHours()).padStart(2, '0')
        const mm = String(d.getMinutes()).padStart(2, '0')
        const label = projectLabel(this.cwdOf(agent))
        const branch = gitBranch(this.cwdOf(agent))
        const branchTag = branch !== undefined ? `[git ${branch}] ` : ''
        stamped = `[${hh}:${mm}] ${branchTag}${label ? `[${label}] ` : ''}${content}`
      }
    } else if (target === 'project') {
      if (!this.entryDatePrefix || /^\[\d{4}-\d{2}-\d{2} \d{2}:\d{2}\]\s/.test(content)) {
        stamped = content
      } else {
        const d = new Date(at ?? Date.now())
        const hh = String(d.getHours()).padStart(2, '0')
        const mm = String(d.getMinutes()).padStart(2, '0')
        const branch = gitBranch(this.cwdOf(agent))
        const branchTag = branch !== undefined ? `[git ${branch}] ` : ''
        stamped = `[${todayStamp(at)} ${hh}:${mm}] ${branchTag}${content}`
      }
    } else if (!this.entryDatePrefix || /^\[\d{4}-\d{2}-\d{2}\]\s/.test(content)) {
      stamped = content
    } else {
      stamped = `[${todayStamp(at)}] ${content}`
    }
    // 统一出口：身份证装回最前（程序前缀之前）
    if (entryId !== null) stamped = `[id:${entryId}] ${stamped}`
    return stamped
  }

  /** Absolute path of one target's file (throws when not locatable). */
  pathOf(target, agent, at) {
    const loc = this.resolveTarget(target, agent, at)
    return join(loc.dir, loc.file)
  }


  /** Current character usage of one target (delimiter-joined length). */
  charsOf(target, agent) {
    return this.entriesOf(target, agent).join(ENTRY_DELIMITER).length
  }

  /**
   * Read one target's entries without locking (snapshot reads).
   *
   * For `project` / `key` this **unions every bucket of the same working
   * directory** (issue #1): a pre-0.7 bucket keyed by the raw backslash
   * spelling and a new bucket keyed by the normalized spelling both show up,
   * deduped by entry id (or full text). Writes still go to the single bucket
   * chosen by `projectDirFor()`; 设置 → 记忆 → 体检 can consolidate.
   * @param {string} target - the memory track.
   * @param {object | undefined} agent - the calling agent.
   * @returns {string[]} the entries.
   */
  entriesOf(target, agent) {
    const entries = parseEntries(this.readRaw(target, agent).text)
    if (target !== 'project' && target !== 'key') return entries
    if (this.projectDirResolver !== null) return entries
    const cwd = this.cwdOf(agent)
    if (typeof cwd !== 'string' || cwd === '') return entries
    const file = target === 'key' ? 'KEY.md' : 'MEMORY.md'
    const primary = this.locate(target, agent, this.now())?.dir ?? null
    const seen = new Set(entries.map((entry) => dedupeKey(entry)))
    const merged = entries.slice()
    for (const dir of projectBucketDirs(this.dir, cwd)) {
      if (dir === primary) continue
      let text = ''
      try {
        text = readFileSync(join(dir, file), 'utf8').replace(/\r\n?/g, '\n')
      } catch {
        continue
      }
      for (const entry of parseEntries(text)) {
        const key = dedupeKey(entry)
        if (seen.has(key)) continue
        seen.add(key)
        merged.push(entry)
      }
    }
    return merged
  }

  /**
   * Query entries with LLM-friendly lookups: keyword `filter`
   * (case-insensitive substring), date range `since`/`until`
   * (`YYYY-MM-DD`; the daily track spans multiple files, so a range reads
   * every day's log in between), `recent` newest-first ordering and a
   * `limit` cap. Entries without a date stamp survive date filters.
   * @param {string} target - the memory track.
   * @param {object | undefined} agent - the calling agent (required for
   *   'project').
   * @param {{filter?: string, since?: string, until?: string, limit?: number, recent?: boolean}} [opts]
   * @returns {string[]} the matching entries (raw text with stamps).
   */
  query(target, agent, opts = {}, stats = {}) {
    const { filter, since, until, limit, recent, rank } = opts
    let rows = []
    if (target === 'daily' && (since !== undefined || until !== undefined)) {
      // 跨日期查询：枚举 daily/ 目录中范围内的文件（按日期升序收集）
      const dir = join(this.dir, 'daily')
      let days = []
      try {
        days = readdirSync(dir)
          .filter((name) => /^\d{4}-\d{2}-\d{2}\.md$/.test(name))
          .map((name) => name.slice(0, 10))
          .sort()
      } catch {
        days = [] // daily 目录尚不存在
      }
      for (const day of days) {
        if ((since !== undefined && day < since) || (until !== undefined && day > until)) continue
        let text
        try {
          text = readFileSync(join(dir, `${day}.md`), 'utf8')
        } catch {
          continue
        }
        for (const entry of parseEntries(text)) rows.push({ date: day, text: entry })
      }
    } else {
      // 单文件轨：日期从条目时间戳提取（daily 单文件 = 今天的文件）
      const fileDate = target === 'daily' ? todayStamp() : null
      for (const entry of this.entriesOf(target, agent)) {
        rows.push({ date: fileDate ?? extractEntryDate(entry), text: entry })
      }
    }
    if (filter !== undefined && String(filter) !== '') {
      // 匹配用文本与展示层剥离同源：剥掉 [id:…]/[summary:…] 等程序元数据，
      // 否则带身份证的条目会因为"多了一段元数据"而被词法打分系统性压低。
      const matchText = rows.map((row) => normalizeForMatch(row.text))
      // 三级语义（见 lib/memory-rank.js）：整串子串（旧语义逐条不变）→ 多词 OR
      // → 整句的词法相关性召回；rank:true 时对命中集再做相关性排序。
      const picked = searchIndices(matchText, filter, { rank: rank === true })
      stats.filterMode = picked.mode
      stats.matched = picked.matched
      rows = picked.indices.map((i) => rows[i])
    }
    if (since !== undefined || until !== undefined) {
      rows = rows.filter((row) => {
        if (row.date === null) return true // 无日期条目不参与日期过滤
        if (since !== undefined && row.date < since) return false
        if (until !== undefined && row.date > until) return false
        return true
      })
    }
    // 统计日期无法解析的条目（旧格式/手写前缀）——调用方可据此提醒模型读全文
    stats.undated = rows.filter((row) => row.date === null).length
    stats.total = rows.length
    stats.matched = rows.length
    // rank:true 时排序即相关性顺序，recent 的反转会让排序失效——排序优先。
    if (recent && rank !== true) rows.reverse() // 升序收集后整体反转 = 日期倒序 + 组内倒序
    if (limit !== undefined && Number.isFinite(Number(limit)) && Number(limit) > 0) {
      rows = rows.slice(0, Math.floor(Number(limit)))
    }
    return rows.map((row) => row.text)
  }

  /** Read the raw file; a missing file reads as an empty store. */
  /**
   * Read one target's raw text. Reuses the previous text when the file's size
   * and mtime are unchanged（巡检 P2-4：快照每步会读 3–4 次磁盘，解析成本
   * 也在这一步，缓存后未变更的轨道只花一次 stat）。写路径会主动失效缓存。
   * @returns {{text: string, size: number}}
   */
  readRaw(target, agent) {
    const path = this.pathOf(target, agent)
    try {
      const info = statSync(path)
      const cached = this.readCache.get(path)
      if (cached !== undefined && cached.mtimeMs === info.mtimeMs && cached.size === info.size) {
        return { text: cached.text, size: info.size }
      }
      // 巡检 A3：Windows 上编辑器/同步工具会把文件换成 CRLF。
      // serializeEntries 只产出 \n，若把 CRLF 原文直接交给 isCanonical，
      // 每次写都会被判成 drift（永久只读，直到手工改回 LF）。
      // 归一放在读取口，磁盘格式因此永远按 LF 往返。
      const text = readFileSync(path, 'utf8').replace(/\r\n?/g, '\n')
      this.readCache.set(path, { mtimeMs: info.mtimeMs, size: info.size, text })
      return { text, size: info.size }
    } catch (error) {
      if (error.code === 'ENOENT') return { text: '', size: 0 }
      throw error
    }
  }

  /**
   * Reload one target under the caller's lock.
   * @returns {{kind:'ok', entries: string[]} | {kind:'read-failed'} | {kind:'drift', backup: string}}
   */
  reload(target, agent) {
    const { text, size } = this.readRaw(target, agent)
    // Only a truly unreadable file is refused (non-empty size yet zero bytes
    // read back — e.g. a broken encoding). A whitespace-only file is a normal
    // empty store: rewriting it cannot wipe history.
    if (text === '' && size > 0) return { kind: 'read-failed' }
    if (!isCanonical(text)) {
      let backup = null
      if (this.backupKeep > 0) {
        backup = `${this.pathOf(target, agent)}.bak.${Date.now()}`
        writeFileSync(backup, text)
        pruneBackups(this.pathOf(target, agent), this.backupKeep)
      }
      return { kind: 'drift', backup }
    }
    return { kind: 'ok', entries: parseEntries(text) }
  }

  /** Atomically write entries to one target's file. */
  write(target, entries, agent, at) {
    const path = this.pathOf(target, agent, at)
    const tmp = `${path}.tmp.${process.pid}`
    writeFileSync(tmp, serializeEntries(entries))
    // 先把数据刷到磁盘再 rename：断电时 rename 已生效但内容未落盘会留下
    // 0 字节文件，下次启动被当成空库（巡检 P2）。fsync 失败不阻断写——
    // 某些文件系统（网络盘/容器叠层）不支持，降级为原来的行为。
    try {
      const fd = openSync(tmp, 'r+')
      try { fsyncSync(fd) } finally { closeSync(fd) }
    } catch {}
    renameSync(tmp, path)
    this.readCache.delete(path)
    // 记录桶归属（issue #1）：工作目录拼写以后再变，也能凭 `.cwd` 找回同一桶。
    // 装配层始终注入 projectDirResolver（lib/index.js），不能再把补标记挂在
    // resolver === null 上——否则 0.8.1 起正常安装永远不写 `.cwd`，旧桶一直
    // 停在「来源不明」（upstream issue #3）。
    if (target === 'project' || target === 'key') {
      const cwd = this.cwdOf(agent)
      if (typeof cwd === 'string' && cwd !== '') {
        const marker = join(dirname(path), CWD_MARKER)
        if (!existsSync(marker)) {
          try {
            writeFileSync(marker, `${normalizeProjectCwd(cwd)}\n`)
          } catch { /* 标记写失败不影响数据 */ }
        }
      }
    }
    // Publish only after the rename lands: a failed write must not enter the
    // consolidation window. Observer errors stay contained — a signal must
    // never fail a memory write that already succeeded on disk.
    try {
      this.onWrite?.(target, agent)
    } catch {
      /* observer failure is not a write failure */
    }
  }

  /**
   * Reload one target under the caller's lock, skipping the drift guard.
   * Append-only mutations never clobber parsed entries, so an un-roundtrippable
   * file is tolerated (Hermes semantics); an unreadable file is not
   * (rewriting it would wipe history). A whitespace-only file is a normal
   * empty store — only a file that exists with a size yet reads back as the
   * empty string is treated as unreadable.
   * @returns {{kind:'ok', entries: string[]} | {kind:'read-failed'}}
   */
  reloadForAppend(target, agent) {
    const { text, size } = this.readRaw(target, agent)
    if (text === '' && size > 0) return { kind: 'read-failed' }
    return { kind: 'ok', entries: parseEntries(text) }
  }

  /**
   * Append one entry. Skips the drift guard (append-only), rejects empty
   * content, exact duplicates, over-limit additions, and unreadable files.
   * @param {string} target - 'memory' or 'user'.
   * @param {string} content - the entry text.
   * @returns {object} a tool-friendly result object.
   */
  add(target, content, agent) {
    const at = this.now()
    const loc = this.resolveTarget(target, agent, at)
    const text = String(content).trim()
    if (!text) return { ok: false, message: st('store.emptyContent'), target }
    // 条目分隔符 § 必须挡在写入侧（巡检 P1-3）：它会把一条内容静默拆成两条，
    // 且此后 replace/remove 再也无法整体命中。GUI 的编辑路径一直有校验，
    // 工具路径（memory / memory_suggest）漏了——这里补齐。
    if (text.includes(SECTION_MARK)) {
      return { ok: false, message: st('store.sectionDelimiter'), target }
    }
    if (this.injectionScan) {
      const threat = scanThreat(text)
      if (threat) return { ok: false, message: threat, target }
    }
    const stamped = this.stampEntry(target, text, agent, at)
    return withLock(loc.dir, () => {
      const reload = this.reloadForAppend(target, agent)
      if (reload.kind === 'read-failed') {
        return { ok: false, message: st('store.fileUnreadableWrite'), target }
      }
      const entries = reload.entries
      // entryIdMode=on（启用了 Git 同步的项目）：新条目前置随机身份证
      // （施工图 §4.2；未启用项目不处理，行为零变化）。一期同步范围 = 项目
      // 轨（key + project 日志），全局轨（memory/user/daily）二期才共享，
      // 一期不生成 ID —— 磁盘格式保持现状。PROVENANCE 存在 = 该项目已完成
      // bootstrap（未初始化项目即使全局开关打开也不生成 ID）。
      const syncedTrack = this.entryIdMode === 'on' && (target === 'key' || target === 'project')
        && isProjectSyncEnabled(loc.dir)
      const withId = syncedTrack && !/^\[id:[0-9a-f]{8}\]\s*/.test(stamped)
        ? `[id:${genEntryId()}] ${stamped}`
        : stamped
      // 去重比较：on 模式剥离身份证后比较（身份证每次随机，直接 includes
      // 会永远不命中，导致重复内容被反复添加）；off 模式维持原行为。
      const dup = syncedTrack
        ? entries.some((entry) => stripEntryId(entry) === stripEntryId(withId))
        : entries.includes(stamped)
      if (dup) {
        return {
          ok: true, duplicate: true, message: st('store.duplicate'), target,
          entries: [...entries], chars: this.charsOf(target, agent),
        }
      }
      const next = [...entries, withId]
      this.write(target, next, agent, at)
      // 巡检 A5：单文件条目数超过软上限时只提示、绝不自动删（旧条目是
      // 用户资产，删不删由用户决定）。提示随写入结果一起返回。
      const cap = this.maxEntriesPerFile
      const capWarning = Number.isFinite(cap) && cap > 0 && next.length > cap
        ? st('store.entryCapHint', { count: next.length, limit: cap })
        : undefined
      return {
        ok: true, ...(capWarning === undefined ? {} : { warning: capWarning }),
        message: capWarning === undefined
          ? st('store.added', { target, before: entries.length, after: next.length })
          : `${st('store.added', { target, before: entries.length, after: next.length })}${capWarning}`,
        target,
        entries: [...next], chars: next.join(ENTRY_DELIMITER).length,
      }
    })
  }

  /**
   * 只重写条目的「摘要」元数据（retag，渐进式披露 v2）：命中唯一条目后，
   * 用新摘要替换头部已有的 [summary:…]，**正文与其他程序标记（身份证 /
   * 时间戳 / 分支 / dsh-only）逐字节保留**，身份不变、条目顺序不变。
   *
   * 与 `replace` 的区别：replace 要求调用方重新提供整条内容（模型很容易顺手
   * 改写正文，等于一次无声的编辑）；retag 只改元数据，专供"给旧条目补一句
   * 摘要"这个场景——摘要写错也不会有内容丢失风险。
   *
   * @param {string} target - 'memory' | 'user' | 'key'（日志轨没有摘要）。
   * @param {string} match - 唯一标识一条目的短子串（展示层剥离的文本也可）。
   * @param {string} summary - 新摘要；空串 = 删除该条目的摘要。
   * @param {object} [agent] - 调用方 agent（决定目录）。
   * @returns {object} 工具友好结果。
   */
  retag(target, match, summary, agent) {
    const at = this.now()
    if (target === 'project' || target === 'daily') {
      return { ok: false, message: st('store.retagLogTrack', { target }), target }
    }
    const loc = this.resolveTarget(target, agent, at)
    const oldText = String(match ?? '').trim()
    if (!oldText) return { ok: false, message: st('store.emptyMatch'), target }
    const nextSummary = normalizeSummaryText(summary)
    return withLock(loc.dir, () => {
      const reload = this.reload(target, agent)
      if (reload.kind === 'drift') {
        return { ok: false, message: st('store.driftGuardWrite', { file: loc.file, backup: reload.backup }), target, backup: reload.backup }
      }
      if (reload.kind === 'read-failed') {
        return { ok: false, message: st('store.fileUnreadableWrite'), target }
      }
      const entries = reload.entries
      const matches = entries.filter((entry) => entry.includes(oldText))
      if (matches.length === 0) {
        return { ok: false, message: st('store.noMatch', { match: oldText }), target, entries: [...entries] }
      }
      if (matches.length > 1) {
        return { ok: false, message: st('store.multiMatch', { match: oldText, count: matches.length }), target, matches: [...matches], entries: [...entries] }
      }
      const index = entries.indexOf(matches[0])
      const disk = matches[0]
      // splitEntryHead 把 [summary:…] 也算进 head —— 先剥掉旧摘要再插新摘要，
      // 否则会残留两个标签（parseEntrySummary 只认第一个）。
      const { head, body } = splitEntryHead(disk, target)
      const headWithoutSummary = head.replace(/\[summary:[^\]]*\]\s*/, '')
      const tag = nextSummary === '' ? '' : `[summary:${nextSummary}]\n`
      const next = [...entries]
      next[index] = `${headWithoutSummary}${tag}${body}`
      this.write(target, next, agent, at)
      return {
        ok: true,
        message: nextSummary === ''
          ? st('store.retaggedCleared', { target })
          : st('store.retagged', { target, summary: nextSummary }),
        target,
        summary: nextSummary,
        entries: [...next],
        chars: next.join(ENTRY_DELIMITER).length,
      }
    })
  }

  /**
   * Replace the whole entry containing the unique substring `match`.
   * Enforces the drift guard (full-file rewrite).
   * @param {string} target - 'memory' or 'user'.
   * @param {string} match - a short substring uniquely identifying one entry.
   * @param {string} content - the replacement entry text.
   * @returns {object} a tool-friendly result object.
   */
  replace(target, match, content, agent) {
    const at = this.now()
    const loc = this.resolveTarget(target, agent, at)
    const oldText = String(match ?? '').trim()
    const newContent = String(content ?? '').trim()
    if (!oldText) return { ok: false, message: st('store.emptyMatch'), target }
    if (!newContent) return { ok: false, message: st('store.emptyNewContent'), target }
    if (newContent.includes(SECTION_MARK)) {
      return { ok: false, message: st('store.sectionDelimiter'), target }
    }
    if (this.injectionScan) {
      const threat = scanThreat(newContent)
      if (threat) return { ok: false, message: threat, target }
    }
    return withLock(loc.dir, () => {
      const reload = this.reload(target, agent)
      if (reload.kind === 'drift') {
        return {
          ok: false,
          message: st('store.driftGuardWrite', { file: loc.file, backup: reload.backup }),
          target, backup: reload.backup,
        }
      }
      if (reload.kind === 'read-failed') {
        return { ok: false, message: st('store.fileUnreadableWrite'), target }
      }
      const entries = reload.entries
      const matches = entries.filter((entry) => entry.includes(oldText))
      if (matches.length === 0) {
        return { ok: false, message: st('store.noMatch', { match: oldText }), target, entries: [...entries] }
      }
      if (matches.length > 1) {
        return {
          ok: false,
          message: st('store.multiMatch', { match: oldText, count: matches.length }),
          target, matches: [...matches], entries: [...entries],
        }
      }
      const index = entries.indexOf(matches[0])
      const next = [...entries]
      // 替换不换身份（施工图 §4.3；Codex 二轮 P1-3 扩展）：
      //   - **旧条目已有身份证（任何轨）→ 必须保留**——全局轨开启后
      //     memory/user 也会补发 [id:xxxx]，replace 删掉 ID 会让双设备
      //     修改同一条时无法对齐（被当成两条新增）；
      //   - 旧条目无 ID：项目轨（key/project）且同步启用 → 按旧内容确定性
      //     补发（legacyIdFor，双设备一致）；未启用同步的 memory/user 无
      //     ID → 不加（保持纯本地状态）。
      let replacement = this.stampEntry(target, newContent, agent, at)
      const oldId = extractEntryId(matches[0])
      if (this.entryIdMode === 'on' && oldId !== null) {
        replacement = stripEntryId(replacement)
        replacement = `[id:${oldId}] ${replacement}`
      } else if (this.entryIdMode === 'on' && (target === 'key' || target === 'project')
        && isProjectSyncEnabled(loc.dir)) {
        const legacyId = legacyIdFor(stripEntryId(matches[0]))
        replacement = stripEntryId(replacement)
        replacement = `[id:${legacyId}] ${replacement}`
      }
      next[index] = ensureHeadTags(replacement, headTagsOf(matches[0]))
      this.write(target, next, agent, at)
      return {
        ok: true, message: st('store.replaced', { target, count: entries.length }), target,
        entries: [...next], chars: next.join(ENTRY_DELIMITER).length,
      }
    })
  }

  /**
   * Remove the entry containing the unique substring `match`.
   * Enforces the drift guard (full-file rewrite).
   * @param {string} target - 'memory' or 'user'.
   * @param {string} match - a short substring uniquely identifying one entry.
   * @returns {object} a tool-friendly result object.
   */
  remove(target, match, agent) {
    const at = this.now()
    const loc = this.resolveTarget(target, agent, at)
    const oldText = String(match ?? '').trim()
    if (!oldText) return { ok: false, message: st('store.emptyMatch'), target }
    return withLock(loc.dir, () => {
      const reload = this.reload(target, agent)
      if (reload.kind === 'drift') {
        return {
          ok: false,
          message: st('store.driftGuardOp', { file: loc.file, backup: reload.backup }),
          target, backup: reload.backup,
        }
      }
      if (reload.kind === 'read-failed') {
        return { ok: false, message: st('store.fileUnreadableWrite'), target }
      }
      const entries = reload.entries
      const matches = entries.filter((entry) => entry.includes(oldText))
      if (matches.length === 0) {
        return { ok: false, message: st('store.noMatch', { match: oldText }), target, entries: [...entries] }
      }
      if (matches.length > 1) {
        return {
          ok: false,
          message: st('store.multiMatch', { match: oldText, count: matches.length }),
          target, matches: [...matches], entries: [...entries],
        }
      }
      const index = entries.indexOf(matches[0])
      const next = [...entries]
      next.splice(index, 1)
      this.write(target, next, agent, at)
      return {
        ok: true, message: st('store.removed', { target, before: entries.length, after: next.length }), target,
        // removed：被删的整条原文（含时间戳）——供归档等"移动"场景直接
        // 追加到归档文件，避免二次匹配
        removed: matches[0],
        entries: [...next], chars: next.join(ENTRY_DELIMITER).length,
      }
    })
  }

  /**
   * Preview the single entry containing the unique substring `match`,
   * WITHOUT writing anything. 与 remove 同一匹配语义（唯一子串命中、
   * drift guard 前置校验），供「先归档、后删除」的移动场景使用：
   * 先用 peek 拿到命中原文写入归档文件，归档成功后再执行删除——
   * 替代旧「先删后加」顺序，避免归档写入失败时主轨条目直接丢失。
   * @param {string} target - 'memory' or 'user'.
   * @param {string} match - a short substring uniquely identifying one entry.
   * @returns {object} a tool-friendly result object ({ ok, entry } on success).
   */
  peek(target, match, agent) {
    const at = this.now()
    const loc = this.resolveTarget(target, agent, at)
    const oldText = String(match ?? '').trim()
    if (!oldText) return { ok: false, message: st('store.emptyMatch'), target }
    return withLock(loc.dir, () => {
      const reload = this.reload(target, agent)
      if (reload.kind === 'drift') {
        return {
          ok: false,
          message: st('store.driftGuardOp', { file: loc.file, backup: reload.backup }),
          target, backup: reload.backup,
        }
      }
      if (reload.kind === 'read-failed') {
        return { ok: false, message: st('store.fileUnreadableOp'), target }
      }
      const matches = reload.entries.filter((entry) => entry.includes(oldText))
      if (matches.length === 0) {
        return { ok: false, message: st('store.noMatch', { match: oldText }), target }
      }
      if (matches.length > 1) {
        return {
          ok: false,
          message: st('store.multiMatch', { match: oldText, count: matches.length }),
          target,
        }
      }
      return { ok: true, entry: matches[0], target }
    })
  }

  /**
   * Preview whether an EXACT whole-entry match exists (same matching
   * semantics as removeExact, read-only, writes nothing). 供「先归档、
   * 后删除」场景在写入归档文件前校验目标条目确实存在于主轨——避免
   * 无效请求（非整条子串、已删除条目）先把垃圾内容写进归档文件。
   *
   * 匹配走 findExactIndex（对展示层剥离的 `[id:…]` / `[summary:…]` 免疫，
   * issue #59），但**返回的是磁盘原文**而不是入参：归档文件因此保留
   * `[id:…]` 与 `[summary:…]`，转正回主轨时不丢元数据（`store.add` 的
   * stampEntry 会把身份证装回最前、时间戳重新盖）。
   * @param {string} target - the memory track ('memory' | 'user' | 'daily' |
   *   'project' | 'key').
   * @param {string} entry - the FULL entry text (with its stamp) to check.
   * @returns {object} a tool-friendly result object ({ ok, entry } on success);
   *   `entry` is the on-disk original, not the caller's text.
   */
  peekExact(target, entry, agent) {
    const at = this.now()
    const loc = this.resolveTarget(target, agent, at)
    const exact = String(entry ?? '').trim()
    if (!exact) return { ok: false, message: st('store.emptyEntry'), target }
    return withLock(loc.dir, () => {
      const reload = this.reload(target, agent)
      if (reload.kind === 'drift') {
        return {
          ok: false,
          message: st('store.driftGuardOp', { file: loc.file, backup: reload.backup }),
          target, backup: reload.backup,
        }
      }
      if (reload.kind === 'read-failed') {
        return { ok: false, message: st('store.fileUnreadableOp'), target }
      }
      const index = findExactIndex(reload.entries, exact)
      if (index === -1) {
        return { ok: false, message: stt('storetail.mainMissing'), target }
      }
      return { ok: true, entry: reload.entries[index], target }
    })
  }

  /**
   * Remove the entry that EXACTLY equals `entry` (whole-entry match, not a
   * substring). Used by the memory tab's per-entry delete button: the UI
   * sends the full entry text it rendered, and this deletes precisely that
   * entry — a substring match could hit a longer entry that merely contains
   * the text (e.g. deleting "喜欢简洁" must not remove "喜欢简洁，也喜欢
   * 详细"). Enforces the drift guard; a missing exact entry is reported
   * without touching anything.
   * @param {string} target - the memory track ('memory' | 'user' | 'daily' |
   *   'project' | 'key').
   * @param {string} entry - the FULL entry text (with its stamp) to delete.
   * @returns {object} a tool-friendly result object.
   */
  removeExact(target, entry, agent) {
    const at = this.now()
    const loc = this.resolveTarget(target, agent, at)
    const exact = String(entry ?? '').trim()
    if (!exact) return { ok: false, message: st('store.emptyEntry'), target }
    return withLock(loc.dir, () => {
      const reload = this.reload(target, agent)
      if (reload.kind === 'drift') {
        return {
          ok: false,
          message: st('store.driftGuardOp', { file: loc.file, backup: reload.backup }),
          target, backup: reload.backup,
        }
      }
      if (reload.kind === 'read-failed') {
        return { ok: false, message: st('store.fileUnreadableWrite'), target }
      }
      const entries = reload.entries
      // 精确匹配对身份证免疫（审查 P0）：展示层剥离 [id:…] 后回传的文本
      // 也能命中磁盘原文（strip 相等比较）；多条命中报歧义（防御）。
      const index = findExactIndex(entries, exact)
      if (index === -1) {
        return {
          ok: false,
          message: stt('storetail.entryMissing'),
          target, entries: [...entries],
        }
      }
      const next = [...entries]
      next.splice(index, 1)
      this.write(target, next, agent, at)
      return {
        ok: true, message: st('store.removed', { target, before: entries.length, after: next.length }), target,
        entries: [...next], chars: next.join(ENTRY_DELIMITER).length,
      }
    })
  }

  /**
   * Set the branch scope of one KEY entry (whole-entry exact match). An
   * empty `branches` array means "all branches" — the tag is REMOVED
   * ("全部" has the highest weight: it wins over any branch selection).
   * The date stamp is preserved; the tag is (re)inserted right after it.
   * @param {string} target - 'key' (other tracks are rejected).
   * @param {string} entry - the FULL entry text to update.
   * @param {string[]} branches - the branch names ([] = all branches).
   * @returns {object} a tool-friendly result object.
   */
  setEntryBranches(target, entry, branches, agent) {
    const at = this.now()
    const loc = this.resolveTarget(target, agent, at)
    const exact = String(entry ?? '').trim()
    if (!exact) return { ok: false, message: st('store.emptyEntry'), target }
    if (target !== 'key') return { ok: false, message: stt('storetail.branchKeyOnly'), target }
    const list = (Array.isArray(branches) ? branches : [])
      .map((b) => String(b).trim())
      .filter((b) => b.length > 0)
    const tag = list.length > 0 ? `[branch:${list.join(',')}] ` : ''
    return withLock(loc.dir, () => {
      const reload = this.reload(target, agent)
      if (reload.kind === 'drift') {
        return {
          ok: false,
          message: st('store.driftGuardOp', { file: loc.file, backup: reload.backup }),
          target, backup: reload.backup,
        }
      }
      if (reload.kind === 'read-failed') {
        return { ok: false, message: st('store.fileUnreadableWrite'), target }
      }
      const entries = reload.entries
      const index = findExactIndex(entries, exact)
      if (index === -1) {
        return {
          ok: false,
          message: stt('storetail.entryMissing'),
          target, entries: [...entries],
        }
      }
      // 用**磁盘原文**（含身份证）重建（审查 P1：基于剥离文本重建会丢 ID）；
      // splitEntryHead 拆出全部程序前缀（id/日期/git/branch/dsh-only），
      // 去掉旧 [branch:] 后插入新标记
      const diskEntry = entries[index]
      const { head, body } = splitEntryHead(diskEntry, target)
      const headNoBranch = head.replace(/\[branch:[^\]]*\]\s*/, '')
      const next = [...entries]
      next[index] = `${headNoBranch}${tag}${body}`
      this.write(target, next, agent, at)
      return {
        ok: true, message: list.length > 0 ? `已设置分支范围（${list.join('、')}）` : '已设为全部分支可见',
        target, entries: [...next], chars: next.join(ENTRY_DELIMITER).length,
      }
    })
  }

  /**
   * 设置/取消一条目的「仅 DSH」标记（整条精确匹配，与 setEntryBranches
   * 同款校验：drift guard + 精确相等 + 不存在的条目拒绝）。
   *
   * 标记为 `[dsh-only]`（时间戳与 [branch:…] 之后、正文之前）：打标记后
   * 该条目仍注入 DSH 自身会话，但注入外部执行器（COI 任务的 injectTracks
   * 记忆注入）时会被 buildMemoryContext 的 excludeDshOnly 整条跳过——
   * 用于存放只对 DSH 有意义的纪律/规则/架构类事实（外部 CLI 代理不是
   * DSH，强行遵循 DSH 规则只会困惑）。取消标记 = 移除该 tag（条目恢复
   * 对外部执行器可见）。
   * @param {string} target - 'memory' | 'user' | 'key'（其他轨拒绝）。
   * @param {string} entry - 完整条目原文（整条精确匹配）。
   * @param {boolean} on - true=打标记，false=取消标记。
   * @returns {object} a tool-friendly result object.
   */
  setEntryDshOnly(target, entry, on, agent) {
    const at = this.now()
    const loc = this.resolveTarget(target, agent, at)
    const exact = String(entry ?? '').trim()
    if (!exact) return { ok: false, message: st('store.emptyEntry'), target }
    if (target !== 'memory' && target !== 'user' && target !== 'key') {
      return { ok: false, message: stt('storetail.dshOnlyTrackLimit'), target }
    }
    return withLock(loc.dir, () => {
      const reload = this.reload(target, agent)
      if (reload.kind === 'drift') {
        return {
          ok: false,
          message: st('store.driftGuardOp', { file: loc.file, backup: reload.backup }),
          target, backup: reload.backup,
        }
      }
      if (reload.kind === 'read-failed') {
        return { ok: false, message: st('store.fileUnreadableWrite'), target }
      }
      const entries = reload.entries
      const index = findExactIndex(entries, exact)
      if (index === -1) {
        return {
          ok: false,
          message: stt('storetail.entryMissing'),
          target, entries: [...entries],
        }
      }
      // 用磁盘原文重建（保身份证）；splitEntryHead 拆出全部程序前缀，
      // 去掉旧 [dsh-only] 后按需插入——位置固定：程序元数据之后、正文之前
      const diskEntry = entries[index]
      const bare = diskEntry.replace(DSH_ONLY_RE, '')
      const { head, body } = splitEntryHead(bare, target)
      const next = [...entries]
      next[index] = on ? `${head}${DSH_ONLY_TAG} ${body}` : `${head}${body}`
      this.write(target, next, agent, at)
      return {
        ok: true,
        message: on ? '已标记为仅 DSH 适用（注入外部执行器时跳过）' : '已取消仅 DSH 标记（外部执行器可见）',
        target, entries: [...next], chars: next.join(ENTRY_DELIMITER).length,
      }
    })
  }

  /**
   * 只更新一条目的正文（整条精确匹配）——记忆 Tab 美观视图的「编辑」入口。
   * 时间戳与全部 tag（[git …] / [branch:…] / daily 项目标签）原样保留：
   * 程序维护的元数据不可被编辑改动。内容禁止包含条目分隔符 §（防破坏
   * § 分割格式）。Enforces the drift guard (full-file rewrite).
   * @param {string} target - 'memory' | 'user' | 'daily' | 'project' | 'key'。
   * @param {string} entry - 完整条目原文（与删除/归档同一份，UI 渲染时持有）。
   * @param {string} content - 新正文（可多行；空内容请用删除）。
   * @returns {object} a tool-friendly result object.
   */
  updateEntryContent(target, entry, content, agent) {
    const at = this.now()
    const loc = this.resolveTarget(target, agent, at)
    const exact = String(entry ?? '').trim()
    const newContent = String(content ?? '').trim()
    if (!exact) return { ok: false, message: st('store.emptyEntry'), target }
    if (!newContent) return { ok: false, message: stt('storetail.emptyContentTab'), target }
    if (newContent.includes('§')) {
      return { ok: false, message: stt('storetail.sectionDelimiter'), target }
    }
    if (this.injectionScan) {
      const threat = scanThreat(newContent)
      if (threat) return { ok: false, message: threat, target }
    }
    return withLock(loc.dir, () => {
      const reload = this.reload(target, agent)
      if (reload.kind === 'drift') {
        return {
          ok: false,
          message: st('store.driftGuardWrite', { file: loc.file, backup: reload.backup }),
          target, backup: reload.backup,
        }
      }
      if (reload.kind === 'read-failed') {
        return { ok: false, message: st('store.fileUnreadableWrite'), target }
      }
      const entries = reload.entries
      const index = findExactIndex(entries, exact)
      if (index === -1) {
        return {
          ok: false,
          message: stt('storetail.entryMissing'),
          target, entries: [...entries],
        }
      }
      const { head } = splitEntryHead(entries[index], target) // 磁盘原文（保身份证）
      // 防御：完全解析不出前缀的异常条目，编辑会破坏其原有格式——拒绝并提示手动处理
      if (head === '') {
        return {
          ok: false,
          message: stt('storetail.unrecognizedPrefix'),
          target, entries: [...entries],
        }
      }
      const next = [...entries]
      next[index] = `${head}${newContent}`
      this.write(target, next, agent, at)
      return {
        ok: true, message: stt('storetail.updated', { target }), target,
        entries: [...next], chars: next.join(ENTRY_DELIMITER).length,
      }
    })
  }
}

/**
 * Append-only JSONL queue of background-review memory suggestions
 * (the "learned track" awaiting user confirmation).
 */
export class SuggestionQueue {
  /**
   * @param {string} file - the JSONL file path.
   */
  constructor(file) {
    this.file = file
  }

  /** Read all suggestions; a missing file reads as empty. */
  read() {
    try {
      const text = readFileSync(this.file, 'utf8')
      return text
        .split('\n')
        .filter((line) => line.length > 0)
        .map((line) => JSON.parse(line))
    } catch (error) {
      if (error.code === 'ENOENT') return []
      throw error
    }
  }

  /** Atomically write the full suggestion list. */
  write(entries) {
    mkdirSync(dirname(this.file), { recursive: true })
    const tmp = `${this.file}.tmp.${process.pid}`
    writeFileSync(tmp, entries.map((entry) => JSON.stringify(entry)).join('\n') + (entries.length > 0 ? '\n' : ''))
    renameSync(tmp, this.file)
  }

  /** Append one suggestion under the directory lock. */
  append(entry) {
    return withLock(dirname(this.file), () => {
      const entries = this.read()
      entries.push(entry)
      this.write(entries)
      return { ok: true, queued: entries.length }
    })
  }

  /**
   * Mutate the suggestion list under the directory lock.
   * @param {(entries: object[]) => T} fn - the mutation; return value is passed through.
   * @returns {T} the mutation's return value.
   * @template T
   */
  mutate(fn) {
    return withLock(dirname(this.file), () => {
      const entries = this.read()
      const result = fn(entries)
      this.write(entries)
      return result
    })
  }
}

/**
 * 归档存储：低优先级记忆的冷存储——"丢了可惜但不够格进主记忆"的建议
 * 落在这里。不注入任何会话；条目可在记忆 Tab「移回主记忆」（转正，写回
 * 对应主轨）或删除。文件与主轨同格式（§ 分隔 + `[YYYY-MM-DD]` 时间戳），
 * 按原 target 分文件：`MEMORY-archive.md` / `USER-archive.md`，以及项目级
 * `projects/<cwd-hash>/KEY-archive.md`（key 轨的归档，随项目走，需 cwd）。
 */
export class ArchiveStore {
  /**
   * @param {string} dir - the memory directory (archive files live beside
   *   the main track files).
   * @param {object} [options]
   * @param {(cwd: string) => string} [options.projectDirResolver] - 项目目录
   *   解析器（记忆同步装配层注入）：sync 项目定位 projectId 目录（审查 P1：
   *   归档写入与迁移/合并必须同一目录）。缺省回退 projectHash(cwd)。
   */
  constructor(dir, options = {}) {
    this.dir = dir
    this.projectDirResolver = typeof options.projectDirResolver === 'function' ? options.projectDirResolver : null
  }

  /** Resolve one archive file path; key requires the project cwd. */
  fileOf(target, cwd) {
    if (target === 'memory') return join(this.dir, 'MEMORY-archive.md')
    if (target === 'user') return join(this.dir, 'USER-archive.md')
    if (target === 'key') {
      if (!cwd) throw new Error('dsh-memory-evolve: key 归档需要会话工作目录')
      const projectDir = this.projectDirResolver
        ? this.projectDirResolver(cwd)
        : projectDirFor(this.dir, cwd)
      return join(projectDir, 'KEY-archive.md')
    }
    // todo-* 建议统一归档到 TODO-archive.md（归档条目是普通 § 文本，转正时按
    // 原 target 写回对应待办轨）
    if (typeof target === 'string' && target.startsWith('todo-')) {
      return join(this.dir, 'TODO-archive.md')
    }
    throw new Error(`dsh-memory-evolve: 无效的归档轨 "${target}"`)
  }

  /** Read one archive track's entries; a missing file reads as empty. */
  entriesOf(target, cwd) {
    try {
      return parseEntries(readFileSync(this.fileOf(target, cwd), 'utf8'))
    } catch (error) {
      if (error.code === 'ENOENT') return []
      throw error
    }
  }

  /** Append one entry under the directory lock (atomic write). */
  append(target, content, cwd) {
    // 锁文件所在目录（key 归档=项目目录，与主轨写/合并互斥；全局归档=记忆根）
    const lockDir = dirname(this.fileOf(target, cwd))
    return withLock(lockDir, () => {
      const entries = this.entriesOf(target, cwd)
      entries.push(content)
      const path = this.fileOf(target, cwd)
      const tmp = `${path}.tmp.${process.pid}`
      mkdirSync(dirname(path), { recursive: true })
      writeFileSync(tmp, serializeEntries(entries))
      renameSync(tmp, path)
      return { ok: true, total: entries.length }
    })
  }

  /**
   * Remove the single entry containing the unique substring `match`.
   *
   * 两侧都过 normalizeForMatch（issue #59）：归档页回传的是**展示文本**
   * （已剥 `[id:…]` / `[summary:…]`），而归档文件里存的是含元数据的原文——
   * 直接在原文上 `includes(展示文本)` 会因为中间插了元数据而断链。这条路径
   * 是 `promoteArchived()` 转正成功后清理归档文件用的，不修就会出现
   * 「转正成功但归档那条删不掉 → 同一内容同时留在主轨与归档」且不报错。
   */
  remove(target, match, cwd) {
    const lockDir = dirname(this.fileOf(target, cwd))
    return withLock(lockDir, () => {
      const entries = this.entriesOf(target, cwd)
      const needle = normalizeForMatch(match)
      const matches = entries.filter((entry) => normalizeForMatch(entry).includes(needle))
      if (matches.length === 0) return { ok: false, message: stt('storetail.archiveNoMatch', { match }) }
      if (matches.length > 1) {
        return { ok: false, message: stt('storetail.archiveMultiMatch', { match, count: matches.length }) }
      }
      const next = entries.filter((entry) => !normalizeForMatch(entry).includes(needle))
      const path = this.fileOf(target, cwd)
      const tmp = `${path}.tmp.${process.pid}`
      writeFileSync(tmp, serializeEntries(next))
      renameSync(tmp, path)
      return { ok: true, removed: matches[0] }
    })
  }

  /**
   * Remove the entry that EXACTLY equals `content` (whole-entry match).
   *
   * 走与主轨同一套 findExactIndex（issue #59）：此前是 `entries.indexOf()`
   * 严格相等，**连 `[id:…]` 都不免疫**——启用 Git 同步后写入身份证的归档
   * 条目（`[id:…]` 前缀）在归档页一律删不掉。归档允许同一内容重复出现，
   * 因此多条命中取首条（`first: true`）而不是报歧义。
   */
  removeExact(target, content, cwd) {
    return withLock(this.dir, () => {
      const entries = this.entriesOf(target, cwd)
      const index = findExactIndex(entries, content, { first: true })
      if (index === -1) {
        return { ok: false, message: stt('storetail.archiveEntryMissing') }
      }
      const next = [...entries]
      next.splice(index, 1)
      const path = this.fileOf(target, cwd)
      const tmp = `${path}.tmp.${process.pid}`
      writeFileSync(tmp, serializeEntries(next))
      renameSync(tmp, path)
      return { ok: true, removed: entries[index] }
    })
  }
}
