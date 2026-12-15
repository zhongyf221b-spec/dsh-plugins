/**
 * 来源适配器公共工具：结果规范化、状态分类、错误封装。
 */
import { normalizeUrl, regionFromUrl, detectLanguage, parseDate, stripTags, truncate } from '../text.mjs';

/** 来源状态的稳定取值，用于 coverage 与 errors 输出 */
export const SOURCE_STATUS = {
  OK: 'ok',
  PARTIAL: 'partial',
  EMPTY: 'empty',
  TIMEOUT: 'timeout',
  RATE_LIMITED: 'rate-limited',
  FORBIDDEN: 'forbidden',
  UNAUTHORIZED: 'unauthorized',
  ACCESS_BOUNDARY: 'access-boundary',
  CREDENTIAL_MISSING: 'credential-missing',
  DISABLED: 'disabled',
  PARSE_ERROR: 'parse-error',
  NETWORK: 'network',
  UPSTREAM_ERROR: 'upstream-error',
  SKIPPED: 'skipped',
};

/** 把 HttpError.kind 映射为来源状态 */
export function statusFromHttpKind(kind, status) {
  switch (kind) {
    case 'timeout': return SOURCE_STATUS.TIMEOUT;
    case 'rate-limit': return SOURCE_STATUS.RATE_LIMITED;
    case 'unauthorized': return SOURCE_STATUS.UNAUTHORIZED;
    case 'forbidden': return SOURCE_STATUS.FORBIDDEN;
    case 'server': return SOURCE_STATUS.UPSTREAM_ERROR;
    case 'network': return SOURCE_STATUS.NETWORK;
    case 'parse-error': return SOURCE_STATUS.PARSE_ERROR;
    case 'proxy-error': return SOURCE_STATUS.NETWORK;
    case 'response-too-large': return SOURCE_STATUS.PARTIAL;
    default: return status ? SOURCE_STATUS.UPSTREAM_ERROR : SOURCE_STATUS.UPSTREAM_ERROR;
  }
}

/**
 * 判定响应是否落到站点访问边界（验证码 / 登录墙 / 拦截页）。
 *
 * 关键：不能只做关键词匹配。正常页面里出现「验证」「captcha」很常见
 * （站长验证 meta、评论区、文章正文讨论反爬），单凭关键词会把好页面误杀。
 * 因此验证码类判定要求「强特征」或「关键词 + 页面缺少正文结构」双条件。
 */
export function looksLikeBoundary(body, status) {
  if (status === 401) return 'unauthorized';
  if (status === 403) return 'forbidden';
  if (status === 429) return 'rate-limited';
  if (!body) return null;

  // 去掉 HTML 注释：注释里的模板文字（如「站点验证」「替换为你的验证码」）不代表真实拦截
  const head = String(body).slice(0, 8000).replace(/<!--[\s\S]*?-->/g, '');

  // 强特征：这些字符串几乎只出现在真正的拦截页上
  if (/seccaptcha|geetest|slide-?verify|cf-?challenge|__cf_chl|cf_chl_opt/i.test(head)) return 'captcha';
  if (/<title>\s*(?:Just a moment|安全验证|Access denied|Attention Required|请稍候)/i.test(head)) return 'captcha';
  if (/id="challenge-form"|name="cf-turnstile"|class="g-recaptcha"/i.test(head)) return 'captcha';

  // 弱特征 + 页面缺少正文结构 → 判为拦截
  const weakCaptcha = /captcha|验证码|verify you are (?:a )?human|are you a robot|antibot|antispider/i.test(head);
  const weakLogin = /sign in to continue|login required|请先登录|请登录后/i.test(head);

  // 页面是否具备正常内容结构
  const looksLikeRealPage = /<(?:article|main)[\s>]/i.test(head)
    || /class="[^"]*(?:post-content|article-content|entry-content|markdown-body|rich_media_content)[^"]*"/i.test(head)
    || (head.match(/<p[\s>]/gi) ?? []).length >= 5;

  if (weakCaptcha && !looksLikeRealPage) return 'captcha';
  if (weakLogin && !looksLikeRealPage) return 'login-wall';
  if (/paywall|subscribe to read|订阅后阅读|付费阅读|购买后阅读|付费内容/i.test(head) && !looksLikeRealPage) return 'paywall';
  if (/访问受限|access denied|forbidden|blocked/i.test(head) && head.length < 4000) return 'blocked';
  return null;
}

