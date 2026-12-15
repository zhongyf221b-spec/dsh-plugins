/**
 * 正文抓取：单页抓取 → 标题/作者/时间/正文/语言；可选翻译摘要。
 * 失败时返回明确 status，不返回空正文冒充成功。
 */
import { HttpClient } from './http.mjs';
import {
  extractTitle, extractMeta, extractCanonical, extractMainText, extractLinks,
  detectLanguage, parseDate, normalizeUrl, regionFromUrl, truncate, stripTags,
} from './text.mjs';
import { looksLikeBoundary, SOURCE_STATUS, statusFromHttpKind } from './sources/common.mjs';

const VIDEO_HOSTS = ['youtube.com', 'youtu.be', 'bilibili.com', 'b23.tv', 'vimeo.com', 'douyin.com', 'ixigua.com'];

export class ContentFetcher {
  constructor(config, http, translator) {
    this.config = config;
    this.http = http;
    this.translator = translator;
  }

  /**
   * @param {string} url
   * @param {{includeLinks?:boolean, maxChars?:number, translateTo?:string}} options
   */
  async fetch(url, options = {}) {
    const started = Date.now();
    const requestedUrl = url;
    const normalized = normalizeUrl(url);
    if (!normalized) {
      return this.failure(requestedUrl, SOURCE_STATUS.PARSE_ERROR, 'invalid URL');
    }

    let res;
    try {
      res = await this.http.get(normalized, {
        accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        timeoutMs: this.config.http.timeoutMs,
        followRedirect: true,
        maxRedirects: 5,
      });
    } catch (err) {
      const status = err.kind ? statusFromHttpKind(err.kind, err.status) : SOURCE_STATUS.NETWORK;
      return this.failure(requestedUrl, status, err.message, { elapsedMs: Date.now() - started, httpStatus: err.status ?? null });
    }

    const finalUrl = res.finalUrl ?? normalized;
    const boundary = looksLikeBoundary(res.body, res.status);
    const contentType = String(res.headers?.['content-type'] ?? '');
    const isHtml = /html|xml/i.test(contentType) || /<html|<body/i.test(res.body.slice(0, 500));

    const meta = isHtml ? extractMeta(res.body, ['og:title', 'og:description', 'description', 'author', 'article:published_time', 'article:author', 'og:site_name', 'og:url', 'datePublished', 'pubdate']) : {};
    const title = (isHtml ? extractTitle(res.body) : '') || meta['og:title'] || null;
    const canonical = isHtml ? extractCanonical(res.body, finalUrl) : null;
    const text = isHtml ? extractMainText(res.body) : (contentType.includes('json') ? res.body : res.body);
    const trimmed = truncate(text, options.maxChars ?? this.config.search.contentMaxChars);
    const language = text ? detectLanguage(`${title ?? ''} ${text}`) : null;

    const publishedRaw = meta['article:published_time'] ?? meta.datePublished ?? meta.pubdate ?? null;
    const author = meta.author ?? meta['article:author'] ?? null;

    const links = options.includeLinks && isHtml ? extractLinks(res.body, finalUrl, 200) : undefined;

    let translated = null;
    let translationError = null;
    if (options.translateTo && text) {
      const result = await this.translator.translate(trimmed.slice(0, 4000), options.translateTo, { sourceLang: language ?? 'auto' });
      if (result.text) {
        translated = { target_language: options.translateTo, provider: result.provider, text: truncate(result.text, options.maxChars ?? this.config.search.contentMaxChars) };
      } else {
        translationError = result.error ?? 'translation-failed';
      }
    }

    const isVideo = VIDEO_HOSTS.some((h) => new URL(finalUrl).hostname.endsWith(h));
    // 命中访问边界时不把验证码/登录页的文字当正文返回
    const usableText = boundary ? '' : text;
    const status = boundary ? SOURCE_STATUS.ACCESS_BOUNDARY : usableText.length < 40 ? SOURCE_STATUS.PARTIAL : SOURCE_STATUS.OK;

    return {
      url: requestedUrl,
      final_url: finalUrl,
      canonical_url: canonical ? normalizeUrl(canonical) : normalized,
      status,
      http_status: res.status,
      boundary,
      failure_reason: boundary
        ? `boundary: ${boundary}`
        : usableText.length < 40
          ? 'extracted text too short (likely JS-rendered or blocked)'
          : null,
      title,
      site_name: meta['og:site_name'] ?? null,
      author,
      published_at: parseDate(publishedRaw),
      retrieved_at: new Date().toISOString(),
      language,
      region: regionFromUrl(finalUrl),
      content_type: contentType || null,
      media_type: isVideo ? 'video' : 'page',
      byte_length: res.bytes ?? null,
      content: usableText ? truncate(usableText, options.maxChars ?? this.config.search.contentMaxChars) : null,
      hint: buildFetchHint({ boundary, textLength: usableText.length, finalUrl, status }),
      truncated: Boolean(usableText && usableText.length > truncate(usableText, options.maxChars ?? this.config.search.contentMaxChars).length),
      links,
      translation: translated,
      translation_error: translationError,
      elapsed_ms: Date.now() - started,
    };
  }

  /** 空正文时给出下一步可执行建议，而不是让调用方猜 */
  failure(url, status, message, extra = {}) {
    return {
      url,
      final_url: null,
      canonical_url: null,
      status,
      http_status: extra.httpStatus ?? null,
      boundary: null,
      failure_reason: message,
      title: null,
      site_name: null,
      author: null,
      published_at: null,
      retrieved_at: new Date().toISOString(),
      language: null,
      region: null,
      content_type: null,
      media_type: null,
      content: null,
      truncated: false,
      links: undefined,
      translation: null,
      translation_error: null,
      hint: `抓取失败（${status}）：${message}。若该 URL 是搜索引擎或新闻站的中转链接，请先解析出目标站点地址再抓取。`,
      elapsed_ms: extra.elapsedMs ?? 0,
    };
  }
}

/** 根据抓取结果给出下一步建议 */
function buildFetchHint({ boundary, textLength, finalUrl, status }) {
  if (boundary) {
    return `页面命中访问边界（${boundary}），正文未返回。可改用该站点的公开 API，或换同类来源重试。`;
  }
  if (textLength === 0) {
    const isRedirectProxy = /news\.google\.com\/rss\/articles|baidu\.com\/link|so\.com\/link|google\.com\/url/.test(finalUrl ?? '');
    if (isRedirectProxy) {
      return '该 URL 是聚合站的中转链接，本身不含正文。应先解析出目标站点 URL 再抓取（多源检索结果里 url_is_redirect=true 的条目属于此类）。';
    }
    return '未提取到正文：页面可能由 JS 渲染、内容在 iframe 内，或站点返回了空壳页。可改用页面公开 API 或换来源。';
  }
  if (status === 'partial') {
    return `仅提取到 ${textLength} 字符，可能截断或不完整，建议交叉验证其他来源。`;
  }
  return null;
}
