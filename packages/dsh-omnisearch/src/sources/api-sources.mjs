/**
 * 结构化 API 来源：新闻、问答、代码托管、学术、包索引、模型库。
 * 这些源返回 JSON/XML，解析稳定，作为覆盖面骨架。
 */
import { makeResult, makeSourceOutcome, SOURCE_STATUS, httpOptions } from './common.mjs';
import { parseFeed, stripTags, parseDate, truncate } from '../text.mjs';

/** 通用：JSON API 适配器工厂 */
function makeJsonSource(spec) {
  return {
    name: spec.name,
    label: spec.label,
    type: spec.type,
    route: spec.route ?? 'foreign',
    regions: spec.regions ?? ['*'],
    languages: spec.languages ?? ['*'],
    requiresCredential: spec.requiresCredential ?? null,
    async search(query, ctx) {
      if (spec.requiresCredential) {
        const cred = ctx.credentials?.[spec.requiresCredential];
        if (!cred) {
          return makeSourceOutcome(SOURCE_STATUS.CREDENTIAL_MISSING, {
            error: `credential not configured: ${spec.requiresCredential}`,
          });
        }
      }
      const url = spec.buildUrl(query, ctx);
      const res = await ctx.http.get(url, {
        accept: 'application/json,text/plain;q=0.9,*/*;q=0.5',
        timeoutMs: ctx.timeoutMs,
        queueTimeoutMs: ctx.queueTimeoutMs,
        headers: spec.headers ? spec.headers(ctx) : undefined,
      });
      let json;
      try {
        json = JSON.parse(res.body);
      } catch (err) {
        return makeSourceOutcome(SOURCE_STATUS.PARSE_ERROR, {
          requestUrl: url,
          error: `invalid JSON: ${err.message}`,
          detail: truncate(res.body, 200),
        });
      }
      const raw = spec.extract(json, ctx);
      const results = raw
        .slice(0, ctx.perSourceLimit)
        .map((item, i) =>
          makeResult({
            title: item.title,
            url: item.url,
            snippet: item.snippet,
            content: item.content ?? null,
            publishedAt: item.publishedAt ?? null,
            author: item.author ?? null,
            sourceName: spec.name,
            sourceType: spec.type,
            language: item.language ?? spec.lang ?? null,
            region: item.region ?? spec.region ?? null,
            queryUsed: query,
            queryLanguage: ctx.queryLanguage,
            rank: i + 1,
          }),
        )
        .filter(Boolean);
      if (results.length === 0) {
        return makeSourceOutcome(SOURCE_STATUS.EMPTY, { requestUrl: url, error: 'API returned zero items' });
      }
      return makeSourceOutcome(SOURCE_STATUS.OK, { results, requestUrl: url });
    },
  };
}

// ── 新闻 ──────────────────────────────────────────────────
// Google News 返回 RSS 而非 JSON，所以不用 makeJsonSource 脚手架
const googleNews = {
  name: 'google-news',
  label: 'Google News',
  type: 'news',
  route: 'foreign',
  regions: ['*'],
  languages: ['*'],
  async search(query, ctx) {
    const locale = ctx.locale ?? { hl: 'zh-CN', gl: 'CN', ceid: 'CN:zh-Hans' };
    const url = `https://news.google.com/rss/search?q=${encodeURIComponent(query)}&hl=${locale.hl}&gl=${locale.gl}&ceid=${locale.ceid}`;
    const res = await ctx.http.get(url, {
      accept: 'application/rss+xml,application/xml,text/xml;q=0.9,*/*;q=0.5',
      timeoutMs: ctx.timeoutMs,
        queueTimeoutMs: ctx.queueTimeoutMs,
    });
    const items = parseFeed(res.body, 'https://news.google.com/');
    if (items.length === 0) {
      return makeSourceOutcome(SOURCE_STATUS.EMPTY, { requestUrl: url, error: 'no RSS items' });
    }
    return makeSourceOutcome(SOURCE_STATUS.OK, {
      requestUrl: url,
      results: items.slice(0, ctx.perSourceLimit).map((it, i) =>
        makeResult({
          title: it.title,
          url: it.url,
          snippet: it.snippet,
          publishedAt: it.publishedAt,
          author: it.author,
          sourceName: 'google-news',
          sourceType: 'news',
          queryUsed: query,
          queryLanguage: ctx.queryLanguage,
          rank: i + 1,
          extra: { url_is_redirect: /news\.google\.com\/rss\/articles/.test(it.url ?? '') },
        }),
      ),
    });
  },
};

