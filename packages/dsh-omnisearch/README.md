# dsh-omnisearch

多源网络资料检索的 MCP 服务端，供 DSH 反复调用。围绕一个主题做**分批、迭代、可追溯**的资料搜集：多语言查询扩展、跨地区多源并行检索、URL 与内容双去重、会话续查、失败与访问边界如实标注。

零外部依赖（只用 Node 内置 `node:http` / `node:https` / `node:tls` / `node:zlib` 等），Node ≥ 22。

---

## 1. 架构与目录

```
dsh-omnisearch/
├── src/
│   ├── index.mjs            # MCP stdio 服务端（换行分隔 JSON-RPC 2.0）
│   ├── tools.mjs            # 三个工具定义 + JSON Schema + 运行时参数校验
│   ├── search.mjs           # 检索编排：查询扩展 → 多源并行 → 去重 → 排序 → 迭代
│   ├── fetcher.mjs          # 单页正文抓取（标题/作者/时间/正文/语言/可选译文）
│   ├── session.mjs          # 会话持久化、游标编解码、GC
│   ├── session-view.mjs     # get_search_session 的视图组装
│   ├── translate.mjs        # 翻译（google-gtx → mymemory 降级）与多语言查询扩展
│   ├── http.mjs             # 双通道网络层：直连 / HTTP CONNECT 代理、超时、退避、并发、缓存
│   ├── text.mjs             # URL 规范化、去重指纹、HTML 提取、语言识别、日期解析、RSS
│   ├── config.mjs           # 配置加载、凭据解析、主机 → 通道路由
│   └── sources/
│       ├── registry.mjs         # 来源注册表与选择逻辑
│       ├── common.mjs           # 结果规范化、状态分类、失败隔离包装
│       ├── search-engines.mjs   # 通用搜索引擎（14 个）
│       ├── api-sources.mjs      # 结构化 API 来源（13 个）
│       └── platform-sources.mjs # 平台内检索（6 个）
├── test/
│   ├── run.mjs              # 测试入口
│   ├── harness.mjs          # 零依赖断言框架
│   ├── fixtures.mjs         # 离线 HTML/JSON 夹具 + 可控假 HTTP 客户端
│   ├── text.test.mjs        # 纯函数（URL/去重/语言/日期/RSS/游标）
│   ├── sources.test.mjs     # 各适配器解析与状态分类
│   ├── translate.test.mjs   # 翻译降级与多语言扩展
│   ├── search.test.mjs      # 编排器：去重/续查/失败隔离/正文开关
│   ├── tools.test.mjs       # 参数校验与 schema 子集合规
│   ├── mcp.test.mjs         # 真实子进程端到端（JSON-RPC 握手 → tools/call）
│   └── probe-live.mjs       # 实网探测脚本（不参与自动化测试）
├── skills/
│   └── multi-source-research/SKILL.md   # 配套技能（先定位、后收料的编排流程）
├── cordis.patch.yml                     # bundle patch：插入 mcp-client 行（dsh.bundle.patch 声明）
├── dsh-omnisearch.config.example.json
├── dsh-mcp-config.example.yml           # 手工挂载参考（不走 bundle 时用）
├── LICENSE
└── package.json
```

数据流：

```
DSH 调用 mcp__omnisearch__multi_source_search
        │
        ▼
  tools.mjs  参数校验（object / 类型 / 范围 / 枚举）
        │
        ▼
  search.mjs 编排
    ├─ translate.mjs  原查询 → 多语言查询（失败的语言记入 translation_failures，不伪造）
    ├─ registry.mjs   按 sources 类型 + 语言兼容性选来源
    ├─ guardSource    每个 (查询, 来源) 独立超时，单源失败不拖累其他源
    ├─ text.mjs       normalizeUrl / 内容指纹 / 标题近似 → 三层去重
    ├─ scoreRelevance 词命中 + 来源匹配 + 语言匹配 + 新鲜度 + 正文可得性
    ├─ fetcher.mjs    include_content=true 时只抓入选的高相关结果
    └─ session.mjs    记录本轮、已见 URL、来源状态、游标
```

