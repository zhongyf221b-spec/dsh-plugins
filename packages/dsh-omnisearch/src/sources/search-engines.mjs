/**
 * 通用搜索引擎适配器。
 *
 * 每个适配器声明：
 *  - type: 来源类型（web/news/forum/blog/video/qna/docs/resource）
 *  - route: 'foreign' | 'domestic' | 'auto' —— 决定走代理还是直连
 *  - search(query, ctx) → { results, status?, error?, boundary?, requestUrl? }
 *
 * 访问边界（验证码、登录墙）一律返回 access-boundary，并把 boundary 写进 errors，
 * 不伪装成 empty 或 ok。
 */
import { makeResult, makeSourceOutcome, SOURCE_STATUS, looksLikeBoundary, truncate, httpOptions } from './common.mjs';
import { parseFeed, stripTags, decodeEntities, absolutize, unwrapRedirect, parseDate } from '../text.mjs';

const HTML_ACCEPT = 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8';

/** 把 HTML 结果块正则匹配为条目 */
function collect(html, re, mapFn) {
  const out = [];
  if (!html) return out;
  for (const m of html.matchAll(re)) {
    const item = mapFn(m);
    if (item && item.url) out.push(item);
  }
  return out;
}

// ─────────────────────────────────────────────────────────────
// Bing（RSS 端点：结构化、稳定、无需解析 HTML）
// ─────────────────────────────────────────────────────────────
function makeBingRss({ name, host, route, label }) {
  return {
    name,
    label,
    type: 'web',
    route,
    regions: route === 'domestic' ? ['CN'] : ['*'],
    languages: ['*'],
    async search(query, ctx) {
      const url = `https://${host}/search?q=${encodeURIComponent(query)}&format=rss&count=${ctx.perSourceLimit}`;
      const res = await ctx.http.get(url, {
        accept: 'application/rss+xml,application/xml,text/xml;q=0.9,*/*;q=0.5',
        timeoutMs: ctx.timeoutMs,
        queueTimeoutMs: ctx.queueTimeoutMs,
        followRedirect: true,
        maxRedirects: 3,
      });
      const items = parseFeed(res.body, `https://${host}/`);
      if (items.length === 0) {
        const boundary = looksLikeBoundary(res.body, res.status);
        return makeSourceOutcome(boundary ? SOURCE_STATUS.ACCESS_BOUNDARY : SOURCE_STATUS.EMPTY, {
          requestUrl: url,
          error: boundary ? `boundary: ${boundary}` : 'no items in RSS feed',
          boundary,
        });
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
            sourceName: name,
            sourceType: 'web',
            queryUsed: query,
            queryLanguage: ctx.queryLanguage,
            rank: i + 1,
          }),
        ),
      });
    },
  };
}

// ─────────────────────────────────────────────────────────────
// DuckDuckGo HTML 端点
// ─────────────────────────────────────────────────────────────
const duckduckgo = {
  name: 'duckduckgo',
  label: 'DuckDuckGo (HTML)',
  type: 'web',
  route: 'foreign',
  regions: ['*'],
  languages: ['*'],
  async search(query, ctx) {
    const url = `https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}&kl=${ctx.regionHint?.toLowerCase() ?? 'wt-wt'}`;
    const res = await ctx.http.get(url, { accept: HTML_ACCEPT, timeoutMs: ctx.timeoutMs });
    const boundary = looksLikeBoundary(res.body, res.status) ?? (res.status === 202 || /anomaly/i.test(res.body) ? 'anti-bot-challenge' : null);
    const anchors = [...res.body.matchAll(/<a[^>]*class="result__a"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/g)];
    const snippets = [...res.body.matchAll(/class="result__snippet"[^>]*>([\s\S]*?)<\/a>/g)].map((m) => stripTags(m[1]));
    if (anchors.length === 0) {
      return makeSourceOutcome(boundary ? SOURCE_STATUS.ACCESS_BOUNDARY : SOURCE_STATUS.EMPTY, {
        requestUrl: url,
        error: boundary ? `boundary: ${boundary}` : 'no result anchors matched',
        boundary,
      });
    }
    const results = anchors.slice(0, ctx.perSourceLimit).map((m, i) =>
      makeResult({
        title: stripTags(m[2]),
        url: unwrapRedirect(decodeEntities(m[1])),
        snippet: snippets[i] ?? null,
        sourceName: 'duckduckgo',
        sourceType: 'web',
        queryUsed: query,
        queryLanguage: ctx.queryLanguage,
        rank: i + 1,
      }),
    );
    return makeSourceOutcome(SOURCE_STATUS.OK, { results, requestUrl: url });
  },
};

