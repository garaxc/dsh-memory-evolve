# 记忆召回层与 trace

2026-12-28 起，`memory-evolve` 在原有全量快照之外增加一个**召回层**：用户消息进入模型前，按触发词和显式链接取回少量相关条目，作为一条小的插件消息追加到本轮上下文；每次检索都向 `<memoryDir>/recall/trace.jsonl` 追加一条 trace，供每周巡检读取。

全量快照保持不变；召回层只补「此刻相关的短摘录」，不替换全量注入，也不改条目正本格式。

## 运行路径

- 入口：`lib/recall/index.js` 的 `retrieve(query, ctx)`；触发词、链接是同一接口下的两个 provider。
- 接线：`lib/recall/hook.js` 挂在 `agent/pre-step`，每个模型步骤都会经过，但只在**该步直接用户消息**（`source.kind === 'user'`）存在时检索；工具调用后的续步不会重复触发。
- 命中的摘录作为 `plugin:dsh-memory-evolve` 来源的用户消息追加；模型看不到条目 id。
- 未命中、未配置 sidecar 时不改动消息；每次有效检索仍写一条 trace（包括零命中）。
- 已被 `memory-inject-skip.json` 跳过快照的目录，召回同样跳过。

## Sidecar 文件

放在 `<memoryDir>/recall/`（默认 `~/.dsh/memories/recall/`）。这两个文件当前是**本机配置，不进记忆同步轨**；缺失等同空配置，格式错误会在日志与该条 trace 的 `errors` 中报出，且不影响正常对话。

### `triggers.json`

```json
{
  "entries": [
    { "entryId": "ea8c8bd8", "terms": ["记忆巡检", "巡检手册"] },
    { "entryId": "69f3b529", "terms": ["技能目录回声"] }
  ]
}
```

- `entryId` 是条目开头的 `[id:xxxxxxxx]`（8 位小写十六进制），可用 `memory action=list` 或直接看条目头部查。
- `terms` 按小写子串匹配整条直接用户消息；不做分词或同义扩展。
- 第一次使用只需为少量高置信触发词建条目；没有命中数据的词会在 `recall-report` 里列为「未命中触发词」。

### `links.json`

```json
{
  "links": [
    { "from": "ea8c8bd8", "to": "22069f82" }
  ]
}
```

- 链接视为**无向边**。触发词先命中种子条目，链接 provider 从此出发取一跳邻居；多个种子命中时去重合并。
- 只支持真实条目的 8 位 id；指向不存在条目的 id 会进入 trace 的 `unresolved`，不会注入。
- 排序优先级固定为「显式链接 > 触发词」，同优先级按 provider 分数与 id 排序。
- 召回候选只来自 `MEMORY.md`、`USER.md` 与当前会话项目的 `KEY.md`（含 `keyBranchFilter` 分支过滤）；其他项目的 KEY 不会进入。

## 预算与配置

以下键都可写在 profile 的 `cordis.patch.yml` 的插件 `config` 里：

| 配置项 | 默认 | 说明 |
| --- | --- | --- |
| `recallEnabled` | `true` | `false` 时不注册召回、不写 trace |
| `recallMaxEntries` | `5` | 每轮最多注入几条 |
| `recallExcerptChars` | `160` | 单条摘录字符上限（超出以 `…` 结尾） |
| `recallBudgetChars` | `600` | 每轮摘录总字符上限 |

摘录去掉 `[id:…]`、`[summary:…]` 头部标记并把空白折叠为单行。

## Trace

只追加、不修改。一行一个 JSON，默认不写用户原话，只写 `queryHash`（归一化查询的 SHA-256 前 16 位）：

```json
{
  "ts": "2026-12-28T10:00:00.000Z",
  "sessionId": "session-...",
  "turn": 3,
  "step": 1,
  "queryHash": "0123456789abcdef",
  "matched": [
    { "entryId": "22069f82", "source": "link", "sources": ["link"], "score": 0.95, "reason": "link:ea8c8bd8", "injected": true, "chars": 120 }
  ],
  "chars": 120,
  "elapsedMs": 2
}
```

- `source` 是主来源（合并后优先级高者），`sources` 保留全部命中来源。
- 因预算未注入的候选仍在 `matched` 中，`injected: false`、`chars: 0`。
- sidecar 解析失败、store 读取失败进 `errors`；指向不存在条目的 id 进 `unresolved`；trace 自己写失败会告警并在返回对象带 `traceError`，但不会阻断本轮模型调用。

## 每周巡检读数

```sh
node scripts/recall-report.mjs                 # 最近 7 天
node scripts/recall-report.mjs --days 14
node scripts/recall-report.mjs --json
```

默认读取 `<DSH_HOME or ~/.dsh>/memories/recall/trace.jsonl`（可用 `--trace <file>` 覆盖）。输出：调用数、命中/注入/零命中、注入字符总量与均值/峰值、trigger/link 候选与注入数、唯一命中条目数、命中与从未命中的触发词、未解析 id、含错误 trace 数、最近一次时间。

它回答的是**召回有没有跑、跑了什么**；不能回答「召回的条目是否让回答更对」——效用仍需显式引用、纠正或抽样评审，另层记录。

## 明确不做（本版）

- 不做 FTS / 向量 RAG（按记忆仓 `docs-global` 分支 `docs/20261228-memory-recall-layer/01-recall-layer.md` 的门槛以后再说）。
- 不自动新增或改写触发词、不自动写回条目正文。
- 不做链接多跳传递闭包（只一跳）。
- 不替换全量快照；后续若用 trace 证明需要收缩预算，再按数据切换策略。
