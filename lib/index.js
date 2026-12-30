/**
 * dsh-memory-evolve — persistent long-term memory and background memory
 * review for DeepSeek Harness. Pure plugin: only public seams
 * (`systemPrompt`, `tools`, `commands`, `subagents`, `approval`), zero DSH
 * core changes, zero runtime dependencies.
 *
 * Two memory tracks:
 *   - user track (MEMORY.md / USER.md): written only by explicit user action
 *     (the `memory` tool call) or by user-confirmed suggestions;
 *   - learned track (SUGGESTIONS.jsonl): background reviews propose, the
 *     user confirms through `/memory_review`.
 *
 * The snapshot is injected as a `systemPrompt` context: DSH materializes it
 * as a user-role tail message and only re-appends when the rendered text
 * changes, so the stable system/history prefix (and its cache) is preserved.
 * @module dsh-memory-evolve
 */

import { spawn, spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ArchiveStore, MemoryStore, SuggestionQueue, extractEntryDate, gitBranch, gitBranchList, normalizeForMatch, normalizeSummaryText, parseEntryBranches, parseEntryDshOnly, parseEntrySummary, autoSummary, stripEntrySummary, todayStamp } from './store.js'
import { searchIndices } from './memory-rank.js'
import { stripEntryId, extractEntryId, legacyIdFor } from './sync/entryid.js'
import { readAliases } from './aliases.js'
import { createCwdResolver, sameCwd, withExplicitCwd } from './cwd.js'
import { createConsolidationTracker } from './consolidation.js'
import { setConnection, setTrustedHosts } from './http-guard.js'
import { planReveal } from './reveal.js'
import { reviewCommand, reviewStatusTool, reviewTurnCounter, writeGapCounter, enqueueSuggestion, suggestToolDefinition } from './review.js'
import { skillManageTool } from './skills.js'
import { installApi } from './api.js'
import { installSkillsManager } from './skills-manager.js'
import { TodoStore, createTodoController } from './todo.js'
import { installMemorySync, makeProjectDirResolver } from './sync/index.js'
import { createSearchDocsController, searchDocsCommand } from './search-docs.js'
import { installRecallHook } from './recall/hook.js'
import { PLUGIN_SOURCE_KIND } from './coi/source.js'
import { installBroadcast, installCoi } from './coi/index.js'
import { syncBuiltinSkillsIfEnabled } from './coi/skills-sync.js'
import { installNotify, installChannelSend, installSessionImages } from './notify.js'
import { buildWsCoordBlock, installWsCoord } from './coi/ws-coord.js'
import { installSession } from './session-orch.js'
import { AliasStore } from './aliases.js'
import { installSessionSearch } from './search/index.js'
import { installPrompts, sanitizeSnapshotBody } from './prompts.js'
import { installModels, buildModelsSnapshotAsync } from './models.js'
import { installUiSettings } from './ui-settings.js'
import { installMermaid } from './mermaid.js'
import { installBookmarks } from './bookmarks.js'
import { installCanvas } from './canvas.js'
import { getUpdateChecker } from './update.js'
import { getReleaseChecker } from './release-check.js'
import { installAdvisor } from './advisor/index.js'
import { resolveLocale, setLocale, getLocale, translate, MEMORY_DICT, REVIEW_DICT, TODO_DICT, SKILL_DICT, SNAPSHOT_DICT, MISC_DICT } from './i18n.js'
// DSH 0.2.0 settings 服务兼容层（get→describe、事件改名）：详见 settings-compat.js 头注释
import { hasSettingsRead, SETTINGS_CHANGE_EVENTS } from './settings-compat.js'
import { tmpPathFor } from './atomic-write.js'

/** Translate through the MEMORY dictionary in the active locale. */
const mt = (key, params) => translate(MEMORY_DICT, key, params)
/** Translate through the SNAPSHOT dictionary in the active locale. */
const st = (key, params) => translate(SNAPSHOT_DICT, key, params)

// Re-exported for the web API layer (api.js imports them from here).
export { gitBranch, gitBranchList } from './store.js'

export const name = '@escapekarma49/dsh-memory-evolve'
// 注意：这是**包名**（cordis 的插件名，用于日志与去重）；Loader 条目 id 在
// `cordis.patch.yml` 里固定为 `dsh-memory-evolve`，两者不要混用。
// 插件级服务声明：声明过的服务 ctx.xxx 直接可用（cordis 限制：未声明的
// 服务直接读会抛 "cannot get property 'xxx' without inject"）。
// tools/systemPrompt 是历史声明；agents 于 2026-08-09 加入——会话编排
// 模块（de_session）需要它创建/唤醒会话（曾用 ctx.inject(['agents'])
// 动态注入导致工具未注册，改为声明式注入后与 tools 同款可靠）；
// workspaceRegistry 刻意不做插件级硬依赖：headless bundle 不提供该
// web-only 服务，而默认的记忆工具与提示词注入并不需要它。需要工作区的
// 可选能力通过 ctx.get() / 局部 ctx.inject() 读取并明确降级。
// sessionTitle 同日加入——de_session rename 改会话名称（左侧列表标题）。
// sessionPersistence 于 2026-08-11 加入——de_session wake 恢复离线会话时
// 需读该会话 log 里自己最后使用的模型（request/header），否则恢复的
// agent.options 为空、{{model}} 变量无值导致被唤醒会话回合失败。
// settings / llm 于 2026-08-11 加入——模型配置模块（de_models 工具 +
// 「模型设置」Tab）需要读取模型目录（settings.get）与供应商/思考等级
// 元数据（llm.listConfigurableProviders / resolveModelInfo）。
export const inject = ['tools', 'systemPrompt', 'agents', 'sessionTitle', 'sessionPersistence', 'settings', 'llm']

/** Plugin config defaults (conservative: review off, memory on). */
export const DEFAULTS = {
  // storage
  memoryDir: null, // null → <dshHome>/memories
  entryDatePrefix: true,
  // daily / project memory (per-turn proactive writes — never injected, see renderSnapshot)
  perTurnProjectWrites: true, // snapshot hint requires a per-turn project write check
  perTurnDailyWrites: true,   // snapshot hint requires a per-turn daily write check
  perTurnKeyWrites: true,     // snapshot hint: importance-gated project KEY writes (injected)
  // #117：自定义收尾提示文案（空 = 用内置 i18n 文案）。团队可以借此约定
  // key 里只放什么（例如「只装可验证的事实与约定，命令/参数/退出码不复述」）。
  keyDutyText: '',
  // 写入看门狗（2026-08-31 设计；用户拍板 2026-09-04：**默认关闭**）：
  // 长会话指令稀释——固定提示词逐渐失效，模型连续多轮不写 daily/project
  // 且程序侧毫无反馈，遗漏被静默吞掉（根源是模型指令遵循能力，强模型
  // 不需要这个功能，故默认关、用户按需打开）。开启后程序按会话统计
  // "连续完成多少个用户回合未写 daily/project"，缺口达到 writeGuardThreshold
  // 时快照注入置顶提醒（粘性，写入即消）；threshold=2 意为容忍 1 轮遗漏、
  // 第 2 轮起提醒。可在「Memory Evolve 设置 → 配置」打开。
  perTurnWriteGuard: false,  // false（默认）= 不计数、不提醒；true = 启用看门狗
  writeGuardThreshold: 2,    // 连续 N 轮未写入触发提醒（正整数，>=1）
  keyBranchFilter: true,      // static (config.yaml only): inject only KEY entries whose branch scope matches the session's git branch
  // key 轨渐进式披露（2026-08-15）：摘要注入减少 token，按需展开加载全文
  keyProgressiveDisclosure: 'off', // 'auto' | 'off' | 'on' — auto=小数据量全量注入、大数据量摘要注入；off=始终全量（默认）；on=始终摘要
  keyFullInjectThreshold: 3,  // auto 模式：条目数 ≤ 此值 → 全量注入
  keyFullInjectCharLimit: 1500, // auto 模式：总字符数 ≤ 此值 → 全量注入
  // 全局轨（memory/user）渐进式披露（2026-09-27 用户拍板新增）：与
  // keyProgressiveDisclosure 同构——MEMORY.md 是全量注入的最大头，'on' 时改注入
  // '- [日期] [短id] 摘要'（模型用 memory action=expand+id 取全文），'auto' 时
  // 条目数(<=20)与总字符数(<=8000)都不超才全量。默认 'off'＝行为不变。
  memoryProgressiveDisclosure: 'off',
  userProgressiveDisclosure: 'off',
  // 按条目长度折叠（渐进式披露 v2）：摘要模式下正文不超过此值的条目**保持
  // 全文**，更长的才折成「[日期] [短id] 摘要」——同一轨内按条目粒度区分，
  // 短条目不会因为「整轨摘要」丢掉本来就很少的信息。0 = 关闭（默认，
  // 与旧版逐字节一致：摘要模式下所有条目都折成摘要行）。建议值 400（依据
  // agent-out 实测：摘要 ≤120 字 + 正文 >400 折叠，全注入轨省 61%）。
  summaryMinChars: 0,
  // 巡检 A5：单文件条目软上限——超过只提示、绝不自动删（旧条目是用户资产）。
  maxEntriesPerFile: 2000,
  // drift 备份保留份数（0 = 不保留任何 .bak）。默认 5，与旧行为一致；
  // 长期使用的库可以把这里调小省盘，调试期可以调大留现场。
  backupKeep: 5,
  // snapshot injection
  injectMemory: true,
  snapshotOrder: 500,
  // recall layer (2026-12-28): deterministic trigger/link providers over
  // sidecars under <memoryDir>/recall; every direct user turn writes one
  // trace line, and only matched excerpts are appended as a small pre-step
  // user message. Set false to disable retrieval and trace writes.
  recallEnabled: true,
  recallMaxEntries: 5,
  recallExcerptChars: 160,
  recallBudgetChars: 600,
  // #109：会话标题是 DSH 异步提交的（首条用户消息后 1–5ms 才落 session/title），
  // 必然晚于第一个 preStep 的快照组装 → 第 2 个 step 的 memory:snapshot 段多出
  // 一行标题，DSH 按段数组比较（sections 不等就整包重发）再追加一条 6–8KB 的
  // runtime-context。把标题放进要求稳定的快照段是这个缺陷的根因，故默认不再注入
  // 标题（alias 与会话 ID 保留——前者用户手动设置、天然稳定，后者生命周期内不变）。
  // 需要自动会话名的部署可显式打开，并接受每个会话一次的整包注入成本。
  snapshotSessionName: false,
  // 同源校验的白名单：插件所有 HTTP 端点默认只接受本机回环访问
  // （localhost / 127.x / ::1）。确需从局域网、内网穿透或反向代理访问时，
  // 把**外部域名**写进来（不带端口、不写协议），例如 ['dsh.example.com']。
  // 留空 = 只允许本机，这也是一般用户唯一需要的行为。
  trustedHosts: [],
  // 皮肤兼容表面：用户装了「皮肤」（把主题背景改成半透明/透明）时，面板文字
  // 会叠在皮肤插画上而看不清。auto（默认）= 运行期探测主题底色透明度，透明时
  // 给插件面板加内置不透明底，不透明时保持主题原样（普通用户界面零变化）；
  // on = 始终加不透明底；off = 始终跟随主题（皮肤下可能看不清）。
  skinSafeSurfaces: 'auto',
  injectionScan: true,
  // tools / command names
  toolName: 'memory',
  suggestToolName: 'memory_suggest',
  commandName: 'memory_review',
  skillManageToolName: 'skill_manage',
  todoToolName: 'dtodo',
  // 待办能力运行时开关（默认开；关闭时 dtodo 工具、待办 Tab、到期提醒
  // 一并退出，数据与同步轨保留）。向后兼容：旧配置/state 文件缺失该键时
  // 视为启用，保持既有行为。
  todoEnabled: true,
  // skill management
  skillDir: null, // null → ~/.agents/skills (the DSH skill library)
  skillMaxBytes: 65536,
  // background review (in-turn, prompt-driven: the main LLM reviews itself
  // when the turn counter reaches the interval)
  reviewEnabled: false,
  reviewInterval: 5,
  reviewMode: 'suggest', // 'suggest' | 'auto' — suggest = global facts go through memory_suggest (user confirms); auto = direct memory writes
  skillReviewEnabled: false, // off by default: skill creations queue for user confirmation (on = direct, no approval)
  memoryTabEnabled: true, // session memory tab in the web GUI (default ON — the settings-panel entry is gone, the tab is the only surface)
  suggestionsFile: null, // null → <memoryDir>/SUGGESTIONS.jsonl
  stateFile: null, // null → <memoryDir>/plugin-state.json (runtime config overrides)
  // local file search (search_local_files; default OFF — the tool is not
  // registered at all, so the model never sees it)
  searchDocsEnabled: false,
  // 四档模式（2026-08-09 用户拍板）：all=文件名+内容 / filename=仅文件名 /
  // content=仅内容 / off=工具不注册。**null = 未设置**——实际生效值由
  // controller 按「运行时 mode → 配置 mode → 旧布尔开关推断」三级解析
  // （不在此推断，避免推断值压过运行时 Web 面板/slash 命令的切换）。
  searchDocsMode: null,
  searchDocsToolName: 'memory_evolve_search_local_files',
  searchDocsCommandName: 'memory_evolve_search_files',
  searchDocsExts: ['md'],
  searchDocsProviders: 'auto', // 'auto' | ['mdfind','es','rg','walk'] — replaceable implementations
  searchDocsCacheTtlMs: 3600000, // walk 缓存 TTL（1h）
  searchDocsTimeoutMs: 60000, // 每层搜索超时上限
  searchDocsCacheFile: null, // null → <memoryDir>/search-docs-index.json
  // COI 调度（de_coi：统一调度 kimi/codex/grok/hermes 等 CLI 代理）
  coiEnabled: false,          // COI 调度总开关（默认禁用，与本地搜索一致；记忆 Tab 运行时配置可随时切换，工具/命令即时生效，Tab 刷新后出现）
  coiDataDir: null,           // null → <memoryDir>/coi
  coiSummaryEnabled: true,    // 任务完成自动沉淀摘要到 project/daily 记忆
  coiSyncSkills: true,        // 启动时把内置适配器技能（skills/ 目录）同步到技能库（源头在插件）
  // 技能跨设备同步（skills-global 轨）：允许 /memory_sync global skills 执行。
  // 真正的「同步什么」由记忆仓根的 skills-sync.manifest.json 决定——清单空时
  // 整条链路自跳过，所以本开关默认开不等于默认搬运任何东西。
  skillsSyncEnabled: true,
  coiNotifyCommand: null,     // 完成通知命令模板（占位符 {taskId}{coi}{status}{summary}；null=不通知）
  coiRetentionDays: 90,       // 任务留档保留天数（超期自动清理）
  coiTaskTimeoutMs: 43200000, // 任务默认超时（12 小时；AI 代理任务动辄数小时，超时仅作兜底防线）
  coiMaxLogBytes: 2097152,    // 单任务留档上限（2 MiB）
  // 会话广播（de_broadcast）：**独立子模块**（用户拍板 2026-08-08：明显
  // 独立的子模块不挂在别的模块下——曾跟随 coiEnabled 导致开关联动、工具
  // 上下文污染），独立开关与存储目录；开启后注册 de_broadcast 工具 +
  // 快照「会话广播」段 + 会话头部复制会话 ID 按钮；默认关
  broadcastEnabled: false,
  broadcastDataDir: null,     // null → <memoryDir>/broadcast
  // 广播图片附件子开关（P3 2026-08-11，随 260810 快照图片机制）：de_broadcast
  // send 支持图片附件（path/url/base64 三来源，存 <广播目录>/attachments/，
  // 消息 JSON 只存元数据；GUI 收件箱缩略图 + AI read 拿文件路径）。**依赖
  // broadcastEnabled 大开关**（广播关=附件整体不生效）；默认开（发图是聊天
  // 基本能力，随广播启用即可用；关闭时 send 带附件明确报错不静默忽略）。
  broadcastImageEnabled: true,
  // 工作区冲突协调（ws-coord）：**会话广播模块的子功能组**（用户拍板
  // 2026-08-09——语义上属于"通知的一部分"，归入广播，不做独立模块）。
  // 同工作区多会话并行时的资源占用协调：声明锁（de_ws_declare）+
  // 自动登记（fs/observed 写后自动进占用集）+ 写前冲突检测（软模式：
  // 警告不拦截，先信任 AI；enforceWrite 打开升级为硬拦截）+ 冲突定向
  // 通知 + 活动感知（de_ws_status 概览 / 快照【工作区活动】段）。依赖
  // broadcastEnabled 大开关（广播关 = 本功能全部不注册）。默认关。
  wsCoordEnabled: false,
  wsCoordEnforceWrite: false, // 硬拦截模式（true=冲突时 deny 拒绝写入；默认软模式只警告）
  wsCoordSnapshot: true,      // 活动感知快照段【工作区活动】（活跃会话 ≥2 时注入一行，带时间）
  wsCoordAutoRegister: true,  // fs/observed 自动登记（false=只有声明式锁）
  wsCoordNotifyConflict: true,// 冲突时给占用方发定向通知（走广播通道）
  // 会话搜索（de_session_search）：**独立子模块**（与广播同一纪律——不挂
  // 在任何模块下）。独立开关；零常驻状态（无索引/缓存/定时器，每次调用
  // 实时只读扫描）；当前支持 Codex 源（~/.codex/sessions + archived_sessions
  // 的明文 JSONL，rg 预筛后毫秒级），DSH 会话（zstd 拼接帧）暂不实现。
  // 默认关：注册即占模型工具列表，需要时才开。
  sessionSearchEnabled: false,
  sessionSearchRoots: null,   // 每源根目录覆盖（当前仅 codex，如 { codex: '/path' }）；null=各源默认
  // 会话编排（de_session）：**独立子模块**（用户拍板纪律——独立领域
  // 不挂别的模块下）。程序化创建/唤醒 DSH 会话（spawn 新会话派长提示词、
  // wake 唤醒已有会话等价替用户发消息、status/list 查状态）。独立开关
  // 与存储目录；默认关（注册即占模型工具列表）。依赖 DSH agents 服务，
  // 仅同进程会话可唤醒；spawn 加房间经广播模块松耦合桥接。
  sessionEnabled: false,
  sessionDataDir: null,       // null → <memoryDir>/session-orch
  promptsEnabled: false,      // 提示词管理器总开关（默认禁用，与本地搜索/COI 一致；开启后「提示词」Tab、注入轨与 de_prompts 工具生效）
  promptToolName: 'de_prompts', // 提示词库工具名（AI 查询/注入提示词；随 promptsEnabled 开关注册/注销）
  // 模型配置（de_models + 「模型设置」Tab）：**独立子模块**（与其他模块
  // 同款独立开关）。表格展示 DSH 供应商/模型 + 每模型启用/备注/思考等级
  // 配置；de_models 工具给 AI 查询可用模型清单。**默认关闭**（与其他
  // 独立模块一致：注册即占模型工具列表，需要时再开；且本模块的配置
  // 只对插件自身有用——不修改也不影响 DSH 的模型设置，DSH 侧仍以官方
  // 「设置 → 模型」为准）。
  modelsEnabled: false,
  // DSH UI 设置（dsh-ui-settings）：**独立子模块**（与广播/COI 同一纪律——
  // 独立领域不挂别的模块下）。对 DSH web 界面做样式级小功能（第一版：左侧
  // 会话列表「仅显示进行中」筛选，默认只显示进行中的会话、可一键切回全部；
  // 后期扩展：主题更换等）。纯客户端实现（CSS + DOM 增强），宿主端只提供
  // 开关与状态端点；**默认关闭**（与其他独立模块一致，需要时再开）。
  uiSettingsEnabled: false,
  // 会话书签（session bookmarks）：**独立子模块**（与广播/UI 设置同一纪律——
  // 独立领域不挂别的模块下）。每轮星标 + 书签列表 + 跳转定位（第一阶段）；
  // 第二阶段才做「从此处新建官方分支」。纯 UI + 宿主 API（不注册 AI 工具）；
  // 存储独立 sidecar <memoryDir>/session-bookmarks.json；**默认关闭**。
  bookmarkEnabled: false,
  // 渠道通知（de_notify）：**独立子模块**（与广播/COI 同一纪律——独立领域
  // 不挂别的模块下）。AI 完成任务后通过 IM 渠道（一期：飞书）**主动发通知**
  // 给用户。渠道能力来自渠道插件（dsh-feishu 等**公共插件**）在 apply 时
  // 登记的 globalThis 注册表（用户拍板方案 A）——本模块**零依赖**渠道插件
  // （没装/旧版无钩子 → 如实报"渠道不可用"，主插件零影响）。两种触发：
  // ①de_notify 手动工具（随时可发、无频率约束——用户拍板）；
  // ②COI 完成自动通知（COI 运行时配置 coiNotifyChannels，经 sendChannelNotify
  // 回调松耦合桥接，notify 未启用时 COI 侧静默跳过）。**默认关闭**（与其他
  // 独立模块一致：注册即占模型工具列表，需要时再开）。
  notifyEnabled: false,
  // 渠道直发（de_channel_send）：**独立子模块**（2026-08-10 用户拍板——与
  // notify 同一纪律：独立领域独立开关；当天由 de_feishu_send 泛化为四渠道：
  // feishu/qq/weixin/wecom）。AI 主动发送文本/图片/文件到 IM 渠道（DSH→渠道
  // 单向，不带「非对话」通知标注）。渠道能力来自各渠道插件（dsh-feishu /
  // dsh-qqbot / dsh-weixin / dsh-wecombot）的 globalThis 注册表（sendMedia
  // 槽位，插件版本需支持附件）。**默认开启**（用户拍板要的功能，开箱即用；
  // 与 notifyEnabled 互不影响：直发 vs 通知，语义不同、开关粒度独立）。
  channelSendEnabled: true,
  // 附件发送目录白名单（2026-11-26，巡检 B1③）：de_notify / de_channel_send
  // 的 attachments[].path 接受任意本地绝对路径。敏感目录（.ssh/.aws/.env 等）
  // 无论此处怎么配都会被拒绝；这里填的是**额外的收紧**——只允许把指定目录
  // 下的文件发出去（例如只允许发截图和报告）。留空 = 不限制目录（默认）。
  channelSendRoots: [],
  // 本会话图片查询（de_session_images）：**独立子模块**（2026-08-11 P1 任务——
  // 与渠道发送同一家族但语义独立：列出当前会话最近的图片引用，AI 先查再发）。
  // 独立开关 sessionImageQueryEnabled（默认**关**，与其他独立模块一致：注册即
  // 占模型工具列表，需要时再开；且依赖 DSH 260810+ 快照的 attachments 服务，
  // 旧版本查询会如实报错）。开启时注册 de_session_images 工具；关闭时整体卸载。
  sessionImageQueryEnabled: false,
  // 项目记忆跨设备同步（/memory_sync）：**独立子模块**（独立领域独立开关
  // 纪律）。syncEnabled 默认**关**——不开的项目/电脑行为与现状逐字节一致；
  // 开启后：setup 初始化记忆 git 仓库（模式 A 复用主仓库 dsh-shared/memory
  // 分支 / 模式 B 私有仓库）、sync 拉取合并（fetch 锁外/合并锁内/双父提交）、
  // sync --push 显式推送（**push 永远需用户同意**，需求 #12）。一期范围 =
  // 项目轨（KEY + 项目日志 + KEY-archive），全局轨二期。
  syncEnabled: false,
  // Advisor 评审能力（lib/advisor/）：**独立子模块**（与广播/COI 同一纪律
  // ——独立领域不挂别的模块下）。按会话运行的独立评审模型：观察主会话、
  // 以"用户前台可见文本表面"为输入（不含思考/工具调用）、实时评审、
  // steer 投递建议、右侧悬浮面板实时展示输入/输出、用户可发指令、评审
  // 记录 JSONL 持久化（<advisorDataDir>/records.jsonl）。**默认关闭**（与
  // 其他独立模块一致，需要时再开）；provider/model 缺省为空=继承会话
  // 模型（agent.options），只配其中一个=门禁禁用（config-incomplete）。
  advisorEnabled: false,
  advisorDataDir: null,           // null → <memoryDir>/advisor
  advisorProvider: null,          // 评审供应商路由（双空=继承会话模型）
  advisorModel: null,             // 评审模型 id（双空=继承会话模型）
  advisorSystemPrompt: '',        // 覆盖内置评审提示词（≤8KB；空=内置默认）
  advisorPanelEnabled: true,      // 悬浮面板显示开关（与评审运行解耦）
  advisorImmuneTurns: 0,          // 冷却回合数（0=不限制，用户拍板；fence 路径保留）
  advisorSteerSeverities: ['nit', 'concern', 'blocker'], // 全量 steer（用户拍板），保留可收紧
  // Q1（2026-08-12 用户拍板）：info 级建议默认仅记录不注入（面板可见、
  // 会话流不受打扰）；开启后 info 走 inject（永不 steer）
  advisorInfoInject: false,
  advisorMaxMessages: 60,         // 评审输入有界窗口（0=无上限）
  advisorMaxQueued: 32,           // 评审队列上限（满=drop-newest）
  advisorCallTimeoutMs: 60000,    // 单次评审调用超时（正整数）
  // 无限画板（de_canvas + 画板 Tab）：**独立子模块**（用户拍板纪律——
  // 独立领域不挂别的模块下）。本地路径引用 + 单板+视角筛选 + AI 双向
  // 拉取式（不注入快照）+ AI 只加/查/改不碰摆放 + AI 产物默认便签写
  // 会话板中央区 + 写入免确认（仅加会话便签）+ 安全从简（AI 只读已上板
  // 节点）。存储 <memoryDir>/canvas/boards.json（整板原子写 + rev 乐观锁
  // 防多会话并发覆盖）。默认关（与其他独立模块一致）。
  canvasEnabled: false,
  // #103 轨道级注入：project / daily 日志默认不进快照——它们每次写入都会变，
  // 一变就追加一条 runtime-context 尾消息，彻底废掉 LLM prefix cache（见
  // renderSnapshot 里的说明）。但有些场景确实值得付这份缓存代价：比如长任务
  // 中断重启后想接着干、或子代理需要父项目上下文。为此给两条轨道各加一个
  // 注入开关，取值 off（默认，渲染结果与旧版逐字节一致）| tail:N（只注入最近
  // N 条）| always（全量）。
  projectInjectMode: 'off',
  dailyInjectMode: 'off',
  // #5 快照合并窗口（consolidationGuard）：会话内批量整理记忆时，memory /
  // user / key 在窗口内被写 ≥ threshold 次后进入「正在整理」态——快照只注入
  // 一段静态短提示、不再携带正文，避免每次写都触发一次大段快照追加（缓存
  // 破坏 + 上下文膨胀）。activeMs 内无新写入则退出（一次全量收尾）；
  // maxHoldMs 内长时间没进过全量则放行一次（安全阀）。daily / project 不计。
  consolidationGuard: true,
  consolidationWindowMs: 600000,
  consolidationActiveMs: 300000,
  consolidationWriteThreshold: 2,
  consolidationMaxHoldMs: 1200000,
}