---

## 2. 三个 MCP 工具

工具在 DSH 中暴露为 `mcp__omnisearch__<name>`。

### 2.1 multi_source_search

输入：

| 参数 | 类型 | 必填 | 说明 |
|---|---|---|---|
| `query` | string | ✅ | 原始检索主题，保留原语言 |
| `objective` | string | | 检索目的与期望证据类型 |
| `sources` | string[] | | 来源类型子集：`web`/`forum`/`blog`/`news`/`video`/`qna`/`docs`/`resource`，默认全部 |
| `languages` | string[] | | ISO 639-1，默认 `["zh","en"]`；传 `["all"]` 扩到 60+ 语言（受 `maxLanguages` 上限约束） |
| `regions` | string[] | | 地区过滤（`CN`/`US`/`JP`…），默认不限 |
| `time_range` | string \| object | | `day`/`week`/`month`/`year`，或 `"2026-01-01..2026-12-31"`，或 `{"from":"…","to":"…"}` |
| `max_results` | integer | | 默认 20，上限 60；多出的部分留给 `next_cursor` |
| `include_content` | boolean | | 默认 false；true 时对入选的高相关结果抓正文（受 `contentFetchLimit` 限制） |
| `session_id` | string | | 延续既有会话 |
| `cursor` | string | | 上一轮的 `next_cursor` |

输出（`structuredContent`，同时以 JSON 文本放在 `content[0].text`）：

```json
{
  "session_id": "os-20261118062344-c278e9",
  "normalized_query": "大语言模型推理优化",
  "generated_queries": [
    { "text": "大语言模型推理优化", "language": "zh", "kind": "original", "origin": "大语言模型推理优化" },
    { "text": "large language model inference optimization", "language": "en", "kind": "translated", "origin": "大语言模型推理优化" }
  ],
  "results": [
    {
      "id": "r001-3f2a91bc",
      "title": "大语言模型推理优化 - 360文库",
      "url": "https://wenku.so.com/d/xxxx",
      "canonical_url": "https://wenku.so.com/d/xxxx",
      "source_name": "so360",
      "source_type": "web",
      "language": "zh",
      "region": "CN",
      "published_at": null,
      "retrieved_at": "2026-11-18T06:23:44.512Z",
      "snippet": "…",
      "content": null,
      "content_status": "not-requested",
      "content_error": null,
      "query_used": "大语言模型推理优化",
      "query_language": "zh",
      "relevance_score": 0.742,
      "author": null,
      "merged_sources": null,
      "source_rank": 1,
      "url_is_redirect": null
    }
  ],
  "coverage": {
    "source_types": ["blog", "news", "web"],
    "sources": ["bing", "csdn", "google-news", "so360"],
    "languages": ["zh"],
    "regions": ["CN"],
    "queried_languages": ["zh", "en"],
    "queried_sources": ["bing-cn", "bing", "so360", "..."],
    "result_count": 5,
    "unique_domains": ["wenku.so.com", "..."]
  },
  "errors": [
    {
      "source": "baidu",
      "source_type": "web",
      "query": "大语言模型推理优化",
      "language": "zh",
      "status": "access-boundary",
      "error_type": "access-boundary",
      "http_status": null,
      "message": "boundary: captcha",
      "boundary": "captcha",
      "detail": null
    }
  ],
  "next_cursor": "eyJvZmZzZXQiOjUsImxhbmd1YWdlc19kb25lIjpbInpoIiwiZW4iXSx9",
  "suggestions": [
    { "kind": "language", "hint": "以下语言尚无结果…", "languages": ["en"] }
  ],
  "meta": {
    "round": 1,
    "elapsed_ms": 8123,
    "stop_reason": "more-available",
    "translation_failures": [],
    "skipped_sources": [],
    "jobs_planned": 20,
    "jobs_executed": 20,
    "jobs_truncated_by_budget": 0,
    "duplicate_count": 3,
    "overflow_count": 2,
    "route_stats": { "foreign": 12, "domestic": 8, "bypass": 0 },
    "content": { "requested": false, "fetched": 0, "failed": 0 },
    "session_persisted": true,
    "language_plan": ["zh", "en"]
  }
}
```

