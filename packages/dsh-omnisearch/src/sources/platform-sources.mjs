/**
 * 平台内检索来源：视频、博客、技术社区、论坛。
 * 全部基于各平台公开页面/公开接口；命中访问边界时明确标注。
 */
import { makeResult, makeSourceOutcome, SOURCE_STATUS, looksLikeBoundary, truncate, httpOptions } from './common.mjs';
import { stripTags, decodeEntities, absolutize, parseDate, regionFromUrl } from '../text.mjs';

// ── Bilibili 视频（HTML 卡片解析） ────────────────────────
const bilibili = {
  name: 'bilibili',
  label: '哔哩哔哩',
  type: 'video',
  route: 'domestic',
  regions: ['CN'],
  languages: ['zh'],
  async search(query, ctx) {
    const url = `https://search.bilibili.com/all?keyword=${encodeURIComponent(query)}`;
    const res = await ctx.http.get(url, { accept: 'text/html', timeoutMs: ctx.timeoutMs });
    const boundary = looksLikeBoundary(res.body, res.status);
    const blocks = [...res.body.matchAll(/<div[^>]*class="[^"]*bili-video-card[\s\S]{0,4000}?(?=<div[^>]*class="[^"]*bili-video-card|<\/div>\s*<\/div>\s*<\/div>)/g)];
    const bvRe = /\/video\/(BV[0-9A-Za-z]{10})/g;
    const results = [];
    const seen = new Set();
    for (const b of blocks) {
      if (results.length >= ctx.perSourceLimit) break;
      const block = b[0];
      const bv = [...block.matchAll(bvRe)][0]?.[1];
      if (!bv || seen.has(bv)) continue;
      seen.add(bv);
      const titleM = /<h3[^>]*class="[^"]*bili-video-card__info--tit[^"]*"[^>]*title="([^"]+)"/.exec(block)
        ?? /class="[^"]*bili-video-card__info--tit[^"]*"[^>]*>([\s\S]{0,300}?)<\/h3>/.exec(block);
      const authorM = /class="[^"]*bili-video-card__info--author[^"]*"[^>]*>([\s\S]{0,80}?)<\/span>/.exec(block);
      const dateM = /class="[^"]*bili-video-card__info--date[^"]*"[^>]*>([\s\S]{0,60}?)<\/span>/.exec(block);
      results.push(
        makeResult({
          title: titleM ? stripTags(titleM[1]) : null,
          url: `https://www.bilibili.com/video/${bv}`,
          snippet: authorM ? `UP: ${stripTags(authorM[1])}` : null,
          publishedAt: dateM ? parseDate(stripTags(dateM[1]).replace(/^·\s*/, '')) : null,
          author: authorM ? stripTags(authorM[1]) : null,
          sourceName: 'bilibili',
          sourceType: 'video',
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
        error: boundary ? `boundary: ${boundary}` : 'no bili-video-card blocks',
        boundary,
      });
    }
    return makeSourceOutcome(SOURCE_STATUS.OK, { results, requestUrl: url });
  },
};