/** Keys the Web UI may change at runtime (persisted to stateFile). */
export const RUNTIME_KEYS = [
  'reviewEnabled', 'reviewInterval', 'reviewMode', 'skillReviewEnabled',
  'perTurnProjectWrites', 'perTurnDailyWrites', 'perTurnKeyWrites', 'keyDutyText',
  'perTurnWriteGuard', 'writeGuardThreshold',
  'keyProgressiveDisclosure', 'keyFullInjectThreshold', 'keyFullInjectCharLimit',
  'memoryProgressiveDisclosure', 'userProgressiveDisclosure', 'summaryMinChars', 'maxEntriesPerFile', 'backupKeep',
  'searchDocsEnabled', 'coiEnabled', 'coiSyncSkills', 'skillsSyncEnabled', 'broadcastEnabled', 'promptsEnabled',
  'sessionSearchEnabled', 'sessionEnabled', 'modelsEnabled', 'uiSettingsEnabled',
  'bookmarkEnabled', 'searchDocsMode', 'todoEnabled',
  'wsCoordEnabled', 'wsCoordEnforceWrite', 'wsCoordSnapshot',
  'notifyEnabled', 'channelSendEnabled', 'broadcastImageEnabled',
  'channelSendRoots', 'sessionImageQueryEnabled', 'syncEnabled',
  'advisorEnabled', 'advisorProvider', 'advisorModel', 'advisorSystemPrompt',
  'advisorPanelEnabled', 'advisorImmuneTurns', 'advisorSteerSeverities',
  'advisorInfoInject',
  'advisorMaxMessages', 'advisorMaxQueued', 'advisorCallTimeoutMs',
  'canvasEnabled',
  'projectInjectMode', 'dailyInjectMode', 'skinSafeSurfaces',
  'consolidationGuard', 'consolidationWindowMs', 'consolidationActiveMs',
  'consolidationWriteThreshold', 'consolidationMaxHoldMs',
]

/** Validate one runtime-config patch value against its key. */
export function validateRuntimePatch(key, value) {
  switch (key) {
    case 'reviewEnabled':
    case 'consolidationGuard':
    case 'skillReviewEnabled':
    case 'perTurnProjectWrites':
    case 'perTurnDailyWrites':
    case 'perTurnKeyWrites':
    case 'perTurnWriteGuard':
    case 'searchDocsEnabled':
    case 'searchDocsMode':
      if (key === 'searchDocsMode') {
        // null = 未设置（controller 按 searchDocsEnabled 推断生效档）。
        // ⚠️ GET /api/config 回显的就是 null（runtime={...config} 的
        // DEFAULTS 占位），保存必须允许它，否则设置面板一保存就报错。
        if (value !== null && !['all', 'filename', 'content', 'off'].includes(value)) {
          throw new Error('dsh-memory-evolve: searchDocsMode 必须是 all / filename / content / off 之一（或 null 恢复默认推断）')
        }
        return
      }
      if (typeof value !== 'boolean') throw new Error(`dsh-memory-evolve: ${key} 必须是布尔值`)
      return
    case 'coiEnabled':
    case 'coiSyncSkills':
    case 'skillsSyncEnabled':
    case 'broadcastEnabled':
    case 'promptsEnabled':
    case 'sessionSearchEnabled':
    case 'sessionEnabled':
    case 'modelsEnabled':
    case 'uiSettingsEnabled':
    case 'bookmarkEnabled':
    case 'todoEnabled':
    case 'wsCoordEnabled':
    case 'wsCoordEnforceWrite':
    case 'wsCoordSnapshot':
    case 'notifyEnabled':
    case 'channelSendEnabled':
    case 'broadcastImageEnabled':
    case 'sessionImageQueryEnabled':
    case 'syncEnabled':
    case 'canvasEnabled':
      if (typeof value !== 'boolean') throw new Error(`dsh-memory-evolve: ${key} 必须是布尔值`)
      return
    case 'reviewInterval':
      if (typeof value !== 'number' || !Number.isFinite(value) || value < 1) {
        throw new Error('dsh-memory-evolve: reviewInterval 必须 >= 1')
      }
      return
    case 'writeGuardThreshold':
      if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
        throw new Error('dsh-memory-evolve: writeGuardThreshold 必须是 >= 1 的整数')
      }
      return
    case 'reviewMode':
      if (value !== 'suggest' && value !== 'auto') throw new Error('dsh-memory-evolve: reviewMode 必须是 "suggest" 或 "auto"')
      return
    case 'advisorEnabled':
    case 'advisorPanelEnabled':
    case 'advisorInfoInject':
      if (typeof value !== 'boolean') throw new Error(`dsh-memory-evolve: ${key} 必须是布尔值`)
      return
    case 'advisorProvider':
    case 'advisorModel':
      if (value !== null && (typeof value !== 'string' || value.trim() === '')) {
        throw new Error(`dsh-memory-evolve: ${key} 必须是 null（继承会话模型）或非空字符串`)
      }
      return
    case 'advisorSystemPrompt':
      if (typeof value !== 'string') throw new Error('dsh-memory-evolve: advisorSystemPrompt 必须是字符串')
      if (value.length > 8192) throw new Error('dsh-memory-evolve: advisorSystemPrompt 超长（上限 8192 字符）')
      return
    case 'advisorImmuneTurns':
    case 'advisorMaxMessages':
    case 'advisorMaxQueued':
      if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
        throw new Error(`dsh-memory-evolve: ${key} 必须是非负整数`)
      }
      return
    case 'advisorCallTimeoutMs':
      if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
        throw new Error('dsh-memory-evolve: advisorCallTimeoutMs 必须是正整数')
      }
      return
    case 'advisorSteerSeverities':
      if (!Array.isArray(value) || value.length === 0 || !value.every((s) => s === 'nit' || s === 'concern' || s === 'blocker')) {
        throw new Error('dsh-memory-evolve: advisorSteerSeverities 必须是非空数组且元素为 nit/concern/blocker')
      }
      return
    case 'projectInjectMode':
    case 'dailyInjectMode':
      // #103：off（默认）| tail:N（1–9999）| always
      if (typeof value !== 'string' || parseInjectMode(value).kind === 'off') {
        if (typeof value !== 'string' || value.trim().toLowerCase() !== 'off') {
          throw new Error(`dsh-memory-evolve: ${key} 必须是 "off"、"tail:N"（N ≥ 1）或 "always"`)
        }
      }
      return
    case 'keyProgressiveDisclosure':
    case 'memoryProgressiveDisclosure':
    case 'userProgressiveDisclosure':
      if (value !== 'auto' && value !== 'off' && value !== 'on') {
        throw new Error('dsh-memory-evolve: ' + key + ' 必须是 "auto" / "off" / "on"')
      }
      return
    case 'keyFullInjectThreshold':
    case 'keyFullInjectCharLimit':
      if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
        throw new Error(`dsh-memory-evolve: ${key} 必须是正整数`)
      }
      return
    case 'maxEntriesPerFile':
      if (typeof value !== 'number' || !Number.isInteger(value) || value < 10 || value > 200000) {
        throw new Error('dsh-memory-evolve: maxEntriesPerFile 必须是 10–200000 的整数')
      }
      return
    case 'backupKeep':
      // 0 = 关闭备份；上限 100 防误填把整盘塞满
      if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > 100) {
        throw new Error('dsh-memory-evolve: backupKeep 必须是 0–100 的整数（0 = 不保留备份）')
      }
      return
    case 'keyDutyText':
      if (typeof value !== 'string' || value.length > 500) {
        throw new Error('dsh-memory-evolve: keyDutyText 必须是 ≤500 字符的字符串（空串 = 用内置文案）')
      }
      // 收尾提示会被拼进快照：分节号是记忆条目的分隔符，混进来会让模型
      // 误以为可以写；控制字符则可能破坏快照的换行结构。两者都拒。
      if (value.includes('§') || /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(value)) {
        throw new Error('dsh-memory-evolve: keyDutyText 不能包含分节号 § 或控制字符')
      }
      return
    case 'summaryMinChars':
      // 0 = 关闭折叠；上限 10000 防止误填把整轨当「短条目」全量注入
      if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > 10000) {
        throw new Error('dsh-memory-evolve: summaryMinChars 必须是 0–10000 的整数（0 表示关闭按长度折叠）')
      }
      return
    case 'skinSafeSurfaces':
      // 皮肤兼容表面：auto（探测）/ on（强制不透明底）/ off（始终跟随主题）
      if (value !== 'auto' && value !== 'on' && value !== 'off') {
        throw new Error('dsh-memory-evolve: skinSafeSurfaces 必须是 "auto"、"on" 或 "off"')
      }
      return
    case 'consolidationWindowMs':
    case 'consolidationActiveMs':
    case 'consolidationWriteThreshold':
    case 'consolidationMaxHoldMs':
      if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
        throw new Error(`dsh-memory-evolve: ${key} 必须是正整数`)
      }
      return
    case 'channelSendRoots':
      // 附件发送目录白名单（B1③）：空数组=不限制目录；每项必须是绝对路径。
      if (!Array.isArray(value)) {
        throw new Error('dsh-memory-evolve: channelSendRoots 必须是字符串数组（绝对路径）')
      }
      for (const entry of value) {
        if (typeof entry !== 'string' || entry.trim() === '') {
          throw new Error('dsh-memory-evolve: channelSendRoots 的每一项都必须是非空字符串')
        }
        if (!isAbsolute(entry)) {
          throw new Error('dsh-memory-evolve: channelSendRoots 只接受绝对路径，例如 "/home/me/reports"')
        }
      }
      return
    default:
      throw new Error(`dsh-memory-evolve: 不可运行的配置项 "${key}"`)
  }
}

/** Load persisted runtime overrides (stateFile); a missing file is empty. */
function loadState(stateFile) {
  try {
    const text = readFileSync(stateFile, 'utf8')
    const parsed = JSON.parse(text)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
  } catch (error) {
    if (error.code === 'ENOENT') return {}
    throw error
  }
}

/** Atomically persist runtime overrides. */
function saveState(stateFile, state) {
  // 巡检 B5：tmp 名带随机后缀，且用同一个临时路径 rename（原来调了两次
  // tmpPathFor，会生成两个不同的名字 → rename 失败）。
  const tmp = tmpPathFor(stateFile)
  writeFileSync(tmp, JSON.stringify(state, null, 2) + '\n')
  renameSync(tmp, stateFile)
}

const POSITIVE_NUMBER_KEYS = [
  'snapshotOrder', 'reviewInterval', 'writeGuardThreshold', 'skillMaxBytes',
  'recallMaxEntries', 'recallExcerptChars', 'recallBudgetChars',
  'searchDocsCacheTtlMs', 'searchDocsTimeoutMs',
  'coiRetentionDays', 'coiTaskTimeoutMs', 'coiMaxLogBytes',
  'advisorCallTimeoutMs',
  'consolidationWindowMs', 'consolidationActiveMs',
  'consolidationWriteThreshold', 'consolidationMaxHoldMs',
]
const BOOLEAN_KEYS = [
  'injectMemory', 'injectionScan', 'snapshotSessionName', 'recallEnabled', 'reviewEnabled', 'skillReviewEnabled',
  'entryDatePrefix', 'memoryTabEnabled', 'keyBranchFilter',
  'perTurnProjectWrites', 'perTurnDailyWrites', 'perTurnKeyWrites',
  'perTurnWriteGuard',
  'searchDocsEnabled', 'coiEnabled', 'coiSummaryEnabled', 'coiSyncSkills', 'skillsSyncEnabled',
  'promptsEnabled', 'sessionSearchEnabled', 'sessionEnabled', 'todoEnabled',
  'notifyEnabled', 'channelSendEnabled', 'broadcastImageEnabled',
  'sessionImageQueryEnabled', 'syncEnabled',
  'advisorEnabled', 'advisorPanelEnabled',
  'canvasEnabled',
  'consolidationGuard',
]
const STRING_KEYS = [
  'toolName', 'suggestToolName', 'commandName', 'reviewMode',
  'skillManageToolName', 'searchDocsToolName', 'searchDocsCommandName',
  'promptToolName',
]

/**
 * Validate raw config and fill defaults. Throws loud on invalid values so
 * misconfiguration fails at load.
 * @param {object} [raw] - the raw cordis config.
 * @returns {object} the resolved config.
 */
