/**
 * 测试夹具：离线 HTML/JSON 样本 + 可控的假 HTTP 客户端。
 * 所有网络行为都在此模拟，自动化测试不依赖外网。
 */

/** 假搜索引擎 HTML（DDG 风格） */
export const DDG_HTML = `<!DOCTYPE html><html><body>
<div class="result results_links">
  <h2><a rel="nofollow" class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Falpha%3Futm_source%3Dx&amp;rut=abc">Alpha Result</a></h2>
  <a class="result__snippet">Alpha snippet about large language models.</a>
</div>
<div class="result results_links">
  <h2><a rel="nofollow" class="result__a" href="https://example.org/beta">Beta Result</a></h2>
  <a class="result__snippet">Beta snippet about inference optimization.</a>
</div>
<div class="result results_links">
  <h2><a rel="nofollow" class="result__a" href="https://example.com/alpha">Alpha Duplicate</a></h2>
  <a class="result__snippet">Alpha duplicate snippet.</a>
</div>
</body></html>`;

/** 假 RSS（Bing 风格） */
export const BING_RSS = `<?xml version="1.0" encoding="utf-8" ?><rss version="2.0"><channel>
<title>Bing: test</title>
<item>
  <title>News One</title>
  <link>https://news.example.com/one</link>
  <description>First news item description</description>
  <pubDate>Wed, 18 Nov 2026 03:22:00 GMT</pubDate>
</item>
<item>
  <title>News Two</title>
  <link>https://news.example.com/two?utm_medium=rss</link>
  <description>Second news item description</description>
  <pubDate>Tue, 17 Nov 2026 13:38:00 GMT</pubDate>
</item>
</channel></rss>`;

/** 假 360 搜索 HTML */
export const SO360_HTML = `<html><body>
<li class="res-list">
  <h3 class="res-title"><a href="https://www.so.com/link?m=xyz" data-mdurl="https://target.example.com/page-a">Target A</a></h3>
  <p class="res-desc">Description for target A</p>
</li>
<li class="res-list">
  <h3 class="res-title"><a href="https://www.so.com/link?m=abc" data-mdurl="https://target.example.com/page-b">Target B</a></h3>
  <p class="res-desc">Description for target B</p>
</li>
<div class="page">
</body></html>`;

/** 假验证码页 */
export const CAPTCHA_HTML = `<html><head><title>安全验证</title></head><body>
<div class="seccaptcha">请完成验证码以继续访问 (captcha)</div></body></html>`;

/** 假文章页 */
export const ARTICLE_HTML = `<!DOCTYPE html><html><head>
<title>Understanding Large Language Models</title>
<link rel="canonical" href="https://blog.example.com/posts/llm-guide">
<meta name="author" content="Jane Doe">
<meta property="article:published_time" content="2026-10-01T08:00:00Z">
<meta property="og:site_name" content="Example Blog">
</head><body>
<nav><a href="/">Home</a><a href="/about">About</a></nav>
<article>
<h1>Understanding Large Language Models</h1>
<p>Large language models are trained on vast corpora of text. They learn statistical patterns that allow them to generate coherent responses.</p>
<p>Inference optimization reduces latency and cost. Techniques include quantization, distillation, and speculative decoding.</p>
</article>
<footer>Copyright 2026</footer>
<div><a href="https://external.example.com/ref1">External Reference</a>
<a href="/related/post2">Related Post</a></div>
</body></html>`;

/** 假 Hacker News JSON */
export const HN_JSON = {
  hits: [
    { title: 'Show HN: LLM harness', url: 'https://hn-target.example.com/a', created_at: '2026-11-01T10:00:00Z', author: 'alice', story_text: 'A harness for LLMs' },
    { title: 'Ask HN: inference cost?', story_id: 123, objectID: '123', created_at: '2026-10-20T12:00:00Z', author: 'bob' },
  ],
};

/** 假 juejin JSON */
export const JUEJIN_JSON = {
  err_no: 0,
  data: [
    {
      result_type: 2,
      result_model: {
        article_info: {
          article_id: '7000000000000000001',
          title: '大语言模型推理优化实践',
          brief_content: '介绍量化与蒸馏在大模型推理中的应用。',
          ctime: '1728000000',
          author_user_info: { user_name: '掘金作者' },
        },
      },
    },
  ],
};

/** 假 CSDN JSON */
export const CSDN_JSON = {
  result_vos: [
    {
      id: '140000000',
      title: '深度学习模型部署指南',
      description: '从训练到部署的完整流程。',
      url: 'https://blog.csdn.net/someone/article/details/140000000',
      create_time: '2026-09-15 10:00:00',
      nickname: 'CSDN作者',
    },
  ],
};

/** 假 YouTube 页面（含 videoRenderer） */
export const YOUTUBE_HTML = `<html><body><script>var ytInitialData = {
"contents":{"twoColumnSearchResultsRenderer":{"primaryContents":{"sectionListRenderer":{"contents":[
{"itemSectionRenderer":{"contents":[
{"videoRenderer":{"videoId":"dQw4w9WgXcQ","title":{"runs":[{"text":"LLM Tutorial Video"}]},"ownerText":{"runs":[{"text":"Tech Channel"}]},"publishedTimeText":{"simpleText":"2 days ago"},"detailedMetadataSnippets":[{"snippetText":{"runs":[{"text":"Learn about large language models."}]}}],"trackingParams":"abc"}},
{"videoRenderer":{"videoId":"abcdefghijk","title":{"runs":[{"text":"Second Video"}]},"ownerText":{"runs":[{"text":"Another Channel"}]},"publishedTimeText":{"simpleText":"1 week ago"},"trackingParams":"def"}}
]}}]}}}};</script></body></html>`;