// ── YouTube（ytInitialData 提取） ─────────────────────────
const youtube = {
  name: 'youtube',
  label: 'YouTube',
  type: 'video',
  route: 'foreign',
  regions: ['*'],
  languages: ['*'],
  async search(query, ctx) {
    const url = `https://www.youtube.com/results?search_query=${encodeURIComponent(query)}&hl=${ctx.queryLanguage ?? 'en'}`;
    const res = await ctx.http.get(url, { accept: 'text/html', timeoutMs: ctx.timeoutMs });
    const boundary = looksLikeBoundary(res.body, res.status);
    const results = [];
    const seen = new Set();
    // videoRenderer 里取 videoId + title + ownerText + publishedTimeText
    const rendererRe = /"videoRenderer":\{([\s\S]{0,6000}?)"trackingParams"/g;
    for (const m of res.body.matchAll(rendererRe)) {
      if (results.length >= ctx.perSourceLimit) break;
      const block = m[1];
      const idM = /"videoId":"([A-Za-z0-9_-]{11})"/.exec(block);
      if (!idM || seen.has(idM[1])) continue;
      seen.add(idM[1]);
      const titleM = /"title":\{"runs":\[\{"text":"((?:[^"\\]|\\.)*)"/.exec(block);
      const ownerM = /"ownerText":\{"runs":\[\{"text":"((?:[^"\\]|\\.)*)"/.exec(block);
      const pubM = /"publishedTimeText":\{"simpleText":"((?:[^"\\]|\\.)*)"/.exec(block);
      const descM = /"detailedMetadataSnippets":\[\{"snippetText":\{"runs":\[\{"text":"((?:[^"\\]|\\.)*)"/.exec(block);
      const decode = (s) => {
        try {
          return JSON.parse(`"${s}"`);
        } catch {
          return s;
        }
      };
      results.push(
        makeResult({
          title: titleM ? decode(titleM[1]) : null,
          url: `https://www.youtube.com/watch?v=${idM[1]}`,
          snippet: descM ? decode(descM[1]).slice(0, 300) : null,
          publishedAt: pubM ? parseDate(decode(pubM[1])) : null,
          author: ownerM ? decode(ownerM[1]) : null,
          sourceName: 'youtube',
          sourceType: 'video',
          queryUsed: query,
          queryLanguage: ctx.queryLanguage,
          rank: results.length + 1,
        }),
      );
    }
    if (results.length === 0) {
      return makeSourceOutcome(boundary ? SOURCE_STATUS.ACCESS_BOUNDARY : SOURCE_STATUS.EMPTY, {
        requestUrl: url,
        error: boundary ? `boundary: ${boundary}` : 'no videoRenderer blocks',
        boundary,
      });
    }
    return makeSourceOutcome(SOURCE_STATUS.OK, { results, requestUrl: url });
  },
};

// ── 掘金（公开搜索 API） ──────────────────────────────────
const juejin = {
  name: 'juejin',
  label: '掘金',
  type: 'blog',
  route: 'domestic',
  regions: ['CN'],
  languages: ['zh'],
  async search(query, ctx) {
    const url = `https://api.juejin.cn/search_api/v1/search?query=${encodeURIComponent(query)}&id_type=0&cursor=0&limit=${ctx.perSourceLimit}`;
    const res = await ctx.http.get(url, { accept: 'application/json', timeoutMs: ctx.timeoutMs });
    let json;
    try {
      json = JSON.parse(res.body);
    } catch {
      return makeSourceOutcome(SOURCE_STATUS.PARSE_ERROR, { requestUrl: url, error: 'invalid JSON', detail: truncate(res.body, 160) });
    }
    const results = [];
    for (const row of json.data ?? []) {
      if (results.length >= ctx.perSourceLimit) break;
      const model = row.result_model ?? {};
      const info = model.article_info ?? model;
      const id = info.article_id ?? info.articleId ?? row.article_id;
      const title = info.title ?? row.title_highlight;
      if (!id || !title) continue;
      results.push(
        makeResult({
          title: stripTags(title),
          url: `https://juejin.cn/post/${id}`,
          snippet: stripTags(info.brief_content ?? row.content_highlight ?? '').slice(0, 400) || null,
          publishedAt: info.ctime ? new Date(Number(info.ctime) * 1000).toISOString() : null,
          author: info.author_user_info?.user_name ?? null,
          sourceName: 'juejin',
          sourceType: 'blog',
          region: 'CN',
          queryUsed: query,
          queryLanguage: ctx.queryLanguage,
          rank: results.length + 1,
        }),
      );
    }
    if (results.length === 0) {
      return makeSourceOutcome(SOURCE_STATUS.EMPTY, { requestUrl: url, error: 'no parseable juejin items' });
    }
    return makeSourceOutcome(SOURCE_STATUS.OK, { results, requestUrl: url });
  },
};

// ── CSDN（公开搜索 API） ──────────────────────────────────
const csdn = {
  name: 'csdn',
  label: 'CSDN',
  type: 'blog',
  route: 'domestic',
  regions: ['CN'],
  languages: ['zh'],
  async search(query, ctx) {
    const url = `https://so.csdn.net/api/v3/search?q=${encodeURIComponent(query)}&t=all&p=1`;
    const res = await ctx.http.get(url, { accept: 'application/json', timeoutMs: ctx.timeoutMs });
    let json;
    try {
      json = JSON.parse(res.body);
    } catch {
      return makeSourceOutcome(SOURCE_STATUS.PARSE_ERROR, { requestUrl: url, error: 'invalid JSON', detail: truncate(res.body, 160) });
    }
    const items = json.result_vos ?? [];
    if (items.length === 0) {
      return makeSourceOutcome(SOURCE_STATUS.EMPTY, { requestUrl: url, error: 'no result_vos' });
    }
    const results = items.slice(0, ctx.perSourceLimit).map((it, i) =>
      makeResult({
        title: stripTags(it.title?.replace(/<[^>]+>/g, '') ?? ''),
        url: it.url ?? (it.id ? `https://blog.csdn.net/${it.username ?? 'unknown'}/article/details/${it.id}` : null),
        snippet: stripTags(it.description ?? '').slice(0, 400) || null,
        publishedAt: parseDate(it.create_time ?? it.update_time ?? null),
        author: it.nickname ?? it.username ?? null,
        sourceName: 'csdn',
        sourceType: 'blog',
        region: 'CN',
        queryUsed: query,
        queryLanguage: ctx.queryLanguage,
        rank: i + 1,
      }),
    );
    return makeSourceOutcome(SOURCE_STATUS.OK, { requestUrl: url, results: results.filter(Boolean) });
  },
};

// ── 博客园（HTML，可能命中 302 拦截） ─────────────────────
const cnblogs = {
  name: 'cnblogs',
  label: '博客园',
  type: 'blog',
  route: 'domestic',
  regions: ['CN'],
  languages: ['zh'],
  async search(query, ctx) {
    const url = `https://zzk.cnblogs.com/s?w=${encodeURIComponent(query)}`;
    const res = await ctx.http.get(url, { accept: 'text/html', timeoutMs: ctx.timeoutMs,
      queueTimeoutMs: ctx.queueTimeoutMs, followRedirect: false });
    if (res.location) {
      return makeSourceOutcome(SOURCE_STATUS.ACCESS_BOUNDARY, {
        requestUrl: url,
        error: 'boundary: cnblogs redirected (likely anti-bot)',
        boundary: 'redirect',
        detail: truncate(res.location, 160),
      });
    }
    const boundary = looksLikeBoundary(res.body, res.status);
    const results = [];
    for (const m of res.body.matchAll(/<div[^>]*class="[^"]*searchItem[^"]*"[\s\S]{0,3000}?<\/div>\s*<\/div>/g)) {
      if (results.length >= ctx.perSourceLimit) break;
      const block = m[0];
      const linkM = /<a[^>]+href="([^"]+)"[^>]*class="[^"]*title[^"]*"[^>]*>([\s\S]{0,300}?)<\/a>/.exec(block)
        ?? /<h3[^>]*>\s*<a[^>]+href="([^"]+)"[^>]*>([\s\S]{0,300}?)<\/a>/.exec(block);
      if (!linkM) continue;
      const descM = /<p[^>]*class="[^"]*c_b_p_desc[^"]*"[^>]*>([\s\S]{0,500}?)<\/p>/.exec(block);
      results.push(
        makeResult({
          title: stripTags(linkM[2]),
          url: absolutize(decodeEntities(linkM[1]), 'https://zzk.cnblogs.com/'),
          snippet: descM ? stripTags(descM[1]) : null,
          sourceName: 'cnblogs',
          sourceType: 'blog',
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
        error: boundary ? `boundary: ${boundary}` : 'no searchItem blocks',
        boundary,
      });
    }
    return makeSourceOutcome(SOURCE_STATUS.OK, { results, requestUrl: url });
  },
};