export function resolveConfig(raw) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('dsh-memory-evolve: 配置必须是对象')
  }
  const config = { ...DEFAULTS }
  for (const [key, value] of Object.entries(raw)) {
    if (value === undefined) continue
    if (!(key in DEFAULTS)) throw new Error(`dsh-memory-evolve: 未知配置项 "${key}"`)
    config[key] = value
  }
  const home = process.env.DSH_HOME || join(homedir(), '.dsh')
  config.memoryDir = resolve(config.memoryDir ?? join(home, 'memories'))
  config.suggestionsFile = resolve(config.suggestionsFile ?? join(config.memoryDir, 'SUGGESTIONS.jsonl'))
  config.skillDir = resolve(config.skillDir ?? join(homedir(), '.agents', 'skills'))
  for (const key of POSITIVE_NUMBER_KEYS) {
    const value = config[key]
    if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
      throw new Error(`dsh-memory-evolve: ${key} 必须是正数`)
    }
  }
  // writeGuardThreshold 额外要求整数（与运行时 validateRuntimePatch 口径
  // 一致，评审 P2-1：静态配置 1.5 之类的小数必须拒绝——轮次计数不存在小数）。
  if (!Number.isInteger(config.writeGuardThreshold)) {
    throw new Error('dsh-memory-evolve: writeGuardThreshold 必须是 >= 1 的整数')
  }
  // #5 合并窗口的四个数值口径统一：都必须是正整数（与 validateRuntimePatch 一致）。
  for (const key of ['consolidationWindowMs', 'consolidationActiveMs', 'consolidationWriteThreshold', 'consolidationMaxHoldMs']) {
    if (!Number.isInteger(config[key]) || config[key] < 1) {
      throw new Error(`dsh-memory-evolve: ${key} 必须是正整数`)
    }
  }
  for (const key of ['recallMaxEntries', 'recallExcerptChars', 'recallBudgetChars']) {
    if (!Number.isInteger(config[key]) || config[key] < 1) {
      throw new Error(`dsh-memory-evolve: ${key} 必须是正整数`)
    }
  }
  for (const key of BOOLEAN_KEYS) {
    if (typeof config[key] !== 'boolean') {
      throw new Error(`dsh-memory-evolve: ${key} 必须是布尔值`)
    }
  }
  for (const key of STRING_KEYS) {
    if (typeof config[key] !== 'string' || config[key].length === 0) {
      throw new Error(`dsh-memory-evolve: ${key} 必须是非空字符串`)
    }
  }
  if (config.reviewMode !== 'suggest' && config.reviewMode !== 'auto') {
    throw new Error('dsh-memory-evolve: reviewMode 必须是 "suggest" 或 "auto"')
  }
  // trustedHosts：字符串数组（同源校验白名单）。逐项校验，避免把对象/数字
  // 写进 Host 比较后静默失配（失配方向是"更严格"，但仍应当场报错）。
  if (!Array.isArray(config.trustedHosts)) {
    throw new Error('dsh-memory-evolve: trustedHosts 必须是字符串数组')
  }
  for (const entry of config.trustedHosts) {
    if (typeof entry !== 'string' || entry.trim() === '') {
      throw new Error('dsh-memory-evolve: trustedHosts 的每一项都必须是非空字符串')
    }
    if (entry.includes('/') || entry.includes('://')) {
      throw new Error('dsh-memory-evolve: trustedHosts 只写域名（不带协议与路径），例如 "dsh.example.com"')
    }
  }
  // channelSendRoots：附件发送目录白名单（B1③）。必须是绝对路径数组；
  // 空数组=不限制目录（只挡敏感路径）。相对路径会导致"到底相对谁"的歧义，
  // 当场报错比静默按进程 cwd 解析更安全。
  if (!Array.isArray(config.channelSendRoots)) {
    throw new Error('dsh-memory-evolve: channelSendRoots 必须是字符串数组（绝对路径）')
  }
  for (const entry of config.channelSendRoots) {
    if (typeof entry !== 'string' || entry.trim() === '') {
      throw new Error('dsh-memory-evolve: channelSendRoots 的每一项都必须是非空字符串')
    }
    if (!isAbsolute(entry)) {
      throw new Error('dsh-memory-evolve: channelSendRoots 只接受绝对路径，例如 "/home/me/reports"')
    }
  }
  // MAJOR-4（复审）：Advisor 静态配置校验（与 validateRuntimePatch 同规则，
  // 防非法静态值/损坏 state 绕过运行时校验）
  if (!Number.isInteger(config.advisorMaxMessages) || config.advisorMaxMessages < 0) {
    throw new Error('dsh-memory-evolve: advisorMaxMessages 必须是非负整数（0=无上限）')
  }
  if (!Number.isInteger(config.advisorMaxQueued) || config.advisorMaxQueued < 1) {
    throw new Error('dsh-memory-evolve: advisorMaxQueued 必须是正整数')
  }
  if (!Number.isInteger(config.advisorImmuneTurns) || config.advisorImmuneTurns < 0) {
    throw new Error('dsh-memory-evolve: advisorImmuneTurns 必须是非负整数')
  }
  if (typeof config.advisorSystemPrompt !== 'string' || config.advisorSystemPrompt.length > 8192) {
    throw new Error('dsh-memory-evolve: advisorSystemPrompt 必须是字符串（≤8192 字符）')
  }
  // Q1（第一轮优化）：info 注入布尔
  if (typeof config.advisorInfoInject !== 'boolean') {
    throw new Error('dsh-memory-evolve: advisorInfoInject 必须是布尔值')
  }
  if (!Array.isArray(config.advisorSteerSeverities) || config.advisorSteerSeverities.length === 0
    || !config.advisorSteerSeverities.every((s) => s === 'nit' || s === 'concern' || s === 'blocker')) {
    throw new Error('dsh-memory-evolve: advisorSteerSeverities 必须是非空数组且元素为 nit/concern/blocker')
  }
  for (const key of ['advisorProvider', 'advisorModel']) {
    if (config[key] !== null && (typeof config[key] !== 'string' || config[key].trim() === '')) {
      throw new Error(`dsh-memory-evolve: ${key} 必须是 null 或非空字符串`)
    }
  }
  if (config.reviewInterval < 1) {
    throw new Error('dsh-memory-evolve: reviewInterval 必须 >= 1')
  }
  if (!Array.isArray(config.searchDocsExts) || config.searchDocsExts.length === 0
    || config.searchDocsExts.some((ext) => typeof ext !== 'string' || !/^[a-z0-9]{1,10}$/.test(ext.toLowerCase().replace(/^\./, '')))) {
    throw new Error('dsh-memory-evolve: searchDocsExts 必须是非空扩展名数组（如 ["md","docx"]）')
  }
  config.searchDocsExts = config.searchDocsExts.map((ext) => ext.toLowerCase().replace(/^\./, ''))
  config.coiDataDir = resolve(config.coiDataDir ?? join(config.memoryDir, 'coi'))
  config.advisorDataDir = resolve(config.advisorDataDir ?? join(config.memoryDir, 'advisor'))
  config.sessionDataDir = resolve(config.sessionDataDir ?? join(config.memoryDir, 'session-orch'))
  if (config.coiNotifyCommand !== null && (typeof config.coiNotifyCommand !== 'string' || config.coiNotifyCommand.trim() === '')) {
    throw new Error('dsh-memory-evolve: coiNotifyCommand 必须是字符串或 null')
  }
  if (config.searchDocsProviders !== 'auto'
    && (!Array.isArray(config.searchDocsProviders) || config.searchDocsProviders.length === 0
      || config.searchDocsProviders.some((name) => typeof name !== 'string' || name.length === 0))) {
    throw new Error('dsh-memory-evolve: searchDocsProviders 必须是 "auto" 或非空 provider 名数组')
  }
  return config
}

/**
 * Render the memory snapshot injected into the model context. Live reads are
 * intentional: DSH's runtime-context materialization only appends when the
 * rendered text changes, so mid-session memory writes surface at the next
 * step as a tail message while the stable prefix stays cached. The slow-
 * moving tracks are rendered here — global memory/user AND the per-project
 * KEY track (projects/<hash>/KEY.md, scoped to this agent's cwd): KEY facts
 * change rarely (only when something important happens, never per-turn), so
 * injecting them with live reads gives real-time change monitoring at a
 * cache-friendly cost, exactly like the global tracks. The project log and
 * the daily log change on every write, and injecting them would append a
 * new tail snapshot per turn and defeat prefix caching — they stay on-demand
 * via the memory tool, with a fixed per-turn write duty in the hint below.
 * @param {object} config - resolved config.
 * @param {MemoryStore} store - the memory store.
 * @param {object|null} [sessionTitleService] - DSH sessionTitle 服务（可选，
 *   会话名称显示用；不可用/未传时名称不显示——兼容降级）。
 * @returns {string} the snapshot text (empty when nothing is stored).
 *//** 全局轨（memory/user）渐进式披露的 auto 阈值：条目数与总字符数都不超才全量。 */
const GLOBAL_TRACK_FULL_THRESHOLD = 20
const GLOBAL_TRACK_FULL_CHAR_LIMIT = 8000

/**
 * 把一条轨道的条目渲染成注入用的列表（#103）：`tail:N` 只取最后 N 条，
 * `always` 取全部；每行剥掉身份证与摘要标记（它们是程序元数据，正文里
 * 已完整，展示出来只会浪费上下文）。
 * @param {string[]} entries - 条目原文，按文件顺序（旧 → 新）。
 * @param {{kind: 'off' | 'tail' | 'always', limit: number}} mode - parseInjectMode 的结果。
 * @returns {string} 渲染后的列表正文（不含头部）。
 */
function renderInjectBody(entries, mode) {
  const picked = mode.kind === 'always' ? entries : entries.slice(-mode.limit)
  return picked.map((entry) => `- ${sanitizeInjected(stripEntrySummary(stripEntryId(entry)))}`).join('\n')
}

/**
 * 解析轨道级注入开关（issue #103）：`off`（默认）| `tail:N` | `always`。
 * 非法值一律按 off 处理——开关写错时宁可不注入，也不能让快照渲染崩掉。
 * @param {unknown} value - 配置里的原始值。
 * @returns {{kind: 'off' | 'tail' | 'always', limit: number}}
 */
export function parseInjectMode(value) {
  const text = typeof value === 'string' ? value.trim().toLowerCase() : ''
  if (text === 'always') return { kind: 'always', limit: Number.POSITIVE_INFINITY }
  const tail = /^tail:(\d{1,4})$/.exec(text)
  if (tail !== null) {
    const n = Number.parseInt(tail[1], 10)
    if (Number.isInteger(n) && n >= 1) return { kind: 'tail', limit: n }
  }
  return { kind: 'off', limit: 0 }
}

/**
 * 渲染全局轨（memory / user）的条目列表：
 *   off（默认）或 auto 命中阈值 → 全量注入（剥身份证/摘要标记，保持历史行为不变）；
 *   on / auto 未命中 → 摘要注入 - [日期] [短id] 摘要，模型用 memory action=expand id=短id
 *   取全文。短 id 取条目身份证，缺身份证时用 legacyIdFor() 派生（确定性，不依赖 syncEnabled）。
 * @param {string[]} entries - 条目原文（含头部标记）。
 * @param {string} mode - off | auto | on。
 * @returns {{body: string, summarized: boolean}}
 */
function renderGlobalTrackBody(entries, mode, summaryMinChars = 0) {
  const totalChars = entries.reduce((sum, entry) => sum + entry.length, 0)
  const useFull = mode === 'off'
    || (mode === 'auto' && entries.length <= GLOBAL_TRACK_FULL_THRESHOLD && totalChars <= GLOBAL_TRACK_FULL_CHAR_LIMIT)
  if (useFull) {
    return { body: entries.map((entry) => '- ' + sanitizeInjected(stripEntrySummary(stripEntryId(entry)))).join('\n'), summarized: false }
  }
  const foldAt = Number.isFinite(summaryMinChars) ? summaryMinChars : 0
  const body = entries.map((entry) => {
    // 按条目长度折叠（v2，默认关闭）：短条目折成一行反而丢信息，正文不超过
    // 阈值的条目保持全文；长条目才折成「[日期] [短id] 摘要」。
    const fullText = sanitizeInjected(stripEntrySummary(stripEntryId(entry)))
    if (foldAt > 0 && fullText.length <= foldAt) return '- ' + fullText
    const shortId = extractEntryId(entry) ?? legacyIdFor(entry)
    const summary = parseEntrySummary(entry) || autoSummary(entry)
    const date = extractEntryDate(stripEntryId(entry))
    return '- ' + (date ? '[' + date + '] ' : '') + '[' + shortId + '] ' + sanitizeInjected(summary)
  }).join('\n')
  return { body, summarized: true }
}


/**
 * 取该 agent 的有效工作目录（issue #106）。
 *
 * 正常装配下 store 自带 `cwdOf()`（lib/store.js，内部接宿主 workingDirectory
 * 服务）；测试 / 独立渲染传入的假 store 没有这个方法，此时回退到 header.cwd
 * ——与改动前完全一致，保证旧调用方与既有用例零变化。
 *
 * @param {object} store - MemoryStore 或兼容的假 store。
 * @param {object | undefined} agent - 调用方 agent。
 * @returns {string | undefined} 目录。
 */
/**
 * 注入清洗（巡检 P1-1）：记忆条目是**外部可控文本**（跨站写、社区 PR、
 * 别的会话写入），拼进系统提示前必须拿掉能伪造结构的东西——换行、行首
 * 标题符、`System:` 之类的角色前缀、伪 XML 标签。清洗只影响注入形态，
 * 磁盘内容与工具返回值保持原文。
 * @param {string} text - 条目正文（可能多行）。
 * @returns {string} 单行、去结构化的文本。
 */