字段约定：**未知一律 `null`**，不用空字符串、不用猜测值。`retrieved_at` 是本次抓/收的时间，`published_at` 仅在有可靠来源时填写。

### 2.2 fetch_source_content

| 参数 | 类型 | 必填 | 说明 |
|---|---|---|---|
| `url` | string | ✅ | 只接受 `http://` / `https://` |
| `include_links` | boolean | | 默认 false，true 时返回页面内链接 |
| `max_chars` | integer | | 默认 12000，上限 60000 |
| `translate_to` | string | | 目标语言，返回附加译文（不覆盖原文） |

输出：

```json
{
  "url": "https://blog.example.com/posts/llm-guide",
  "final_url": "https://blog.example.com/posts/llm-guide",
  "canonical_url": "https://blog.example.com/posts/llm-guide",
  "status": "ok",
  "http_status": 200,
  "boundary": null,
  "failure_reason": null,
  "title": "Understanding Large Language Models",
  "site_name": "Example Blog",
  "author": "Jane Doe",
  "published_at": "2026-10-01T08:00:00.000Z",
  "retrieved_at": "2026-11-18T06:23:55.101Z",
  "language": "en",
  "region": null,
  "content_type": "text/html; charset=utf-8",
  "media_type": "page",
  "byte_length": 8421,
  "content": "Large language models are trained on vast corpora of text…",
  "truncated": false,
  "hint": null,
  "links": [{ "url": "https://external.example.com/ref1", "text": "External Reference", "external": true }],
  "translation": { "target_language": "zh", "provider": "google-gtx", "text": "大语言模型是在海量文本语料上训练的…" },
  "translation_error": null,
  "elapsed_ms": 812
}
```

`status` 取值：`ok` / `partial`（正文过短或可能被 JS 渲染）/ `access-boundary`（验证码/登录墙/付费墙）/ `network` / `timeout` / `rate-limited` / `forbidden` / `unauthorized` / `upstream-error` / `parse-error`。

命中访问边界时 **`content` 为 `null`**，不会把验证码页文字当正文返回。正文为空时 `hint` 给出可执行建议（例如「该 URL 是聚合站中转链接，应先解析出目标站点」）。

### 2.3 get_search_session

| 参数 | 类型 | 必填 |
|---|---|---|
| `session_id` | string | ✅ |

输出：已执行查询、来源覆盖与状态、语言覆盖、访问 URL 数、去重后结果数、失败记录（按状态分组）、游标可用性与已完成的语言/来源、未完成方向、下一轮建议。

---

## 3. 接入 DSH

本包是一个 DSH bundle：`package.json` 里声明了 `dsh.bundle.patch: ./cordis.patch.yml`，
安装后 DSH 会把包内那行 `mcp-client` 配置自动插进 profile 阵容，**不需要手改 profile 的 YAML**。

### 3.1 前置检查

```bash
node -v          # 需要 >= 22，且 node 在 PATH 上（bundle patch 用 command: node 拉起服务端）
```

`@deepseek-ai/dsh-mcp-client` 由 DSH 自带，不用单独 `npm install`；它是 `cordis.patch.yml`
里那一行的 `name`，由 DSH 解析。

### 3.2 写配置（可选）

不写配置也能跑：服务端会用内置默认值（默认直连、会话存包目录下 `sessions/`）。

要自定义就放一份 `dsh-omnisearch.config.json` 到 `$DSH_HOME`（Windows 默认
`C:\Users\<你>\.dsh\dsh-omnisearch.config.json`）——bundle patch 会把它显式传进子进程的
`DSH_OMNISEARCH_CONFIG`。也可以直接用 `DSH_OMNISEARCH_CONFIG` 环境变量或包目录下的同名文件。

从 `dsh-omnisearch.config.example.json` 复制一份，按你的网络环境改 `proxy`：

```json
{
  "proxy": {
    "enabled": true,
    "default": "http://127.0.0.1:7890",
    "routes": { "foreign": "http://127.0.0.1:7890", "domestic": "" },
    "bypass": ["127.0.0.1", "localhost", "::1"]
  }
}
```

