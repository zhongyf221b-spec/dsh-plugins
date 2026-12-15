---
name: multi-source-research
description: 按「先定位、后收料」的顺序自动组合 DSH 的搜索工具做主题级资料搜集：web_search/multi_search 负责快速定位，omnisearch 的 multi_source_search 负责八类来源（网页/新闻/问答/论坛/博客/文档/视频/资源）的广度覆盖与跨轮次去重，fetch_source_content 负责取正文与译文。当用户要求查资料、做调研、找论文/仓库/视频/论坛讨论、搜集某个主题的多个来源、需要多语言或跨地区检索、或对同一主题多轮检索时使用。
---

# 多源资料检索编排

DSH 同时装了 `dsh-free-search`（`web_search` / `multi_search` / `advanced_search` / `platform_search` / `video_search` / `web_fetch`）和 `dsh-omnisearch`（`multi_source_search` / `fetch_source_content` / `get_search_session`）。两者不是二选一，而是**流水线的不同阶段**。

## 核心判断：这一步该用哪个工具

| 任务形态 | 用它 | 理由 |
|---|---|---|
| 「查一下 X 是什么」「给几个链接」 | `web_search` | 数秒返回，质量高，够用 |
| 要学术论文、GitHub 仓库、HF 模型 | `multi_source_search` + `sources:["docs","resource"]` | free-search 拿不到这部分 |
| 要论坛/贴吧/社区的真人讨论 | `multi_source_search` + `sources:["forum","qna"]` | 覆盖 V2EX/Reddit/HN/StackOverflow/知乎/SegmentFault |
| 要视频 | `multi_source_search` + `sources:["video"]`，或 `video_search` | 前者给 B站/YouTube 详情，后者给全网视频索引 |
| 非中英语言，或要跨地区 | `multi_source_search` + `languages:["all"]` 或指定语言 | 76 语言查询扩展，free-search 只有中英引擎池 |
| 同一主题要多轮、要避免重复 | `multi_source_search` + `session_id`/`next_cursor` | 有状态跨轮去重 |
| 要看「为什么没搜到」 | 看 `multi_source_search` 的 `errors` | 分状态码 + boundary 子类 + 可执行 hint |
| 已经拿到 URL，要正文 | `fetch_source_content` | 带语言识别、可选译文、质量提示 |
| 要单页快速取文本 | `web_fetch` | 更轻，无元数据 |
| 需要交叉验证同一说法 | `multi_search`（多引擎并发 + seenIn 计数） | 引擎级交叉，omnisearch 不提供 |

**一句话**：`web_search` 是「快速定位」，`multi_source_search` 是「系统收料」，两者都要用。

## 标准流程

### 第一步：快速定位（除非用户已明确限定来源类型）

```
web_search({ queries: ["<用户原话的核心实体>", "<换一种说法>"] })
```

看返回的 5-10 条，判断：
- 主题属于哪个领域（学术？工程？社区讨论？新闻？）
- 有哪些权威来源反复出现（这些站点值得用 `fetch_source_content` 深挖）
- 英文资料是否明显更丰富（是则第二步加 `languages:["zh","en"]`）

**跳过这一步的条件**：用户明确说「找论文」「找 GitHub 项目」「找视频」「要论坛讨论」——直接进第二步并指定 `sources`。

### 第二步：按需收料

```
multi_source_search({
  query: "<核心实体>",
  objective: "<要什么类型的证据>",
  sources: ["<按第一步判断选 2-4 类>"],
  languages: ["zh","en"],          // 或 ["all"]，非中英主题必加
  max_results: 10,
  include_content: false           // 先用 false 看清单，别急着抓正文
})
```

`sources` 怎么选：

| 主题特征 | 建议 sources |
|---|---|
| 技术方案、算法、论文 | `["docs","blog","qna"]` |
| 开源项目、模型、工具选型 | `["resource","blog","qna"]` |
| 产品/事件/舆情 | `["news","forum","web"]` |
| 学习路径、经验 | `["blog","forum","video"]` |
| 什么都想要 | 省略 `sources`（全部八类，但耗时最长） |

**默认 `include_content: false`**：先看标题、URL、摘要、`relevance_score`，再从结果里挑 2-3 条真正相关的抓正文。一次性全抓会浪费时间和配额。

#### 查询词要短，不要整句

这是最容易踩的坑。**结构化来源（arXiv / GitHub / HuggingFace / StackExchange / V2EX）按关键词匹配，接受不了自然语言长句**：