export function sanitizeInjected(text) {
  return String(text ?? '')
    .split(/\r?\n/)
    .map((line) => line
      // 行首标题符 → 全角（" / " 拼成一行后它只能算普通字符）
      .replace(/^\s*(#{1,6})\s*/, '＃ ')
      // 行首角色前缀 → 全角冒号（"System: …" 不再像角色指令）
      .replace(/^\s*(system|assistant|developer|user)\s*:/i, (_all, role) => `${role}：`)
      // 伪 XML 标签直接删掉
      .replace(/<\/?(system|instructions?|prompt)[^>]*>/gi, ''))
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .join(' / ')
}

/**
 * 读一条轨道的条目，失败时降级为空数组（巡检 P2）：记忆目录权限变化、
 * 文件被独占打开时，renderSnapshot 每步都抛会让整个会话卡死；这里退化为
 * "本轮不注入该轨"，并让调用方标记降级提示。
 * @param {object} store - MemoryStore。
 * @param {string} target - 轨道名。
 * @param {object} [agent] - 调用方 agent。
 * @param {{degraded?: boolean}} state - 降级标记累加器。
 * @returns {string[]} 条目；失败返回空数组。
 */
function safeEntries(store, target, agent, state) {
  try {
    const entries = store.entriesOf(target, agent)
    return Array.isArray(entries) ? entries : []
  } catch {
    state.degraded = true
    return []
  }
}

function effectiveCwdOf(store, agent) {
  if (store !== null && typeof store === 'object' && typeof store.cwdOf === 'function') {
    return store.cwdOf(agent)
  }
  return agent?.session?.header?.cwd
}

/** Path of the per-session cwd skip list: <dshHome>/memory-inject-skip.json. */
export function memoryInjectSkipFile() {
  const home = process.env.DSH_HOME || join(homedir(), '.dsh')
  return join(home, 'memory-inject-skip.json')
}

/**
 * #6: whether memory snapshot injection should be skipped for this cwd.
 * Reads the skip file on every call (hot reload). A missing file, malformed
 * JSON, relative / nonexistent directory entries and an empty cwd all fall
 * back to "do not skip" (keep the historical behaviour).
 * @param {string | undefined} cwd - effective session working directory.
 * @param {string} [skipFile] - override for tests.
 * @returns {boolean}
 */
export function shouldSkipMemorySnapshot(cwd, skipFile = memoryInjectSkipFile()) {
  if (typeof cwd !== 'string' || cwd === '') return false
  let parsed
  try {
    parsed = JSON.parse(readFileSync(skipFile, 'utf8'))
  } catch {
    return false
  }
  const dirs = Array.isArray(parsed?.dirs) ? parsed.dirs : []
  if (dirs.length === 0) return false
  const fold = (p) => {
    const abs = resolve(p)
    return process.platform === 'win32' ? abs.toLowerCase() : abs
  }
  let cwdNorm
  try {
    cwdNorm = fold(cwd)
  } catch {
    return false
  }
  for (const dir of dirs) {
    if (typeof dir !== 'string' || dir.trim() === '' || !isAbsolute(dir)) continue
    let abs
    try {
      abs = resolve(dir)
      if (!statSync(abs).isDirectory()) continue
    } catch {
      continue
    }
    const dirNorm = fold(abs)
    if (cwdNorm === dirNorm) return true
    const prefix = dirNorm.endsWith(sep) ? dirNorm : dirNorm + sep
    if (cwdNorm.startsWith(prefix)) return true
  }
  return false
}

/**
 * Deliver the "memory review is due" reminder as a small plugin message on
 * the pre-step path instead of embedding it in memory:snapshot. The snapshot
 * is one section of the runtime-context snapshot: changing its text
 * re-materializes that entire snapshot (tens of thousands of tokens), so the
 * sticky due reminder must travel outside it. Announces at most once per
 * user turn while the counter is due; the counter reset stops the reminders.
 * @param {object} ctx - plugin context.
 * @param {object} options
 * @param {() => object} options.getConfig - active runtime config getter.
 * @param {{turnsOf: (agent?: object) => number}} options.counter - review counter.
 * @param {Console} [options.log] - warning sink.
 * @returns {() => void} effect disposer.
 */
export function installReviewDueReminder(ctx, { getConfig, counter, log = console }) {
  const announcedTurn = new WeakMap()
  return ctx.effect(() => ctx.on('agent/pre-step', async (payload, next) => {
    const decision = await next()
    if (decision?.kind !== 'enter') return decision
    try {
      const config = getConfig()
      if (config.reviewEnabled !== true || counter === undefined) return decision
      const agent = payload?.agent
      if (!agent?.session || agent.session.header?.origin === 'subagent') return decision
      if (!decision.messages?.some((message) => message?.source?.kind === 'user')) return decision
      const turns = counter.turnsOf(agent)
      if (turns < config.reviewInterval) return decision
      const turnKey = payload.turn ?? payload.step ?? 'turn'
      if (announcedTurn.get(agent) === turnKey) return decision
      announcedTurn.set(agent, turnKey)
      const text = st('snap.dueWarning', {
        interval: config.reviewInterval,
        mode: config.reviewMode,
      }).trim()
      return {
        ...decision,
        messages: [
          ...decision.messages,
          {
            role: 'user',
            id: randomUUID(),
            content: [{ type: 'text', text }],
            source: { kind: PLUGIN_SOURCE_KIND },
          },
        ],
      }
    } catch (error) {
      log.warn?.(`[memory-evolve] review due reminder 失败（已跳过）：${error?.message ?? String(error)}`)
      return decision
    }
  }), 'dsh-memory-evolve: review due reminder')
}

export function renderSnapshot(config, store, agent, counter, sessionTitleService = null, writeGap = null, consolidation = null) {
  // #6：按工作目录跳过整个快照（session cwd 命中 skip 文件里的任一目录或子目录）。
  if (shouldSkipMemorySnapshot(effectiveCwdOf(store, agent))) return ''
  const parts = []
  const state = { degraded: false }
  // 会话 ID 段（快照最前面的独立输出端，常驻注入，不随任何模块开关）：
  // AI 始终知道"我是谁"——广播消息判断 sender/recipients 谁是谁、回复时
  // 把此 ID 告知对方，以及未来其他模块的消费者都要用它。固定文本（会话
  // 生命周期内不变，缓存友好）；无会话视角（subagent 等）不注入。
  // 会话名称/别名（2026-08-12 用户要求）：同款"有就显示、没有就不显示"
  // 的兼容逻辑——名称来自 DSH sessionTitle 服务（自动生成/用户 rename，
  // 更新粒度为"用户消息后"，不是每步渲染——符合快照段状态驱动稳定铁律；
  // live 会话可读，服务不可用/无标题时置 null 不显示）；别名来自本插件
  // aliases.json（用户手动设置，≤10 字）。两者都无时输出与旧版完全一致
  // （只有 ID），零变化兼容。
  if (agent?.session?.id) {
    const aliases = readAliases(config.memoryDir ?? '')
    const alias = aliases[agent.session.id]
    // #109：会话标题默认不进快照（见 DEFAULTS 里 snapshotSessionName 的说明）。
    // 只有显式打开时才读 sessionTitle 服务，避免把一个必然变化的异步值放进
    // 要求稳定的段里（那会让每个会话固定多一次整包 runtime-context 注入）。
    let title = null
    if (config.snapshotSessionName === true) {
      try {
        title = sessionTitleService?.get?.(agent.session)?.title ?? null
      } catch { /* 标题读取失败置 null（兼容降级） */ }
    }
    if (alias || title) {
      const bits = []
      if (title) bits.push(st('snap.yourName', { title }))
      if (alias) bits.push(st('snap.yourAlias', { alias }))
      bits.push(st('snap.yourId', { id: agent.session.id }))
      parts.push(`${st('snap.sessionNamed')}\n${bits.join('\n')}`)
    } else {
      parts.push(`${st('snap.sessionPlain')}\n${st('snap.yourId', { id: agent.session.id })}`)
    }
  }
  // #5 快照合并窗口：整理期间（hold）只注入静态短提示，不渲染记忆正文；
  // 若超过 maxHoldMs 未进全量，modeOf 会给出 pass 放行一次完整快照。
  const consolidationMode = consolidation?.modeOf?.(agent) ?? 'off'
  if (consolidationMode === 'hold') {
    parts.push(st('snap.consolidationHold'))
    return sanitizeSnapshotBody(parts.join('\n\n'), { expand: false })
  }
  // ⚠️ 2026-08-13 设计反转：不再注入「评审员机制说明」快照段——注入消息
  // 伪装成用户指令（Agent 不知道评审员存在），快照段介绍 Advisor 会暴露
  // 身份、让 Agent 质疑注入来源（实测执行力下降）。
  const memoryEntries = safeEntries(store, 'memory', agent, state)
  const userEntries = safeEntries(store, 'user', agent, state)
  if (memoryEntries.length > 0) {
    // 展示剥离身份证（Codex 二轮 P1-4）：全局轨启用后补发的 [id:xxxx] 不得进入模型上下文。
    // 渐进式披露（2026-09-27）：memoryProgressiveDisclosure 非 off 时改注入
    // - [日期] [短id] 摘要，模型用 memory action=expand+id 取全文——MEMORY.md 是
    // 全量注入的最大头；off 时保持历史行为不变。
    const memTrack = renderGlobalTrackBody(memoryEntries, config.memoryProgressiveDisclosure ?? 'off', config.summaryMinChars ?? 0)
    parts.push(st(memTrack.summarized ? 'snap.memorySummaryHead' : 'snap.memoryHead') + '\n' + memTrack.body)
  }
  if (userEntries.length > 0) {
    const userTrack = renderGlobalTrackBody(userEntries, config.userProgressiveDisclosure ?? 'off', config.summaryMinChars ?? 0)
    parts.push(st(userTrack.summarized ? 'snap.userSummaryHead' : 'snap.userHead') + '\n' + userTrack.body)
  }
  // Project KEY facts are injected for the agent's own project only (its
  // session cwd). Same live-read/change-detected mechanism as the global
  // tracks: a KEY write (tool or web tab) surfaces in the next step's tail.
  // When the project is a git worktree and keyBranchFilter is on, the
  // current branch is resolved live and ONLY entries whose scope covers it
  // are injected (untagged entries = "全部" always qualify). Outside git,
  // or when the branch cannot be resolved, every entry is injected — the
  // conservative choice that never hides memory. The branch name itself is
  // injected alongside, so the model knows which branch it is on.
  const keyCwd = effectiveCwdOf(store, agent)
  const keyAgent = keyCwd !== undefined && keyCwd !== '' ? agent : undefined
  const branch = keyAgent && config.keyBranchFilter !== false ? gitBranch(keyCwd) : undefined
  let keyEntries = keyAgent ? safeEntries(store, 'key', keyAgent, state) : []
  if (branch !== undefined) {
    keyEntries = keyEntries.filter((entry) => {
      const scope = parseEntryBranches(entry)
      return scope === null || scope.includes(branch)
    })
  }
  if (keyEntries.length > 0) {
    // 渐进式披露：根据配置决定全量注入还是摘要注入
    const totalChars = keyEntries.reduce((sum, e) => sum + e.length, 0)
    const mode = config.keyProgressiveDisclosure ?? 'off'
    const useFullInject = mode === 'off' || 
      (mode === 'auto' && keyEntries.length <= (config.keyFullInjectThreshold ?? 3) && totalChars <= (config.keyFullInjectCharLimit ?? 1500))
    
    if (useFullInject) {
      // 全量注入（现状逻辑）
      const head = branch !== undefined
        ? st('snap.keyBranchHead', { branch })
        : st('snap.keyHead')
      // 全量注入展示剥离：身份证 [id:…] + 摘要标记 [summary:…]（2026-08-15：
      // 正文已完整，summary 是仅供摘要模式注入用的元数据，不应再显示）
      parts.push(`${head}\n${keyEntries.map((entry) => `- ${sanitizeInjected(stripEntrySummary(stripEntryId(entry)))}`).join('\n')}`)
    } else {
      // 摘要注入（渐进式披露）；summaryMinChars > 0 时短条目保持全文
      const head = branch !== undefined
        ? st('snap.keySummaryBranchHead', { branch })
        : st('snap.keySummaryHead')
      const foldAt = Number.isFinite(config.summaryMinChars) ? config.summaryMinChars : 0
      parts.push(`${head}\n${keyEntries.map((entry) => {
        const fullText = sanitizeInjected(stripEntrySummary(stripEntryId(entry)))
        if (foldAt > 0 && fullText.length <= foldAt) return `- ${fullText}`
        const shortId = extractEntryId(entry) ?? legacyIdFor(entry)
        const summary = parseEntrySummary(entry) || autoSummary(entry)
        return `- [${shortId}] ${sanitizeInjected(summary)}`
      }).join('\n')}`)
    }
  }
  // #106 有效目录提示：子代理 / 固定工作区的执行目录可能不同于会话归属项目，
  // 而 project / key 记忆按**执行目录**归档。不说明的话，模型会以为刚写的
  // 项目记忆"丢了"（其实落在另一个桶）。文本只依赖目录字符串 → 同一会话内
  // 稳定，不会逐轮变化打穿 prefix cache。
  if (keyAgent !== undefined) {
    const headerCwd = agent?.session?.header?.cwd
    if (typeof headerCwd === 'string' && headerCwd !== '' && !sameCwd(headerCwd, keyCwd)) {
      parts.push(st('snap.effectiveCwd', { project: headerCwd, cwd: keyCwd }))
    }
  }
  // #103 轨道级注入（默认关闭）。打开后按 off / tail:N / always 注入该轨道
  // 的条目；off 时这段不产出任何文本，渲染结果与旧版逐字节一致。
  const projectMode = parseInjectMode(config.projectInjectMode)
  if (projectMode.kind !== 'off' && keyAgent !== undefined) {
    const projectEntries = safeEntries(store, 'project', keyAgent, state)
    if (projectEntries.length > 0) {
      parts.push(`${st('snap.projectInjectHead')}\n${renderInjectBody(projectEntries, projectMode)}`)
    }
  }
  const dailyMode = parseInjectMode(config.dailyInjectMode)
  if (dailyMode.kind !== 'off') {
    const dailyEntries = safeEntries(store, 'daily', agent, state)
    if (dailyEntries.length > 0) {
      parts.push(`${st('snap.dailyInjectHead')}\n${renderInjectBody(dailyEntries, dailyMode)}`)
    }
  }
  if (state.degraded) parts.push(st('snap.degraded'))
  // The project log (MEMORY.md under projects/<hash>/) and the daily log are
  // deliberately NOT rendered into the snapshot: they change on every write,
  // and each change would append a new runtime-context tail message,
  // defeating LLM prefix caching. Instead the stable hint below (fixed text
  // for a given config, never varies with content) requires the model to
  // CHECK every turn for record-worthy facts and write them via the memory
  // tool right away — the program stamps timestamps, so daily/project stay
  // current without waiting for a review round. Both tracks are
  // user-toggleable at runtime (perTurnProjectWrites / perTurnDailyWrites):
  // a disabled track drops its write duty and the hint falls back to
  // on-demand reads. KEY writes are importance-gated (perTurnKeyWrites):
  // only durable project facts (long-lived conventions/decisions/architecture
  // pitfalls) qualify — never per-turn progress. Subagent sessions get a
  // restrained variant: record one entry per independent achievement instead
  // of a per-turn duty, so bulk delegation does not flood the tracks.
  const isSubagent = agent?.session?.header?.origin === 'subagent'
  const reviewOn = !isSubagent && config.reviewEnabled
  // Review due reminders are delivered as a small plugin message by
  // installReviewDueReminder; keeping them out of this snapshot text avoids
  // re-materializing the whole runtime-context snapshot on every review cycle.
  const keyDuty = config.perTurnKeyWrites !== false
  // #117：允许团队用 keyDutyText 覆盖收尾提示（空串 = 内置文案）。只影响
  // 真人会话的收尾清单；子代理分支仍用内置的 subagent 文案。
  const customKeyDuty = typeof config.keyDutyText === 'string' ? config.keyDutyText.trim() : ''
  const writeTargets = [
    config.perTurnDailyWrites !== false ? 'target=daily' : null,
    config.perTurnProjectWrites !== false ? 'target=project' : null,
  ].filter(Boolean)
  // With git the model is told which branch it is on — even when no KEY
  // entry matches, the branch line keeps the model branch-aware. Outside
  // git nothing branch-related is injected at all.
  const branchHint = branch !== undefined
    ? st('snap.branchHint', { branch })
    : ''
  // 待办能力关闭时（todoEnabled=false）快照不注入 dtodo 指导行、头部也
  // 不提及 dtodo——模型看到工具清单里没有 dtodo，也不会被要求调用它。
  //
  // 修复（2026-09-08，issue #43）：dtodo 收尾提示同样要对子代理豁免。
  // `snap.todoHint` 的语义是「收尾时调用 dtodo list 检查到期……有到期未
  // 完成项就在回复末尾提醒用户」——这是**面向真人会话**的职责：子代理不
  // 向用户直接交付（结果回父会话），也不该替父会话提醒待办，注入只会诱导
  // 它多调一次 dtodo 白烧 token。同一函数内其它收尾职责早已按
  // `isSubagent` 降级（review 计数与 due 提醒 index.js:646、写入看门狗
  // index.js:718、收尾标题 subagentTurnEndHead、写入文案 subagentWrite），
  // 唯独此处漏了豁免——补齐后子代理快照不再出现任何 dtodo 收尾指导。
  // 头部 `snap.section` 保留 dtodo 字样：那是「本插件提供哪些工具」的事实
  // 陈述（dtodo 工具对子代理确实注册可用），不是收尾指令，与本次修复无关。
  const todoEnabled = config.todoEnabled !== false
  const todoHint = todoEnabled && !isSubagent ? `\n${st('snap.todoHint')}` : ''
  parts.push(`${todoEnabled ? st('snap.section') : st('snap.sectionNoTodo')}
${st('snap.readHint')}${branchHint}${todoHint}`)

  // Turn-final duties, as one minimal checklist (write → review when the
  // snapshot says so). The due warning arrives as a separate small plugin
  // message (installReviewDueReminder), so the snapshot text stays stable.
  if (writeTargets.length > 0 || keyDuty || reviewOn) {
    const steps = []
    if (writeTargets.length > 0 || keyDuty) {
      if (isSubagent) {
        const base = st('snap.subagentWrite', { targets: writeTargets.join(st('snap.and')) })
        steps.push(keyDuty
          ? `${base}${st('snap.subagentKeyTail')}`
          : `${base}${st('snap.subagentSkipTail')}`)
      } else {
        const duties = []
        if (writeTargets.length > 0) {
          // 一次调用批量写（entries 数组含各轨一项），省一次工具往返。
          // writeTargets 元素形如 'target=daily'，直接 join(' 与 ') 拼进提示。
          duties.push(st('snap.batchWriteDuty', { targets: writeTargets.join(st('snap.and')) }))
        }
        if (keyDuty) duties.push(customKeyDuty || st('snap.keyDuty'))
        // 用户情绪反馈记录（2026-08-10）：真人用户本回合输入有明显情绪时，
        // 给 daily/project 条目都带 feedback 参数（程序拼接【反馈】行，格式
        // 固定可检索）；分类按轨区分：daily 通用分层、project 项目内分层。
        if (writeTargets.length > 0) {
          duties.push(st('snap.feedbackDuty'))
        }
        steps.push(st('snap.writeStep', { duties: duties.join('；') }))
      }
    }
    if (reviewOn) {
      const n = steps.length + 1
      steps.push(st('snap.reviewStep', { n }))
    }
    const tail = st('snap.noTimestampTail')
    // 写入看门狗提醒：本会话连续 writeGuardThreshold 个用户回合未写
    // daily/project（writeGapCounter 计数、写入即归零）→ 快照注入置顶
    // 提醒，粘性直到下一次成功写入。文案刻意静态（不嵌实时计数）——
    // 一次欠账最多产生两条尾部快照（出现 + 消失），与 dueWarning 同款
    // 缓存代价；阈值从配置读取（随配置变化，不随回合变化）。
    // ⚠️ P1-4 修复：文案按实际启用的写入轨参数化（writeTargets）——只开着
    // 一轨时不允许命令模型补写已关闭的轨（否则违背 perTurn*Writes 配置）。
    const writeGuardThreshold = config.writeGuardThreshold ?? 2
    const writeGapDue = writeGap !== null
      && !isSubagent
      && writeTargets.length > 0
      && config.perTurnWriteGuard !== false
      && writeGap.gapOf(agent) >= writeGuardThreshold
    const writeWarning = writeGapDue
      ? st('snap.writeGuardWarning', { threshold: writeGuardThreshold, tracks: writeTargets.join(st('snap.and')) })
      : ''
    const head = isSubagent
      ? st('snap.subagentTurnEndHead')
      : st('snap.turnEndHead')
    parts.push(`${head}
${steps.map((step) => `  ${step}`).join('\n')}
${tail}${writeWarning}`)
  }

  // COI 状态通知（2026-08-13 用户拍板重构）：**不再注入快照列表**——
  // 状态变化改为向发起会话投递独立消息（启动=【COI 任务已发起】，终态=
  // 【COI 任务完成】，由 coi/scheduler.js 在状态跳变时经 agents 服务
  // inject/followup 投递）。快照段移除的原因：①与其他模块注入段混在
  // 一起噪音大；②终态摘要截取无价值（日志长时落在中段）；③与完成唤醒
  // 消息双通道重复提醒同一任务。需要看后台任务用 de_coi_status / GUI 任务页。
  // 会话广播（2026-08-13 用户拍板）：**移出整体快照**——新消息/房间动态
  // 改为独立消息投递（installBroadcast 内 send 后投递 + 首次会话补投未读
  // 汇总），收件箱语义不变（de_broadcast read 处理）。DSH 快照按整体文本
  // diff 注入，广播段高频变化会连带其他段重注入（噪声）。
  // 记忆同步（2026-08-13 用户拍板）：**无 AI 侧入口**——命令组与快照状态
  // 行均已删除。记忆同步完全由用户在 Web GUI（记忆同步 Tab）主动操作，
  // AI 不参与执行，快照不再显示同步状态。
  //
  // 修复（issue #53，2026-09-14）：整段快照在离开插件前必须净化 `{{...}}`。
  // 宿主（@deepseek-ai/dsh-system-prompt）的段渲染器把段正文里的 `{{name}}`
  // 当模板变量解析，**未注册变量直接 throw**（宿主只注册 provider/model/cwd，
  // memory:snapshot 段不注册任何变量）→ 整段渲染失败 = preStep 失败 = 该会话
  // 每一步、每一轮都起不来，且**无法用 memory 工具自救**（工具调用需要回合，
  // 而回合已经起不来），只能手改记忆文件。
  //
  // 记忆正文由模型/用户写入，天然可能包含 `{{xxx}}`（真实案例：记录
  // 「x-opencode-session: {{session}}」这条事实）。此前净化只做在
  // `prompt:injections` 轨（lib/prompts.js 的 renderInjectionSnapshot），
  // 而本函数把会话标题/别名、memory/user 轨、项目 KEY 轨（全量与摘要两种
  // 模式）的**原文**直接拼进同一段——这条注入路径没有任何净化，构成单点：
  // 记忆里出现一个 `{{` 就等价于给所有注入该轨的会话埋雷。
  //
  // 用 expand:false 只降级不展开：记忆里的 `{{date}}` 是字面事实（不是待
  // 展开的模板），展开会篡改内容；降级为 `{date}` 既保留语义又让宿主不再
  // 解析。插件自身静态文案用的是单花括号（`{branch}`/`{title}`），不含
  // `{{` 字面量，故整段净化零语义损失。
  if (consolidationMode === 'enter' || consolidationMode === 'exit' || consolidationMode === 'pass') {
    const key = consolidationMode === 'enter' ? 'snap.consolidationEnter'
      : consolidationMode === 'exit' ? 'snap.consolidationExit'
        : 'snap.consolidationPass'
    parts.push(st(key))
  }
  consolidation?.noteFull?.(agent)
  return sanitizeSnapshotBody(parts.join('\n\n'), { expand: false })
}

/**
 * Resolve one reveal target to an openable path. Every target is a fixed
 * path derived from the memory dir, the skill dir, or the dsh home — never
 * an arbitrary path. Directories open as-is; a missing file falls back to
 * its containing directory (e.g. AGENTS.md before DSH created it, or
 * today's daily log before the first write) instead of failing with an
 * unknown target.
 * @param {object} config - resolved plugin config.
 * @param {string} target - the reveal target name.
 * @returns {string | undefined} the path to open, or undefined for an
 *   unknown target.
 */
export function resolveRevealTarget(config, target) {
  const today = todayStamp()
  const dshHome = process.env.DSH_HOME || join(homedir(), '.dsh')
  const table = {
    memoryDir: config.memoryDir,
    memoryFile: join(config.memoryDir, 'MEMORY.md'),
    userFile: join(config.memoryDir, 'USER.md'),
    archiveMemoryFile: join(config.memoryDir, 'MEMORY-archive.md'),
    archiveUserFile: join(config.memoryDir, 'USER-archive.md'),
    dailyDir: join(config.memoryDir, 'daily'),
    dailyFile: join(config.memoryDir, 'daily', `${today}.md`),
    projectsDir: join(config.memoryDir, 'projects'),
    skillDir: config.skillDir,
    agentsFile: join(dshHome, 'AGENTS.md'),
  }
  if (typeof target !== 'string' || !(target in table)) return undefined
  const path = table[target]
  // Directories open as-is; the plugin's own storage directories are
  // created on demand so the reveal buttons work on a fresh install before
  // any memory was ever written (MEMORY.md/USER.md/daily/projects do not
  // exist yet, and neither does the memory dir itself).
  if (target === 'memoryDir' || target === 'dailyDir' || target === 'projectsDir') {
    return existsSync(path) ? path : ensureDir(path)
  }
  if (target === 'agentsFile') {
    return existsSync(path) ? path : dshHome
  }
  if (target === 'skillDir') {
    return existsSync(path) ? path : dirname(config.skillDir)
  }
  // Files: open the containing directory when the file does not exist yet
  // (creating it on demand — the memory dir is plugin-owned).
  const dir = table[target === 'dailyFile' ? 'dailyDir' : 'memoryDir']
  return existsSync(path) ? path : ensureDir(dir)
}

/**
 * Resolve a panel-supplied absolute path to something we are willing to hand
 * to the OS: only inside the plugin's own data directory (记忆/技能/DSH_HOME)。
 * 面板每行的「打开文件」按钮走这条路径——比按 target 猜目录更贴近用户点击的
 * 那一行；同时拒绝把任意路径交给系统打开（画板/通知等路径另有各自的白名单）。
 * @param {object} config - resolved plugin config (memoryDir/skillDir).
 * @param {string} candidate - path reported by the panel.
 * @returns {string|undefined} the path to reveal (file, or its folder when missing),
 *   or undefined when the path is outside every allowed root.
 */
export function resolveRevealPath(config, candidate) {
  if (typeof candidate !== 'string' || candidate.trim() === '') return undefined
  const target = resolve(candidate)
  const dshHome = resolve(process.env.DSH_HOME || join(homedir(), '.dsh'))
  const roots = [
    resolve(config.memoryDir),
    resolve(config.skillDir ?? join(homedir(), '.agents', 'skills')),
    dshHome,
  ]
  const inside = roots.some((root) => {
    const normalizedRoot = process.platform === 'win32' ? root.toLowerCase() : root
    const normalizedTarget = process.platform === 'win32' ? target.toLowerCase() : target
    return normalizedTarget === normalizedRoot || normalizedTarget.startsWith(normalizedRoot + sep)
  })
  if (!inside) return undefined
  if (existsSync(target)) return target
  const dir = dirname(target)
  return existsSync(dir) ? dir : undefined
}

/** 预览接口每次最多回传的字节数：记忆文件是纯文本，超过 1MB 基本是误选。 */
export const PREVIEW_MAX_BYTES = 1024 * 1024

/**
 * Read one of the plugin's own text files for the in-panel preview.
 *
 * 面板的「预览」按钮不去碰系统默认程序：Windows 上 .md 经常没有关联，
 * 而 DSH 作为无控制台的宿主进程启动的外部程序窗口也不保证能到前台
 * （实测 explorer/记事本都会被创建在不可见层），所以预览走宿主自己读文件、
 * 自己渲染，任何机器上都一定有反馈。
 *
 * 安全边界与 resolveRevealPath 相同：只读插件数据目录内的真实文件，
 * 拒绝目录、二进制、超大文件。
 * @param {object} config - resolved plugin config (memoryDir/skillDir).
 * @param {string} candidate - absolute path reported by the panel.
 * @param {{ maxBytes?: number }} [options]
 * @returns {{ path: string, content: string, bytes: number }}
 */
export function readConfinedFile(config, candidate, options = {}) {
  const maxBytes = Number.isFinite(options.maxBytes) && options.maxBytes > 0
    ? Math.trunc(options.maxBytes)
    : PREVIEW_MAX_BYTES
  const allowed = resolveRevealPath(config, candidate)
  if (allowed === undefined) throw new Error('该路径不在插件数据目录内，已拒绝读取')
  let stats
  try {
    stats = statSync(allowed)
  } catch {
    throw new Error('文件不存在或无法读取')
  }
  if (!stats.isFile()) throw new Error('该路径不是文件，无法预览')
  if (stats.size > maxBytes) {
    throw new Error(`文件太大（${stats.size} 字节），超过预览上限 ${maxBytes} 字节`)
  }
  const buffer = readFileSync(allowed)
  if (buffer.includes(0)) throw new Error('这看起来是二进制文件，无法预览')
  return { path: allowed, content: buffer.toString('utf8'), bytes: buffer.length }
}

/**
 * Convert a Linux/WSL path to a Windows path for `explorer.exe`, using
 * `wslpath` (bundled with WSL itself). Falls back to the original path when
 * wslpath is missing or fails — e.g. on pure Linux, where the explorer.exe
 * attempt will fail anyway and the command chain moves on.
 * @param {string} path - the Linux path to convert.
 * @returns {string} the Windows path, or the input when not convertible.
 */
export function toWindowsPath(path) {
  const result = spawnSync('wslpath', ['-w', path], { encoding: 'utf8', windowsHide: true })
  const converted = result.error ? '' : String(result.stdout ?? '').trim()
  return converted || path
}

/**
 * 归一化显式 cwd 参数（2026-10-30 本地补丁：memory 侧 cwd 覆盖）。
 *
 * project/key 轨目录由 sha1(cwd)[:12] 决定，而 sha1 对分隔符与盘符大小写
 * 敏感（实测 C:\Games\... = e74c2318314f，C:/Games/... 与 c:\games\...
 * 各自算出别的 hash）——不归一化会静默落到一条空轨上，表现为「查到 0 条」
 * 而不是报错。所以统一成 Windows 规范形态再使用。
 * @param {string} raw - 调用方给的 cwd。
 * @returns {string} 归一化后的路径（空串表示未提供）。
 */
export function normalizeCwdArg(raw) {
  let s = String(raw ?? '').trim().replace(/^["']+|["']+$/g, '')
  if (s === '') return ''
  s = s.replace(/\//g, '\\').replace(/\\+$/, '')
  if (/^[a-z]:/.test(s)) s = s[0].toUpperCase() + s.slice(1)
  return s
}

/**
 * 用显式 cwd 包一个替身 agent，供 store 按 agent.session.header.cwd 取值。
 * 只影响读取路径（list / expand / archived 查询）；写入仍走会话 cwd，
 * 避免一次参数失误把内容写到别的项目的轨里。
 * @param {object|undefined} agent - 会话 agent。
 * @param {string|undefined} rawCwd - 显式 cwd。
 * @returns {object|undefined} 原 agent（无 cwd）或替身 agent。
 */
export function withCwdOverride(agent, rawCwd) {
  const cwd = normalizeCwdArg(rawCwd)
  if (cwd === '') return agent
  return withExplicitCwd(cwd, agent)
}

/** Create a directory (recursively) and return its path. */
function ensureDir(path) {
  mkdirSync(path, { recursive: true })
  return path
}

/** Render the memory tool result as model/UI text. */
function renderMemoryResult(value) {
  const lines = [value.message ?? '']
  if (Array.isArray(value.entries) && value.entries.length > 0) {
    lines.push(mt('render.currentEntries', { count: value.entries.length }))
    value.entries.forEach((entry, index) => lines.push(`${index + 1}. ${entry}`))
  }
  if (Array.isArray(value.matches) && value.matches.length > 0) {
    lines.push(mt('render.matches'))
    value.matches.forEach((entry, index) => lines.push(`${index + 1}. ${entry}`))
  }
  // entries 多轨批量写：逐轨渲染结果，模型一眼看清哪轨成功/失败
  if (Array.isArray(value.multi) && value.multi.length > 0) {
    lines.push(mt('render.batchResults'))
    value.multi.forEach((m) => lines.push(`- ${m.target}: ${m.message}`))
  }
  return lines.join('\n')
}

/**
 * Strip the full entry list and store-internal fields from a write result:
 * add/replace/remove return the whole track (and `removed` 原文) for internal
 * bookkeeping, but the model only needs the outcome (list is the read path
 * that returns entries). `removed` 不在 output schema 内（additionalProperties
 * :false 下多字段会被模型 API 拒），必须一并剥除。
 * @param {object} result - the store result.
 * @returns {object} the same result without `entries` / `removed`.
 */
function outcomeOnly(result) {
  if (result && typeof result === 'object') {
    const { entries, removed, matches, ...rest } = result
    // matches（replace/remove 匹配不唯一的展示）也剥身份证（审查 P1-5）
    if (Array.isArray(matches)) rest.matches = matches.map((entry) => stripEntrySummary(stripEntryId(entry)))
    return rest
  }
  return result
}

/**
 * Build the `memory` tool definition.
 * @param {object} ctx - the plugin context (for optional approval).
 * @param {object} config - resolved config.
 * @param {MemoryStore} store - the memory store.
 * @param {import('./store.js').SuggestionQueue} queue - the suggestion queue
 *   (key-track writes go through it for user confirmation).
 * @param {() => object} getRuntime - runtime config getter.
 * @param {ArchiveStore} archive - the archive store (archive action 用：
 *   主轨条目移动到对应归档文件）。
 * @param {{gapOf?: (agent?: object) => number, noteWrite?: (agent?: object) => void}|null} [writeGap]
 *   写入看门狗计数器（可选，兼容降级）：daily/project 写入成功后调
 *   noteWrite 重置该会话的连续未写计数（见 review.js writeGapCounter）。
 * @returns {object} a ToolDefinition-shaped object.
 */
export function memoryTool(ctx, config, store, queue, getRuntime, archive, writeGap = null) {
  /**
   * 该 cwd 是否已有指定轨的内容（2026-10-30 本地补丁配套）。
   * 用途：显式 cwd 指向的项目目录可能已经被删除/搬走，但记忆轨仍在——
   * 这类「历史项目」必须仍可查询，不能因为目录不在就判成错误。
   * @param {'project'|'key'} track - 轨名。
   * @param {object|undefined} agent - 带 cwd 的 agent（替身）。
   * @returns {boolean} 有内容为 true。
   */
  function hasTrackFor(track, agent) {
    try {
      return store.entriesOf(track, agent).length > 0
    } catch {
      return false
    }
  }
  /**
   * 程序拼接【反馈】行（用户情绪反馈记录，2026-08-10 上线）。
   * sentiment 必填（positive/negative）；category/quote/note 可缺省
   * （缺省段不输出，category 缺省标"未分类"）。所有字段清洗
   * |、换行、§、引号（防破坏 § 分隔的 MD 条目格式）；quote 强制截断
   * ≤20 字（用户原话摘录，可溯源证据）。返回 '' 表示不生成行。
   * @param {object|null} feedback - 工具的 feedback 参数（或 entries 项内的）。
   * @returns {string} 【反馈】行文本，或 ''。
   */
  function buildFeedbackLine(feedback) {
    if (!feedback || typeof feedback !== 'object') return ''
    const sent = feedback.sentiment === 'positive' ? mt('feedback.positive') : feedback.sentiment === 'negative' ? mt('feedback.negative') : null
    if (sent === null) return ''
    const clean = (s) => String(s ?? '').replace(/[|\n\r§"]/g, '').trim()
    const cat = clean(feedback.category) || mt('feedback.uncategorized')
    const quote = clean(feedback.quote).slice(0, 20)
    const note = clean(feedback.note)
    const tag = feedback.manual === true ? mt('feedback.tagManual') : mt('feedback.tag')
    const parts = [`${mt('feedback.sentiment')}:${sent}`, `${mt('feedback.category')}:${cat}`]
    if (quote) parts.push(`${mt('feedback.quote')}:"${quote}"`)
    if (note) parts.push(`${mt('feedback.note')}:${note}`)
    return `${tag}${parts.join(' | ')}`
  }

  /**
   * 单轨 add 的公共实现（entries 批量与单轨 add 共用）：
   * - feedback 行由程序拼接后附加到条目末尾（仅 daily/project 轨生效；
   *   key 轨忽略 feedback，走建议队列；memory/user 也不生成行）；
   * - key 轨 add 进待确认队列（用户确认后写入并注入），不直接落盘；
   * - 结果统一 outcomeOnly（剥 entries/removed，严格对齐 output schema）。
   * @param {string} target - 记忆轨。
   * @param {string} content - 条目内容。
   * @param {object|null} feedback - feedback 参数（可为空）。
   * @param {object} exec - 工具执行上下文（agent 等）。
   * @returns {Promise<object>} 工具友好结果 {ok, message, target, ...}。
   */
  async function addOne(target, content, feedback, exec, summary) {
    const fbLine = target === 'daily' || target === 'project' ? buildFeedbackLine(feedback) : ''
    let finalContent = String(content ?? '').trim()
    if (fbLine !== '') finalContent = finalContent === '' ? fbLine : `${finalContent}\n${fbLine}`
    if (finalContent === '') return { ok: false, message: mt('msg.emptyContent'), target }
    // 渐进式披露：memory / user / key 三轨支持 summary 参数，拼入
    // [summary:...] 标签（v2 起从 key 轨扩到全局轨）。project / daily 是
    // 日志轨——每条本身就是"一句话进展"，摘要没有意义，忽略该参数。
    // 清洗：换行会让标签跨行、']' 会让解析正则 [^\]]* 提前截断（剩余文字
    // 漏进正文、stripEntrySummary 失配）——都收敛到 normalizeSummaryText。
    if ((target === 'memory' || target === 'user' || target === 'key') && summary) {
      const sanitized = normalizeSummaryText(summary)
      if (sanitized !== '') {
        const summaryTag = `[summary:${sanitized}]`
        finalContent = `${summaryTag}\n${finalContent}`
      }
    }
    if (target === 'key') {
      const outcome = enqueueSuggestion(queue, 'key', finalContent, mt('msg.keySuggestReason'), exec?.agent)
      if (outcome.ok) {
        outcome.message = mt('msg.keySuggestionQueued', { queued: outcome.queued })
      }
      // queued 不在输出 schema 内（additionalProperties:false），剥离
      const { queued: _queued, ...rest } = outcome
      return outcomeOnly(rest)
    }
    const addResult = store.add(target, finalContent, exec.agent)
    // 写入看门狗：daily/project 写入成功即重置该会话的连续未写计数
    // （memory/user/key 不算——看门狗盯的是每轮进展日志的欠账；key 走
    // 确认队列、memory/user 是慢变轨，都不承载"本轮做了什么"）。
    if (addResult.ok && (target === 'daily' || target === 'project')) {
      writeGap?.noteWrite?.(exec?.agent)
    }
    return outcomeOnly(addResult)
  }

  return {
    name: config.toolName,
    get description() { return mt('memory.desc') },
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['add', 'replace', 'retag', 'remove', 'archive', 'list', 'expand'],
          get description() { return mt('param.action') },
        },
        target: {
          type: 'string',
          enum: ['memory', 'user', 'project', 'key', 'daily'],
          get description() { return mt('param.target') },
        },
        content: {
          type: 'string',
          get description() { return mt('param.content') },
        },
        entries: {
          type: 'array',
          get description() { return mt('param.entries') },
          items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              target: {
                type: 'string',
                enum: ['daily', 'project'],
                get description() { return mt('param.entriesTarget') },
              },
              content: {
                type: 'string',
                get description() { return mt('param.entriesContent') },
              },
              feedback: {
                type: 'object',
                additionalProperties: false,
                properties: {
                  sentiment: {
                    type: 'string',
                    enum: ['positive', 'negative'],
                    get description() { return mt('param.sentiment') },
                  },
                  category: {
                    type: 'string',
                    get description() { return mt('param.category') },
                  },
                  quote: {
                    type: 'string',
                    get description() { return mt('param.quote') },
                  },
                  note: {
                    type: 'string',
                    get description() { return mt('param.note') },
                  },
                  manual: {
                    type: 'boolean',
                    get description() { return mt('param.manual') },
                  },
                },
                required: ['sentiment'],
                get description() { return mt('feedback.tag') },
              },
            },
            required: ['target', 'content'],
          },
        },
        feedback: {
          type: 'object',
          additionalProperties: false,
          properties: {
            sentiment: {
              type: 'string',
              enum: ['positive', 'negative'],
              get description() { return mt('param.sentiment') },
            },
            category: {
              type: 'string',
              get description() { return mt('param.category') },
            },
            quote: {
              type: 'string',
              get description() { return mt('param.quote') },
            },
            note: {
              type: 'string',
              get description() { return mt('param.note') },
            },
            manual: {
              type: 'boolean',
              get description() { return mt('param.manual') },
            },
          },
          required: ['sentiment'],
          get description() { return mt('param.feedback') },
        },
        match: {
          type: 'string',
          get description() { return mt('param.match') },
        },
        archived: {
          type: 'boolean',
          get description() { return mt('param.archived') },
        },
        branches: {
          type: 'string',
          get description() { return mt('param.branches') },
        },
        branch: {
          type: 'string',
          get description() { return mt('param.branch') },
        },
        cwd: {
          type: 'string',
          get description() { return mt('param.cwd') },
        },
        filter: {
          type: 'string',
          get description() { return mt('param.filter') },
        },
        rank: {
          type: 'boolean',
          get description() { return mt('param.rank') },
        },
        since: {
          type: 'string',
          get description() { return mt('param.since') },
        },
        until: {
          type: 'string',
          get description() { return mt('param.until') },
        },
        limit: {
          type: 'integer',
          get description() { return mt('param.limit') },
        },
        recent: {
          type: 'boolean',
          get description() { return mt('param.recent') },
        },
        id: {
          type: 'string',
          get description() { return mt('param.id') },
        },
        summary: {
          type: 'string',
          get description() { return mt('param.summary') },
        },
      },
      required: ['action', 'target'],
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean' },
          message: { type: 'string' },
          target: { type: 'string' },
          entries: { type: 'array', items: { type: 'string' } },
          matches: { type: 'array', items: { type: 'string' } },
          chars: { type: 'integer' },
          backup: { type: 'string' },
          // retag 结果：该条目当前生效的摘要（空串=已删除）
          summary: { type: 'string' },
          // list 元数据：该轨总条目数与最早/最新日期（指导模型合理设置查询范围）
          total: { type: 'integer' },
          earliest: { type: 'string' },
          latest: { type: 'string' },
          // rank/filter 元数据：命中规模（limit 截断前）与本次过滤方式
          matched: { type: 'integer' },
          filterMode: { type: 'string' },
          // entries 多轨批量写的结果数组（每轨 {target, ok, message}）
          multi: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                target: { type: 'string' },
                ok: { type: 'boolean' },
                message: { type: 'string' },
              },
              required: ['target', 'ok', 'message'],
            },
          },
        },
        required: ['ok', 'message'],
      },
      render: (_args, value) => [{ type: 'text', text: renderMemoryResult(value) }],
    },
    async execute(args, exec) {
      const target = args.target
      const action = args.action
      const origin = exec?.agent?.session?.header?.origin
      // 显式 cwd（2026-10-30 本地补丁）：跨项目查询 project/key 轨时用它定位。
      // 只对读取路径生效（list / expand / archived 查询）；写入仍用会话 cwd。
      const scopedAgent = withCwdOverride(exec?.agent, args.cwd)
      const scopedCwd = effectiveCwdOf(store, scopedAgent)
      const explicitCwd = normalizeCwdArg(args.cwd)
      if (explicitCwd !== '' && !existsSync(explicitCwd) && !hasTrackFor('project', scopedAgent) && !hasTrackFor('key', scopedAgent)) {
        // 目录已不在、且该 cwd 也没有任何历史轨 → 明确报错，避免静默返回 0 条（假空）
        return { ok: false, message: mt('msg.cwdNotFound', { cwd: explicitCwd }), target }
      }
      // Layered gate for subagent-origin writes: global tracks (memory/user,
      // injected every session) are the high-risk surface — refused in
      // suggest mode, approval-gated in auto mode. The project-scoped tracks
      // (project/key, keyed to one cwd) and daily (never injected) are safe
      // for automatic writes. The main session is never gated here (the review
      // prompt disciplines its global writes instead).
      if (origin === 'subagent' && (target === 'memory' || target === 'user')) {
        if (getRuntime().reviewMode !== 'auto') {
          return {
            ok: false,
            message: mt('msg.subagentGlobalDenied', { suggestTool: getRuntime().suggestToolName }),
            target,
          }
        }
        const approval = ctx.get('approval')
        if (!approval) {
          return { ok: false, message: mt('msg.approvalUnavailable'), target }
        }
        const outcome = await approval.request({
          agent: exec.agent,
          toolName: config.toolName,
          callId: exec.callId,
          reason: '记忆审查建议写入长期记忆',
          signal: exec.signal,
        })
        if (outcome !== 'allowed-once') {
          return { ok: false, message: mt('msg.notApproved', { outcome }), target }
        }
      }
      // target 兜底校验：required 已放宽为仅 ['action']（entries 批量模式
      // 不需要顶层 target），其他操作缺 target 时给出明确错误而非底层报错。
      const isEntriesAdd = action === 'add' && Array.isArray(args.entries) && args.entries.length > 0
      if (!target && !isEntriesAdd) {
        return { ok: false, message: mt('msg.missingTarget') }
      }
      let result
      try {
        switch (action) {
          case 'list': {
            // archived=true：查归档文件（MEMORY-archive.md / USER-archive.md /
            // 项目 KEY-archive.md）——归档内容不注入、主轨 list 看不到，
            // 需要时可在这里检索（移回主记忆走记忆 Tab 或人工转正）。
            if (args.archived === true) {
              if (target !== 'memory' && target !== 'user' && target !== 'key') {
                result = { ok: false, message: mt('msg.archivedQueryOnly'), target }
                break
              }
              // B3（巡检）：归档读取与写入必须用同一个「有效工作目录」——
              // 子代理/跨工作区会话的 header.cwd 是父项目，只看它会读错桶。
              const cwd = scopedCwd
              if (target === 'key' && !cwd) {
                result = { ok: false, message: mt('msg.keyArchiveNeedsCwd'), target }
                break
              }
              let entries = archive.entriesOf(target, cwd)
              // 轻量过滤：与主轨 list 语义对齐（含多词 OR 兜底与 rank 相关性
              // 排序，见 lib/memory-rank.js）、since/until 按时间戳前缀比较、
              // recent 倒序、limit 截断。匹配用文本走 normalizeForMatch（剥程序元数据）。
              const filterText = String(args.filter ?? '').trim()
              if (filterText !== '') {
                const matchText = entries.map((e) => normalizeForMatch(e))
                const picked = searchIndices(matchText, filterText, { rank: args.rank === true })
                entries = picked.indices.map((i) => entries[i])
              }
              const stamp = (e) => { const m = /^\[(\d{4}-\d{2}-\d{2})\]/.exec(e); return m ? m[1] : null }
              if (args.since !== undefined) {
                const s = String(args.since)
                entries = entries.filter((e) => { const d = stamp(e); return d !== null && d >= s })
              }
              if (args.until !== undefined) {
                const u = String(args.until)
                entries = entries.filter((e) => { const d = stamp(e); return d !== null && d <= u })
              }
              // rank:true 时顺序=相关性顺序，recent 反转会让排序失效——排序优先。
              if (args.recent === true && args.rank !== true) entries = [...entries].reverse()
              if (args.limit !== undefined && Number.isInteger(args.limit) && args.limit > 0) {
                entries = entries.slice(0, args.limit)
              }
              result = {
                ok: true,
                message: mt('msg.archiveList', { target, count: entries.length }),
                target,
                entries: entries.map((entry) => stripEntrySummary(stripEntryId(entry))), // 展示剥离身份证+摘要标记（§4.7）
                chars: entries.map((entry) => stripEntrySummary(stripEntryId(entry))).join('\n').length,
              }
              break
            }
            const stats = {}
            // ── 大文件轨查询保护（2026-08-10）──
            // project/daily 是追加增长型日志（一年可达几千条），模型无参数
            // list 会拉回全量 → 上下文 token 爆炸。未显式传 limit/recent 时
            // 默认"最近 50 条倒序"，并返回元数据（total/earliest/latest）让
            // 模型判断查询范围（日志就是给 AI 查的，信息越清楚查得越准）。
            // 显式传 limit/recent 时尊重显式值；memory/user/key 轨不设保护。
            const isLog = target === 'project' || target === 'daily'
            const protectedView = isLog
              && args.limit === undefined
              && args.recent === undefined
              && args.since === undefined
              && args.until === undefined
            const queryOpts = {
              filter: args.filter,
              rank: args.rank,
              since: args.since,
              until: args.until,
              limit: protectedView ? 50 : args.limit,
              recent: protectedView ? true : args.recent,
            }
            let entries = store.query(target, scopedAgent, queryOpts, stats)
            // 元数据：该轨文件的总条目数与最早/最新日期（用于指导查询范围）
            const allEntries = store.entriesOf(target, scopedAgent)
            const dates = []
            for (const entry of allEntries) {
              const d = extractEntryDate(entry)
              if (d !== null) dates.push(d)
            }
            const total = allEntries.length
            const earliest = dates.length > 0 ? dates.reduce((a, b) => (a < b ? a : b)) : ''
            const latest = dates.length > 0 ? dates.reduce((a, b) => (a > b ? a : b)) : ''
            // key 轨的 branch 过滤：只看该分支可见的条目（无标记=全部 + 标记含该分支）
            if (target === 'key' && args.branch !== undefined && String(args.branch).trim() !== '') {
              const b = String(args.branch).trim()
              entries = entries.filter((entry) => {
                const scope = parseEntryBranches(entry)
                return scope === null || scope.includes(b)
              })
            }
            let message = `${target}：${entries.length} 条匹配`
            // 显式 cwd 的可见回执：让调用方确认读到的是哪条轨（机制可见性是设计决策）
            if (explicitCwd !== '') message = `[cwd=${explicitCwd}] ${message}`
            if (args.rank === true && typeof stats.matched === 'number' && stats.matched > entries.length) {
              // 相关性排序 + limit 截断：明确告知被截断，否则模型会以为只有这几条
              message += `（按相关性排序；命中 ${stats.matched} 条，已截断到 ${entries.length} 条——需要更多请加大 limit）`
            }
            if (protectedView) {
              // 默认保护视图：告知库规模与时间跨度，引导模型合理加条件查询
              message += `（该轨共 ${total} 条，时间跨度 ${earliest || '?'} ~ ${latest || '?'}，默认只返回最近 50 条——查询更早记录请加 since/until（如 since=${earliest || 'YYYY-MM-DD'}）或增大 limit）`
            } else if (entries.length === 0 && (args.filter !== undefined || args.since !== undefined || args.until !== undefined)) {
              // 查不到：提醒模型读全文，不要凭猜测下结论
              message += '（未找到匹配条目——可去掉过滤条件重新 list 读取全文核对）'
            } else if (stats.undated > 0 && (args.since !== undefined || args.until !== undefined)) {
              // 日期格式不兼容：提醒模型这些条目未参与日期过滤
              message += `（另有 ${stats.undated} 条日期无法解析的条目未参与日期过滤——可去掉 since/until 重新 list 读取全文核对）`
            }
            result = {
              ok: true,
              message,
              target,
              // 展示剥离：身份证 [id:…] 是内部合并机制，模型可见输出一律剥掉
              // （施工图 §4.7；内部匹配用原文，不受影响）。
              entries: entries.map((entry) => stripEntrySummary(stripEntryId(entry))),
              chars: entries.map((entry) => stripEntrySummary(stripEntryId(entry))).join('\n').length,
              total,
              earliest,
              latest,
              // 过滤/排序元数据：让模型知道命中规模与是否被 limit 截断
              matched: stats.matched,
              filterMode: stats.filterMode ?? 'none',
            }
            break
          }
          case 'add': {
            // ── entries 多轨批量（每轮收尾合并写 daily+project）──
            // 仅支持 daily/project 两轨（schema enum 已限；此处程序再兜底，
            // 防绕过 memory/user 的 subagent 门禁与 key 的确认队列）。
            // 逐项独立执行、独立成败，汇总到 multi 返回。
            if (Array.isArray(args.entries) && args.entries.length > 0) {
              const multi = []
              for (const item of args.entries) {
                const t = item?.target
                const c = String(item?.content ?? '').trim()
                if (t !== 'daily' && t !== 'project') {
                  multi.push({ target: String(t ?? '?'), ok: false, message: mt('msg.batchUnsupportedTrack') })
                  continue
                }
                if (c === '') {
                  multi.push({ target: t, ok: false, message: mt('msg.emptyContent') })
                  continue
                }
                // 单轨容错（issue #18 建议第 3 条）：任何一轨写入抛异常
                // （如 Windows 上锁文件删除被占用、记忆目录无法创建等）
                // 只记为该轨失败，不中断循环、不丢弃其余轨道。
                let r
                try {
                  r = await addOne(t, c, item?.feedback, exec)
                } catch (error) {
                  r = { ok: false, message: mt('msg.writeError', { detail: error?.message ?? String(error) }) }
                }
                multi.push({ target: t, ok: r.ok, message: r.message })
              }
              const allOk = multi.every((m) => m.ok)
              result = {
                ok: allOk,
                message: mt('msg.batchSummary', { count: multi.length }) + multi.map((m) => `${m.target}=${m.ok ? mt('msg.ok') : mt('msg.failed')}`).join(' '),
                multi,
              }
              break
            }
            // ── 单轨 add（原逻辑 + feedback 参数）──
            let content = String(args.content ?? '').trim()
            let branchWarning = ''
            // key 轨的分支范围：branches=main,dev → 条目带 [branch:main,dev] 标记；
            // 缺省/空 = 全部（无标记）。对不存在的分支只警告、照常写入（分支以后可能创建）。
            if (target === 'key' && args.branches !== undefined && String(args.branches).trim() !== '') {
              const list = String(args.branches).split(',').map((b) => b.trim()).filter((b) => b.length > 0)
              if (list.length > 0) {
                // A1（巡检）：分支名会拼进 `[branch:…]` 头部标记，而头部标记按
                // 方括号解析——名字里带 `]` 或换行会把一条记忆拆成两条/污染头部。
                const bad = list.find((b) => b.includes(']') || b.includes('\n') || b.includes('\r'))
                if (bad !== undefined) {
                  result = { ok: false, message: mt('msg.branchInvalid', { branch: bad }), target }
                  break
                }
                content = `[branch:${list.join(',')}] ${content}`
                const known = gitBranchList(effectiveCwdOf(store, exec?.agent))
                if (known.length > 0) {
                  const unknown = list.filter((b) => !known.includes(b))
                  if (unknown.length > 0) {
                    branchWarning = mt('msg.branchWarningUnknown', { branches: unknown.join(', ') })
                  }
                }
              }
            }
            const addOneResult = await addOne(target, content, args.feedback, exec, args.summary)
            if (addOneResult.ok && branchWarning !== '') addOneResult.message += branchWarning
            result = addOneResult
            break
          }
          case 'replace':
            result = outcomeOnly(store.replace(target, args.match, args.content, exec.agent))
            break
          case 'retag':
            result = outcomeOnly(store.retag(target, args.match, args.summary, exec.agent))
            break
          case 'remove':
            result = outcomeOnly(store.remove(target, args.match, exec.agent))
            break
          case 'archive': {
            // 归档：主轨条目 → 对应归档文件（仅 memory/user/key 三轨）。
            // 与记忆 Tab「归档」按钮同一语义——按唯一子串片段从主轨移除
            // 整条，原文追加进 MEMORY-archive.md / USER-archive.md /
            // projects/<项目>/KEY-archive.md（key 需会话工作目录）。
            // 可逆：记忆 Tab 归档页「移回主记忆」可转正。
            // 顺序：先归档、后删除——先用 peek 预览命中原文并写入归档
            // 文件，归档写入成功后再从主轨删除；归档失败时主轨条目原样
            // 保留（绝不丢数据）。删除失败（并发下 match 已变化）时归档
            // 里会多出一条可手动清理的条目，但主轨数据仍在、可恢复——
            // 权衡取「宁可重复、不可丢失」。
            if (target !== 'memory' && target !== 'user' && target !== 'key') {
              result = { ok: false, message: mt('msg.archiveTracksOnly'), target }
              break
            }
            const match = String(args.match ?? '').trim()
            if (!match) {
              result = { ok: false, message: mt('msg.archiveEmptyMatch'), target }
              break
            }
            const cwd = effectiveCwdOf(store, exec?.agent)
            if (target === 'key' && !cwd) {
              result = { ok: false, message: mt('msg.archiveKeyNeedsCwd'), target }
              break
            }
            // 第一步：预览命中原文（只读，不写盘）
            const preview = store.peek(target, match, exec.agent)
            if (!preview.ok) {
              result = outcomeOnly(preview)
              break
            }
            // 第二步：先把原文写进归档文件（原子写 + 目录锁）
            const appended = archive.append(target, preview.entry, cwd)
            if (!appended.ok) {
              result = {
                ok: false,
                message: mt('msg.archiveAppendFailed', { detail: appended.message ?? '?' }),
                target,
              }
              break
            }
            // 第三步：归档成功后再从主轨删除
            const removed = store.remove(target, match, exec.agent)
            if (!removed.ok) {
              result = {
                ok: false,
                message: mt('msg.archivePartial', { total: appended.total, detail: removed.message }),
                target,
              }
              break
            }
            result = {
              ok: true,
              message: mt('msg.archivedDone', { target, total: appended.total }),
              target,
            }
            break
          }
          case 'expand': {
            // 渐进式披露：按 ID 加载 key 轨条目全文
            if (target !== 'key' && target !== 'memory' && target !== 'user') {
              result = { ok: false, message: mt('msg.expandKeyOnly'), target }
              break
            }
            if (!args.id) {
              result = { ok: false, message: mt('msg.expandNeedsId'), target }
              break
            }
            if (target !== 'key') {
              // 全局轨（memory/user）摘要注入的取全文路径（2026-09-27）：与 key 轨同一
              // id 规则——[id:xxxx] 优先，缺身份证时用 legacyIdFor 派生。
              const globalPool = store.entriesOf(target)
              const globalHit = globalPool.find((e) => e.includes('[id:' + args.id + ']') || legacyIdFor(e) === args.id)
              if (!globalHit) {
                result = { ok: false, message: mt('msg.expandNotFound', { id: args.id }), target }
                break
              }
              result = { ok: true, message: mt('msg.expandFullText'), target, entries: [stripEntrySummary(stripEntryId(globalHit))] }
              break
            }
            const cwd = scopedCwd
            if (!cwd) {
              result = { ok: false, message: mt('msg.expandNeedsCwd'), target }
              break
            }
            const keyAgent = { session: { header: { cwd } } }
            // 分支作用域过滤（审查修复）：与快照注入/key 轨 list 同一规则——
            // 只有当前分支可见的条目（无标记=全部 + [branch:…] 含当前分支）
            // 才能 expand，防止分支 A 的会话 expand 出仅限分支 B 的条目。
            const branch = config.keyBranchFilter !== false ? gitBranch(cwd) : undefined
            let keyEntries = store.entriesOf('key', keyAgent)
            if (branch !== undefined) {
              keyEntries = keyEntries.filter((entry) => {
                const scope = parseEntryBranches(entry)
                return scope === null || scope.includes(branch)
              })
            }
            const found = keyEntries.find(e => e.includes(`[id:${args.id}]`) || legacyIdFor(e) === args.id)
            if (!found) {
              result = { ok: false, message: mt('msg.expandNotFound', { id: args.id }), target }
              break
            }
            result = {
              ok: true,
              message: mt('msg.expandFullText'),
              target,
              entries: [stripEntrySummary(stripEntryId(found))],
            }
            break
          }
          default:
            result = { ok: false, message: mt('msg.unknownAction', { action }), target }
        }
      } catch (error) {
        // e.g. project memory without a session cwd
        result = { ok: false, message: error?.message ?? String(error), target }
      }
      return result
    },
  }
}