- `proxy.default` / `routes.foreign`：海外站点走的代理（`""` 表示直连），按你自己的代理端口改
- `routes.domestic`：国内站点走的通道。实测国内站点经环境代理会被拦（百度/搜狗直接 302 到验证码），所以默认留空表示直连
- 主机归属由 `src/config.mjs` 的 `DOMESTIC_SUFFIXES` 判定，不在名单内的一律按 foreign 处理

### 3.3 安装

DSH 的插件管理界面里填仓库地址：

```
https://github.com/zhongyf221b-spec/dsh-plugins/tree/main/packages/dsh-omnisearch
```

或命令行（`<profile>` 换成你的 profile 名）：

```bash
dsh plugin --profile <profile> add github:zhongyf221b-spec/dsh-plugins#path:/packages/dsh-omnisearch
```

安装后 profile 的 `package.json` 的 `dsh.profile.bundles` 会多出 `dsh-omnisearch`，
`node_modules/dsh-omnisearch` 指向本包。

**注意冲突**：`serverName` 全局唯一，工具名前缀 `mcp__omnisearch__*` 也由它决定。
如果你以前手工在 profile 里挂过同 id（`mcp-omnisearch`）的 `dsh-mcp-client` 行，
按 loader 的后写覆盖规则会合并成一行（profile 那行生效），不会出现两个实例；
但若手工行用了别的 id 且 `serverName` 也是 `omnisearch`，会在启动时报
`serverName "omnisearch" is already in use`，删掉手工行即可。

### 3.4 验证

```bash
node test/run.mjs          # 全部离线测试（在本包目录下跑）
node test/probe-live.mjs   # 实网探测各来源状态（需要网络/代理）
```

DSH 里应能看到三个工具：`mcp__omnisearch__multi_source_search`、`mcp__omnisearch__fetch_source_content`、`mcp__omnisearch__get_search_session`。

### 3.5 手工挂载（不走 bundle 时）

从源码目录直接跑、或要再挂一个实例时，用 `dsh-mcp-config.example.yml` 里的
`- insert:` 段，把 `<PACKAGE_DIR>` 换成本包目录，追加到 profile 的 `cordis.patch.yml`，
再用 `python -c "import yaml; yaml.safe_load(open('cordis.patch.yml',encoding='utf-8'))"` 校验。
回退：删掉这段，或恢复备份文件。

---

## 4. 如何新增平台适配器

1. 在 `src/sources/` 下挑一个文件（或新建），实现对象：