const duckduckgoLite = {
  name: 'duckduckgo-lite',
  label: 'DuckDuckGo (Lite)',
  type: 'web',
  route: 'foreign',
  regions: ['*'],
  languages: ['*'],
  async search(query, ctx) {
    const url = `https://lite.duckduckgo.com/lite/?q=${encodeURIComponent(query)}`;
    const res = await ctx.http.get(url, { accept: HTML_ACCEPT, timeoutMs: ctx.timeoutMs });
    const boundary = looksLikeBoundary(res.body, res.status) ?? (res.status === 202 || /anomaly/i.test(res.body) ? 'anti-bot-challenge' : null);
    const links = [...res.body.matchAll(/<a[^>]*class="result-link"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/g)];
    const snips = [...res.body.matchAll(/class="result-snippet"[^>]*>([\s\S]*?)<\/td>/g)].map((m) => stripTags(m[1]));
    if (links.length === 0) {
      return makeSourceOutcome(boundary ? SOURCE_STATUS.ACCESS_BOUNDARY : SOURCE_STATUS.EMPTY, {
        requestUrl: url,
        error: boundary ? `boundary: ${boundary}` : 'no result-link matched',
        boundary,
      });
    }
    return makeSourceOutcome(SOURCE_STATUS.OK, {
      requestUrl: url,
      results: links.slice(0, ctx.perSourceLimit).map((m, i) =>
        makeResult({
          title: stripTags(m[2]),
          url: unwrapRedirect(decodeEntities(m[1])),
          snippet: snips[i] ?? null,
          sourceName: 'duckduckgo-lite',
          sourceType: 'web',
          queryUsed: query,
          queryLanguage: ctx.queryLanguage,
          rank: i + 1,
        }),
      ),
    });
  },
};

// ─────────────────────────────────────────────────────────────
// Brave Search（HTML）
// ─────────────────────────────────────────────────────────────
const brave = {
  name: 'brave',
  label: 'Brave Search',
  type: 'web',
  route: 'foreign',
  regions: ['*'],
  languages: ['*'],
  async search(query, ctx) {
    const url = `https://search.brave.com/search?q=${encodeURIComponent(query)}&source=web`;
    const res = await ctx.http.get(url, { accept: HTML_ACCEPT, timeoutMs: ctx.timeoutMs });
    const boundary = looksLikeBoundary(res.body, res.status);
    // Brave 的每个结果块以 data-type="web" 开头
    const blocks = [...res.body.split(/(?=data-type="web")/)].filter((b) => b.startsWith('data-type="web"'));
    const results = [];
    for (const block of blocks) {
      if (results.length >= ctx.perSourceLimit) break;
      const linkM = /<a[^>]+href="(https?:\/\/[^"]+)"[^>]*>/.exec(block);
      const titleM = /<div[^>]*class="title[^"]*"[^>]*>([\s\S]{0,300}?)<\/div>/.exec(block);
      const descM = /<div[^>]*class="snippet-description[^"]*"[^>]*>([\s\S]{0,600}?)<\/div>/.exec(block);
      if (!linkM) continue;
      const host = new URL(linkM[1]).hostname;
      if (host.endsWith('brave.com')) continue;
      results.push(
        makeResult({
          title: titleM ? stripTags(titleM[1]) : null,
          url: decodeEntities(linkM[1]),
          snippet: descM ? stripTags(descM[1]) : null,
          sourceName: 'brave',
          sourceType: 'web',
          queryUsed: query,
          queryLanguage: ctx.queryLanguage,
          rank: results.length + 1,
        }),
      );
    }
    if (results.length === 0) {
      return makeSourceOutcome(boundary ? SOURCE_STATUS.ACCESS_BOUNDARY : SOURCE_STATUS.EMPTY, {
        requestUrl: url,
        error: boundary ? `boundary: ${boundary}` : 'no web result blocks',
        boundary,
      });
    }
    return makeSourceOutcome(SOURCE_STATUS.OK, { results, requestUrl: url });
  },
};