// ── 问答 / 社区 ───────────────────────────────────────────
const hackerNews = makeJsonSource({
  name: 'hackernews',
  label: 'Hacker News',
  type: 'qna',
  route: 'foreign',
  lang: 'en',
  languages: ['en'],
  buildUrl: (q, ctx) => `https://hn.algolia.com/api/v1/search?query=${encodeURIComponent(q)}&hitsPerPage=${ctx.perSourceLimit}&tags=story`,
  extract: (json) =>
    (json.hits ?? []).map((h) => ({
      title: h.title ?? h.story_title,
      url: h.url ?? (h.objectID ? `https://news.ycombinator.com/item?id=${h.objectID}` : null),
      snippet: stripTags(h.story_text ?? h.comment_text ?? '').slice(0, 400) || null,
      publishedAt: h.created_at ?? null,
      author: h.author ?? null,
    })).filter((x) => x.url),
});

const stackExchange = makeJsonSource({
  name: 'stackexchange',
  label: 'Stack Exchange',
  type: 'qna',
  route: 'foreign',
  lang: 'en',
  languages: ['en'],
  buildUrl: (q, ctx) =>
    `https://api.stackexchange.com/2.3/search/advanced?order=desc&sort=relevance&q=${encodeURIComponent(q)}&site=stackoverflow&pagesize=${ctx.perSourceLimit}`,
  headers: () => ({ 'accept-encoding': 'gzip' }),
  extract: (json) =>
    (json.items ?? []).map((it) => ({
      title: stripTags(it.title),
      url: it.link,
      snippet: stripTags(it.title).slice(0, 300),
      publishedAt: it.creation_date ? new Date(it.creation_date * 1000).toISOString() : null,
      author: it.owner?.display_name ?? null,
    })).filter((x) => x.url),
});

const sov2ex = makeJsonSource({
  name: 'v2ex',
  label: 'V2EX（via sov2ex）',
  type: 'forum',
  route: 'foreign',
  lang: 'zh',
  region: 'CN',
  buildUrl: (q, ctx) => `https://www.sov2ex.com/api/search?q=${encodeURIComponent(q)}&size=${ctx.perSourceLimit}`,
  extract: (json) =>
    (json.hits ?? []).map((h) => ({
      title: h._source?.title,
      url: h._id ? `https://www.v2ex.com/t/${h._id}` : h._source?.url,
      snippet: stripTags(h._source?.content ?? '').slice(0, 400) || null,
      publishedAt: h._source?.created ? new Date(h._source.created).toISOString() : null,
      author: h._source?.member ?? null,
    })).filter((x) => x.url && x.title),
});

const reddit = makeJsonSource({
  name: 'reddit',
  label: 'Reddit',
  type: 'forum',
  route: 'foreign',
  lang: 'en',
  languages: ['en'],
  buildUrl: (q, ctx) => `https://www.reddit.com/search.json?q=${encodeURIComponent(q)}&limit=${ctx.perSourceLimit}&sort=relevance`,
  headers: () => ({ 'user-agent': 'dsh-omnisearch/0.1 (+research)' }),
  extract: (json) =>
    (json.data?.children ?? []).map((c) => ({
      title: c.data?.title,
      url: c.data?.permalink ? `https://www.reddit.com${c.data.permalink}` : c.data?.url,
      snippet: (c.data?.selftext ?? '').slice(0, 400) || null,
      publishedAt: c.data?.created_utc ? new Date(c.data.created_utc * 1000).toISOString() : null,
      author: c.data?.author ?? null,
    })).filter((x) => x.url && x.title),
});

