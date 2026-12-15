/**
 * 检索编排器：查询理解 → 多语言扩展 → 多源并行 → 清洗排序 → 迭代补检。
 *
 * 设计要点：
 *  - 单源失败隔离：每个适配器独立超时，失败写进 errors，不影响其他源。
 *  - 去重三层：canonical URL、内容指纹、标题近似。
 *  - 排序可解释：relevance = 词命中权重 + 来源匹配 + 时间新鲜度 + 正文可得性。
 *  - 迭代有停止条件：结果上限、时间预算、覆盖目标、重复率过高。
 */
import { expandQueries, resolveLanguagePlan, LANGUAGE_NAMES } from './translate.mjs';
import { selectSources } from './sources/registry.mjs';
import { guardSource, SOURCE_STATUS } from './sources/common.mjs';
import {
  normalizeUrl, contentFingerprint, titleNormalize, detectLanguage, regionFromUrl,
  parseTimeRange, withinRange, truncate,
} from './text.mjs';
import { encodeCursor, decodeCursor } from './session.mjs';

/** 查询词分词：中英混排都能切 */
export function tokenize(text) {
  if (!text) return [];
  const out = new Set();
  const raw = String(text);
  const lower = raw.toLowerCase();

  // 英文与数字词
  for (const m of lower.matchAll(/[a-z0-9][a-z0-9+#._-]{1,}/g)) {
    const word = m[0];
    if (word.length >= 2) out.add(word);
    // 连字符/下划线拆开：flashattention-3 → flashattention, 3
    // 不拆的话 "FlashAttention-3" 只能整体匹配，词形变化（flash-attention）就全丢
    if (/[-_.]/.test(word)) {
      for (const part of word.split(/[-_.]+/)) {
        // 跳过纯数字：版本号（FlashAttention-3 的 3）不作关键词，否则每个版本都算命中
        if (part.length >= 2 && !/^\d+$/.test(part)) out.add(part);
      }
    }
  }

  // 驼峰/长单词拆子词：FlashAttention → flash, attention
  // 让「查 FlashAttention-3」能匹配到标题里的 flash-attention
  for (const m of raw.matchAll(/[A-Z][a-z]{2,}/g)) {
    out.add(m[0].toLowerCase());
  }
  // 长小写复合词按常见技术词根切分：pagedattention → paged + attention
  const KNOWN_STEMS = ['attention', 'transformer', 'embedding', 'inference', 'quantization', 'optimization', 'retrieval', 'generation'];
  for (const m of lower.matchAll(/[a-z]{8,}/g)) {
    const word = m[0];
    for (const stem of KNOWN_STEMS) {
      if (word !== stem && word.endsWith(stem) && word.length - stem.length >= 3) {
        out.add(word.slice(0, word.length - stem.length));
        out.add(stem);
      }
    }
  }

  // CJK：二字与三字滑窗
  for (const m of lower.matchAll(/[\u4e00-\u9fff]+/g)) {
    const seq = m[0];
    for (let i = 0; i < seq.length; i += 1) {
      if (i + 2 <= seq.length) out.add(seq.slice(i, i + 2));
      if (i + 3 <= seq.length) out.add(seq.slice(i, i + 3));
    }
  }
  return [...out];
}

/** 计算相关性分数（0..1），含来源匹配与新鲜度 */
export function scoreRelevance(result, ctx) {
  const titleText = titleNormalize(result.title ?? '');
  const snippetText = titleNormalize(result.snippet ?? '');
  const contentText = titleNormalize(result.content ?? '');

  // 跨语言评分的关键：用「产生这条结果的查询语言」的分词去比，
  // 而不是永远拿用户原始查询的语言去比。
  // 否则中文查询得到的英文结果是零命中，分数被系统性地压低，
  // 多语言检索就退化成「查了但看不见」。
  const tokenSets = ctx.tokenSets ?? {};
  const resultLang = result.query_language ?? ctx.primaryLanguage ?? 'und';
  const tokens = tokenSets[resultLang] ?? ctx.tokens ?? [];

  let hits = 0;
  let weightSum = 0;
  for (const token of tokens) {
    const w = token.length >= 4 ? 1.6 : token.length === 3 ? 1.2 : 1.0;
    weightSum += w;
    if (titleText.includes(token)) hits += w * 1.0;
    else if (snippetText.includes(token)) hits += w * 0.55;
    else if (contentText.includes(token)) hits += w * 0.35;
  }
  // 一条结果可能同时含多种语言，取各语言分词里的最好命中
  if (ctx.tokenSets) {
    for (const [lang, langTokens] of Object.entries(ctx.tokenSets)) {
      if (lang === resultLang) continue;
      let langHits = 0;
      let langWeight = 0;
      for (const token of langTokens) {
        const w = token.length >= 4 ? 1.6 : token.length === 3 ? 1.2 : 1.0;
        langWeight += w;
        if (titleText.includes(token)) langHits += w * 1.0;
        else if (snippetText.includes(token)) langHits += w * 0.55;
        else if (contentText.includes(token)) langHits += w * 0.35;
      }
      if (langWeight > 0 && langHits > hits) {
        hits = langHits;
        weightSum = langWeight;
      }
    }
  }
  let keywordScore = weightSum > 0 ? Math.min(1, hits / weightSum) : 0;

  // 完整短语命中奖励：查询词原样出现在标题开头/标题里，说明这是同一实体，
  // 而不是碰巧包含子词的无关文档（如查 FlashAttention-3 命中「flash-attn-volta」）。
  const fullPhrase = ctx.fullPhrase ? titleNormalize(ctx.fullPhrase) : null;
  if (fullPhrase && fullPhrase.length >= 4) {
    if (titleText.startsWith(fullPhrase)) keywordScore = Math.min(1, keywordScore + 0.45);
    else if (titleText.includes(fullPhrase)) keywordScore = Math.min(1, keywordScore + 0.3);
  }

  // 来源类型与请求匹配
  const sourceMatch = ctx.requestedTypes?.length
    ? ctx.requestedTypes.includes(result.source_type) ? 1 : 0.5
    : 0.8;

  // 语言匹配：结果的检测语言是否在请求语言集合内
  const langMatch = ctx.requestedLanguages?.length
    ? (result.language && ctx.requestedLanguages.includes(result.language) ? 1 : 0.6)
    : 0.8;

  // 新鲜度：有发布时间才算；越新越高，7 天内满分
  let freshness = 0.5;
  if (result.published_at) {
    const ageDays = (Date.now() - Date.parse(result.published_at)) / 86400000;
    if (Number.isFinite(ageDays) && ageDays >= 0) {
      freshness = ageDays <= 7 ? 1 : ageDays <= 30 ? 0.85 : ageDays <= 180 ? 0.7 : ageDays <= 730 ? 0.55 : 0.4;
    }
  }

  // 正文可得性
  const contentScore = result.content ? 1 : result.snippet ? 0.75 : 0.4;

  // 位置惩罚：来源内排名越靠后越降权。
  // 结构化来源（GitHub 按 stars 排、arXiv 按相关度排）的第 1 名远比其他名可信，
  // 所以用递减而非线性，让第 1 名与第 7 名差得开。
  const rank = result.source_rank ?? 1;
  const rankPenalty = rank <= 1 ? 0 : Math.min(0.18, 0.04 * Math.log2(rank));

  const raw = keywordScore * 0.52 + sourceMatch * 0.14 + langMatch * 0.1 + freshness * 0.12 + contentScore * 0.12;
  return Math.round(Math.max(0, Math.min(1, raw - rankPenalty)) * 1000) / 1000;
}

/** 双重去重：返回 { kept, duplicates } */
export function dedupeResults(results) {
  const byUrl = new Map();
  const byFingerprint = new Map();
  const byTitle = new Map();
  const kept = [];
  const duplicates = [];

  for (const r of results) {
    const urlKey = r.canonical_url ?? normalizeUrl(r.url);
    if (!urlKey) {
      duplicates.push({ result: r, reason: 'invalid-url' });
      continue;
    }
    const fp = contentFingerprint({ title: r.title, snippet: r.snippet, content: r.content, canonicalUrl: urlKey });
    const titleKey = r.title ? titleNormalize(r.title).slice(0, 80) : null;

    const existing = byUrl.get(urlKey) ?? byFingerprint.get(fp) ?? (titleKey && titleKey.length > 12 ? byTitle.get(titleKey) : null);
    if (existing) {
      // 合并：保留有正文的版本，来源记到 merged_sources
      const target = existing;
      if (!target.content && r.content) target.content = r.content;
      if (!target.snippet && r.snippet) target.snippet = r.snippet;
      if (!target.published_at && r.published_at) target.published_at = r.published_at;
      if (!target.author && r.author) target.author = r.author;
      target.merged_sources = [...new Set([...(target.merged_sources ?? [target.source_name]), r.source_name])];
      target.query_used = [...new Set([...(Array.isArray(target.query_used) ? target.query_used : [target.query_used]), r.query_used].filter(Boolean))];
      duplicates.push({ kept_url: target.url, duplicate_url: r.url, reason: 'same-url-or-fingerprint', source: r.source_name });
      continue;
    }
    byUrl.set(urlKey, r);
    byFingerprint.set(fp, r);
    if (titleKey && titleKey.length > 12) byTitle.set(titleKey, r);
    kept.push(r);
  }
  return { kept, duplicates };
}

/**
 * 跨语言均衡选择。
 *
 * 问题：多语言检索时，某一种语言因为关键词匹配率高会占满返回名额，
 *      其他语言虽然查到了结果却进不了返回列表 —— 等于多语言扩展白做。
 * 做法：每种计划语言先保底 floorQuota 条（按分数取该语言内最高的），
 *      余额按全局分数补齐。保底只在「该语言确实有结果」时生效。
 */
export function balanceByLanguage(sorted, maxResults, languagePlan = [], opts = {}) {
  const minRelevance = opts.minRelevance ?? 0.35;
  const picked = [];
  const pickedUrls = new Set();
  const take = (r) => {
    if (picked.length >= maxResults) return false;
    const key = r.canonical_url ?? r.url;
    if (pickedUrls.has(key)) return false;
    pickedUrls.add(key);
    picked.push(r);
    return true;
  };

  const distinctLangs = new Set(sorted.map((r) => r.language).filter(Boolean));
  const eligibleLangs = languagePlan.filter((l) => distinctLangs.has(l));

  // 单语言不需要均衡：纯按分数排最合理
  if (eligibleLangs.length > 1) {
    // 每种语言先占一个「保底位」，但只接受达到相关性门槛的结果。
    // 门槛的作用：宁可 return 少一条，也不把明显跑偏的条目（如查 LLM 返回搜索引擎首页）塞进来充数。
    for (const lang of eligibleLangs) {
      if (picked.length >= maxResults) break;
      // 取「该语言内分数最高」的那条：sorted 是全局排序，
      // 直接 find 会拿到该语言里恰好排得最靠前的一条，而不是分数最高的那条。
      const candidates = sorted.filter(
        (r) => r.language === lang
          && (r.relevance_score ?? 0) >= minRelevance
          && !pickedUrls.has(r.canonical_url ?? r.url),
      );
      if (candidates.length === 0) continue;
      candidates.sort((a, b) => (b.relevance_score ?? 0) - (a.relevance_score ?? 0));
      take(candidates[0]);
    }
  }

  // 余额按全局分数补齐。
  // 这里**不套用门槛**：门槛的职责只是「别让弱结果抢占某个语言的保底位」，
  // 而不是「弱结果一律不返回」。候选本来就少时，丢弃它们等于一无所获；
  // 正确做法是照常返回，用 relevance_score 与 languages_low_quality 如实标注质量。
  for (const r of sorted) {
    if (picked.length >= maxResults) break;
    take(r);
  }

  const selectedKeys = new Set(picked.map((r) => r.canonical_url ?? r.url));
  const overflow = sorted.filter((r) => !selectedKeys.has(r.canonical_url ?? r.url));

  // 报告哪些语言「有候选但全部低于门槛」——这是事实，不能悄悄丢掉
  const lowQualityLanguages = eligibleLangs.filter((lang) => {
    const candidates = sorted.filter((r) => r.language === lang);
    if (candidates.length === 0) return false;
    const maxScore = Math.max(...candidates.map((r) => r.relevance_score ?? 0));
    return maxScore < minRelevance;
  });

  return { selected: picked, overflow, lowQualityLanguages };
}

/** 从结果推断地区覆盖 */
function inferRegions(results) {
  const set = new Set();
  for (const r of results) {
    const region = r.region ?? regionFromUrl(r.canonical_url ?? r.url);
    if (region) set.add(region);
  }
  return [...set].sort();
}

/** 语言命名（供 suggestions 使用） */
function langName(code) {
  return LANGUAGE_NAMES[code] ?? code;
}

export class SearchOrchestrator {
  constructor({ config, http, translator, sessions, logger }) {
    this.config = config;
    this.http = http;
    this.translator = translator;
    this.sessions = sessions;
    this.logger = logger ?? null;
  }

  /**
   * 主入口。
   * @param {object} input multi_source_search 的参数
   */
  async search(input) {
    const started = Date.now();
    const budgetMs = this.config.search.totalBudgetMs;
    const objective = input.objective ?? null;
    const requestedTypes = Array.isArray(input.sources) && input.sources.length ? input.sources : null;
    const languagePlan = resolveLanguagePlan(input.languages, this.config);
    const timeRange = parseTimeRange(input.time_range ?? null);
    const includeContent = Boolean(input.include_content);
    const maxResults = Math.min(input.max_results ?? 20, this.config.search.maxResults);

    // 会话：新建或续用
    let session;
    if (input.session_id) {
      session = this.sessions.load(input.session_id);
      if (!session) {
        // 声明的 session 不存在：新建并说明，不静默失败
        session = this.sessions.create({ sessionId: input.session_id, query: input.query, objective, sources: requestedTypes, languages: languagePlan, timeRange, includeContent });
        session.session_created = true;
      }
    } else {
      session = this.sessions.create({ query: input.query, objective, sources: requestedTypes, languages: languagePlan, timeRange, includeContent });
      session.session_created = true;
    }

    const cursorState = decodeCursor(input.cursor) ?? null;
    const roundIndex = (session.rounds?.length ?? 0) + 1;

    // 多语言查询扩展
    const expansion = await expandQueries(input.query, languagePlan, this.translator, {});
    const queries = expansion.queries;
    this.sessions.addQueries(session, queries);

    // 选择来源
    const { selected, skipped } = selectSources({ types: requestedTypes, config: this.config, languages: languagePlan });

    // 依据游标决定本轮要跑的语言与来源子集（续查时避开已完成的）
    const doneLanguages = new Set(cursorState?.languages_done ?? []);
    const doneSources = new Set(cursorState?.sources_done ?? []);
    const languageQueue = cursorState
      ? queries.filter((q) => !doneLanguages.has(q.language))
      : queries;
    const sourceQueue = cursorState
      ? selected.filter((s) => !doneSources.has(s.name))
      : selected;

    // 若语言/来源都做完了，说明这是「扩大召回」轮：按游标偏移换一批来源
    const expandOnly = languageQueue.length === 0 && sourceQueue.length === 0;

    const effectiveLanguageQueue = expandOnly ? queries : languageQueue;
    const offset = cursorState?.offset ?? 0;
    const effectiveSourceQueue = expandOnly
      ? selected.slice(offset % Math.max(1, selected.length))
      : sourceQueue;

    const credentials = {};
    for (const [name, value] of Object.entries(this.config.credentials ?? {})) {
      if (value?.apiKeyEnv && process.env[value.apiKeyEnv]) credentials[name] = process.env[value.apiKeyEnv];
    }

    // 组装任务：每个 (查询, 来源) 一个任务
    // 任务装配：语言 × 来源，按阶段排序以兼顾广度与预算。
    //
    // 排序策略（关键）：
    //   阶段 0 = 所有来源 × 首选语言  ← 保证「来源广度」不被截断
    //   阶段 1 = 所有来源 × 第 2 语言
    //   阶段 2 = 所有来源 × 第 3 语言 …
    //
    // 这样预算是从尾部截断的：宁可少几种语言，也不让某个语言占满预算却只覆盖少数来源。
    // 通配来源（languages 含 '*'）每个语言都可以接，因为多语言等价于不同的查询词；
    // 声明了具体语言的来源只接收兼容语言。
    const jobs = [];
    for (let li = 0; li < effectiveLanguageQueue.length; li += 1) {
      const q = effectiveLanguageQueue[li];
      for (const src of effectiveSourceQueue) {
        const srcLangs = src.languages ?? ['*'];
        const isWildcard = srcLangs.includes('*');
        if (!isWildcard && q.language !== 'und' && !srcLangs.includes(q.language)) continue;
        jobs.push({ query: q, source: src, phase: li });
      }
    }
    // 总预算约束：按预估每任务耗时截断，并如实报告被截掉的数量
    const maxJobs = Math.max(1, Math.floor(budgetMs / 1200));
    const truncatedJobs = Math.max(0, jobs.length - maxJobs);
    if (truncatedJobs > 0) jobs.length = maxJobs;
    const phasesCovered = [...new Set(jobs.map((j) => j.phase))];
    const phasesTruncated = [...new Set(
      effectiveLanguageQueue.map((_, i) => i).filter((i) => !phasesCovered.includes(i)),
    )];

    const errors = [];
    const outcomes = [];
    const perSourceLimit = this.config.search.perSourceLimit;
    const perSourceTimeout = this.config.search.perSourceTimeoutMs;

    // 并行执行，受 totalBudget 约束
    const deadline = started + budgetMs;
    const results = await Promise.all(
      jobs.map(async (job) => {
        const remaining = deadline - Date.now();
        if (remaining <= 200) {
          const outcome = { status: SOURCE_STATUS.SKIPPED, results: [], error: 'total time budget exhausted before this job started', elapsedMs: 0 };
          return { job, outcome };
        }
        const timeoutMs = Math.min(perSourceTimeout, remaining);
        // 绑定队列预算的 http 视图：适配器无需感知排队语义
        const scopedHttp = {
          get: (url, opts = {}) => this.http.get(url, { queueTimeoutMs: Math.max(1000, deadline - Date.now()), ...opts }),
          getJson: (url, opts = {}) => this.http.getJson(url, { queueTimeoutMs: Math.max(1000, deadline - Date.now()), ...opts }),
          getText: (url, opts = {}) => this.http.getText(url, { queueTimeoutMs: Math.max(1000, deadline - Date.now()), ...opts }),
          routeStats: this.http.routeStats,
          stats: this.http.stats,
        };
        const ctx = {
          http: scopedHttp,
          // timeoutMs：单次请求/单来源的执行预算，从真正开始执行时计时（不含排队）
          timeoutMs,
          // queueTimeoutMs：排队上限，取剩余总预算，确保不会无限等待
          queueTimeoutMs: Math.max(1000, remaining),
          perSourceLimit,
          queryLanguage: job.query.language,
          regionHint: Array.isArray(input.regions) && input.regions.length === 1 ? input.regions[0] : null,
          credentials,
          locale: localeFor(job.query.language),
        };
        const outcome = await guardSource(job.source, () => job.source.search(job.query.text, ctx), timeoutMs);
        return { job, outcome };
      }),
    );

    for (const { job, outcome } of results) {
      outcomes.push({ source: job.source.name, type: job.source.type, query: job.query.text, language: job.query.language, ...outcome });
      if (outcome.status !== SOURCE_STATUS.OK && outcome.status !== SOURCE_STATUS.EMPTY && outcome.status !== SOURCE_STATUS.PARTIAL) {
        errors.push({
          source: job.source.name,
          source_type: job.source.type,
          query: job.query.text,
          language: job.query.language,
          status: outcome.status,
          error_type: outcome.status,
          http_status: outcome.httpStatus ?? null,
          message: outcome.error ?? 'unknown failure',
          boundary: outcome.boundary ?? null,
          detail: outcome.detail ?? null,
        });
      } else if (outcome.status !== SOURCE_STATUS.OK) {
        // empty / partial 也记录，但标注为非致命
        errors.push({
          source: job.source.name,
          source_type: job.source.type,
          query: job.query.text,
          language: job.query.language,
          status: outcome.status,
          error_type: outcome.status,
          http_status: outcome.httpStatus ?? null,
          message: outcome.error ?? outcome.status,
          boundary: outcome.boundary ?? null,
          detail: outcome.detail ?? null,
          non_fatal: true,
        });
      }
    }

    // 汇总原始结果
    const flat = [];
    for (const { job, outcome } of results) {
      for (const r of outcome.results) {
        if (!r) continue;
        const rangeVerdict = withinRange(r.published_at, timeRange);
        if (rangeVerdict === false) continue;
        const regions = Array.isArray(input.regions) && input.regions.length ? input.regions : null;
        if (regions && r.region && !regions.includes(r.region)) continue;
        flat.push({ ...r, query_used: job.query.text, query_language: job.query.language });
      }
    }

    // 去重（含跨轮：与 session 已见 URL 比对）
    const seenUrls = new Set(session.seen_urls ?? []);
    const fresh = flat.filter((r) => !seenUrls.has(r.canonical_url));
    const { kept, duplicates } = dedupeResults(fresh);

    // 相关性打分
    // 每个语言用自己那份查询词分词，跨语言才能公平评分
    const tokenSets = {};
    for (const q of queries) {
      if (!tokenSets[q.language]) tokenSets[q.language] = tokenize(q.text);
    }
    const tokens = tokenize(input.query);
    const primaryLanguage = queries[0]?.language ?? 'und';
    for (const r of kept) {
      r.relevance_score = scoreRelevance(r, {
        tokens,
        tokenSets,
        primaryLanguage,
        fullPhrase: input.query,
        requestedTypes,
        requestedLanguages: languagePlan,
      });
    }
    kept.sort((a, b) => b.relevance_score - a.relevance_score || (b.published_at ?? '').localeCompare(a.published_at ?? ''));

    // 跨语言均衡：纯按分数排会被高命中语言吃满名额，导致其他语言「查了但看不见」。
    // 策略：先把名额按语言分摊（每种已覆盖语言至少 N 个），剩余名额再按分数补齐。
    const { selected: balanced, overflow: rest, lowQualityLanguages } = balanceByLanguage(kept, maxResults, languagePlan);
    const selectedResults = balanced;
    const overflow = rest;

    // 正文抓取：仅对入选且高相关的结果
    let contentFetched = 0;
    let contentFailures = 0;
    if (includeContent && selectedResults.length > 0) {
      const limit = Math.min(this.config.search.contentFetchLimit, selectedResults.length);
      const targets = selectedResults.slice(0, limit);
      await Promise.all(
        targets.map(async (r) => {
          try {
            const page = await this.fetcher.fetch(r.url, { maxChars: this.config.search.contentMaxChars });
            if (page.content) {
              r.content = truncate(page.content, this.config.search.contentMaxChars);
              r.content_status = 'fetched';
              r.content_source = 'page';
              if (!r.published_at && page.published_at) r.published_at = page.published_at;
              if (!r.author && page.author) r.author = page.author;
              if (page.language) r.language = page.language;
              contentFetched += 1;
            } else {
              r.content_status = page.status === SOURCE_STATUS.OK ? 'empty' : page.status;
              r.content_error = page.failure_reason;
              contentFailures += 1;
            }
          } catch (err) {
            r.content_status = 'error';
            r.content_error = err.message;
            contentFailures += 1;
          }
          // 正文可能改变相关性
          r.relevance_score = scoreRelevance(r, { tokens, tokenSets, primaryLanguage, fullPhrase: input.query, requestedTypes, requestedLanguages: languagePlan });
        }),
      );
      for (const r of selectedResults.slice(limit)) {
        r.content_status = 'not-fetched';
      }
      selectedResults.sort((a, b) => b.relevance_score - a.relevance_score);
    } else {
      for (const r of selectedResults) r.content_status = 'not-requested';
    }

    // 稳定 id 与最终字段整形
    const retrievedAt = new Date().toISOString();
    const finalResults = selectedResults.map((r, i) => shapeResult(r, i, retrievedAt));

    // 记录已见
    this.sessions.addSeen(
      session,
      finalResults.map((r) => r.canonical_url),
      finalResults.map((r) => contentFingerprint({ title: r.title, snippet: r.snippet, content: r.content, canonicalUrl: r.canonical_url })),
    );

    // 覆盖统计
    const coverage = {
      source_types: [...new Set(finalResults.map((r) => r.source_type))].sort(),
      sources: [...new Set(finalResults.map((r) => r.source_name))].sort(),
      languages: [...new Set(finalResults.map((r) => r.language).filter(Boolean))].sort(),
      regions: inferRegions(finalResults),
      queried_languages: effectiveLanguageQueue.map((q) => q.language),
      queried_sources: [...new Set(effectiveSourceQueue.map((s) => s.name))],
      result_count: finalResults.length,
      unique_domains: [...new Set(finalResults.map((r) => {
        try {
          return new URL(r.canonical_url).hostname;
        } catch {
          return null;
        }
      }).filter(Boolean))].sort(),
    };

    // 下一轮游标
    const nextOffset = offset + effectiveSourceQueue.length + (expandOnly ? 0 : 0);
    const allLanguagesDone = queries.every((q) => effectiveLanguageQueue.some((x) => x.language === q.language) || doneLanguages.has(q.language));
    const allSourcesDone = selected.every((s) => effectiveSourceQueue.some((x) => x.name === s.name) || doneSources.has(s.name));
    const hasMoreLanguages = !allLanguagesDone;
    const hasMoreSources = !allSourcesDone;
    const hasOverflow = overflow.length > 0;
    const canContinue = hasMoreLanguages || hasMoreSources || hasOverflow || effectiveSourceQueue.length < selected.length;

    const nextCursor = canContinue
      ? encodeCursor({
        offset: nextOffset % Math.max(1, selected.length),
        languages_done: [...new Set([...doneLanguages, ...effectiveLanguageQueue.map((q) => q.language)])],
        sources_done: [...new Set([...doneSources, ...effectiveSourceQueue.map((s) => s.name)])],
        round: roundIndex,
        overflow_count: overflow.length,
      })
      : null;

    // 建议
    const suggestions = buildSuggestions({
      query: input.query,
      queries,
      coverage,
      languagePlan,
      errors,
      skipped,
      requestedTypes,
      overflow: overflow.length,
      lowQuality: lowQualityLanguages,
    });

    // 会话落盘
    const roundRecord = {
      round: roundIndex,
      at: retrievedAt,
      query: input.query,
      languages: effectiveLanguageQueue.map((q) => q.language),
      sources: effectiveSourceQueue.map((s) => s.name),
      jobs: jobs.length,
      raw_results: flat.length,
      deduped: kept.length,
      returned: finalResults.length,
      overflow: overflow.length,
      elapsed_ms: Date.now() - started,
      content_fetched: contentFetched,
      content_failures: contentFailures,
    };
    this.sessions.recordRound(session, roundRecord);

    // 更新来源状态
    for (const o of outcomes) {
      const key = `${o.source}\u0000${o.language}`;
      const prev = session.source_status[key];
      session.source_status[key] = {
        source: o.source,
        language: o.language,
        status: o.status,
        count: (prev?.count ?? 0) + o.results.length,
        last_at: retrievedAt,
        error: o.error ?? null,
      };
    }
    session.errors = [...(session.errors ?? []), ...errors].slice(-200);
    session.cursor_state = {
      offset: nextCursor ? nextOffset : 0,
      languages_done: nextCursor ? [...new Set([...doneLanguages, ...effectiveLanguageQueue.map((q) => q.language)])] : [],
      sources_done: nextCursor ? [...new Set([...doneSources, ...effectiveSourceQueue.map((s) => s.name)])] : [],
    };
    session.next_actions = suggestions.map((s) => s.hint);
    this.sessions.persist(session);

    return {
      session_id: session.session_id,
      normalized_query: normalizeQuery(input.query),
      generated_queries: queries,
      results: finalResults,
      coverage,
      errors,
      next_cursor: nextCursor,
      suggestions,
      meta: {
        round: roundIndex,
        elapsed_ms: Date.now() - started,
        stop_reason: canContinue ? 'more-available' : hasOverflow ? 'result-cap' : 'coverage-complete',
        translation_failures: expansion.failures,
        skipped_sources: skipped,
        jobs_planned: jobs.length + truncatedJobs,
        jobs_executed: jobs.length,
        jobs_truncated_by_budget: truncatedJobs,
        languages_queried: effectiveLanguageQueue.filter((_, i) => phasesCovered.includes(i)).map((q) => q.language),
        languages_truncated_by_budget: phasesTruncated.map((i) => effectiveLanguageQueue[i]?.language).filter(Boolean),
        languages_low_quality: lowQualityLanguages,
        duplicate_count: duplicates.length,
        overflow_count: overflow.length,
        route_stats: this.http.routeStats,
        content: { requested: includeContent, fetched: contentFetched, failed: contentFailures },
        session_persisted: Boolean(this.sessions.dirUsable),
        language_plan: languagePlan,
      },
    };
  }

  /** 注入 fetcher（避免构造顺序耦合） */
  attachFetcher(fetcher) {
    this.fetcher = fetcher;
  }
}

/** 语言 → 新闻站 locale 参数 */
function localeFor(lang) {
  const map = {
    zh: { hl: 'zh-CN', gl: 'CN', ceid: 'CN:zh-Hans' },
    en: { hl: 'en-US', gl: 'US', ceid: 'US:en' },
    ja: { hl: 'ja', gl: 'JP', ceid: 'JP:ja' },
    ko: { hl: 'ko', gl: 'KR', ceid: 'KR:ko' },
    ru: { hl: 'ru', gl: 'RU', ceid: 'RU:ru' },
    de: { hl: 'de', gl: 'DE', ceid: 'DE:de' },
    fr: { hl: 'fr', gl: 'FR', ceid: 'FR:fr' },
    es: { hl: 'es', gl: 'ES', ceid: 'ES:es' },
    pt: { hl: 'pt-BR', gl: 'BR', ceid: 'BR:pt-419' },
    it: { hl: 'it', gl: 'IT', ceid: 'IT:it' },
    nl: { hl: 'nl', gl: 'NL', ceid: 'NL:nl' },
    ar: { hl: 'ar', gl: 'AE', ceid: 'AE:ar' },
    hi: { hl: 'hi', gl: 'IN', ceid: 'IN:hi' },
    th: { hl: 'th', gl: 'TH', ceid: 'TH:th' },
    vi: { hl: 'vi', gl: 'VN', ceid: 'VN:vi' },
    id: { hl: 'id', gl: 'ID', ceid: 'ID:id' },
    tr: { hl: 'tr', gl: 'TR', ceid: 'TR:tr' },
    pl: { hl: 'pl', gl: 'PL', ceid: 'PL:pl' },
    uk: { hl: 'uk', gl: 'UA', ceid: 'UA:uk' },
    fa: { hl: 'fa', gl: 'IR', ceid: 'IR:fa' },
    he: { hl: 'iw', gl: 'IL', ceid: 'IL:iw' },
    sv: { hl: 'sv', gl: 'SE', ceid: 'SE:sv' },
  };
  return map[lang] ?? map.en;
}

/** 查询规范化：只做空白与全半角整理，不改变语义 */
export function normalizeQuery(query) {
  return String(query ?? '').normalize('NFKC').replace(/[\s\u3000]+/g, ' ').trim();
}

/** 结果整形：固定字段顺序，缺失一律 null */
function shapeResult(r, index, retrievedAt) {
  return {
    id: `r${String(index + 1).padStart(3, '0')}-${(r.canonical_url ?? '').replace(/[^a-z0-9]/gi, '').slice(-8) || 'nourl'}`,
    title: r.title ?? null,
    url: r.url,
    canonical_url: r.canonical_url ?? null,
    source_name: r.source_name,
    source_type: r.source_type,
    language: r.language ?? null,
    region: r.region ?? null,
    published_at: r.published_at ?? null,
    retrieved_at: retrievedAt,
    snippet: r.snippet ?? null,
    content: r.content ?? null,
    content_status: r.content_status ?? 'not-requested',
    content_error: r.content_error ?? null,
    query_used: r.query_used ?? null,
    query_language: r.query_language ?? null,
    relevance_score: r.relevance_score ?? 0,
    author: r.author ?? null,
    merged_sources: r.merged_sources ?? null,
    source_rank: r.source_rank ?? null,
    url_is_redirect: r.url_is_redirect ?? null,
  };
}

/** 生成下一轮建议 */
function buildSuggestions({ query, queries, coverage, languagePlan, errors, skipped, requestedTypes, overflow, lowQuality = [] }) {
  const suggestions = [];

  // 未覆盖的语言
  const covered = new Set(coverage.languages);
  const missingLangs = languagePlan.filter((l) => !covered.has(l));
  if (missingLangs.length > 0) {
    suggestions.push({
      kind: 'language',
      hint: `以下语言尚无结果，可提高其权重或改用本地化站点：${missingLangs.slice(0, 8).join(', ')}`,
      languages: missingLangs,
    });
  }

  // 未覆盖的来源类型
  const coveredTypes = new Set(coverage.source_types);
  const wantTypes = requestedTypes ?? ['web', 'forum', 'blog', 'news', 'video', 'qna', 'docs', 'resource'];
  const missingTypes = wantTypes.filter((t) => !coveredTypes.has(t));
  if (missingTypes.length > 0) {
    suggestions.push({
      kind: 'source-type',
      hint: `这些来源类型本轮没有结果：${missingTypes.join(', ')}；可单独指定 sources 重跑`,
      source_types: missingTypes,
    });
  }

  // 失败来源的替代
  const failed = errors.filter((e) => !e.non_fatal).map((e) => e.source);
  const boundaries = [...new Set(errors.filter((e) => e.status === SOURCE_STATUS.ACCESS_BOUNDARY).map((e) => e.source))];
  if (boundaries.length > 0) {
    suggestions.push({
      kind: 'access-boundary',
      hint: `以下来源命中访问边界（验证码/登录墙），已在 errors 中标注，建议改用其公开 API 或其他镜像：${boundaries.join(', ')}`,
      sources: boundaries,
    });
  }
  if (failed.length > 0) {
    suggestions.push({
      kind: 'retry',
      hint: `可重试的来源：${[...new Set(failed)].slice(0, 10).join(', ')}`,
      sources: [...new Set(failed)],
    });
  }

  // 溢出承接
  if (overflow > 0) {
    suggestions.push({
      kind: 'pagination',
      hint: `还有 ${overflow} 条已去重结果未返回，用 next_cursor 继续`,
      remaining: overflow,
    });
  }

  // 查询变体建议（来自已扩展查询）
  const altQueries = queries.filter((q) => q.kind === 'translated').slice(0, 3).map((q) => q.text);
  if (altQueries.length > 0) {
    suggestions.push({
      kind: 'query-variant',
      hint: `可指定单语言精确检索：${altQueries.join(' / ')}`,
      queries: altQueries,
    });
  }

  if (lowQuality && lowQuality.length > 0) {
    suggestions.push({
      kind: 'low-quality-language',
      hint: `以下语言查到了候选但相关性全部低于门槛，已排除在结果外，不建议直接采信：${lowQuality.join(', ')}。可换用该语言的本地站点或改写查询词。`,
      languages: lowQuality,
    });
  }

  if (skipped.length > 0) {
    suggestions.push({
      kind: 'skipped',
      hint: `按当前配置跳过的来源：${skipped.slice(0, 8).map((s) => `${s.name}(${s.reason})`).join(', ')}`,
      sources: skipped.map((s) => s.name),
    });
  }

  return suggestions;
}