/** 假 Bilibili 页面 */
export const BILIBILI_HTML = `<html><body>
<div class="bili-video-card">
  <a href="//www.bilibili.com/video/BV1xx411c7mD">
  <h3 class="bili-video-card__info--tit" title="大模型入门教程">大模型入门教程</h3>
  <span class="bili-video-card__info--author">某UP主</span>
  <span class="bili-video-card__info--date">· 2026-10-01</span>
  </a>
</div>
<div class="bili-video-card">
  <a href="//www.bilibili.com/video/BV1yy411c7mE">
  <h3 class="bili-video-card__info--tit" title="推理优化实战">推理优化实战</h3>
  <span class="bili-video-card__info--author">另一UP主</span>
  <span class="bili-video-card__info--date">· 2026-09-20</span>
  </a>
</div>
</body></html>`;

/** 假 Wikipedia JSON */
export const WIKI_JSON = {
  query: {
    search: [
      { title: 'Large language model', snippet: '<span class="searchmatch">Large</span> language models are neural networks.' },
      { title: 'Deep learning', snippet: 'Deep <span class="searchmatch">learning</span> is a subset of machine learning.' },
    ],
  },
};

/** 假 Google News RSS */
export const GNEWS_RSS = `<?xml version="1.0"?><rss version="2.0"><channel>
<item><title>AI Breakthrough - Reuters</title><link>https://news.google.com/rss/articles/abc</link><description>AI breakthrough reported</description><pubDate>Mon, 10 Nov 2026 06:00:00 GMT</pubDate></item>
<item><title>Model Release - The Verge</title><link>https://news.google.com/rss/articles/def</link><description>New model released</description><pubDate>Sun, 09 Nov 2026 09:30:00 GMT</pubDate></item>
</channel></rss>`;

/** 假翻译响应（Google gtx 形状） */
export const GTRANS_JSON = [[['Large language model', '大语言模型', null, null]], null, 'zh'];

/** 假 MyMemory 响应 */
export const MYMEMORY_JSON = { responseData: { translatedText: 'Large language model' }, responseStatus: 200, quotaFinished: false };

/**
 * 可控 HTTP 客户端。
 * @param {Record<string, {status?:number, body?:string, headers?:object, error?:object, location?:string}>} routes
 *        key 可以是完整 URL，或 URL 的子串（按最长匹配优先）
 */
export function makeFakeHttp(routes, { defaultRoute = null } = {}) {
  const calls = [];
  const stats = { requests: 0, retries: 0, failures: 0, cacheHits: 0 };
  const routeStats = { foreign: 0, domestic: 0, bypass: 0 };
  return {
    calls,
    stats,
    routeStats,
    async get(url, options = {}) {
      calls.push({ url, options });
      stats.requests += 1;
      let matched = null;
      let matchedKey = '';
      for (const key of Object.keys(routes)) {
        if (url.includes(key) && key.length > matchedKey.length) {
          matched = routes[key];
          matchedKey = key;
        }
      }
      if (!matched && defaultRoute) matched = defaultRoute;
      if (!matched) {
        const err = new Error(`no route matched: ${url}`);
        err.kind = 'not-found';
        err.status = 404;
        stats.failures += 1;
        throw err;
      }
      if (matched.error) {
        const err = new Error(matched.error.message ?? 'simulated failure');
        err.kind = matched.error.kind ?? 'network';
        err.status = matched.error.status ?? null;
        err.retryable = false;
        stats.failures += 1;
        throw err;
      }
      const headers = matched.headers ?? {};
      const body = matched.body ?? '';
      return {
        status: matched.status ?? 200,
        body,
        url,
        finalUrl: url,
        location: matched.location ?? null,
        route: 'test',
        elapsedMs: 1,
        bytes: body.length,
        headers,
        cached: false,
      };
    },
    async getJson(url, options = {}) {
      const res = await this.get(url, options);
      return { ...res, json: JSON.parse(res.body) };
    },
    async getText(url, options = {}) {
      return this.get(url, options);
    },
  };
}

/** 构造最小配置，避免测试读真实配置文件 */
export function makeTestConfig(overrides = {}) {
  return {
    proxy: { enabled: false, default: '', routes: { foreign: '', domestic: '' }, bypass: ['127.0.0.1'] },
    http: {
      timeoutMs: 2000,
      maxRetries: 0,
      backoffInitialMs: 1,
      backoffMaxMs: 5,
      concurrency: 8,
      maxResponseBytes: 1024 * 1024,
      userAgent: 'test-agent',
      cacheTtlMs: 1000,
      cacheMaxEntries: 10,
    },
    search: {
      defaultLanguages: ['zh', 'en'],
      maxLanguages: 24,
      maxResults: 60,
      perSourceLimit: 10,
      perSourceTimeoutMs: 1500,
      totalBudgetMs: 15000,
      snippetMaxChars: 400,
      contentMaxChars: 4000,
      contentFetchLimit: 5,
    },
    translation: { enabled: true, provider: 'google-gtx', fallbackProvider: 'mymemory', timeoutMs: 1000, cacheTtlMs: 1000 },
    session: { dir: './test/.tmp-sessions', ttlMs: 60000, maxSessions: 20 },
    sources: { disabled: [], enabled: [] },
    credentials: {},
    logging: { level: 'error', redact: [] },
    __meta: { configPath: null, loadError: null, projectRoot: process.cwd() },
    ...overrides,
  };
}