const zhihu = {
  name: 'zhihu',
  label: '知乎',
  type: 'qna',
  route: 'domestic',
  regions: ['CN'],
  languages: ['zh'],
  async search(query, ctx) {
    const url = `https://www.zhihu.com/api/v4/search_v3?t=general&q=${encodeURIComponent(query)}&correction=1&offset=0&limit=${ctx.perSourceLimit}`;
    const res = await ctx.http.get(url, { accept: 'application/json', ...httpOptions(ctx) });
    let json;
    try {
      json = JSON.parse(res.body);
    } catch {
      return makeSourceOutcome(SOURCE_STATUS.ACCESS_BOUNDARY, {
        requestUrl: url,
        error: 'boundary: zhihu requires authentication for search API',
        boundary: 'login-wall',
        detail: truncate(res.body, 160),
      });
    }
    const items = (json.data ?? [])
      .map((row) => {
        const obj = row.object ?? row;
        const title = obj.title ?? obj.question?.name ?? obj.name;
        const id = obj.id ?? obj.question?.id;
        const type = obj.type ?? row.type;
        let link = null;
        if (type === 'answer' && id) link = `https://www.zhihu.com/answer/${id}`;
        else if (type === 'article' && id) link = `https://zhuanlan.zhihu.com/p/${id}`;
        else if (id) link = `https://www.zhihu.com/question/${id}`;
        return {
          title: title ? stripTags(title) : null,
          url: link,
          snippet: stripTags(obj.excerpt ?? obj.content ?? '').slice(0, 400) || null,
          publishedAt: obj.created_time ? new Date(obj.created_time * 1000).toISOString() : null,
          author: obj.author?.name ?? null,
        };
      })
      .filter((x) => x.url && x.title);
    if (items.length === 0) {
      return makeSourceOutcome(SOURCE_STATUS.EMPTY, { requestUrl: url, error: 'zhihu returned zero parseable items' });
    }
    return makeSourceOutcome(SOURCE_STATUS.OK, {
      requestUrl: url,
      results: items.slice(0, ctx.perSourceLimit).map((it, i) =>
        makeResult({ ...it, sourceName: 'zhihu', sourceType: 'qna', region: 'CN', queryUsed: query, queryLanguage: ctx.queryLanguage, rank: i + 1 }),
      ),
    });
  },
};

// ── 学术 / 文档 ────────────────────────────────────────────
const wikipedia = makeJsonSource({
  name: 'wikipedia',
  label: 'Wikipedia',
  type: 'docs',
  route: 'foreign',
  buildUrl: (q, ctx) => {
    const lang = wikiLangFor(ctx.queryLanguage);
    return `https://${lang}.wikipedia.org/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(q)}&format=json&srlimit=${ctx.perSourceLimit}&origin=*`;
  },
  extract: (json, ctx) => {
    const lang = wikiLangFor(ctx.queryLanguage);
    return (json.query?.search ?? []).map((it) => ({
      title: it.title,
      url: `https://${lang}.wikipedia.org/wiki/${encodeURIComponent(String(it.title).replace(/ /g, '_'))}`,
      snippet: stripTags(it.snippet ?? '').slice(0, 400) || null,
      publishedAt: null,
      author: null,
      language: lang,
    })).filter((x) => x.url);
  },
});

/** Wikipedia 子域：只列内容较全的语种，其他回落到 en */
function wikiLangFor(queryLanguage) {
  const supported = ['zh', 'ja', 'ko', 'ru', 'de', 'fr', 'es', 'it', 'pt', 'nl', 'pl', 'sv', 'uk', 'ar', 'fa', 'he', 'hi', 'th', 'vi', 'id', 'tr', 'cs', 'hu', 'ro', 'da', 'fi', 'no', 'el', 'bg', 'hr', 'sr', 'lt', 'lv', 'et', 'sl', 'ca', 'sk', 'ms', 'ta', 'te', 'bn', 'ur', 'kk', 'az', 'hy', 'ka', 'be', 'mk', 'sq', 'af', 'sw', 'mn', 'ne', 'si', 'km', 'lo', 'my', 'am', 'uz'];
  return supported.includes(queryLanguage) ? queryLanguage : 'en';
}