// ─────────────────────────────────────────────────────────────
// 360 搜索（国内直连）
// ─────────────────────────────────────────────────────────────
const so360 = {
  name: 'so360',
  label: '360 搜索',
  type: 'web',
  route: 'domestic',
  regions: ['CN'],
  languages: ['zh', '*'],
  async search(query, ctx) {
    const url = `https://www.so.com/s?q=${encodeURIComponent(query)}&pn=1`;
    const res = await ctx.http.get(url, { accept: HTML_ACCEPT, timeoutMs: ctx.timeoutMs });
    const boundary = looksLikeBoundary(res.body, res.status);
    const lis = [...res.body.matchAll(/<li class="res-list[\s\S]*?(?=<li class="res-list|<div class="page)/g)];
    const results = [];
    for (const m of lis) {
      if (results.length >= ctx.perSourceLimit) break;
      const block = m[0];
      const titleM = /<h3[^>]*>([\s\S]{0,600}?)<\/h3>/.exec(block);
      const targetM = /data-mdurl="([^"]+)"/.exec(block);
      const hrefM = /<h3[^>]*>[\s\S]{0,200}?<a[^>]*href="([^"]+)"/.exec(block);
      const descM = /class="res-desc"[^>]*>([\s\S]{0,800}?)<\/p>/.exec(block);
      const target = targetM ? decodeEntities(targetM[1]) : hrefM ? absolutize(decodeEntities(hrefM[1]), 'https://www.so.com/') : null;
      if (!target || /so\.com\/link|hao\.360\.com/.test(target)) continue;
      const title = titleM ? stripTags(titleM[1]) : '';
      if (!title) continue;
      results.push(
        makeResult({
          title,
          url: target,
          snippet: descM ? stripTags(descM[1]) : null,
          sourceName: 'so360',
          sourceType: 'web',
          region: 'CN',
          queryUsed: query,
          queryLanguage: ctx.queryLanguage,
          rank: results.length + 1,
        }),
      );
    }
    if (results.length === 0) {
      return makeSourceOutcome(boundary ? SOURCE_STATUS.ACCESS_BOUNDARY : SOURCE_STATUS.EMPTY, {
        requestUrl: url,
        error: boundary ? `boundary: ${boundary}` : 'no res-list entries',
        boundary,
      });
    }
    return makeSourceOutcome(SOURCE_STATUS.OK, { results, requestUrl: url });
  },
};

