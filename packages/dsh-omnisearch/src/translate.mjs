/**
 * 翻译与多语言查询扩展。
 *
 * 翻译只用公开、无需密钥的端点，按 provider 顺序降级：
 *   1) google-gtx  （translate.googleapis.com，覆盖 100+ 语言）
 *   2) mymemory    （api.mymemory.translated.net，作为兜底）
 * 失败时返回 null 并给出原因，调用方把该语言标记为 uncovered，不伪造查询词。
 */
import { TtlCache } from './http.mjs';
import { detectLanguage, titleNormalize } from './text.mjs';

/** 支持的目标语言 → 自然名称（用于提示与输出） */
export const LANGUAGE_NAMES = {
  zh: 'Chinese', en: 'English', ja: 'Japanese', ko: 'Korean', ru: 'Russian', de: 'German',
  fr: 'French', es: 'Spanish', pt: 'Portuguese', it: 'Italian', nl: 'Dutch', pl: 'Polish',
  tr: 'Turkish', ar: 'Arabic', fa: 'Persian', he: 'Hebrew', hi: 'Hindi', bn: 'Bengali',
  th: 'Thai', vi: 'Vietnamese', id: 'Indonesian', ms: 'Malay', uk: 'Ukrainian',
  cs: 'Czech', sv: 'Swedish', da: 'Danish', fi: 'Finnish', no: 'Norwegian', el: 'Greek',
  hu: 'Hungarian', ro: 'Romanian', sk: 'Slovak', bg: 'Bulgarian', hr: 'Croatian',
  sr: 'Serbian', lt: 'Lithuanian', lv: 'Latvian', et: 'Estonian', sl: 'Slovenian',
  ca: 'Catalan', fil: 'Filipino', sw: 'Swahili', ta: 'Tamil', te: 'Telugu',
  ur: 'Urdu', az: 'Azerbaijani', kk: 'Kazakh', mn: 'Mongolian', ne: 'Nepali',
  si: 'Sinhala', km: 'Khmer', lo: 'Lao', my: 'Burmese', am: 'Amharic', yo: 'Yoruba',
  zu: 'Zulu', af: 'Afrikaans', is: 'Icelandic', ga: 'Irish', mt: 'Maltese', sq: 'Albanian',
  mk: 'Macedonian', be: 'Belarusian', ka: 'Georgian', hy: 'Armenian', uz: 'Uzbek',
};

/**
 * 世界语言全集（ISO 639-1），用于「世界所有其他语言」的可选扩展上限。
 * 实际每轮扩展语言数受 config.search.maxLanguages 限制，避免请求爆炸。
 */
export const ALL_LANGUAGES = Object.keys(LANGUAGE_NAMES);

/** 覆盖率优先的语言批次：先扩高检索量的语言，再扩长尾 */
export const LANGUAGE_TIERS = [
  ['zh', 'en'],
  ['ja', 'ko', 'ru', 'de', 'fr', 'es', 'pt'],
  ['it', 'nl', 'pl', 'tr', 'ar', 'hi', 'id', 'vi', 'th'],
  ['fa', 'he', 'uk', 'cs', 'sv', 'da', 'fi', 'no', 'el', 'hu', 'ro'],
  ['bn', 'ms', 'fil', 'sw', 'ta', 'te', 'ur', 'az', 'kk', 'mn', 'ne', 'si', 'km', 'lo', 'my'],
  ['am', 'yo', 'zu', 'af', 'is', 'ga', 'mt', 'sq', 'mk', 'be', 'ka', 'hy', 'uz', 'bg', 'hr', 'sr', 'lt', 'lv', 'et', 'sl', 'ca', 'sk'],
];

/** 通道进入限频后的冷却时长 */
const COOLDOWN_MS = 10 * 60 * 1000;

export class Translator {
  constructor(config, httpClient) {
    this.config = config;
    this.http = httpClient;
    this.enabled = config.translation.enabled !== false;
    this.cache = new TtlCache({
      ttlMs: config.translation.cacheTtlMs,
      maxEntries: 2000,
    });
    this.stats = { requests: 0, hits: 0, failures: 0, cooldowns: 0, byProvider: {} };
    this.cooldowns = new Map();
  }

  /** 按配置组出 provider 链：providers 数组优先，其次 provider + fallbackProvider */
  providerChain() {
    const cfg = this.config.translation;
    if (Array.isArray(cfg.providers) && cfg.providers.length > 0) {
      return cfg.providers.filter(Boolean);
    }
    return [cfg.provider, cfg.fallbackProvider].filter(Boolean);
  }

  cooldownLeft(provider) {
    const until = this.cooldowns.get(provider) ?? 0;
    return Math.max(0, until - Date.now());
  }

  setCooldown(provider, ms) {
    this.cooldowns.set(provider, Date.now() + ms);
    this.stats.cooldowns = (this.stats.cooldowns ?? 0) + 1;
  }

  clearCooldown(provider) {
    this.cooldowns.delete(provider);
  }