const crossref = makeJsonSource({
  name: 'crossref',
  label: 'Crossref（学术文献）',
  type: 'docs',
  route: 'foreign',
  buildUrl: (q, ctx) => `https://api.crossref.org/works?query=${encodeURIComponent(q)}&rows=${ctx.perSourceLimit}`,
  extract: (json) =>
    (json.message?.items ?? []).map((it) => ({
      title: (it.title ?? [])[0],
      url: it.URL ?? (it.DOI ? `https://doi.org/${it.DOI}` : null),
      snippet: stripTags((it.abstract ?? '').replace(/<[^>]+>/g, '')).slice(0, 400) || null,
      publishedAt: it.created?.['date-time'] ?? null,
      author: (it.author ?? []).map((a) => [a.given, a.family].filter(Boolean).join(' ')).filter(Boolean).join(', ') || null,
    })).filter((x) => x.url && x.title),
});

const arxiv = {
  name: 'arxiv',
  label: 'arXiv',
  type: 'docs',
  route: 'foreign',
  languages: ['en'],
  async search(query, ctx) {
    const url = `https://export.arxiv.org/api/query?search_query=all:${encodeURIComponent(query)}&max_results=${ctx.perSourceLimit}`;
    // arXiv 对无 key 的请求限频很严，重试只会把一次失败放大成超时
    const res = await ctx.http.get(url, {
      accept: 'application/atom+xml,application/xml,text/xml;q=0.9,*/*;q=0.5',
      timeoutMs: ctx.timeoutMs,
        queueTimeoutMs: ctx.queueTimeoutMs,
      retries: 0,
    });
    if (res.status === 429 || /Rate exceeded/i.test(res.body)) {
      return makeSourceOutcome(SOURCE_STATUS.RATE_LIMITED, { requestUrl: url, error: 'arxiv rate limited', detail: truncate(res.body, 120) });
    }
    const items = parseFeed(res.body, 'https://arxiv.org/');
    if (items.length === 0) {
      return makeSourceOutcome(SOURCE_STATUS.EMPTY, { requestUrl: url, error: 'no Atom entries', detail: truncate(res.body, 120) });
    }
    return makeSourceOutcome(SOURCE_STATUS.OK, {
      requestUrl: url,
      results: items.slice(0, ctx.perSourceLimit).map((it, i) =>
        makeResult({
          title: it.title,
          url: it.url,
          snippet: it.snippet,
          publishedAt: it.publishedAt,
          author: it.author,
          sourceName: 'arxiv',
          sourceType: 'docs',
          language: 'en',
          queryUsed: query,
          queryLanguage: ctx.queryLanguage,
          rank: i + 1,
        }),
      ),
    });
  },
};