// ─────────────────────────────────────────────────────────────
// 百度（国内直连，反爬严格：命中验证码时明确标记）
// ─────────────────────────────────────────────────────────────
const baidu = {
  name: 'baidu',
  label: '百度',
  type: 'web',
  route: 'domestic',
  regions: ['CN'],
  languages: ['zh', '*'],
  async search(query, ctx) {
    const url = `https://www.baidu.com/s?wd=${encodeURIComponent(query)}&rn=${ctx.perSourceLimit}&ie=utf-8`;
    const res = await ctx.http.get(url, {
      accept: HTML_ACCEPT,
      timeoutMs: ctx.timeoutMs,
        queueTimeoutMs: ctx.queueTimeoutMs,
      headers: { cookie: 'BAIDUID=0:FG=1;' },
      followRedirect: false,
    });
    // 302 到 seccaptcha 就是验证码墙
    if (res.location && /seccaptcha|captcha/i.test(res.location)) {
      return makeSourceOutcome(SOURCE_STATUS.ACCESS_BOUNDARY, {
        requestUrl: url,
        error: 'boundary: captcha',
        boundary: 'captcha',
        detail: truncate(res.location, 200),
      });
    }
    const boundary = looksLikeBoundary(res.body, res.status);
    const blocks = [...res.body.matchAll(/<h3[^>]*class="[^"]*(?:t|vr-title|c-title)[^"]*"[^>]*>[\s\S]{0,400}?<\/h3>/g)];
    const results = [];
    for (const b of blocks) {
      if (results.length >= ctx.perSourceLimit) break;
      const hrefM = /<a[^>]*href="([^"]+)"/.exec(b[0]);
      const title = stripTags(b[0]);
      if (!hrefM || !title) continue;
      const target = absolutize(decodeEntities(hrefM[1]), 'https://www.baidu.com/');
      // 百度跳转链接无法离线解出真实目标，保留跳转形态但标记
      results.push(
        makeResult({
          title,
          url: target,
          snippet: null,
          sourceName: 'baidu',
          sourceType: 'web',
          region: 'CN',
          queryUsed: query,
          queryLanguage: ctx.queryLanguage,
          rank: results.length + 1,
          extra: { url_is_redirect: /baidu\.com\/link/.test(target) },
        }),
      );
    }
    if (results.length === 0) {
      return makeSourceOutcome(boundary ? SOURCE_STATUS.ACCESS_BOUNDARY : SOURCE_STATUS.EMPTY, {
        requestUrl: url,
        error: boundary ? `boundary: ${boundary}` : 'no title anchors',
        boundary,
      });
    }
    return makeSourceOutcome(SOURCE_STATUS.OK, { results, requestUrl: url });
  },
};

// ─────────────────────────────────────────────────────────────
// 搜狗 / Yandex / Ecosia / Startpage / Presearch：实测被访问边界拦住
// 保留适配器，让调用方能看到「为什么这个源没有结果」
// ─────────────────────────────────────────────────────────────
function makeBoundaryProbe({ name, label, type = 'web', route = 'domestic', urlFn, expectPattern }) {
  return {
    name,
    label,
    type,
    route,
    regions: ['*'],
    languages: ['*'],
    async search(query, ctx) {
      const url = urlFn(query, ctx);
      try {
        const res = await ctx.http.get(url, { accept: HTML_ACCEPT, timeoutMs: ctx.timeoutMs });
        const matched = expectPattern ? expectPattern.test(res.body) : false;
        const boundary = looksLikeBoundary(res.body, res.status) ?? (matched ? null : 'unparsable-or-blocked');
        if (!matched) {
          return makeSourceOutcome(SOURCE_STATUS.ACCESS_BOUNDARY, {
            requestUrl: url,
            error: `boundary: ${boundary ?? 'no parseable results'}`,
            boundary: boundary ?? 'no-parseable-results',
            detail: `response ${res.status}, ${res.bytes} bytes`,
          });
        }
        return makeSourceOutcome(SOURCE_STATUS.EMPTY, { requestUrl: url, error: 'adapter matched but no items extracted' });
      } catch (err) {
        return makeSourceOutcome(SOURCE_STATUS.NETWORK, { requestUrl: url, error: err.message });
      }
    },
  };
}