```js
export const mySource = {
  name: 'my-source',        // 唯一，会进 results.source_name
  label: 'My Source',       // 人类可读
  type: 'blog',             // 必须是 SOURCE_TYPES 之一
  route: 'domestic',        // 'foreign' | 'domestic'
  regions: ['CN'],          // 声明覆盖地区，['*'] 表示不限
  languages: ['zh'],        // 声明接受的查询语言，['*'] 表示不限
  async search(query, ctx) {
    // ctx: { http, timeoutMs, perSourceLimit, queryLanguage, regionHint, credentials, locale }
    const url = `https://api.example.com/search?q=${encodeURIComponent(query)}`;
    const res = await ctx.http.getJson(url);
    const items = (res.json.items ?? []).map(it => ({
      title: it.title,
      url: it.url,
      snippet: it.desc,
      publishedAt: it.date,
      author: it.author,
    }));
    if (items.length === 0) {
      return makeSourceOutcome(SOURCE_STATUS.EMPTY, { requestUrl: url, error: 'no items' });
    }
    return makeSourceOutcome(SOURCE_STATUS.OK, {
      requestUrl: url,
      results: items.slice(0, ctx.perSourceLimit).map((it, i) => makeResult({
        ...it,
        sourceName: 'my-source',
        sourceType: 'blog',
        queryUsed: query,
        queryLanguage: ctx.queryLanguage,
        rank: i + 1,
      })),
    });
  },
};
```

2. 加进对应文件的导出数组（`webSearchSources` / `apiSources` / `platformSources`），`registry.mjs` 会自动收录。
3. 加一个离线夹具测试：在 `test/fixtures.mjs` 里放样本 HTML/JSON，在 `test/sources.test.mjs` 里断言解析结果与状态。
4. `node test/run.mjs`，再用 `node test/probe-live.mjs` 验证实网可用性。

关键约定：

- **必须**用 `makeResult` 构造结果（它负责 URL 规范化、地区推断、语言识别、字段补 null）
- **必须**区分状态：拿不到结果用 `EMPTY`；碰到验证码/登录墙用 `ACCESS_BOUNDARY` 并设 `boundary`；限频用 `RATE_LIMITED`。不要一律 `OK` 或一律 `EMPTY`
- 声明 `languages` 要保守：纯英文语料站声明 `['en']`，否则中文查询会被发过去但注定空手而归

---

## 5. 超时、重试、缓存、去重策略

### 超时

| 层级 | 配置项 | 默认 | 说明 |
|---|---|---|---|
| 单个请求 | `http.timeoutMs` | 12s | TCP/TLS + 传输 |
| 并发排队 | 同上 | — | **排队等待计入超时预算**，避免排到超时后才执行 |
| 单来源任务 | `search.perSourceTimeoutMs` | 12s | 适配器整体（可能含多次请求） |
| 整轮检索 | `search.totalBudgetMs` | 45s | 剩余预算不足 200ms 时后续任务标 `skipped` |

同类限频源（如 arXiv）在适配器内设 `retries: 0`，避免重试把一次 429 放大成超时。

### 重试

`http.maxRetries`（默认 2），仅对 `timeout` / `network` / `rate-limit` / `server` 重试；指数退避 `initial × 2^attempt`，带 ±30% 抖动，上限 `backoffMaxMs`。`401/403/404` 不重试。

### 缓存

`TtlCache`（LRU 剪枝），默认 `http.cacheTtlMs = 300s`、`cacheMaxEntries = 400`。翻译缓存独立，默认 24h。`fetch_source_content` 不走缓存。

### 去重（三层）

1. **canonical URL**：`normalizeUrl()` 做小写主机、去 `www.`、去默认端口、去片段、剥离 60+ 追踪参数（utm_*/gclid/fbclid/spm…）、参数排序、去尾斜杠；同时展开 DDG `uddg=` 与 Bing `u=a1…` 跳转
2. **内容指纹**：`contentFingerprint()` = sha1(标题 + 摘要前 240 字 + 正文前 480 字)，取 16 位
3. **标题近似**：归一化后（小写、去标点、压空白）长度 > 12 才参与，避免 "Home"/"首页" 误杀

合并时保留有正文的版本，`merged_sources` 记录全部来源，`query_used` 变数组。

### 冷却与隔离

单源失败**不影响**同轮其他源：每个任务独立 `guardSource` 包裹（try/catch + 超时竞争），失败写进 `errors` 并带 `status`/`error_type`/`http_status`/`boundary`/`message`。

### 轮次控制

- 语言 × 来源不是全笛卡尔积：声明了具体语言的源只接收兼容语言；通配源（`languages: ['*']`）每轮只接首选语言一次
- 任务总数受 `totalBudgetMs / 1200` 约束，超出部分截断并在 `meta.jobs_truncated_by_budget` 如实报告
- 停止条件：`result-cap`（结果上限）/ `coverage-complete`（语言与来源都跑完）/ `more-available`（还有游标可续）

---

## 6. 当前支持的平台与已知限制

### 33 个来源（8 类）

| 类型 | 来源 |
|---|---|
| `web` | bing-cn、bing、duckduckgo、duckduckgo-lite、brave、so360、baidu、sogou、yandex、ecosia、startpage、presearch、mojeek、wiby |
| `news` | google-news、ithome |
| `qna` | hackernews、stackexchange、zhihu、segmentfault |
| `forum` | v2ex、reddit |
| `blog` | juejin、csdn、cnblogs |
| `docs` | wikipedia、crossref、arxiv |
| `video` | bilibili、youtube |
| `resource` | github、npm、huggingface |

### 语言

`translate.mjs` 的 `LANGUAGE_TIERS` 覆盖 76 个 ISO 639-1 语言，分 6 档由高检索量到长尾。`languages: ["all"]` 会按档展开，受 `search.maxLanguages`（默认 24）截断。

翻译链路默认 `google-gtx` → `mymemory`（`translation.provider` 与 `translation.fallbackProvider`），也可用 `translation.providers` 数组自定义顺序，例如 `["mymemory", "youdao", "google-gtx"]`：

| provider | 覆盖 | 备注 |
|---|---|---|
| `mymemory` | 100+ 语言 | **必须带 `de=` 联系邮箱**（`translation.contactEmail`），否则匿名额度极小会直接 429 |
| `youdao` | 中英日韩法西俄德等 16 种 | 有道公开 demo 接口，作为第二兜底 |
| `google-gtx` | 100+ 语言 | 实测常被限频（302 到 `/sorry/` 验证页），遇到就冷却并降级到下一通道 |

命中限频/配额时该通道进入 10 分钟冷却，后续请求不再空打，`stats.cooldowns` 记录次数。全部失败时该语言记入 `meta.translation_failures`，**不会伪造查询词**。

### 实测状态（2026-11-18，`node test/probe-live.mjs`）

可用 14 个：bilibili、bing、brave、crossref、csdn、github、google-news、juejin、npm、so360、stackexchange、v2ex、wikipedia、youtube

命中访问边界 7 个（已在 `errors.boundary` 标注）：baidu(captcha)、cnblogs(redirect)、duckduckgo(anti-bot-challenge)、duckduckgo-lite(anti-bot-challenge)、sogou(captcha)、startpage、yandex

### 已知限制

1. **不承诺穷尽互联网**。工具输出实际查询范围与覆盖报告（`coverage` / `meta`），完整度可检查，但没有「全网资料已收全」这种结论
2. **JS 渲染页拿不到正文**。无头浏览器不在依赖范围内，`fetch_source_content` 会返回 `partial` 或 `hint` 说明原因
3. **部分站点必须登录才能检索**。知乎搜索 API 未登录返回 400，已标为 `upstream-error`；这类源需要配置 Cookie 或改用公开 API
4. **百度跳转链接无法离线解出目标**。结果保留 `url_is_redirect: true` 并保留跳转形态，抓正文时需要额外解析
5. **聚合站中转链接不含正文**。Google News 的 `/rss/articles/…` 是跳转代理，`hint` 会提示先解析目标站点
6. **多语言结果按语言均衡分配名额**。纯按分数排会被关键词命中率高的语言吃满名额，因此每种计划语言先占一个保底位（仅当相关性 ≥ 0.35 时生效），低于门槛的语言列入 `meta.languages_low_quality` 如实标注，不硬塞。实测某些语言（如日文）确实常拿不到高质量结果，这不是缺陷而是真实检索状况
7. **IT之家 / SegmentFault 是列表内过滤或结构变动**。前者标 `partial` 并注明 `list-scope filter`，后者结构变化时如实报 `partial` 而非伪造结果
8. **代理需自行准备**。海外源依赖代理（在 `dsh-omnisearch.config.json` 的 `proxy.default` / `routes.foreign` 里填你自己的代理地址），没有代理时这些源会 `network` 失败并被记录
9. **凭据全部走环境变量**。配置里只写 `{"apiKeyEnv":"VAR_NAME"}`，不落明文；未配置时该源标 `credential-missing`

### 与其他搜索插件的分工

本工具与 `dsh-free-search`（内置 `web_search` / `multi_search` / `advanced_search` / `platform_search` / `video_search`）是**互补而非替代**关系，可以同时启用：

| 维度 | dsh-free-search | dsh-omnisearch | 建议用法 |
|---|---|---|---|
| 定位 | 通用网页搜索的多引擎路由 | 主题级资料搜集与留档 | 先用 free-search 快速定位，再用 omnisearch 系统收料 |
| 引擎/来源 | 27 个搜索引擎（含付费 key 型 Exa/Tavily/Perplexity） | 33 个**内容来源**（站点适配器，非搜索引擎） | free-search 打宽度，omnisearch 挖深度 |
| 检索对象 | 网页为主 | web/news/qna/forum/blog/docs/video/resource **八类** | 要找论文/仓库/视频，直接走 omnisearch |
| 多语言 | 中英双语引擎池 | 76 种语言查询扩展 + 跨语言评分 | 非中英场景用 omnisearch |
| 会话 | 无状态，每次独立 | **有状态**，`session_id` + `cursor` 续查 | 需要多轮收料用 omnisearch |
| 去重 | 跨引擎去重 | 跨**轮次**去重（canonical URL + 内容指纹 + 标题近似） | 反复检索同一主题用 omnisearch 避免重复 |
| 失败报告 | `errors` 标注 boundary | 分状态码（401/403/429/5xx/timeout）+ `boundary` 子类 + 可执行 `hint` | 排查「为什么没结果」看 omnisearch |
| 正文 | `web_fetch` 取单页 | `fetch_source_content` 带语言识别 + 可选译文 + 质量提示 | 需要译文或质量判断用 omnisearch |

实测同一查询的差异（`vLLM PagedAttention 推理优化`）：

- `web_search` 返回 8 条，质量高（vLLM 官方博客、内核文档、深度技术博客），来自 Bing 失败后自动切到 Exa
- `omnisearch` 返回 5 条，偏向 CSDN/个人博客，且 `errors` 里如实列出 7 个源命中验证码

**两者互补的具体做法**：

```text
1. 用 free-search 的 web_search 快速拿 5-10 条高相关网页（快、质量高）
2. 用 omnisearch 的 multi_source_search 带 sources:["docs","qna","forum","resource"]
   去覆盖 free-search 拿不到的论文/问答/论坛/仓库