// ── SegmentFault（__NEXT_DATA__） ─────────────────────────
const segmentfault = {
  name: 'segmentfault',
  label: 'SegmentFault',
  type: 'qna',
  route: 'domestic',
  regions: ['CN'],
  languages: ['zh'],
  async search(query, ctx) {
    const url = `https://segmentfault.com/search?q=${encodeURIComponent(query)}`;
    const res = await ctx.http.get(url, { accept: 'text/html', timeoutMs: ctx.timeoutMs });
    const nextData = /<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/.exec(res.body);
    if (!nextData) {
      const boundary = looksLikeBoundary(res.body, res.status);
      return makeSourceOutcome(boundary ? SOURCE_STATUS.ACCESS_BOUNDARY : SOURCE_STATUS.PARSE_ERROR, {
        requestUrl: url,
        error: boundary ? `boundary: ${boundary}` : '__NEXT_DATA__ not found',
        boundary,
      });
    }
    let json;
    try {
      json = JSON.parse(nextData[1]);
    } catch {
      return makeSourceOutcome(SOURCE_STATUS.PARSE_ERROR, { requestUrl: url, error: 'NEXT_DATA JSON invalid' });
    }
    const state = json.props?.pageProps?.initialState;
    const rows = state?.search?.rows ?? state?.rows ?? [];
    const results = [];
    for (const row of rows) {
      if (results.length >= ctx.perSourceLimit) break;
      const title = row.title ?? row.name;
      const id = row.id ?? row._id;
      if (!title || !id) continue;
      const kind = row.type === 'article' ? 'a' : 'q';
      results.push(
        makeResult({
          title: stripTags(title),
          url: `https://segmentfault.com/${kind}/${id}`,
          snippet: stripTags(row.description ?? row.excerpt ?? '').slice(0, 400) || null,
          publishedAt: row.createdAt ? parseDate(row.createdAt) : null,
          author: row.user?.name ?? null,
          sourceName: 'segmentfault',
          sourceType: 'qna',
          region: 'CN',
          queryUsed: query,
          queryLanguage: ctx.queryLanguage,
          rank: results.length + 1,
        }),
      );
    }
    // 结构化数据形状随站点版本变化，取不到就如实报告
    if (results.length === 0) {
      return makeSourceOutcome(SOURCE_STATUS.PARTIAL, {
        requestUrl: url,
        error: 'NEXT_DATA present but search rows not at expected path',
        detail: `pageProps keys: ${Object.keys(json.props?.pageProps ?? {}).join(',')}`,
      });
    }
    return makeSourceOutcome(SOURCE_STATUS.OK, { results, requestUrl: url });
  },
};

export const platformSources = [bilibili, youtube, juejin, csdn, cnblogs, segmentfault];