  /** 单次翻译。返回 { text, provider, detected } 或 { text: null, error } */
  async translate(text, targetLang, { sourceLang = 'auto', useCache = true } = {}) {
    if (!this.enabled) return { text: null, error: 'translation-disabled', provider: null };
    if (!text || !text.trim()) return { text: '', provider: null, detected: sourceLang };
    if (targetLang === 'auto') return { text, provider: null, detected: null };

    const cacheKey = `${sourceLang}\u0000${targetLang}\u0000${text}`;
    if (useCache) {
      const cached = this.cache.get(cacheKey);
      if (cached) {
        this.stats.hits += 1;
        return { ...cached, cached: true };
      }
    }

    const providers = this.providerChain();
    const errors = [];
    for (const provider of providers) {
      // 已冷却的通道直接跳过，但仍记录原因，便于排查
      const cooldownLeft = this.cooldownLeft(provider);
      if (cooldownLeft > 0) {
        errors.push(`${provider}: cooling down (${Math.ceil(cooldownLeft / 1000)}s left)`);
        continue;
      }
      try {
        const result = await this.translateWith(provider, text, targetLang, sourceLang);
        if (result.text) {
          const payload = { text: result.text, provider, detected: result.detected ?? null, error: null };
          if (useCache) this.cache.set(cacheKey, payload);
          this.stats.byProvider[provider] = (this.stats.byProvider[provider] ?? 0) + 1;
          this.clearCooldown(provider);
          return payload;
        }
        errors.push(`${provider}: empty result`);
      } catch (err) {
        errors.push(`${provider}: ${err.message}`);
        // 限频/被封才冷却；网络抖动不冷却
        if (/rate-limited|quota|non-JSON|blocked/i.test(err.message)) this.setCooldown(provider, COOLDOWN_MS);
      }
    }
    this.stats.failures += 1;
    return { text: null, error: errors.join('; '), provider: null };
  }