3. 对 omnisearch 找到的关键 URL，用 fetch_source_content 取正文并附译文
4. 需要更多结果时用 next_cursor 续查，不会重复已见条目
```

搜索引擎层面的重复是**预期内**的：omnisearch 的 `bing`/`brave`/`so360` 与 free-search 的引擎重叠，但 omnisearch 用的是 HTML 适配器（不依赖 API key），两者可互为备份——一边被限频时另一边通常还能用。

### 自动组合的落地方式

「自动组合」不靠模型每次自觉，而是落在三层可检查的机制上：

| 层 | 载体 | 作用 |
|---|---|---|
| **技能** | `~/.dsh/skills/multi-source-research/SKILL.md` | 描述编排流程（定位 → 收料 → 取正文 → 续查）、每步该用哪个工具、查询词怎么写、什么时候停。模型在匹配任务时会自动加载 |
| **工具描述** | `src/tools.mjs` 的 `description` | 每个工具自述「何时用我 / 何时用别的」，模型选工具时直接看到分工，不必先加载技能 |
| **参数描述** | `multi_source_search` 的 `query` / `objective` | 说清「query 用短词、限定语放 objective」，避免结构化来源被长句打空 |

技能安装位置与热加载：

```bash
# 用户级（所有项目可用）
$DSH_HOME/skills/multi-source-research/SKILL.md      # Windows 默认 C:\Users\<你>\.dsh\skills\...