const sogou = makeBoundaryProbe({
  name: 'sogou',
  label: '搜狗',
  urlFn: (q) => `https://www.sogou.com/web?query=${encodeURIComponent(q)}`,
  expectPattern: /<h3[^>]*class="vr-title/,
});
const yandex = makeBoundaryProbe({
  name: 'yandex',
  label: 'Yandex',
  route: 'foreign',
  urlFn: (q) => `https://yandex.com/search/?text=${encodeURIComponent(q)}`,
  expectPattern: /OrganicTitle/,
});
const ecosia = makeBoundaryProbe({
  name: 'ecosia',
  label: 'Ecosia',
  route: 'foreign',
  urlFn: (q) => `https://www.ecosia.org/search?q=${encodeURIComponent(q)}`,
  expectPattern: /<article/,
});
const startpage = makeBoundaryProbe({
  name: 'startpage',
  label: 'Startpage',
  route: 'foreign',
  urlFn: (q) => `https://www.startpage.com/sp/search?query=${encodeURIComponent(q)}`,
  expectPattern: /class="w-gl__result/,
});
const presearch = makeBoundaryProbe({
  name: 'presearch',
  label: 'Presearch',
  route: 'foreign',
  urlFn: (q) => `https://presearch.com/search?q=${encodeURIComponent(q)}`,
  expectPattern: /class="search-result/,
});
const mojeek = {
  name: 'mojeek',
  label: 'Mojeek',
  type: 'web',
  route: 'foreign',
  regions: ['*'],
  languages: ['*'],
  async search(query, ctx) {
    const url = `https://www.mojeek.com/search?q=${encodeURIComponent(query)}`;
    const res = await ctx.http.get(url, { accept: HTML_ACCEPT, timeoutMs: ctx.timeoutMs });
    const results = collect(res.body, /<li>\s*<h2>\s*<a[^>]+href="([^"]+)"[^>]*>([\s\S]{0,300}?)<\/a>\s*<\/h2>([\s\S]{0,600}?)<\/li>/g, (m) => ({
      url: absolutize(decodeEntities(m[1]), 'https://www.mojeek.com/'),
      title: stripTags(m[2]),
      snippet: stripTags(m[3]),
    }));
    if (results.length === 0) {
      const boundary = looksLikeBoundary(res.body, res.status);
      return makeSourceOutcome(boundary ? SOURCE_STATUS.ACCESS_BOUNDARY : SOURCE_STATUS.EMPTY, {
        requestUrl: url,
        error: boundary ? `boundary: ${boundary}` : 'no <li><h2><a> blocks',
        boundary,
      });
    }
    return makeSourceOutcome(SOURCE_STATUS.OK, {
      requestUrl: url,
      results: results.slice(0, ctx.perSourceLimit).map((r, i) =>
        makeResult({
          title: r.title,
          url: r.url,
          snippet: r.snippet,
          sourceName: 'mojeek',
          sourceType: 'web',
          queryUsed: query,
          queryLanguage: ctx.queryLanguage,
          rank: i + 1,
        }),
      ),
    });
  },
};

const wiby = {
  name: 'wiby',
  label: 'Wiby',
  type: 'web',
  route: 'foreign',
  regions: ['*'],
  languages: ['en'],
  async search(query, ctx) {
    const url = `https://wiby.me/?q=${encodeURIComponent(query)}`;
    const res = await ctx.http.get(url, { accept: HTML_ACCEPT, timeoutMs: ctx.timeoutMs });
    // Wiby 的结果块：<blockquote><a class="tlink" href="URL">Title</a> - 描述 <span>...</span></blockquote>
    const results = collect(res.body, /<a[^>]*class="tlink"[^>]*href="([^"]+)"[^>]*>([\s\S]{0,300}?)<\/a>([\s\S]{0,600}?)<\/blockquote>/g, (m) => ({
      url: absolutize(decodeEntities(m[1]), 'https://wiby.me/'),
      title: stripTags(m[2]),
      snippet: stripTags(m[3]).replace(/^\s*[-–]\s*/, '').slice(0, 400),
    }));
    if (results.length === 0) {
      return makeSourceOutcome(SOURCE_STATUS.EMPTY, { requestUrl: url, error: 'no tlink result blocks' });
    }
    return makeSourceOutcome(SOURCE_STATUS.OK, {
      requestUrl: url,
      results: results.slice(0, ctx.perSourceLimit).map((r, i) =>
        makeResult({
          title: r.title,
          url: r.url,
          snippet: r.snippet,
          sourceName: 'wiby',
          sourceType: 'web',
          queryUsed: query,
          queryLanguage: ctx.queryLanguage,
          rank: i + 1,
        }),
      ),
    });
  },
};

export const webSearchSources = [
  makeBingRss({ name: 'bing-cn', label: 'Bing 中国', host: 'cn.bing.com', route: 'domestic' }),
  makeBingRss({ name: 'bing', label: 'Bing', host: 'www.bing.com', route: 'foreign' }),
  duckduckgo,
  duckduckgoLite,
  brave,
  so360,
  baidu,
  sogou,
  yandex,
  ecosia,
  startpage,
  presearch,
  mojeek,
  wiby,
];