/**
 * 构建 COI 任务注入的记忆上下文文本（与 DSH 会话注入同源同规则）：
 *   长期记忆 + 用户档案（所有任务注入）；项目关键记忆仅在有 cwd 时注入，
 *   且按 git 分支过滤（与 keyBranchFilter 一致：只注入无标记或覆盖当前
 *   分支的条目）。**不注入 AGENTS.md**（用户决策：DSH 的每轮纪律/开发规则
 *   只约束 DSH 主模型，不应强加给外部 COI）。项目日志/每日日志不注入
 *   （流水太长，与 DSH 快照策略一致）。
 *   tracks 可只取部分轨（'memory'/'user'/'key' 子集，COI 调度由 AI 经
 *   injectTracks 自主选择）；缺省=全部三轨。
 *   excludeDshOnly：true = 跳过带「仅 DSH」标记（[dsh-only]）的条目——
 *   这些条目只适用于 DSH 自身（DSH 纪律/规则/架构类事实），外部执行器
 *   不必遵循 DSH 规则，注入只会让它们困惑。COI 调度注入时传 true；DSH
 *   自身快照注入不传（标记条目照常注入 DSH）。
 * @param {MemoryStore} store - 记忆 store。
 * @param {object} [opts] - { cwd, branch, tracks, excludeDshOnly }。
 * @returns {string} 拼接好的上下文文本（无内容返回空串）。
 */