# 项目级（仅该项目）
<project>/.dsh/skills/multi-source-research/SKILL.md
```

本包也自带同一份技能：`skills/multi-source-research/SKILL.md`。它要生效需要 profile 里的
`dsh-skill-filesystem` 把这个目录挂上（例如把 `customSkillDirs` 指过来），而 `SKILL.md`
的 `name` 与用户级重名时**就近层胜出**（用户级 rank 400 比 bundled rank 600 优先），
所以放一份到用户级或项目级目录即可，无需额外配置。

`dsh-skill-filesystem` 默认开启 watcher（`watch: true`），**技能文件增删改会被自动发现，无需重启**。工具描述与参数描述属于 MCP 服务端代码，改完需重启 DSH 才会生效。

验证技能已加载：

```text
直接说「帮我查一下 X 的资料」——模型应自动加载 multi-source-research 并走「先 web_search 定位、再 multi_source_search 收料」的流程。
```


---

## 7. 常见错误与排查

| 现象 | 原因 | 排查 |
|---|---|---|
| `errors` 里某源全是 `network` | 该源需要代理但 `routes.foreign` 为空，或代理未启动 | `curl -x http://127.0.0.1:7890 https://www.google.com -o /dev/null -w "%{http_code}"`（端口换成你的） |
| 国内源全挂，海外源正常 | `routes.domestic` 设成了代理 | 把 `domestic` 改成 `""` 直连 |
| `boundary: captcha` | 站点识别为自动化访问 | 这是真实边界，工具如实标注；换同类源或改用官方 API |
| `timeout` 集中在少数源 | 该源响应慢，或并发把队列压满 | 降 `http.concurrency`，或提高 `perSourceTimeoutMs`；`semaphore.stats.max_queue_wait_ms` 能看到排队耗时 |
| `jobs_truncated_by_budget` > 0 | 语言×来源任务数超过预算 | 减少 `languages`，或用 `sources` 收窄范围 |
| 结果里有 `url_is_redirect: true` | 该 URL 是站点跳转链接 | 抓正文时用 `fetch_source_content`，它返回的 `hint` 会说明如何取真实地址 |
| `next_cursor` 一直不为 null | 还有未覆盖的语言/来源，或结果溢出 | 属正常；`get_search_session` 的 `pending` 会列出未完成方向 |
| 会话文件没生成 | `session.dir` 不可写 | 工具会降级为纯内存会话，`meta.session_persisted` 为 false |
| `tools/list` 没有三个工具 | DSH 没加载 patch 行 | 查 `cordis.patch.yml` 里 `mcp-omnisearch` 段、YAML 语法、`serverName` 是否重复 |
| 工具调用超时 | 一轮检索超过 `toolCallTimeoutMs` | 提高该值，或降 `totalBudgetMs` |

