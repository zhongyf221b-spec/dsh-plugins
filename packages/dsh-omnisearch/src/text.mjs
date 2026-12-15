/**
 * 文本与 URL 工具：URL 规范化、canonical 化、内容指纹、HTML 提取、语言识别。
 * 全部纯函数，便于单测。
 */
import crypto from 'node:crypto';

/** 常见跟踪参数，去重时移除 */
const TRACKING_PARAMS = new Set([
  'gclid', 'fbclid', 'msclkid', 'yclid', 'dclid', 'igshid', 'mc_cid', 'mc_eid',
  'ref', 'refer', 'referer', 'referrer', 'source', 'src', 'spm', 'from', 'share_source',
  'utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content', 'utm_id',
  'utm_name', 'utm_reader', 'utm_social', 'utm_brand', '_hsenc', '_hsmi', 'vero_id',
  'wt_mc', 'wt_zmc', 'scm', 'share_token', 'sharer', 'share_medium', 'share_plat',
  'share_from', 'share_tag', 'timestamp', 'unique_k', 'vd_source', 'buvid', 'is_story_h5',
  'wfr', 'for_mobile', 'app', 'from_source', 's_trans', 'spm_id_from', 'vd_source',
]);

/** 需要在规范化时保留的查询参数白名单（如视频 ID、帖子 ID） */
const MEANINGFUL_PARAMS = new Set(['v', 'id', 'p', 'q', 'query', 'qid', 't', 'page', 'p', 'pageid', 'tid', 'fid', 'bvid', 'aid', 'cid', 'sid', 'kw']);

/** 把协议相对 URL、无协议 URL 补全 */
export function absolutize(href, base) {
  if (!href) return null;
  const trimmed = String(href).trim();
  if (!trimmed || trimmed.startsWith('#') || /^(javascript|data|mailto|tel|blob):/i.test(trimmed)) return null;
  try {
    return new URL(trimmed, base).toString();
  } catch {
    return null;
  }
}