| query | arxiv | github | hackernews |
|---|---|---|---|
| `FlashAttention-3 Hopper attention optimization` | empty | **empty** | empty |
| `FlashAttention-3` | **5 条，第一条就是原论文** | 5 条 | 5 条 |

所以：
- **query 用核心实体**（`FlashAttention-3`、`vLLM`、`RAG 检索增强`），不要写成一整句需求
- 把「Hopper」「性能优化」这类限定词放到 `objective` 里，它只影响排序与下一轮建议，不会破坏关键词匹配
- 多语言扩展会自动翻译这个短词，翻错了也没关系——短词容错率高，长句翻错就全废

```js
// 好
{ query: "FlashAttention-3", objective: "Hopper 架构上的性能优化与实测数据", sources: ["docs","resource","qna"] }

// 差：结构化来源会全部返回 empty
{ query: "FlashAttention-3 在 Hopper 架构上的性能优化", sources: ["docs","resource","qna"] }
```


### 第三步：取正文（只对关键条目）

```
fetch_source_content({
  url: "<第二步挑出的 URL>",
  max_chars: 8000,
  translate_to: "zh"     // 原文非中文时加上，译文与原文分开返回
})
```

看 `status` 决定下一步：

| status | 含义 | 动作 |
|---|---|---|
| `ok` | 拿到正文 | 直接用 |
| `partial` | 正文过短/JS 渲染 | 看 `hint`，换来源或改用其他工具 |
| `access-boundary` | 验证码/登录墙/付费墙 | 放弃该页，用同类来源替代 |
| `network`/`timeout` | 抓取失败 | 可重试一次，再失败就换源 |

### 第四步：需要更多时才续查

```
multi_source_search({
  query: "<同一主题>",
  session_id: "<上一轮返回的 session_id>",
  cursor: "<上一轮返回的 next_cursor>",
  max_results: 10
})
```

续查**不会重复**上一轮已见条目（跨轮 canonical URL + 内容指纹去重）。不需要更多结果就别调，`next_cursor` 为 null 说明没有更多了。

## 关键约束

**不要为了「更全」而无限扩检。** 每轮耗时十几秒，`totalBudgetMs` 默认 45 秒。够了就停，把结论交给用户。

**停下来的可观测信号**：
- `errors` 里 `empty` 过半 → 关键词写法不对，改短词重试一次，还空就换 `web_search`
- `coverage.source_types` 已达预期 → 收料完成
- `relevance_score` 全部低于 0.5 → 主题太窄或来源不匹配，`web_search` 更合适
- `next_cursor` 为 null → 没有更多了

**`errors` 不是失败信号，是诊断信息。** 命中验证码的来源（百度/搜狗/DDG 等）会在 `errors` 里标 `access-boundary`，这不影响其他来源正常工作。看到它不必重试同一来源，看 `suggestions` 里的替代方案。

**多语言结果按语言均衡。** `meta.languages_low_quality` 里列出的语言表示「查到了候选但相关性都低于门槛」——这时不要勉强引用，直接告诉用户该语言资料不足。

**结论必须可追溯。** 汇报时带上 `title`、`source_name`、`url`、`published_at`。没有 `published_at` 就别编时间。

**摘要不是正文。** `content_status: "not-requested"` 的结果只有摘要，不能当成已读全文来下结论。

## 汇报格式

```markdown
## <主题>

**结论**：<直接回答，2-3 句>

**主要来源**
- [标题](URL) — 来源平台，发布时间
- [标题](URL) — 来源平台，发布时间

**资料充分度**
- 覆盖：<来源类型/语言>
- 缺口：<哪些方向没搜到，或哪些语言质量低>
```

缺口要如实写。检索没找到 ≠ 事实不存在，别把前者说成后者。

## 反例

| 做法 | 问题 |
|---|---|
| 只用 `web_search` | 拿不到论文/仓库/论坛，且结果无法续查 |
| 只用 `multi_source_search` 做「查一下 X」 | 十几秒 vs 数秒，小题大做 |
| `include_content: true` 一上来就开 | 浪费配额抓一堆不相关的正文 |
| 对 `access-boundary` 的来源反复重试 | 命中的是真实反爬，重试无用 |
| 引用摘要当正文 | 摘要可能断章取义 |
| 忽略 `languages_low_quality` 硬凑多语言结论 | 把机器翻译的噪声当证据 |