export function buildMemoryContext(store, { cwd, branch: declaredBranch, tracks, excludeDshOnly } = {}) {
  // tracks 缺省=全部三轨（兼容快照等既有调用方）；COI 调度时由 AI 经
  // injectTracks 参数自主选择（scope 与注入无关，任何层级都能选轨注入）
  const want = (track) => tracks === undefined || tracks.includes(track)
  // 「仅 DSH」标记过滤：excludeDshOnly=true（外部执行器注入）时整条跳过
  // 带 [dsh-only] 的条目；DSH 自身注入（false/缺省）原样保留
  const dshOnlySafe = (entries) => (excludeDshOnly ? entries.filter((entry) => !parseEntryDshOnly(entry)) : entries)
  const parts = []
  if (want('memory')) {
    const memoryEntries = dshOnlySafe(store.entriesOf('memory'))
    if (memoryEntries.length > 0) parts.push(`${st('ctx.memoryGlobal')}\n${memoryEntries.join('\n')}`)
  }
  if (want('user')) {
    const userEntries = dshOnlySafe(store.entriesOf('user'))
    if (userEntries.length > 0) parts.push(`${st('ctx.userProfile')}\n${userEntries.join('\n')}`)
  }
  if (want('key') && cwd) {
    const keyAgent = { session: { header: { cwd } } }
    let keyEntries = dshOnlySafe(store.entriesOf('key', keyAgent))
    // 分支过滤：优先用任务声明的分支（scope=project 可挂 branch，如
    // feat/tag-question-paper）；任务未声明时回退到 cwd 目录当前 checkout
    // 的分支（git branch --show-current，与 DSH 会话注入同规则）。非 git
    // 仓库/获取失败 → 全部注入。
    const branch = declaredBranch ?? gitBranch(cwd)
    if (branch !== undefined) {
      keyEntries = keyEntries.filter((entry) => {
        const scope = parseEntryBranches(entry)
        return scope === null || scope.includes(branch)
      })
    }
    if (keyEntries.length > 0) {
      const head = branch !== undefined ? st('ctx.keyWithBranch', { branch }) : st('ctx.keyPlain')
      // 展示剥离：身份证 [id:…] 不注入（审查 P1-5：COI/外部执行器出口）
      // 展示剥离：身份证 + 摘要标记（与 DSH 快照全量注入同规则；正文完整时
      // [summary:…] 是仅供摘要模式用的元数据，不注入外部执行器）
      parts.push(`${head}\n${keyEntries.map((entry) => stripEntrySummary(stripEntryId(entry))).join('\n')}`)
    }
  }
  return parts.join('\n\n')
}

/**
 * The plugin entrypoint.
 * @param {object} ctx - the plugin context (`tools`, `systemPrompt` injected).
 * @param {object} [rawConfig] - raw cordis config.
 */