// ── 代码 / 资源 ────────────────────────────────────────────
const github = makeJsonSource({
  name: 'github',
  label: 'GitHub 仓库',
  type: 'resource',
  route: 'domestic',
  requiresCredential: null,
  languages: ['*'],
  buildUrl: (q, ctx) => `https://api.github.com/search/repositories?q=${encodeURIComponent(q)}&per_page=${ctx.perSourceLimit}&sort=stars`,
  headers: (ctx) => {
    const h = { accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28' };
    if (ctx.credentials?.github) h.authorization = `Bearer ${ctx.credentials.github}`;
    return h;
  },
  extract: (json) =>
    (json.items ?? []).map((it) => ({
      title: `${it.full_name} — ${it.description ?? ''}`.slice(0, 300),
      url: it.html_url,
      snippet: truncate(it.description ?? '', 300),
      publishedAt: it.updated_at ?? null,
      author: it.owner?.login ?? null,
    })).filter((x) => x.url),
});

const npm = makeJsonSource({
  name: 'npm',
  label: 'npm Registry',
  type: 'resource',
  route: 'domestic',
  languages: ['en'],
  buildUrl: (q, ctx) => `https://registry.npmjs.org/-/v1/search?text=${encodeURIComponent(q)}&size=${ctx.perSourceLimit}`,
  extract: (json) =>
    (json.objects ?? []).map((it) => ({
      title: `${it.package?.name}@${it.package?.version} — ${it.package?.description ?? ''}`.slice(0, 300),
      url: it.package?.links?.npm ?? `https://www.npmjs.com/package/${it.package?.name}`,
      snippet: truncate(it.package?.description ?? '', 300),
      publishedAt: it.package?.date ?? null,
      author: it.package?.publisher?.username ?? null,
    })).filter((x) => x.url),
});

const huggingface = makeJsonSource({
  name: 'huggingface',
  label: 'Hugging Face',
  type: 'resource',
  route: 'foreign',
  languages: ['en'],
  buildUrl: (q, ctx) => `https://huggingface.co/api/models?search=${encodeURIComponent(q)}&limit=${ctx.perSourceLimit}`,
  extract: (json) =>
    (Array.isArray(json) ? json : []).map((it) => ({
      title: it.id,
      url: `https://huggingface.co/${it.id}`,
      snippet: `likes=${it.likes ?? 0} downloads=${it.downloads ?? 0} tags=${(it.tags ?? []).slice(0, 6).join(',')}`.slice(0, 300),
      publishedAt: it.lastModified ?? null,
      author: it.author ?? (it.id ? String(it.id).split('/')[0] : null),
    })).filter((x) => x.url),
});

// ── 科技媒体（RSS 与 JSON） ────────────────────────────────
const ithome = {
  name: 'ithome',
  label: 'IT之家',
  type: 'news',
  route: 'domestic',
  regions: ['CN'],
  languages: ['zh'],
  async search(query, ctx) {
    // IT之家无公开搜索 API，用新闻列表 + 本地过滤，明确标注这是「列表内过滤」而非全站检索
    const url = 'https://api.ithome.com/json/newslist/news';
    const res = await ctx.http.get(url, { accept: 'application/json', ...httpOptions(ctx) });
    let json;
    try {
      json = JSON.parse(res.body);
    } catch {
      return makeSourceOutcome(SOURCE_STATUS.PARSE_ERROR, { requestUrl: url, error: 'invalid JSON' });
    }
    const keyword = String(query).toLowerCase();
    const pool = (json.newslist ?? []).flatMap((cat) => cat.news ?? cat.list ?? []);
    const hits = pool.filter((n) => `${n.title ?? ''} ${n.description ?? ''}`.toLowerCase().includes(keyword));
    if (hits.length === 0) {
      return makeSourceOutcome(SOURCE_STATUS.PARTIAL, {
        requestUrl: url,
        error: 'no keyword hits in IT之家 current list (list-scope filter, not full-site search)',
        detail: `pool=${pool.length}`,
      });
    }
    return makeSourceOutcome(SOURCE_STATUS.PARTIAL, {
      requestUrl: url,
      results: hits.slice(0, ctx.perSourceLimit).map((n, i) =>
        makeResult({
          title: n.title,
          url: n.url ?? (n.newsid ? `https://www.ithome.com/0/${String(n.newsid).slice(0, 3)}/${String(n.newsid).slice(3)}.htm` : null),
          snippet: n.description ?? null,
          publishedAt: parseDate(n.postdate ?? n.date ?? null),
          sourceName: 'ithome',
          sourceType: 'news',
          region: 'CN',
          queryUsed: query,
          queryLanguage: ctx.queryLanguage,
          rank: i + 1,
        }),
      ),
      detail: 'list-scope filter',
    });
  },
};

export const apiSources = [
  googleNews,
  hackerNews,
  stackExchange,
  sov2ex,
  reddit,
  zhihu,
  wikipedia,
  crossref,
  arxiv,
  github,
  npm,
  huggingface,
  ithome,
];