/** 解析搜索跳转链接（DDG / 百度 / 360 等常见中转） */
export function unwrapRedirect(url) {
  if (!url) return url;
  // 协议相对 URL（//host/path）先补成 https，否则 new URL 会失败
  const candidate = String(url).trim().startsWith('//') ? `https:${String(url).trim()}` : url;
  try {
    const u = new URL(candidate);
    const host = u.hostname.toLowerCase();
    // DuckDuckGo
    if (host.endsWith('duckduckgo.com') && u.pathname.startsWith('/l/')) {
      const target = u.searchParams.get('uddg');
      if (target) return decodeURIComponent(target);
    }
    // 百度跳转：只能保留跳转链接本身，无法离线解出目标
    // 360 / so.com: /link?m=...
    // Google: /url?q=
    if (host.endsWith('google.com') || host.endsWith('google.com.hk')) {
      if (u.pathname === '/url') {
        const q = u.searchParams.get('q') || u.searchParams.get('url');
        if (q) return q;
      }
    }
    // Bing
    if (host.endsWith('bing.com') && u.pathname === '/ck/a') {
      const b64 = u.searchParams.get('u');
      if (b64 && b64.startsWith('a1')) {
        try {
          const raw = b64.slice(2);
          const padded = raw.replace(/-/g, '+').replace(/_/g, '/');
          const decoded = Buffer.from(padded, 'base64').toString('utf8');
          if (/^https?:\/\//.test(decoded)) return decoded;
        } catch {
          /* keep original */
        }
      }
    }
    return candidate;
  } catch {
    return candidate;
  }
}

/**
 * URL 规范化：小写主机、去默认端口、去片段、去追踪参数、排序参数、去尾斜杠。
 */
export function normalizeUrl(url) {
  if (!url) return null;
  let candidate = unwrapRedirect(url);
  // 只接受 http(s)：javascript:/data:/mailto: 等一律拒绝，避免进入结果集
  if (!/^https?:\/\//i.test(String(candidate).trim())) return null;
  try {
    const u = new URL(candidate);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    u.hash = '';
    u.hostname = u.hostname.toLowerCase().replace(/^www\./, '');
    if ((u.protocol === 'https:' && u.port === '443') || (u.protocol === 'http:' && u.port === '80')) u.port = '';
    const kept = [];
    for (const [k, v] of u.searchParams.entries()) {
      const key = k.toLowerCase();
      if (TRACKING_PARAMS.has(key) && !MEANINGFUL_PARAMS.has(key)) continue;
      kept.push([k, v]);
    }
    kept.sort((a, b) => (a[0] === b[0] ? (a[1] < b[1] ? -1 : 1) : a[0] < b[0] ? -1 : 1));
    u.search = '';
    for (const [k, v] of kept) u.searchParams.append(k, v);
    let pathname = u.pathname.replace(/\/{2,}/g, '/');
    if (pathname.length > 1 && pathname.endsWith('/')) pathname = pathname.slice(0, -1);
    u.pathname = pathname;
    return u.toString();
  } catch {
    return null;
  }
}

/** 站点级 canonical：去掉查询串，仅保留路径（用于“同页不同入口”归并） */
export function canonicalPath(url) {
  const n = normalizeUrl(url);
  if (!n) return null;
  try {
    const u = new URL(n);
    return `${u.protocol}//${u.hostname}${u.pathname}`;
  } catch {
    return n;
  }
}

/** 从 URL 取可读站点名 */
export function hostOf(url) {
  try {
    return new URL(url).hostname.toLowerCase().replace(/^www\./, '');
  } catch {
    return '';
  }
}

/** 内容指纹：优先用正文前缀，无正文时用标题 + canonical */
export function contentFingerprint({ title, snippet, content, canonicalUrl }) {
  const basis = [titleNormalize(title), titleNormalize(snippet).slice(0, 240), titleNormalize(content).slice(0, 480)]
    .filter(Boolean)
    .join('\u0000');
  const source = basis.length > 32 ? basis : (canonicalUrl ?? '');
  return crypto.createHash('sha1').update(source).digest('hex').slice(0, 16);
}

/** 标题归一化：小写、去标点与多余空白，用于近似去重 */
export function titleNormalize(text) {
  if (!text) return '';
  return String(text)
    .toLowerCase()
    .normalize('NFKC')
    .replace(/[\s\u3000]+/g, ' ')
    .replace(/[!-/:-@[-`{-~\u2000-\u206f\u3001-\u303f\uff01-\uff5e]/g, '')
    .trim();
}

/** HTML 实体解码 */
const ENTITIES = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ensp: ' ', emsp: ' ',
  hellip: '…', mdash: '—', ndash: '–', lsquo: "'", rsquo: "'", ldquo: '"', rdquo: '"',
  middot: '·', bull: '•', times: '×', divide: '÷', copy: '©', reg: '®', trade: '™',
  laquo: '«', raquo: '»', deg: '°', plusmn: '±', frac12: '½', sup2: '²', euro: '€',
  pound: '£', yen: '¥', cent: '¢', sect: '§', para: '¶', dagger: '†',
};

export function decodeEntities(html) {
  if (!html) return '';
  return String(html).replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z][a-zA-Z0-9]{1,31});/g, (match, body) => {
    if (body[0] === '#') {
      const isHex = body[1] === 'x' || body[1] === 'X';
      const code = parseInt(isHex ? body.slice(2) : body.slice(1), isHex ? 16 : 10);
      if (!Number.isFinite(code) || code < 0 || code > 0x10ffff) return match;
      try {
        return String.fromCodePoint(code);
      } catch {
        return match;
      }
    }
    const key = body.toLowerCase();
    return Object.hasOwn(ENTITIES, key) ? ENTITIES[key] : match;
  });
}

/** 去标签，保留纯文本 */
export function stripTags(html) {
  if (!html) return '';
  return decodeEntities(String(html).replace(/<script[\s\S]*?<\/script>/gi, ' ').replace(/<style[\s\S]*?<\/style>/gi, ' ').replace(/<[^>]+>/g, ' '))
    .replace(/[\s\u3000]+/g, ' ')
    .trim();
}

/** 保留段落结构的正文提取：块级标签转成换行 */
export function htmlToText(html) {
  if (!html) return '';
  let text = String(html)
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ')
    .replace(/<svg[\s\S]*?<\/svg>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ');
  text = text.replace(/<\/(p|div|section|article|li|h[1-6]|tr|br|blockquote|pre)>/gi, '\n');
  text = text.replace(/<br\s*\/?>/gi, '\n');
  text = text.replace(/<[^>]+>/g, '');
  text = decodeEntities(text);
  return text
    .split('\n')
    .map((line) => line.replace(/[\t \u00a0\u3000]+/g, ' ').trim())
    .filter((line) => line.length > 0)
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** 从 HTML 提取 <title> */
export function extractTitle(html) {
  if (!html) return '';
  const m = /<title[^>]*>([\s\S]{0,400}?)<\/title>/i.exec(html);
  return m ? stripTags(m[1]) : '';
}

/** 从 HTML 提取 meta 内容 */
export function extractMeta(html, names) {
  const out = {};
  if (!html) return out;
  for (const name of names) {
    const re = new RegExp(`<meta[^>]+(?:name|property)=["']${name}["'][^>]*content=["']([^"']*)["']`, 'i');
    const m = re.exec(html);
    if (m) {
      out[name] = decodeEntities(m[1]).trim();
      continue;
    }
    const re2 = new RegExp(`<meta[^>]+content=["']([^"']*)["'][^>]*(?:name|property)=["']${name}["']`, 'i');
    const m2 = re2.exec(html);
    if (m2) out[name] = decodeEntities(m2[1]).trim();
  }
  return out;
}

/** 从 <link rel="canonical"> 取 canonical */
export function extractCanonical(html, baseUrl) {
  if (!html) return null;
  const m = /<link[^>]+rel=["']canonical["'][^>]*href=["']([^"']+)["']/i.exec(html)
    ?? /<link[^>]+href=["']([^"']+)["'][^>]*rel=["']canonical["']/i.exec(html);
  if (!m) return null;
  return absolutize(decodeEntities(m[1]), baseUrl);
}

/** 提取正文：优先 article/main，退化到去除导航的 body 文本 */
export function extractMainText(html) {
  if (!html) return '';
  const candidates = [];
  const articleRe = /<article[^>]*>([\s\S]*?)<\/article>/gi;
  for (const m of html.matchAll(articleRe)) candidates.push(m[1]);
  if (candidates.length === 0) {
    const mainRe = /<main[^>]*>([\s\S]*?)<\/main>/gi;
    for (const m of html.matchAll(mainRe)) candidates.push(m[1]);
  }
  if (candidates.length === 0) {
    const bodyRe = /<body[^>]*>([\s\S]*?)<\/body>/i.exec(html);
    if (bodyRe) candidates.push(bodyRe[1]);
  }
  if (candidates.length === 0) candidates.push(html);
  const cleaned = candidates.map((c) =>
    c
      .replace(/<(nav|header|footer|aside|form|iframe|noscript)[^>]*>[\s\S]*?<\/\1>/gi, ' ')
      .replace(/<div[^>]*class=["'][^"']*(?:nav|menu|footer|sidebar|comment|cookie|banner|advert|share|breadcrumb)[^"']*["'][^>]*>[\s\S]*?<\/div>/gi, ' '),
  );
  const texts = cleaned.map((c) => htmlToText(c)).filter((t) => t.length > 0);
  texts.sort((a, b) => b.length - a.length);
  return texts[0] ?? '';
}

/** 从 HTML 提取链接（用于 include_links） */
export function extractLinks(html, baseUrl, limit = 200) {
  if (!html) return [];
  const out = [];
  const seen = new Set();
  const re = /<a[^>]+href=["']([^"'#]+)["'][^>]*>([\s\S]{0,300}?)<\/a>/gi;
  for (const m of html.matchAll(re)) {
    if (out.length >= limit) break;
    const abs = absolutize(decodeEntities(m[1]), baseUrl);
    if (!abs) continue;
    if (!/^https?:/i.test(abs)) continue;
    const norm = normalizeUrl(abs);
    if (!norm || seen.has(norm)) continue;
    seen.add(norm);
    const text = stripTags(m[2]).slice(0, 200);
    out.push({ url: norm, text, external: hostOf(norm) !== hostOf(baseUrl) });
  }
  return out;
}

/**
 * 语言识别：CJK / 假名 / 韩文 / 阿拉伯 / 西里尔 / 天城体 / 泰文 等脚本判定，
 * 拉丁语系用高频词 + 变音符号判别。返回 ISO 639-1 语言码，未知返回 'und'。
 */
export function detectLanguage(text) {
  if (!text || typeof text !== 'string') return 'und';
  const sample = text.slice(0, 4000);
  const counts = {
    han: 0, hiragana: 0, katakana: 0, hangul: 0, arabic: 0, cyrillic: 0, devanagari: 0,
    thai: 0, hebrew: 0, greek: 0, latin: 0, haniExt: 0,
  };
  for (const ch of sample) {
    const cp = ch.codePointAt(0);
    if ((cp >= 0x4e00 && cp <= 0x9fff) || (cp >= 0x3400 && cp <= 0x4dbf)) counts.han += 1;
    else if (cp >= 0x3040 && cp <= 0x309f) counts.hiragana += 1;
    else if (cp >= 0x30a0 && cp <= 0x30ff) counts.katakana += 1;
    else if (cp >= 0xac00 && cp <= 0xd7af) counts.hangul += 1;
    else if (cp >= 0x0600 && cp <= 0x06ff) counts.arabic += 1;
    else if (cp >= 0x0400 && cp <= 0x04ff) counts.cyrillic += 1;
    else if (cp >= 0x0900 && cp <= 0x097f) counts.devanagari += 1;
    else if (cp >= 0x0e00 && cp <= 0x0e7f) counts.thai += 1;
    else if (cp >= 0x0590 && cp <= 0x05ff) counts.hebrew += 1;
    else if (cp >= 0x0370 && cp <= 0x03ff) counts.greek += 1;
    else if ((cp >= 0x41 && cp <= 0x5a) || (cp >= 0x61 && cp <= 0x7a) || (cp >= 0xc0 && cp <= 0x24f)) counts.latin += 1;
  }
  const total = Object.values(counts).reduce((a, b) => a + b, 0);
  if (total === 0) return 'und';
  const ratio = (n) => n / total;

  if (ratio(counts.hiragana) + ratio(counts.katakana) > 0.03) return 'ja';
  if (ratio(counts.hangul) > 0.15) return 'ko';
  if (ratio(counts.arabic) > 0.15) return 'ar';
  if (ratio(counts.hebrew) > 0.15) return 'he';
  if (ratio(counts.thai) > 0.15) return 'th';
  if (ratio(counts.devanagari) > 0.15) return 'hi';
  if (ratio(counts.greek) > 0.15) return 'el';
  if (ratio(counts.cyrillic) > 0.15) return 'ru';
  if (ratio(counts.han) > 0.20) return 'zh';
  if (ratio(counts.latin) > 0.20) return detectLatinLanguage(sample);
  if (ratio(counts.han) > 0.05) return 'zh';
  return 'und';
}

/**
 * 拉丁语系判别：按「区分性字符 + 高频词」加权打分，取最高分。
 * 单靠变音符会互撞（德语 ä/ö/ü 与土耳其语 ö/ü、法语 â/é 等重叠），
 * 所以每种语言只在共有字符之外还要求独特的字符或词命中。
 */
const LATIN_SIGNALS = [
  { lang: 'vi', chars: /[ăđơưạảấầẩẫậắằẳẵặẹẻẽếềểễệỉịọỏốồổỗộớờởỡợụủứừửữựỳỵỷỹ]/gi, words: /\b(và|của|không|được|những|trong|người)\b/gi },
  { lang: 'tr', chars: /[ğışİ]|[öü]/gi, words: /\b(ve|bir|için|ile|olarak|daha|bu|değil)\b/gi, distinct: /[ğışİ]/i },
  { lang: 'pl', chars: /[ąćęłńśźż]/gi, words: /\b(i|nie|jest|się|oraz|dla|który)\b/gi },
  { lang: 'cs', chars: /[ěščřžýáíéůťďň]/gi, words: /\b(je|se|na|pro|který|není|také)\b/gi },
  { lang: 'ro', chars: /[ăîșț]/gi, words: /\b(și|este|care|pentru|din|nu)\b/gi },
  { lang: 'hu', chars: /[őű]/gi, words: /\b(és|hogy|nem|egy|van|az)\b/gi },
  { lang: 'sv', chars: /[åäö]/gi, words: /\b(och|att|det|som|för|med|inte|är|jag|vi)\b/gi, requiresDistinct: /[åä]|\b(och|inte|jag)\b/i },
  // da/sv/no 与英文共用 for/at/er/med 等词，没有独有字符时不足以判定
  { lang: 'da', chars: /[æøå]/gi, words: /\b(og|at|det|som|for|med|ikke|er|der|den|til|på)\b/gi, requiresDistinct: /[æø]|\b(og|ikke|der|til|på)\b/i },
  { lang: 'de', chars: /[äöüß]/gi, words: /\b(der|die|das|und|ist|nicht|mit|für|auf|eine|werden|können|wird)\b/gi, distinct: /ß/i, requiresDistinct: /[äöüß]|\b(der|die|das|und|nicht|für|eine|werden)\b/i },
  { lang: 'fr', chars: /[àâçéèêëîïôùûœ]/gi, words: /\b(les|des|est|une|pour|dans|que|qui|avec|sur)\b/gi, distinct: /[çœ]/i },
  { lang: 'es', chars: /[ñáéíóú¿¡]/gi, words: /\b(los|las|una|para|con|por|que|del|como|más)\b/gi, distinct: /[ñ¿¡]/i },
  { lang: 'pt', chars: /[ãõçáâêôà]/gi, words: /\b(que|não|uma|para|com|por|dos|das|como)\b/gi, distinct: /[ãõ]/i },
  { lang: 'it', chars: /[àèéìíîòóùú]/gi, words: /\b(gli|della|sono|per|con|che|non|una|del)\b/gi },
  { lang: 'nl', chars: /[éëïöüáàâ]/gi, words: /\b(het|een|van|niet|met|voor|zijn|dat)\b/gi },
  { lang: 'id', chars: /[]/g, words: /\b(dan|yang|untuk|dengan|tidak|adalah|dari)\b/gi },
  // 英文：功能词里 the/and/with/from/that/this 等在北欧语中不用，区分度高；
  // 单靠 for/is 这种共用词会与 da/sv/no 打平，进而被数组顺序误判。
  { lang: 'en', chars: /[]/g, words: /\b(the|and|with|from|that|this|have|has|will|about|which|are|was|were|their|there|these|those|been|more|also|such|than|then|they|we|our|its)\b/gi },
];

function detectLatinLanguage(sample) {
  const lower = sample.toLowerCase();
  let best = 'en';
  let bestScore = 0;
  for (const sig of LATIN_SIGNALS) {
    let score = 0;
    const charHits = (lower.match(sig.chars) || []).length;
    if (charHits > 0) score += Math.min(3, charHits) * 1.2;
    // 独特字符命中（别的语言不用的）额外加权
    if (sig.distinct && sig.distinct.test(lower)) score += 3;
    const wordHits = (lower.match(sig.words) || []).length;
    score += wordHits;
    // 小语种必须有独有证据才采信：否则「for」这种共用词就能把英文判成丹麦语
    if (sig.requiresDistinct && !sig.requiresDistinct.test(lower)) continue;
    // 同分时优先 en：拉丁语系短文本里英文最常见，
    // 而 da/sv/no 与 en 共用 for/is/med 等词，靠数组顺序决定会误判。
    if (score > bestScore || (score === bestScore && score > 0 && sig.lang === 'en')) {
      bestScore = score;
      best = sig.lang;
    }
  }
  return bestScore >= 2 ? best : 'en';
}

/** 从未知语言的 URL 推断地区（ccTLD 与常见站点映射） */
const TLD_REGION = {
  cn: 'CN', hk: 'HK', tw: 'TW', mo: 'MO', jp: 'JP', kr: 'KR', sg: 'SG', in: 'IN',
  uk: 'GB', de: 'DE', fr: 'FR', ru: 'RU', br: 'BR', es: 'ES', it: 'IT', nl: 'NL',
  se: 'SE', no: 'NO', dk: 'DK', fi: 'FI', pl: 'PL', tr: 'TR', ar: 'AR', mx: 'MX',
  ca: 'CA', au: 'AU', nz: 'NZ', ch: 'CH', at: 'AT', be: 'BE', ie: 'IE', il: 'IL',
  za: 'ZA', eg: 'EG', sa: 'SA', ae: 'AE', id: 'ID', th: 'TH', vn: 'VN', my: 'MY',
  ph: 'PH', pk: 'PK', bd: 'BD', ua: 'UA', cz: 'CZ', ro: 'RO', hu: 'HU', gr: 'GR',
  pt: 'PT', cl: 'CL', co: 'CO', pe: 'PE', ve: 'VE', ng: 'NG', ke: 'KE', ir: 'IR',
};

const HOST_REGION_HINTS = [
  [/\.(gov|edu|mil)\.cn$|\.cn$/, 'CN'],
  [/\.(co|com|org|net|edu)\.jp$|\.jp$/, 'JP'],
  [/\.(co|or|ne)\.kr$|\.kr$/, 'KR'],
  [/\.co\.uk$|\.uk$/, 'GB'],
  [/\.de$/, 'DE'],
  [/\.ru$|\.su$/, 'RU'],
  [/\.(com|org|net)\.tw$|\.tw$/, 'TW'],
  [/\.(com|org|net)\.hk$|\.hk$/, 'HK'],
  [/\.(com|org|net)\.sg$|\.sg$/, 'SG'],
];

export function regionFromUrl(url) {
  const host = hostOf(url);
  if (!host) return null;
  for (const [re, region] of HOST_REGION_HINTS) {
    if (re.test(host)) return region;
  }
  const parts = host.split('.');
  const tld = parts[parts.length - 1];
  if (Object.hasOwn(TLD_REGION, tld)) return TLD_REGION[tld];
  return null;
}

/** 截断到指定字符数，按词边界优先 */
export function truncate(text, maxChars) {
  if (!text) return '';
  if (text.length <= maxChars) return text;
  const slice = text.slice(0, maxChars);
  const lastSpace = Math.max(slice.lastIndexOf(' '), slice.lastIndexOf('\n'));
  if (lastSpace > maxChars * 0.8) return `${slice.slice(0, lastSpace)}…`;
  return `${slice}…`;
}

/** 解析 RSS / Atom 为统一条目 */
export function parseFeed(xml, baseUrl) {
  if (!xml) return [];
  const out = [];
  const itemRe = /<item[^>]*>([\s\S]*?)<\/item>/gi;
  const entryRe = /<entry[^>]*>([\s\S]*?)<\/entry>/gi;
  const pick = (block, tag) => {
    const m = new RegExp(`<${tag}[^>]*>([\\s\\S]*?)<\\/${tag}>`, 'i').exec(block);
    if (!m) return '';
    const raw = m[1];
    const cdata = /^\s*<!\[CDATA\[([\s\S]*?)\]\]>\s*$/.exec(raw);
    return stripTags(cdata ? cdata[1] : raw);
  };
  const pickHref = (block) => {
    const m = /<link[^>]*href=["']([^"']+)["']/i.exec(block);
    if (m) return decodeEntities(m[1]);
    return pick(block, 'link');
  };

  for (const m of xml.matchAll(itemRe)) {
    const block = m[1];
    const title = pick(block, 'title');
    const link = absolutize(pickHref(block), baseUrl);
    if (!title && !link) continue;
    const description = pick(block, 'description') || pick(block, 'content:encoded') || pick(block, 'summary');
    const pub = pick(block, 'pubDate') || pick(block, 'published') || pick(block, 'updated') || pick(block, 'dc:date');
    const author = pick(block, 'author') || pick(block, 'dc:creator');
    out.push({ title, url: link, snippet: description, publishedAt: parseDate(pub), author });
  }
  if (out.length === 0) {
    for (const m of xml.matchAll(entryRe)) {
      const block = m[1];
      const title = pick(block, 'title');
      const link = absolutize(pickHref(block), baseUrl);
      if (!title && !link) continue;
      out.push({
        title,
        url: link,
        snippet: pick(block, 'summary') || pick(block, 'content'),
        publishedAt: parseDate(pick(block, 'published') || pick(block, 'updated')),
        author: pick(block, 'name'),
      });
    }
  }
  return out;
}

/** 宽松日期解析，失败返回 null */
export function parseDate(input) {
  if (!input) return null;
  if (input instanceof Date) return Number.isNaN(input.getTime()) ? null : input.toISOString();
  const text = String(input).trim();
  if (!text) return null;
  // 中文日期：2024年1月2日 / 2024-01-02 10:30
  const cn = /(\d{4})\s*[年\-/.]\s*(\d{1,2})\s*[月\-/.]\s*(\d{1,2})\s*日?(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?)?/.exec(text);
  if (cn) {
    const [, y, mo, d, h, mi, s] = cn;
    const year = +y;
    if (year < 1990 || year > 2100) return null;
    const dt = new Date(Date.UTC(year, +mo - 1, +d, +(h ?? 0), +(mi ?? 0), +(s ?? 0)));
    if (!Number.isNaN(dt.getTime())) return dt.toISOString();
  }
  // 相对时间
  const rel = /(\d+)\s*(秒|分钟|小时|天|周|个月|年|second|minute|hour|day|week|month|year)s?\s*(?:前|ago)/i.exec(text);
  if (rel) {
    const n = +rel[1];
    const unit = rel[2].toLowerCase();
    const ms = {
      '秒': 1000, second: 1000, '分钟': 60000, minute: 60000, '小时': 3600000, hour: 3600000,
      '天': 86400000, day: 86400000, '周': 604800000, week: 604800000,
      '个月': 2592000000, month: 2592000000, '年': 31536000000, year: 31536000000,
    }[unit];
    if (ms) return new Date(Date.now() - n * ms).toISOString();
  }
  const parsed = new Date(text);
  if (!Number.isNaN(parsed.getTime())) {
    // 过滤明显错误的年份
    const year = parsed.getUTCFullYear();
    if (year >= 1990 && year <= 2100) return parsed.toISOString();
    return null;
  }
  return null;
}

/** 把时间范围参数转成 { from, to } ISO 或 null */
export function parseTimeRange(range) {
  if (!range) return { from: null, to: null, label: null };
  if (typeof range === 'string') {
    const now = Date.now();
    const map = { day: 86400000, week: 604800000, month: 2592000000, year: 31536000000 };
    if (Object.hasOwn(map, range)) {
      return { from: new Date(now - map[range]).toISOString(), to: new Date(now).toISOString(), label: range };
    }
    const single = parseDate(range);
    if (single) return { from: single, to: null, label: range };
    return { from: null, to: null, label: null };
  }
  if (typeof range === 'object') {
    return {
      from: parseDate(range.from ?? range.start ?? null),
      to: parseDate(range.to ?? range.end ?? null),
      label: null,
    };
  }
  return { from: null, to: null, label: null };
}

/** 判断条目是否落在时间范围内 */
export function withinRange(publishedAt, range) {
  if (!range) return true;
  if (!range.from && !range.to) return true;
  if (!publishedAt) return null; // 未知时间
  const t = Date.parse(publishedAt);
  if (Number.isNaN(t)) return null;
  if (range.from && t < Date.parse(range.from)) return false;
  if (range.to && t > Date.parse(range.to)) return false;
  return true;
}