日志全部走 **stderr**，stdout 只承载 JSON-RPC 帧；排查时直接看 stderr。

---

## 8. 测试

```bash
node test/run.mjs
```

离线用例（203 个）覆盖：参数校验（含 JSON Schema 子集合规）、查询翻译与扩展、URL 规范化、跨来源去重、单平台失败隔离、分页与 session 续查、正文抓取失败状态、MCP 端到端。

端到端用例会真实拉起子进程走 JSON-RPC，用临时配置把超时压短，不触外网。

实网探测：

```bash
node test/probe-live.mjs                 # 全部来源
node test/probe-live.mjs "关键词"         # 指定查询
node test/probe-live.mjs "关键词" web,video  # 指定来源类型
```

输出每个来源的真实状态、耗时、条数与首条标题，末尾汇总 `ok` / `access-boundary` / 其他失败。

---

## 9. 在 DSH 中的调用示例

首次检索：

```text
mcp__omnisearch__multi_source_search
{
  "query": "大语言模型推理优化",
  "objective": "找官方文档、基准数据与实践经验",
  "sources": ["web", "docs", "blog"],
  "languages": ["zh", "en"],
  "max_results": 10
}
```

返回里取 `session_id` 与 `next_cursor`，续查：

```text
mcp__omnisearch__multi_source_search
{
  "query": "大语言模型推理优化",
  "session_id": "os-20261118062344-c278e9",
  "cursor": "eyJvZmZzZXQiOjUsImxhbmd1YWdlc19kb25lIjpbInpoIiwiZW4iXX0",
  "max_results": 10
}
```

查看会话覆盖与未完成方向：

```text
mcp__omnisearch__get_search_session
{ "session_id": "os-20261118062344-c278e9" }
```

对某条结果抓正文并附中文译文：

```text
mcp__omnisearch__fetch_source_content
{
  "url": "https://blog.example.com/posts/llm-guide",
  "max_chars": 8000,
  "translate_to": "zh"
}
```

扩到全语言（受 `maxLanguages` 截断）：

```text
mcp__omnisearch__multi_source_search
{
  "query": "quantization aware training",
  "languages": ["all"],
  "sources": ["docs", "qna"],
  "max_results": 20
}
```