/**
 * 构造一条规范化结果。
 * 未提供的字段一律用 null，不做猜测。
 */
export function makeResult({
  title,
  url,
  snippet,
  content = null,
  publishedAt = null,
  author = null,
  sourceName,
  sourceType,
  language = null,
  region = null,
  queryUsed,
  queryLanguage = null,
  rank = 0,
  extra = {},
}) {
  const canonicalUrl = normalizeUrl(url);
  if (!canonicalUrl) return null;
  const cleanTitle = stripTags(title ?? '').slice(0, 500);
  const cleanSnippet = stripTags(snippet ?? '').slice(0, 1200);
  return {
    title: cleanTitle || null,
    url,
    canonical_url: canonicalUrl,
    source_name: sourceName,
    source_type: sourceType,
    language: language ?? (cleanTitle || cleanSnippet ? detectLanguage(`${cleanTitle} ${cleanSnippet}`) : null),
    region: region ?? regionFromUrl(canonicalUrl),
    published_at: publishedAt ?? null,
    author: author ?? null,
    snippet: cleanSnippet || null,
    content,
    query_used: queryUsed,
    query_language: queryLanguage,
    source_rank: rank,
    ...extra,
  };
}

/** 适配器执行结果 */
export function makeSourceOutcome(status, { results = [], error = null, detail = null, elapsedMs = 0, requestUrl = null, boundary = null, httpStatus = null } = {}) {
  return { status, results, error, detail, elapsedMs, requestUrl, boundary, httpStatus };
}

/** 用统一的 try/catch 包裹适配器调用，保证单源失败不影响其他源 */
export async function guardSource(source, fn, timeoutMs) {
  const started = Date.now();
  const timeout = new Promise((resolve) => {
    const t = setTimeout(() => {
      resolve({ timedOut: true });
    }, timeoutMs);
    t.unref?.();
  });
  try {
    const raced = await Promise.race([
      fn().then((value) => ({ value })),
      timeout.then(() => ({ timedOut: true })),
    ]);
    if (raced.timedOut) {
      return makeSourceOutcome(SOURCE_STATUS.TIMEOUT, {
        error: `adapter exceeded per-source timeout (${timeoutMs}ms)`,
        elapsedMs: Date.now() - started,
      });
    }
    const value = raced.value ?? {};
    return makeSourceOutcome(value.status ?? SOURCE_STATUS.OK, {
      results: value.results ?? [],
      error: value.error ?? null,
      detail: value.detail ?? null,
      requestUrl: value.requestUrl ?? null,
      boundary: value.boundary ?? null,
      httpStatus: value.httpStatus ?? null,
      elapsedMs: Date.now() - started,
    });
  } catch (err) {
    const kind = err?.kind ?? null;
    const status = kind ? statusFromHttpKind(kind, err.status) : SOURCE_STATUS.UPSTREAM_ERROR;
    return makeSourceOutcome(status, {
      error: err?.message ?? String(err),
      detail: err?.detail ?? null,
      httpStatus: err?.status ?? null,
      elapsedMs: Date.now() - started,
    });
  }
}

/** 从时间范围生成站点常用的时间过滤参数说明（供适配器参考） */
export function timeRangeDays(range) {
  if (!range?.from) return null;
  const days = Math.ceil((Date.now() - Date.parse(range.from)) / 86400000);
  return Number.isFinite(days) && days > 0 ? days : null;
}

export { truncate, parseDate, normalizeUrl, regionFromUrl, detectLanguage };

/**
 * 统一的适配器请求选项。
 *
 * 把 ctx 里的两级预算透传给 HTTP 层：
 *  - timeoutMs      → 单次请求传输预算（从真正开始执行时计时）
 *  - queueTimeoutMs → 排队上限（来自编排器的剩余总预算）
 *
 * 适配器应统一用它，避免各处手写 timeoutMs 导致排队语义丢失。
 */
export function httpOptions(ctx, extra = {}) {
  const opts = {
    timeoutMs: ctx.timeoutMs,
    ...(ctx.queueTimeoutMs ? { queueTimeoutMs: ctx.queueTimeoutMs } : {}),
    ...extra,
  };
  return opts;
}