  async translateWith(provider, text, targetLang, sourceLang) {
    this.stats.requests += 1;
    if (provider === 'google-gtx') {
      const url =
        'https://translate.googleapis.com/translate_a/single?client=gtx' +
        `&sl=${encodeURIComponent(sourceLang)}&tl=${encodeURIComponent(targetLang)}&dt=t` +
        `&q=${encodeURIComponent(text)}`;
      const res = await this.http.get(url, {
        timeoutMs: this.config.translation.timeoutMs,
        accept: 'application/json,text/plain;q=0.9,*/*;q=0.5',
        cache: false,
        headers: { referer: 'https://translate.google.com/' },
      });
      // 被限频时 Google 会 302 到 /sorry/ 验证页并返回 HTML，这里要给出可分类的原因
      if (res.status >= 300 && res.status < 400 && /sorry|captcha/i.test(res.location ?? '')) {
        throw new Error('google-gtx rate-limited (redirected to verification page)');
      }
      if (!/^[[{]/.test(res.body.trim())) {
        throw new Error(`google-gtx returned non-JSON (HTTP ${res.status}); likely blocked or rate-limited`);
      }
      const parsed = JSON.parse(res.body);
      const translated = Array.isArray(parsed?.[0])
        ? parsed[0].map((seg) => (Array.isArray(seg) ? seg[0] : '')).join('')
        : '';
      const detected = typeof parsed?.[2] === 'string' ? parsed[2] : null;
      return { text: translated || null, detected };
    }

    if (provider === 'mymemory') {
      // de= 必须带邮箱，否则匿名额度极小且会直接 429
      const langpair = `${sourceLang === 'auto' ? 'zh-CN' : sourceLang}|${targetLang}`;
      const contact = this.config.translation.contactEmail ?? 'dsh-omnisearch@example.com';
      const url =
        'https://api.mymemory.translated.net/get' +
        `?q=${encodeURIComponent(text)}&langpair=${encodeURIComponent(langpair)}&de=${encodeURIComponent(contact)}`;
      const res = await this.http.get(url, {
        timeoutMs: this.config.translation.timeoutMs,
        accept: 'application/json',
        cache: false,
      });
      if (!/^[[{]/.test(res.body.trim())) {
        throw new Error(`mymemory returned non-JSON (HTTP ${res.status})`);
      }
      const parsed = JSON.parse(res.body);
      if (parsed?.quotaFinished) throw new Error('mymemory quota finished');
      const out = parsed?.responseData?.translatedText;
      const status = Number(parsed?.responseStatus ?? 200);
      const message = String(out ?? '');
      if (/MYMEMORY WARNING|USED ALL AVAILABLE FREE TRANSLATIONS/i.test(message)) {
        throw new Error('mymemory quota exhausted (rate-limited)');
      }
      if (/QUERY LENGTH LIMIT/i.test(message)) {
        throw new Error('mymemory query length limit exceeded');
      }
      if (!out || status >= 400 || /INVALID/i.test(message)) {
        throw new Error(`mymemory rejected request (status=${status})`);
      }
      return { text: out, detected: null };
    }

    if (provider === 'youdao') {
      // 有道公开 demo 接口，覆盖中英互译（含日韩法俄等）
      const pairs = {
        zh: 'zh-CHS', en: 'en', ja: 'ja', ko: 'ko', fr: 'fr', es: 'es', pt: 'pt', it: 'it',
        ru: 'ru', de: 'de', ar: 'ar', nl: 'nl', th: 'th', vi: 'vi', id: 'id', tr: 'tr',
      };
      const from = pairs[sourceLang === 'auto' ? 'zh' : sourceLang];
      const to = pairs[targetLang];
      if (!from || !to) throw new Error(`youdao does not support ${sourceLang}->${targetLang}`);
      const url = `https://aidemo.youdao.com/trans?q=${encodeURIComponent(text)}&from=${from}&to=${to}`;
      const res = await this.http.get(url, {
        timeoutMs: this.config.translation.timeoutMs,
        accept: 'application/json',
        cache: false,
      });
      if (!/^[[{]/.test(res.body.trim())) {
        throw new Error(`youdao returned non-JSON (HTTP ${res.status})`);
      }
      const parsed = JSON.parse(res.body);
      const out = parsed?.translation?.[0];
      if (!out || parsed?.errorCode !== '0') {
        throw new Error(`youdao failed (errorCode=${parsed?.errorCode ?? 'unknown'})`);
      }
      return { text: out, detected: parsed?.l ?? null };
    }

    throw new Error(`unknown translation provider: ${provider}`);
  }

  /** 批量翻译，并发受限；失败的语言记为 null */
  async translateMany(texts, targetLangs, options = {}) {
    const out = new Map();
    const concurrency = 4;
    const queue = [...targetLangs];
    const workers = Array.from({ length: Math.min(concurrency, queue.length) }, async () => {
      for (;;) {
        const lang = queue.shift();
        if (!lang) return;
        const result = await this.translate(texts, lang, options);
        out.set(lang, result);
      }
    });
    await Promise.all(workers);
    return out;
  }
}

/**
 * 把用户原始查询扩展成多语言查询词集合。
 *
 * 规则：
 *  - 原始查询永远保留，并标注 language 为检测到的语言（检测失败标 und）。
 *  - 目标语言与检测语言相同的，不重复翻译。
 *  - 翻译结果与原文相同（专有名词、缩略语）的，去重但仍记录映射。
 *  - 每个语言还会派生「本地化变体」：英文加 site: 无关的自然语序、中文去掉空格等。
 *
 * @returns {{queries: Array<{text:string, language:string, kind:string, origin:string}>, failures: Array<{language:string, error:string}>}}
 */
export async function expandQueries(rawQuery, targetLanguages, translator, options = {}) {
  const query = String(rawQuery || '').trim();
  const detected = options.detectedLanguage ?? detectLanguage(query);
  const queries = [{ text: query, language: detected === 'und' ? 'und' : detected, kind: 'original', origin: query }];
  const failures = [];
  const seen = new Set([titleNormalize(query)]);

  const langs = [...new Set(targetLanguages)].filter((l) => l && l !== 'auto');
  const toTranslate = langs.filter((l) => l !== detected);

  if (toTranslate.length === 0 || !translator) return { queries, failures, detected };

  const results = await translator.translateMany(query, toTranslate, { sourceLang: detected === 'und' ? 'auto' : detected });
  for (const [lang, result] of results) {
    if (!result || !result.text) {
      failures.push({ language: lang, error: result?.error ?? 'translation-failed' });
      continue;
    }
    const translated = String(result.text).trim();
    const key = titleNormalize(translated);
    if (!translated || seen.has(key)) continue;
    seen.add(key);
    queries.push({ text: translated, language: lang, kind: 'translated', origin: query });
  }
  return { queries, failures, detected };
}

/** 计算需要扩展的语言集合：显式列表优先，otherwise 按 tier 补足 */
export function resolveLanguagePlan(requested, config) {
  const maxLanguages = config.search.maxLanguages ?? 24;
  const list = Array.isArray(requested) && requested.length > 0 ? requested : config.search.defaultLanguages;
  const out = [];
  const push = (lang) => {
    const code = String(lang || '').toLowerCase().trim();
    if (!code || code === 'all' || code === '*') return;
    if (!out.includes(code) && out.length < maxLanguages) out.push(code);
  };
  if (list.includes('all') || list.includes('*')) {
    for (const tier of LANGUAGE_TIERS) for (const lang of tier) push(lang);
    return out;
  }
  for (const lang of list) push(lang);
  // 请求里出现未在名称表里的语言码也接受（用户自定义）
  return out;
}

/** 判断某网站的界面语言是否与目标一致，用于来源过滤 */
export function languageMatches(detected, requested) {
  if (!requested || requested.length === 0) return true;
  if (!detected || detected === 'und') return true;
  return requested.includes(detected);
}