export function apply(ctx, rawConfig = {}) {
  const config = resolveConfig(rawConfig)
  // 同源校验白名单：11 个模块的 HTTP handler 共用这一份（handler 内免参读取）。
  setTrustedHosts(config.trustedHosts)
  // 宿主准入（DSH Connection 服务）：维护口径要求插件路由接入官方准入检查。
  // 这里用 ctx.get 探测而不是写进 inject —— CLI 等没有 web 宿主的场景不该因此不装配。
  // 拿不到（旧宿主 / 非 web 宿主）时 setConnection(null)，只保留插件自己的回环校验。
  try {
    setConnection(ctx.get?.('connection') ?? null)
  } catch {
    setConnection(null)
  }
  // Host-side locale (English support): resolve once at boot from the DSH
  // Language preference (default 'en' when unset), then follow live changes
  // through the settings commit event. Getter-based tool descriptions and
  // snapshot builders read the active locale per call, so a flip takes
  // effect on the next model request / injected turn without re-registering
  // anything. The 'locale' namespace belongs to DSH's own locale plugin —
  // we only read it here and never write to it.
  //
  // 2026-09-28（DSH 0.2.0 适配）：宿主把 settings 服务的 get() 移除、改为
  // describe()，并把提交事件从 'settings/updated' 改名为
  // 'settings/document-updated'。两个事件名都订阅（未知事件名在 cordis 里
  // 只是永不触发，不会报错），读值统一走 settings-compat 的版本兼容层，
  // 于是新老宿主都能就地跟随语言切换。
  setLocale(resolveLocale(ctx))
  ctx.effect(() => {
    const settings = ctx.get('settings')
    if (!hasSettingsRead(settings)) return () => {}
    const disposers = SETTINGS_CHANGE_EVENTS.map((event) => ctx.on(event, (ns) => {
      if (ns === 'locale') setLocale(resolveLocale(ctx))
    }))
    return () => { for (const dispose of disposers) dispose() }
  }, 'dsh-memory-evolve: locale watcher')
  // #5 快照合并窗口的 tracker（声明提前：store 的 onWrite 回调在写入时引用它，
  // 而 tracker 本身要等 runtime 初始化后再创建）。
  let consolidation = null
  const store = new MemoryStore(config.memoryDir, {
    ...config,
    // 记忆同步接线（施工图 §4.2/§6）：entryIdMode 随 syncEnabled 动态开关
    // （syncCtrl.sync() 里同步）；projectDirResolver 让 sync 项目（迁移到
    // projectId 目录后）的 store 读写定位到新目录，未启用项目回退原逻辑。
    entryIdMode: config.syncEnabled ? 'on' : 'off',
    projectDirResolver: makeProjectDirResolver(config),
    // 有效工作目录（issue #106）：project/key 的桶、[git 分支] 标注都走它，
    // 子代理 / pinned workspace 的执行会话才算落对项目。
    cwdResolver: createCwdResolver(ctx),
    maxEntriesPerFile: config.maxEntriesPerFile,
    backupKeep: config.backupKeep,
    onWrite: (target, agent) => consolidation?.noteWrite?.(agent, target),
  })
  const archive = new ArchiveStore(config.memoryDir, { projectDirResolver: makeProjectDirResolver(config) })
  const queue = new SuggestionQueue(config.suggestionsFile)
  const todoStore = new TodoStore(config.memoryDir, makeProjectDirResolver(config))
  const stateFile = resolve(config.stateFile ?? join(config.memoryDir, 'plugin-state.json'))
  // 会话别名共享存储（aliases.json 单实例）：api 路由（/api/aliases）与
  // de_session rename 共用，避免多实例内存缓存互覆写
  const aliasStore = new AliasStore(config.memoryDir)

  // Runtime configuration: cordis config (static defaults) overlaid with the
  // persisted state file, which the Web settings panel updates live.
  const state = loadState(stateFile)
  const runtime = { ...config }
  // 记忆同步模块引用（声明提前：installApi 的 deps 对象在 apply 前部构造，
  // 而 syncCtrl 在尾部装配——TDZ 约束，2026-08-11 实测）
  let syncDispose = null
  let syncStatusRef = null
  let syncOpsRef = null
  for (const key of RUNTIME_KEYS) {
    if (state[key] !== undefined) runtime[key] = state[key]
  }
  const getRuntime = () => runtime
  // #5 快照合并窗口：memory/user/key 写入计数，整理期间快照降级为静态短提示。
  consolidation = createConsolidationTracker({ getConfig: getRuntime })
  // Review turn counter: created once, shared by the snapshot (due warning)
  // and the memory_review_status tool. Zero-cost when review is disabled
  // (the settled listener returns early unless reviewEnabled).
  const counter = reviewTurnCounter(ctx, getRuntime)
  // 写入看门狗计数器（2026-08-31）：按会话统计"连续完成多少个用户回合
  // 未写 daily/project"（subagent 不计）；快照在缺口达到 writeGuardThreshold
  // 时注入置顶提醒（renderSnapshot），memory 工具 addOne 写入成功即归零。
  // 与 counter 同款一次性创建、全局共享；perTurnWriteGuard 关闭时计数器
  // 早退（零成本），提醒渲染也独立复查开关（两半各自安全降级）。
  const writeGap = writeGapCounter(ctx, () => getRuntime().perTurnWriteGuard !== false)
  const updateRuntime = (patch) => {
    const entries = Object.entries(patch)
    for (const [key, value] of entries) validateRuntimePatch(key, value)
    const nextState = { ...state, ...patch }
    const nextRuntime = { ...runtime, ...patch }
    saveState(stateFile, nextState)
    Object.assign(state, nextState)
    Object.assign(runtime, nextRuntime)
    return { ...runtime }
  }

  // 3. In-turn review tools are one runtime-controlled capability. Register
  // and dispose the pair together so the snapshot never advertises a review
  // workflow with only half of its tools available.
  let reviewToolsDispose = null
  const reviewCtrl = {
    sync(desired = runtime.reviewEnabled === true) {
      const enabled = desired === true
      if (enabled && reviewToolsDispose === null) {
        reviewToolsDispose = ctx.effect(() => {
          let suggestDispose = null
          let dueDispose = null
          try {
            dueDispose = installReviewDueReminder(ctx, { getConfig: getRuntime, counter })
            suggestDispose = ctx.tools.register(suggestToolDefinition(config, queue, () => getRuntime().todoEnabled !== false))
            const statusDispose = ctx.tools.register(reviewStatusTool(getRuntime, counter))
            return () => { try { statusDispose() } finally { suggestDispose(); dueDispose?.() } }
          } catch (error) {
            suggestDispose?.()
            dueDispose?.()
            throw error
          }
        }, 'dsh-memory-evolve: review tools')
      } else if (!enabled && reviewToolsDispose !== null) {
        const dispose = reviewToolsDispose
        reviewToolsDispose = null
        dispose()
      }
    },
  }

  // 2d. Local document search (search_local_docs): default OFF — the tool is
  // registered only while the runtime switch is on, so a disabled tool never
  // appears in the model's tool list (and its schema stays out of the prompt).
  // updateRuntime 联动：Web 设置面板 / slash 命令切换后即时注册或注销。
  const searchDocsCtrl = createSearchDocsController(ctx, config, getRuntime)
  const applyRuntimePatch = (patch) => {
    // Stage the tool transition before committing the settings patch. A tool
    // registration failure leaves every runtime/persisted key untouched; a
    // persistence failure restores the previous tool surface.
    const previousReviewEnabled = runtime.reviewEnabled === true
    const desiredReviewEnabled = Object.hasOwn(patch, 'reviewEnabled')
      ? patch.reviewEnabled
      : previousReviewEnabled
    if (Object.hasOwn(patch, 'reviewEnabled')) validateRuntimePatch('reviewEnabled', patch.reviewEnabled)
    let next
    try {
      reviewCtrl.sync(desiredReviewEnabled)
      next = updateRuntime(patch)
    } catch (error) {
      try {
        reviewCtrl.sync(previousReviewEnabled)
      } catch (rollbackError) {
        throw new AggregateError([error, rollbackError], 'dsh-memory-evolve: 运行时设置失败且审查工具回滚不完整')
      }
      throw error
    }
    notifyCtrl.sync() // 渠道通知随 notifyEnabled 即时安装/卸载（先于 COI——COI 依赖其 sendChannelNotify 回调）
    channelSendCtrl.sync() // 渠道直发随 channelSendEnabled 即时安装/卸载（独立开关，与 notify 互不影响）
    sessionImageCtrl.sync() // 本会话图片查询随 sessionImageQueryEnabled 即时安装/卸载（独立开关）
    searchDocsCtrl.sync()
    todoCtrl.sync() // 待办能力随 todoEnabled 即时注册/注销（dtodo 工具；数据与同步轨不动）
    coiCtrl.sync() // COI 模块随 coiEnabled 即时安装/卸载
    broadcastCtrl.sync() // 会话广播随 broadcastEnabled 即时安装/卸载
    sessionSearchCtrl.sync() // 会话搜索随 sessionSearchEnabled 即时安装/卸载
    sessionCtrl.sync() // 会话编排随 sessionEnabled 即时安装/卸载（曾漏掉导致开关打开工具不注册）
    promptsCtrl.sync() // 提示词模块随 promptsEnabled 即时安装/卸载
    modelsCtrl.sync() // 模型配置随 modelsEnabled 即时安装/卸载
    uiSettingsCtrl.sync() // DSH UI 设置随 uiSettingsEnabled 即时安装/卸载
    bookmarkCtrl.sync() // 会话书签随 bookmarkEnabled 即时安装/卸载
    syncCtrl.sync() // 记忆同步随 syncEnabled 即时安装/卸载（含 store.entryIdMode 动态切换）
    advisorCtrl.sync() // Advisor 评审随 advisorEnabled 即时安装/卸载（运行中键变化走 reconfigure）
    canvasCtrl.sync() // 无限画板随 canvasEnabled 即时安装/卸载（de_canvas 工具 + HTTP API）
    return next
  }

  // 1. Memory snapshot injection (frozen-ish: live reads, change-detected
  //    materialization keeps the cache prefix stable).
  if (config.injectMemory) {
    ctx.effect(() => {
      try {
        return ctx.systemPrompt.context({
          name: 'memory:snapshot',
          order: config.snapshotOrder,
          text: (context) => {
            const runtime = getRuntime()
            // 记忆同步无快照状态行（2026-08-13 用户拍板：AI 不参与同步，见
            // renderSnapshot 内注释）
            return renderSnapshot(runtime, store, context.agent, counter, ctx.sessionTitle, writeGap, consolidation)
          },
        })
      } catch (error) {
        // 幂等保护（issue #23）：DSH 0.1.x 的 loader 曾把插件在无 scope 标签的
        // ctx 上装配两次，system-prompt 的 global 层同名重复插入会抛
        // "already registered"（该层本就该只有一份注册，DSH 报错文案也提示应走
        // per-agent 注册）。命中重复时跳过并告警，避免整个 apply 失败连带
        // 快照注入失效 + /memory-evolve/api/* 404；其余异常照抛。
        if (error instanceof Error && error.message.includes('already registered')) {
          console.warn('[memory-evolve] memory:snapshot 已注册，跳过重复注册（issue #23 幂等保护）')
          return () => {}
        }
        throw error
      }
    }, 'dsh-memory-evolve: memory snapshot')
  }

  // 1b. Recall layer: runs on the required pre-step path for direct user
  //     messages, appends at most a budgeted excerpt message, and writes one
  //     trace line per retrieval (including zero-hit turns). It stays out of
  //     memory:snapshot so per-turn excerpts never re-materialize the full
  //     multi-kilobyte snapshot.
  if (config.injectMemory && config.recallEnabled !== false) {
    installRecallHook(ctx, {
      getConfig: () => getRuntime(),
      store,
      shouldSkip: (agent) => shouldSkipMemorySnapshot(effectiveCwdOf(store, agent)),
    })
  }

  // 2. The memory tool (always registered; subagent writes are gated).
  ctx.effect(() => ctx.tools.register(memoryTool(ctx, config, store, queue, getRuntime, archive, writeGap)), 'dsh-memory-evolve: memory tool')

  // 2b. The skill management tool (always registered: useful in ordinary
  //     sessions too — "把这个流程做成技能" — and required by the review
  //     subagent for the skill track).
  ctx.effect(() => ctx.tools.register(skillManageTool(ctx, config)), 'dsh-memory-evolve: skill tool')

  // 2c. The todo capability（todoEnabled 运行时开关）：控制器只负责工具注册；
  // 存储刻意留在控制器外——禁用完全可逆，不触碰既有待办数据文件，也不
  // 影响独立的同步轨；重新启用即刻恢复。
  const todoCtrl = createTodoController(ctx, config, getRuntime, todoStore)

  // 3. In-turn review (opt-in): the live runtime value is the sole authority
  // for both the snapshot instructions and the paired tool surface.
  reviewCtrl.sync()

  // 3b. 模型配置模块（de_models 工具 + 「模型设置」Tab 数据面）：**独立
  //     子模块**，与其他模块同款独立开关 modelsEnabled（默认关）。开启时
  //     注册 de_models 工具 + 提供 /api/models 数据；关闭时工具注销、
  //     API 返回"未启用"（配置数据 models.json 保留）。开关在「设置」Tab
  //     的「配置」里切换（applyRuntimePatch sync 链即时生效）。
  let modelsDispose = null
  let modelsStore = null
  const modelsCtrl = {
    sync() {
      const enabled = runtime.modelsEnabled === true
      if (enabled && modelsDispose === null) {
        const installed = installModels(ctx, config)
        modelsDispose = installed.dispose
        modelsStore = installed.store
      } else if (!enabled && modelsDispose !== null) {
        modelsDispose()
        modelsDispose = null
        modelsStore = null
      }
    },
  }
  modelsCtrl.sync()

  // 4. Web API: the settings panel's data surface (web-only service; the
  //    plugin still loads on surfaces without httpServer).
  ctx.inject(['webServer'], (webCtx) => {
    // 版本检测与更新模块（lib/update.js，一期）：模块级单例——runningTag
    // 只在进程首次创建时探测；注入回调重跑（热装配/fiber 重放）复用同一
    // 实例，不会误清更新后的"等待重启"提示（CodeX 复审 P0-4）。
    // restartRequired 为派生语义（runningTag !== localTag），无需 init
    // 清除步骤。状态文件回退目录用 memoryDir。
    const updateOps = getUpdateChecker({ fallbackDir: config.memoryDir })
    // 发布版本只读检查（lib/release-check.js，v0.4.0）：包安装（市场 /
    // `dsh plugin add`）的目录里没有 .git，updateOps 只能报 unsupported；
    // 这条通道单独查 GitHub Releases，让「有没有新版」对所有安装形态都可见。
    // 它只读、缓存 24h、失败静默，不参与任何升级动作。
    const releaseOps = getReleaseChecker({
      stateDir: config.memoryDir ?? join(homedir(), '.dsh'),
      packageJsonPath: join(dirname(dirname(fileURLToPath(import.meta.url))), 'package.json'),
    })
    // 启动后台静默检测（稳定版复审 P0-10）：badge 数据源是只读缓存，
    // 若用户从不打开版本页，检测永不触发、红点永不出现（卖点自锁）——
    // 插件启动时在后台跑一次 status()（fire-and-forget，不阻塞启动）。
    // status 自带 24h 成功 TTL + 30min 失败退避 + single-flight，多设备/
    // 多实例不会反复打远端；结果落缓存，设置 Tab 红点与版本页自动就位。
    void updateOps.status().catch(() => { /* 静默：检测失败不打扰启动 */ })
    // 发布检查同样后台跑一次（24h TTL + 单飞 + 失败静默）；包安装用户的
    // 红点完全依赖这条通道。
    void releaseOps.status().catch(() => { /* 静默：断网不影响启动 */ })
    const resolveReveal = (target) => resolveRevealTarget(config, target)
    // Open a path with the platform's reveal command; WSL/Linux falls back
    // from xdg-open to wslview so a missing xdg-utils does not silently
    // swallow the click. Rejects with a user-visible message when nothing
    // is available. Linux/WSL: xdg-open → wslview → explorer.exe (WSL ships
    // explorer.exe + wslpath even where wslu's wslview cannot be installed).
    // 打开/定位路径（issue 反馈：面板「打开文件」点了没反应）。
    // 动作拆成 open / select / notepad 三种显式模式：Windows 上 .md 常常没有
    // 默认程序，explorer <文件> 会静默退出，所以无关联时改走记事本（见
    // lib/reveal.js 的说明），并把「实际做了什么」回给面板，避免假成功。
    const revealPath = (path, mode = 'open') => new Promise((resolve, reject) => {
      const plan = planReveal(path, mode)
      const spawnPlan = (planToRun, fallback) => {
        const child = spawn(planToRun.command, planToRun.args, { stdio: 'ignore', windowsHide: true })
        child.on('error', () => fallback())
        child.on('spawn', () => resolve({ kind: planToRun.kind, reason: planToRun.reason ?? null }))
      }
      spawnPlan(plan, () => {
        // WSL 里的 explorer.exe 兜底；其余平台直接报错，别静默吞掉点击。
        if (process.platform !== 'win32') {
          const fallback = { command: 'explorer.exe', args: [toWindowsPath(path)], kind: 'open' }
          spawnPlan(fallback, () => reject(new Error('没有可用的打开命令（Linux/WSL 请安装 xdg-utils，或使用 Windows 自带的 explorer.exe）')))
          return
        }
        reject(new Error(plan.kind === 'notepad'
          ? '记事本启动失败，请改用「在文件夹中显示」'
          : '打开命令启动失败，请改用「在文件夹中显示」'))
      })
    })
    webCtx.effect(() => installApi(webCtx, {
      store, archive, queue, todoStore, getRuntime, updateRuntime: applyRuntimePatch, resolveRevealTarget: resolveReveal, resolveRevealPath: (p) => resolveRevealPath(config, p), revealPath,
      // 面板内预览：宿主自己读文件、自己渲染，不依赖系统默认程序是否安装。
      readConfinedPath: (p) => readConfinedFile(config, p),
      config,
      // 共享别名存储实例（aliases.json 单实例：api 路由与 de_session rename
      // 共用同一内存缓存，避免多实例互覆写；api.js 缺省自建）
      aliases: aliasStore,
      resolveCwd: (sessionId) => ctx.get('agents')?.get?.(sessionId)?.session?.header?.cwd,
      // 记忆同步状态（/memory-evolve/memory-sync/status）：syncEnabled 时由
      // syncCtrl 提供，否则恒未启用
      syncStatus: (cwd) => (syncStatusRef ? syncStatusRef(cwd) : { enabled: false, initialized: false }),
      // 记忆同步 UI 操作（/memory_sync 命令组的 API 化：setup/sync/off/
      // resolve/conflicts/migrate——记忆同步 Tab 用）
      syncOps: syncOpsRef ?? {
        setup: async () => ({ kind: 'error', text: translate(MISC_DICT, 'misc.syncNotReady', undefined, getLocale()) }),
        sync: async () => ({ kind: 'error', text: translate(MISC_DICT, 'misc.syncNotReady', undefined, getLocale()) }),
        off: () => ({ kind: 'error', text: translate(MISC_DICT, 'misc.syncNotReady', undefined, getLocale()) }),
        resolve: async () => ({ kind: 'error', text: translate(MISC_DICT, 'misc.syncNotReady', undefined, getLocale()) }),
        conflicts: () => [],
        migrate: () => null,
      },
      // 模型配置模块：store（models.json 读写）+ 快照聚合（供应商/模型/
      // 思考等级/备注/enabled 一站式返回给「模型设置」Tab 与外部查询）；
      // 模块未启用（modelsEnabled=false）时 store 为 null，API 拒绝访问。
      modelsStore,
      buildModelsSnapshot: () => buildModelsSnapshotAsync(ctx, modelsStore),
      // 版本检测与更新（/api/update/status、/api/update、badge.update 字段）
      updateOps,
      // 发布版本只读检查（包安装形态下「有没有新版」的唯一来源）
      releaseOps,
    }), 'dsh-memory-evolve: web api')
  })

  // 5. Skills manager (merged from the standalone dsh-skill-browser plugin):
  //    browse/search/disable skills + custom skill dirs, served under the
  //    original /skills-manager prefix so the browser client is unchanged.
  //    The disabled list migrates once from the standalone plugin's state.
  installSkillsManager(ctx, {
    stateFile: join(config.memoryDir, 'skills-state.json'),
    // issue #4：技能 Tab 的项目技能扫描按「当前会话 cwd」定位（与 /api/memory
    // 各接口同款模式），不再固定回退到 workspace.list()[0]；客户端请求带
    // sessionId，服务端据此解析会话工作目录。
    resolveCwd: (sessionId) => ctx.get('agents')?.get?.(sessionId)?.session?.header?.cwd,
  })

  // 6. Commands: the review command works even with review off (users may
  //    want to inspect/clean leftover suggestions). Registered when the
  //    commands service exists.
  ctx.inject(['commands'], (cmdCtx) => {
    cmdCtx.commands.register(reviewCommand(config, store, todoStore, archive, queue, () => getRuntime().todoEnabled !== false))
    cmdCtx.commands.register(searchDocsCommand(config, {
      status: () => searchDocsCtrl.status(),
      setEnabled: (enabled) => applyRuntimePatch({ searchDocsEnabled: enabled }),
    }))
  })

  // 7.4 通知模块（de_notify + web 站内通知）：2026-08-13 用户拍板把「渠道通知」
  //     与「web 通知」合并为**通知模块**——notifyEnabled 一个开关同时启用两者：
  //     de_notify 工具（手动触发，channels 含 feishu/qq/weixin/wecom/web/all）
  //     + web 站内通知（落盘存储 + 网页右上角铃铛）。sendChannelNotify ref 供
  //     COI 调度模块（coiNotifyChannels 自动通知）松耦合桥接——未启用时 ref
  //     为 null，COI 侧静默跳过。webStore ref 供直发模块复用（发 web 落盘）。
  let notifyDispose = null
  let notifySendRef = null
  let notifyWebStoreRef = null
  let channelSendDispose = null
  let channelSendWebStoreRef = null

  // 7.4.1 渠道直发（de_channel_send）：**独立子模块**（与通知模块同一家族但
  //     语义独立——直发 vs 通知，开关粒度独立）。channelSendEnabled 独立开关
  //     （默认**开**，用户拍板要的功能开箱即用）：开启时注册 de_channel_send
  //     工具（channels 同样含 web——直发也能发到网页站内）。与 notifyEnabled
  //     互不影响，但发 web 依赖通知模块的 webStore（notify 未开时 webStore 为
  //     null，发 web 如实报「渠道未启用」）。
  //     ⚠️ channelSendCtrl 定义在 notifyCtrl 之前：notifyCtrl.sync 会重装直发
  //     （web 存储就绪/释放时），引用 channelSendCtrl 必须已初始化（防 TDZ）。
  const channelSendCtrl = {
    sync() {
      const enabled = runtime.channelSendEnabled === true
      if (enabled) {
        // webStore 引用变化时重装：execute 闭包捕获了旧 webStore（发 web 的
        // 落盘目标变了），须 dispose 后重装刷新绑定。
        if (channelSendDispose === null || channelSendWebStoreRef !== notifyWebStoreRef) {
          if (channelSendDispose !== null) channelSendDispose()
          channelSendDispose = installChannelSend(ctx, { webStore: notifyWebStoreRef, channelSendRoots: config.channelSendRoots }).dispose
          channelSendWebStoreRef = notifyWebStoreRef
        }
      } else if (channelSendDispose !== null) {
        channelSendDispose()
        channelSendDispose = null
        channelSendWebStoreRef = null
      }
    },
  }

  // 通知发送方显示名解析（web 铃铛列表用）：别名优先 → 会话名称（sessionTitle
  // 服务实时取，用户可见的左侧列表标题）→ 短 ID 兜底。sessionId 空 = 系统自动。
  // ⚠️ 2026-08-14 防御加固：sessionTitle.get(session) 读 session.events，
  // 传 undefined 会崩（可选链不保护参数）——先判 agent?.session 存在。
  const resolveNotifySenderName = (sessionId) => {
    if (!sessionId) return 'system'
    const alias = aliasStore?.get?.(sessionId)
    if (alias) return alias
    const agent = ctx.get('agents')?.get?.(sessionId)
    const title = agent?.session ? (ctx.sessionTitle?.get?.(agent.session)?.title ?? null) : null
    if (title) return title
    return String(sessionId).slice(0, 8)
  }

  const notifyCtrl = {
    sync() {
      const enabled = runtime.notifyEnabled === true
      if (enabled && notifyDispose === null) {
        const installed = installNotify(ctx, { memoryDir: config.memoryDir, resolveSenderName: resolveNotifySenderName, channelSendRoots: config.channelSendRoots })
        notifyDispose = installed.dispose
        notifySendRef = installed.sendChannelNotify
        notifyWebStoreRef = installed.webStore
        // web 存储就绪：若直发已启用，重装它拿到 webStore（发 web 才能落盘）。
        channelSendCtrl.sync()
      } else if (!enabled && notifyDispose !== null) {
        notifyDispose()
        notifyDispose = null
        notifySendRef = null
        notifyWebStoreRef = null
        // web 存储释放：若直发仍启用，重装它失去 webStore（发 web 报未启用）。
        channelSendCtrl.sync()
      }
    },
  }
  notifyCtrl.sync()
  channelSendCtrl.sync()

  // 7.4.2 本会话图片查询（de_session_images）：**独立子模块**（2026-08-11 P1
  //     任务——与渠道发送同一家族但语义独立：列出当前会话最近的图片引用，
  //     AI 先查再发；独立开关 sessionImageQueryEnabled（默认关），不借
  //     channelSendEnabled/notifyEnabled 的开关——2026-08-08 用户纪律）。
  //     依赖 DSH 260810+ 快照的 attachments 服务与 agents 服务（agents 已
  //     声明式注入）；260809 及更早进程查询会如实报错（attachments 缺失）。
  let sessionImageDispose = null
  const sessionImageCtrl = {
    sync() {
      const enabled = runtime.sessionImageQueryEnabled === true
      if (enabled && sessionImageDispose === null) {
        sessionImageDispose = installSessionImages(ctx).dispose
      } else if (!enabled && sessionImageDispose !== null) {
        sessionImageDispose()
        sessionImageDispose = null
      }
    },
  }
  sessionImageCtrl.sync()

  // 6.5 内置技能同步（issue #58）：适配器使用指南的源头在插件包 `skills/`，
  //     启动时同步到技能库（`~/.agents/skills`）——默认启用、技能管理 Tab 可
  //     禁用、随插件升级更新（x-version 门控，用户编辑受保护）。
  //     **只受 coiSyncSkills 控制，与 coiEnabled 无关**：此前这个调用点在
  //     `installCoi()` 内，而 `installCoi` 由 coiEnabled 门控（默认 false），
  //     于是默认配置下内置技能永远不会进技能库——与 §7.5 broadcast 当初
  //     "独立子模块挂在 COI 下拆不开"是同款事故。
  //     同步失败不阻断启动（syncBuiltinSkillsIfEnabled 内部收口并 warn）。
  syncBuiltinSkillsIfEnabled(config)

  // 7. COI 调度模块（de_coi 工具/命令/API）：统一调度 kimi/codex/grok/hermes
  //    等 CLI 代理。模块边界：lib/coi/* 独立目录，只通过 memoryStore.add
  //    这一个薄接口沉淀摘要；未来拆独立插件时替换该回调即可。
  //    coiEnabled 为运行时开关（默认禁用）：开启时安装（工具/命令/API 注册、
  //    任务数据目录复用），关闭时整体卸载；Web Tab 在刷新后随 API 探测出现/隐藏。
  let coiDispose = null
  const coiCtrl = {
    sync() {
      const enabled = runtime.coiEnabled === true
      if (enabled && coiDispose === null) {
        const installed = installCoi(ctx, config, {
          memoryStore: store,
          resolveCwd: (sessionId) => ctx.get('agents')?.get?.(sessionId)?.session?.header?.cwd,
          // 记忆上下文注入（读 memory/user/key；tracks 由 AI 经 injectTracks
          // 自主选择）。excludeDshOnly=true：跳过带 [dsh-only] 标记的条目——
          // 外部执行器不是 DSH，不必遵循 DSH 纪律/规则，注入只会让其困惑
          memoryContext: ({ cwd, branch, tracks }) => buildMemoryContext(store, { cwd, branch, tracks, excludeDshOnly: true }),
          // 渠道通知回调（coiNotifyChannels 自动通知）：notify 模块未启用时
          // ref 为 null → 可选链返回 undefined，COI 侧静默跳过
          sendChannelNotify: (opts) => notifySendRef?.(opts),
        })
        coiDispose = installed.dispose
      } else if (!enabled && coiDispose !== null) {
        coiDispose()
        coiDispose = null
      }
    },
  }
  coiCtrl.sync()

  // 7.5 会话广播（de_broadcast）：**独立子模块**（用户拍板：明显独立的
  //     子模块不挂在别的模块下，曾跟随 coiEnabled 是事故）。broadcastEnabled
  //     独立开关（默认关）：开启时安装（de_broadcast 工具注册 + prune
  //     定时器 + 快照「会话广播」段 + 会话头部复制会话 ID 按钮），关闭时
  //     整体卸载；存储独立目录 broadcastDataDir（<memoryDir>/broadcast）。
  //     storeRef 供会话编排模块（de_session spawn 加房间）松耦合桥接——
  //     广播未启用时返回 undefined，编排模块只提示不阻断。
  //     7.55 工作区冲突协调（ws-coord）是**广播模块的子功能组**（用户拍板
  //     2026-08-09：语义上属于"通知的一部分"，归入广播，不做独立模块）：
  //     wsCoordEnabled 子开关（默认关），**依赖广播大开关**（广播关 =
  //     wsCoord 全部不注册）；开启时安装锁存储 + de_ws_* 工具 + 事件监听
  //     （fs/observed 自动登记 / pre-execute 冲突检测 / post-execute 软模式
  //     警告 / turn-stopping 释放），存储独立子目录 <broadcastDataDir>/ws-coord/，
  //     代码独立装配单元（installWsCoord）——防 08-08「广播挂 COI 拆不开」
  //     事故重演，将来若要拆出成本低。
  let broadcastDispose = null
  let broadcastStoreRef = null
  let wsCoordDispose = null
  const wsCoordCtrl = {
    sync() {
      // 子开关依赖广播大开关：broadcastEnabled 关 = wsCoord 不注册
      const enabled = runtime.wsCoordEnabled === true && broadcastDispose !== null
      if (enabled && wsCoordDispose === null) {
        const installed = installWsCoord(ctx, config, { broadcastStore: broadcastStoreRef })
        wsCoordDispose = installed.dispose
      } else if (!enabled && wsCoordDispose !== null) {
        wsCoordDispose()
        wsCoordDispose = null
      }
    },
  }
  const broadcastCtrl = {
    sync() {
      const enabled = runtime.broadcastEnabled === true
      if (enabled && broadcastDispose === null) {
        const installed = installBroadcast(ctx, config)
        broadcastDispose = installed.dispose
        broadcastStoreRef = installed.store
        // 广播装好后同步 wsCoord（wsCoordEnabled 已开时随广播一起装）
        wsCoordCtrl.sync()
      } else if (!enabled && broadcastDispose !== null) {
        // 广播卸载时 wsCoord 一并卸载（先子后父，依赖顺序）
        if (wsCoordDispose !== null) {
          wsCoordDispose()
          wsCoordDispose = null
        }
        broadcastDispose()
        broadcastDispose = null
        broadcastStoreRef = null
      }
    },
  }
  broadcastCtrl.sync()

  // 7.55 会话编排（de_session）：**独立子模块**（与广播同一纪律——独立
  //      领域不挂别的模块下）。sessionEnabled 独立开关（默认关）：开启时
  //      注册 de_session 工具（spawn 新建会话 / wake 唤醒已有会话 /
  //      status/list 查状态），关闭时整体卸载（并清理本模块 spawn 出的
  //      live agent，用户自己的会话不受影响）；存储独立目录
  //      sessionDataDir（<memoryDir>/session-orch）。依赖 DSH agents 服务，
  //      仅同进程会话可唤醒；spawn 加房间经 getBroadcastStore 桥接广播。
  let sessionDispose = null
  const sessionCtrl = {
    sync() {
      const enabled = runtime.sessionEnabled === true
      if (enabled && sessionDispose === null) {
        const installed = installSession(ctx, config, {
          getBroadcastStore: () => broadcastStoreRef,
          // 共享别名存储（与 /api/aliases 同一实例，rename 改别名即时一致）
          aliasStore,
        })
        sessionDispose = installed.dispose
      } else if (!enabled && sessionDispose !== null) {
        sessionDispose()
        sessionDispose = null
      }
    },
  }
  sessionCtrl.sync()

  // 7.6 会话搜索（de_session_search）：**独立子模块**（与广播同一纪律）。
  //     sessionSearchEnabled 独立开关（默认关）：开启时注册 de_session_search
  //     工具（实时只读扫描 Codex 会话，无索引/缓存/定时器），关闭时注销。
  //     存储零依赖——不建目录不落盘，root 覆盖走静态 config.sessionSearchRoots。
  let sessionSearchDispose = null
  const sessionSearchCtrl = {
    sync() {
      const enabled = runtime.sessionSearchEnabled === true
      if (enabled && sessionSearchDispose === null) {
        const installed = installSessionSearch(ctx, config)
        sessionSearchDispose = installed.dispose
      } else if (!enabled && sessionSearchDispose !== null) {
        sessionSearchDispose()
        sessionSearchDispose = null
      }
    },
  }
  sessionSearchCtrl.sync()

  // 8. 提示词管理器（Prompt Manager）：提示词库 CRUD + 注入轨（一次性/持续
  //    N 轮/每 M 回合一次，agent/turn-stopping 回合推进）+ 快照段 + Web API。
  //    复用「写后即时注入、不打断回复」通道；未来监测注入只对接注入轨 add
  //    入口。promptsEnabled 为运行时开关（默认禁用）：开启时安装，关闭时
  //    整体卸载（快照段/事件监听/API 全部移除，存储数据保留）。
  let promptsDispose = null
  const promptsCtrl = {
    sync() {
      const enabled = runtime.promptsEnabled === true
      if (enabled && promptsDispose === null) {
        const installed = installPrompts(ctx, config)
        promptsDispose = installed.dispose
      } else if (!enabled && promptsDispose !== null) {
        promptsDispose()
        promptsDispose = null
      }
    },
  }
  promptsCtrl.sync()

  // 9. DSH UI 设置（dsh-ui-settings）：**独立子模块**（用户拍板纪律——
  //    独立领域不挂别的模块下）。对 DSH web 界面做样式级小功能（第一版：
  //    左侧会话列表「仅显示进行中」筛选 + 折叠工作区运行徽标）。纯客户端
  //    实现（CSS + DOM 增强，注入逻辑在 src/client/session-filter.ts），
  //    宿主端提供独立开关 uiSettingsEnabled（默认关）、状态探测端点
  //    GET /api/ui-settings/state（关闭时 404，客户端探测失败即不注入任何
  //    东西）与**运行中会话快照** GET /api/ui-settings/running（折叠的
  //    工作区分组不渲染会话行、DOM 计数会漏，由宿主端精确统计——
  //    agents.roots 的 status + workspace.sessionIds 归属）。开关在
  //    「设置」Tab 的「配置」里切换（applyRuntimePatch sync 链即时安装/卸载）。
  //
  // 运行中会话快照构建：遍历所有顶层 live agent（roots，即用户可见的
  // 会话），status==='running' 的按 workspace.sessionIds 归属到工作区，
  // 归属不到的合并为未分组（title=null）。groups 保持 workspace.list()
  // 顺序，客户端按行标题前缀匹配（workspace title 全局唯一）。
  //
  // ⚠️ 踩坑（2026-08-09 用户实测 bug）：workspace.list() 返回的包装对象
  // 是 { host, id, record:{...} } 结构——title/sessionIds 经**原型 getter**
  // 暴露（可读），但**没有 workspaceId getter**（真实 id 在 .id）。
  // 之前用 owner.workspaceId 做 Map key 全是 undefined → 所有组 get(undefined)
  // 命中同一个计数 → 每个工作区都显示相同的运行数。修复：**用 workspace
  // 对象引用本身做 Map key**（不依赖任何字段名），归属与取数天然一一对应。
  const buildRunningSnapshot = () => {
    const agentsSvc = ctx.get('agents')
    const workspaceSvc = ctx.get('workspaceRegistry')
    const roots = agentsSvc?.roots?.() ?? []
    const workspaces = workspaceSvc?.list?.() ?? []
    // 按 workspace 对象引用统计 running 数（sessionIds getter 精确归属）。
    const runningByWorkspace = new Map()
    let ungrouped = 0
    for (const agent of roots) {
      if (agent.status !== 'running') continue
      const sessionId = agent.session?.id
      const owner = sessionId === undefined ? undefined
        : workspaces.find((w) => (w.sessionIds ?? []).includes(sessionId))
      if (owner === undefined) ungrouped += 1
      else runningByWorkspace.set(owner, (runningByWorkspace.get(owner) ?? 0) + 1)
    }
    const groups = []
    for (const w of workspaces) {
      const running = runningByWorkspace.get(w) ?? 0
      groups.push({ title: w.title, workspaceId: w.id ?? null, running })
    }
    if (ungrouped > 0) groups.push({ title: null, workspaceId: null, running: ungrouped })
    const total = groups.reduce((sum, g) => sum + g.running, 0)
    return { total, groups }
  }
  let uiSettingsDispose = null
  const uiSettingsCtrl = {
    sync() {
      const enabled = runtime.uiSettingsEnabled === true
      if (enabled && uiSettingsDispose === null) {
        const installed = installUiSettings(ctx, { getRunningSnapshot: buildRunningSnapshot })
        // Mermaid 静态端点（/memory-evolve/mermaid/mermaid.min.js）跟随
        // DSH UI 设置模块的生命周期：模块关闭时端点一并卸载（client 的
        // 「Mermaid 图表渲染」功能开关在其「综合」列表里，模块关了功能
        // 自然没有入口）。独立文件独立函数（lib/mermaid.js），不借开关。
        const installedMermaid = installMermaid(ctx)
        uiSettingsDispose = () => {
          installed.dispose()
          installedMermaid.dispose()
        }
      } else if (!enabled && uiSettingsDispose !== null) {
        uiSettingsDispose()
        uiSettingsDispose = null
      }
    },
  }
  uiSettingsCtrl.sync()

  // 10. 会话书签（session bookmarks）：**独立子模块**（用户拍板纪律——
  //     独立领域不挂别的模块下）。每轮星标 + 书签列表 + 跳转（第一阶段
  //     不做分支）。纯 UI + 宿主 API（不注册 AI 工具）；存储独立 sidecar
  //     session-bookmarks.json。bookmarkEnabled 独立开关（默认关）：开启
  //     时安装 HTTP API，关闭时整体卸载（数据文件保留）；客户端探测
  //     /api/bookmarks/state 成功才注入 turnTail 星标与「书签」Tab。
  //     开关在「设置」Tab 的「配置」里切换（applyRuntimePatch sync 链
  //     即时安装/卸载）。
  let bookmarkDispose = null
  const bookmarkCtrl = {
    sync() {
      const enabled = runtime.bookmarkEnabled === true
      if (enabled && bookmarkDispose === null) {
        const installed = installBookmarks(ctx, config)
        bookmarkDispose = installed.dispose
      } else if (!enabled && bookmarkDispose !== null) {
        bookmarkDispose()
        bookmarkDispose = null
      }
    },
  }
  bookmarkCtrl.sync()

  // 11. 无限画板（canvas）：**独立子模块**（用户拍板纪律）。canvasEnabled
  //     独立开关（默认关）：开启时安装（de_canvas 工具 + HTTP API +
  //     <memoryDir>/canvas/ 存储），关闭时整体卸载（数据文件保留）。
  //     resolveCwd 复用主插件 agents 服务（与会话编排同款），供工具与
  //     API 解析会话归属键。开关在「设置」Tab 的「配置」里切换。
  let canvasDispose = null
  const canvasCtrl = {
    sync() {
      const enabled = runtime.canvasEnabled === true
      if (enabled && canvasDispose === null) {
        const installed = installCanvas(
          ctx,
          config,
          (sessionId) => ctx.get('agents')?.get?.(sessionId)?.session?.header?.cwd,
          // 会话显示名解析（2026-08-14 用户要求：归属徽标显示会话名称
          // 而非一长段 sessionId）：别名优先 → sessionTitle 服务实时取
          // （左侧列表标题）→ null（前端兜底短 ID）。与 advisor/notify
          // 同款模式。
          // ⚠️ 2026-08-14 修复：sessionTitle.get(session) 直接读
          // session.events，传 undefined 会崩（可选链不保护参数）——
          // 画板 GET 遍历**所有节点**的 sessionId，必然遇到不在本进程的
          // 会话（离线/已归档），曾导致整个 GET 500、前端刷新后空板
          // （用户反馈"冲突后刷新画板是空的"的真根因）。必须先判
          // agent?.session 存在再取标题；查不到会话名返回 null 让前端
          // 兜底短 ID，绝不让单个节点拖垮整板加载。
          (sessionId) => {
            if (!sessionId) return null
            const agent = ctx.get('agents')?.get?.(sessionId)
            const alias = aliasStore?.get?.(sessionId) ?? null
            if (alias) return alias
            const session = agent?.session
            if (!session) return null
            return ctx.sessionTitle?.get?.(session)?.title ?? null
          },
        )
        canvasDispose = installed.dispose
      } else if (!enabled && canvasDispose !== null) {
        canvasDispose()
        canvasDispose = null
      }
    },
  }
  canvasCtrl.sync()

  // 7.9 项目记忆跨设备同步：**独立子模块**（施工图 §7 第 6 步；独立领域
  //     独立开关纪律——syncEnabled 默认关）。2026-08-13 用户拍板：记忆同步
  //     完全由用户在 Web GUI（记忆同步 Tab）主动操作——**无 AI 侧入口**
  //     （/memory_sync 命令组与快照状态行均已删除），仅保留 GUI 侧
  //     syncOps/syncStatus（Tab 与 API 用）。关闭时整体卸载（记忆目录/仓库
  //     全保留）。store 的 entryIdMode 随开关动态切换（仅项目轨受影响，
  //     未启用零变化）。
  const syncCtrl = {
    sync() {
      const enabled = runtime.syncEnabled === true
      store.entryIdMode = enabled ? 'on' : 'off'
      if (syncDispose === null) {
        const installed = installMemorySync(ctx, { config, getRuntime, applyRuntimePatch, store })
        syncDispose = installed.dispose
        syncStatusRef = installed.syncStatus
        syncOpsRef = installed.ops
      }
    },
  }
  syncCtrl.sync()

  // 8.9 Advisor 评审能力（lib/advisor/）：**独立子模块**（用户拍板：与广播/
  //     COI 同一纪律）。advisorEnabled 开关（默认关）：开启时安装（可见面
  //     观察器 + 评审运行时 + /advisor 命令 + HTTP API + 数据目录
  //     <memoryDir>/advisor），关闭时整体卸载（dispose 统一清理）；运行中
  //     键变化（provider/model/prompt/窗口/队列/超时）经 reconfigure 热
  //     更新（按签名重建运行时，仅窗口类键原地生效）。
  let advisorRef = null
  const advisorConfigOf = () => {
    // 合并静态 config 与运行时 advisor 键（installAdvisor 只消费 advisor* 键；
    // runtime 覆盖优先）
    const merged = { ...config }
    for (const key of RUNTIME_KEYS) {
      if (key.startsWith('advisor') && runtime[key] !== undefined) merged[key] = runtime[key]
    }
    return merged
  }
  const advisorCtrl = {
    sync() {
      // **B2（复审）：控制面常驻**——API/命令/面板状态始终可用（默认关闭
      // 时面板可开、/advisor on 可开）；开关只影响 observer/runtime 是否
      // 评审（installAdvisor 内部 effectiveEnabled + ensureRuntime 门禁）。
      // 不再按 advisorEnabled 卸载（旧实现默认关闭时 /status 404、无法开启）。
      if (advisorRef === null) {
        const installed = installAdvisor(ctx, advisorConfigOf(), {
          dataDir: config.advisorDataDir,
          sessionName: (sessionId) => {
            // MAJOR-3：别名优先（AliasStore）→ sessionTitle → null
            // ⚠️ 曾误写 aliasStoreRef（未定义变量）→ sessionName 闭包抛
            // ReferenceError → renderAndEmit 在 onDelta 前静默失败（评审
            // 从未开始）；正确变量为 apply 内的 aliasStore
            // ⚠️ 2026-08-14 防御加固：sessionTitle.get 传 undefined 会崩
            //（可选链不保护参数），先判 agent?.session 存在。
            const agent = ctx.get('agents')?.get?.(sessionId)
            const alias = aliasStore?.get?.(sessionId) ?? null
            if (alias) return alias
            const session = agent?.session
            if (!session) return null
            return ctx.sessionTitle?.get?.(session)?.title ?? null
          },
          // 测试环境 ctx.logger 可能是对象（非 cordis 函数式）——兼容两种形态；
          // logger 不在 inject 里，Cordis 4 读未声明属性会抛错，必须包 try/catch。
          logger: (() => {
            let factory = null
            try {
              factory = typeof ctx.get === 'function' ? ctx.get('logger') : null
            } catch {
              factory = null
            }
            if (typeof factory !== 'function') {
              try {
                factory = ctx.logger
              } catch {
                factory = null
              }
            }
            return typeof factory === 'function' ? (factory('advisor') ?? console) : console
          })(),
          persistAdvisorPatch: (patch) => applyRuntimePatch(patch),
          validatePatch: validateRuntimePatch,
        })
        advisorRef = installed
      } else {
        // 运行中键变化：热更新（含开关翻转——reconfigure 停/启全部 runtime）
        advisorRef.ctrl?.reconfigure?.(advisorConfigOf())
      }
    },
  }
  advisorCtrl.sync()
}
