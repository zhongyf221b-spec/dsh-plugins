/**
 * 翻译与查询扩展测试：验证多语言扩检、翻译失败降级、失败不伪造。
 */
import { describe, test, assert } from './harness.mjs';
import { Translator, expandQueries, resolveLanguagePlan, LANGUAGE_NAMES, ALL_LANGUAGES, LANGUAGE_TIERS, languageMatches } from '../src/translate.mjs';
import { makeFakeHttp, makeTestConfig, GTRANS_JSON, MYMEMORY_JSON } from './fixtures.mjs';

function translatorWith(routes, overrides = {}) {
  const config = makeTestConfig(overrides);
  const http = makeFakeHttp(routes);
  return { translator: new Translator(config, http), http, config };
}

describe('翻译器', () => {
  test('google-gtx 提取译文与检测语言', async () => {
    const { translator } = translatorWith({
      'translate.googleapis.com': { body: JSON.stringify(GTRANS_JSON) },
    });
    const out = await translator.translate('大语言模型', 'en');
    assert.equal(out.text, 'Large language model');
    assert.equal(out.provider, 'google-gtx');
    assert.equal(out.detected, 'zh');
    assert.equal(out.error, null);
  });

  test('主 provider 失败时降级到 fallback', async () => {
    const { translator } = translatorWith({
      'translate.googleapis.com': { error: { kind: 'network', message: 'blocked' } },
      'api.mymemory.translated.net': { body: JSON.stringify(MYMEMORY_JSON) },
    });
    const out = await translator.translate('大语言模型', 'en');
    assert.equal(out.text, 'Large language model');
    assert.equal(out.provider, 'mymemory');
  });

  test('全部 provider 失败时返回 null 与原因，不编造译文', async () => {
    const { translator } = translatorWith({
      'translate.googleapis.com': { error: { kind: 'network', message: 'blocked' } },
      'api.mymemory.translated.net': { error: { kind: 'network', message: 'also blocked' } },
    });
    const out = await translator.translate('大语言模型', 'en');
    assert.equal(out.text, null);
    assert.ok(out.error, '应给出失败原因');
    assert.includes(out.error, 'blocked');
  });

  test('MyMemory 配额警告视为失败并继续降级', async () => {
    const { translator } = translatorWith({
      'translate.googleapis.com': { error: { kind: 'network', message: 'down' } },
      'api.mymemory.translated.net': { body: JSON.stringify({ responseData: { translatedText: 'MYMEMORY WARNING: YOU USED ALL AVAILABLE FREE TRANSLATIONS' } }) },
    });
    const out = await translator.translate('x', 'en');
    assert.equal(out.text, null);
    assert.includes(out.error, 'quota');
  });

  test('缓存命中不重复请求', async () => {
    const { translator, http } = translatorWith({
      'translate.googleapis.com': { body: JSON.stringify(GTRANS_JSON) },
    });
    await translator.translate('大语言模型', 'en');
    const afterFirst = http.calls.length;
    await translator.translate('大语言模型', 'en');
    assert.equal(http.calls.length, afterFirst, '第二次应命中缓存');
    assert.equal(translator.stats.hits, 1);
  });

  test('关闭翻译时返回 disabled 而不是静默返回原文', async () => {
    const { translator } = translatorWith({}, { translation: { enabled: false, provider: 'google-gtx', fallbackProvider: 'mymemory', timeoutMs: 1000, cacheTtlMs: 1000 } });
    const out = await translator.translate('x', 'en');
    assert.equal(out.text, null);
    assert.equal(out.error, 'translation-disabled');
  });

  test('空文本直接返回空串不打网络', async () => {
    const { translator, http } = translatorWith({});
    const out = await translator.translate('   ', 'en');
    assert.equal(out.text, '');
    assert.equal(http.calls.length, 0);
  });
});

describe('查询扩展', () => {
  test('生成原语言 + 目标语言查询', async () => {
    const { translator } = translatorWith({
      'translate.googleapis.com': { body: JSON.stringify([[['large language model', '大语言模型']], null, 'zh']) },
    });
    const out = await expandQueries('大语言模型', ['zh', 'en'], translator);
    assert.equal(out.detected, 'zh');
    assert.atLeast(out.queries, 2);
    const langs = out.queries.map((q) => q.language);
    assert.includes(langs.join(','), 'zh');
    assert.includes(langs.join(','), 'en');
    const original = out.queries.find((q) => q.kind === 'original');
    assert.equal(original.text, '大语言模型');
    const translated = out.queries.find((q) => q.kind === 'translated');
    assert.equal(translated.text, 'large language model');
    assert.equal(translated.origin, '大语言模型', '应保留查询映射');
  });

  test('原始语言不需要翻译时不发请求', async () => {
    const { translator, http } = translatorWith({});
    const out = await expandQueries('large language model', ['en'], translator);
    assert.arrayLength(out.queries, 1);
    assert.equal(http.calls.length, 0);
  });

  test('翻译失败的语言记入 failures，不伪造查询词', async () => {
    const { translator } = translatorWith({
      'translate.googleapis.com': { error: { kind: 'network', message: 'down' } },
      'api.mymemory.translated.net': { error: { kind: 'network', message: 'down' } },
    });
    const out = await expandQueries('测试', ['zh', 'en', 'ja'], translator);
    assert.arrayLength(out.queries, 1, '只剩原始查询');
    assert.atLeast(out.failures, 2, '失败语言应被记录');
    assert.ok(out.failures.every((f) => f.error));
  });

  test('译回原文相同的去重', async () => {
    const { translator } = translatorWith({
      'translate.googleapis.com': { body: JSON.stringify([[['DeepSeek', 'DeepSeek']], null, 'zh']) },
    });
    const out = await expandQueries('DeepSeek', ['zh', 'en'], translator);
    assert.arrayLength(out.queries, 1, '同一查询词不应重复');
  });
});

describe('语言计划', () => {
  test('默认取配置的默认语言', () => {
    const config = makeTestConfig();
    assert.deepEqual(resolveLanguagePlan(undefined, config), ['zh', 'en']);
  });

  test('all 展开为 tier 全量且受上限约束', () => {
    const config = makeTestConfig({ search: { ...makeTestConfig().search, maxLanguages: 10 } });
    const plan = resolveLanguagePlan(['all'], config);
    assert.arrayLength(plan, 10, '应被 maxLanguages 截断');
    assert.equal(plan[0], 'zh');
    assert.equal(plan[1], 'en');
  });

  test('上限放宽后可覆盖全部语言', () => {
    const config = makeTestConfig({ search: { ...makeTestConfig().search, maxLanguages: 200 } });
    const plan = resolveLanguagePlan(['all'], config);
    assert.atLeast(plan, 60, '应覆盖 60+ 语言');
    const tierTotal = LANGUAGE_TIERS.flat().length;
    assert.equal(plan.length, Math.min(tierTotal, 200));
  });

  test('去重与大小写归一', () => {
    const config = makeTestConfig();
    const plan = resolveLanguagePlan(['ZH', 'zh', 'en', 'EN'], config);
    assert.deepEqual(plan, ['zh', 'en']);
  });

  test('语言名称表覆盖计划中的语言', () => {
    const config = makeTestConfig({ search: { ...makeTestConfig().search, maxLanguages: 200 } });
    const plan = resolveLanguagePlan(['all'], config);
    for (const lang of plan) {
      assert.ok(LANGUAGE_NAMES[lang], `缺少语言名: ${lang}`);
    }
  });

  test('languageMatches 对未知语言放行', () => {
    assert.equal(languageMatches(null, ['zh']), true);
    assert.equal(languageMatches('und', ['zh']), true);
    assert.equal(languageMatches('en', ['zh']), false);
    assert.equal(languageMatches('zh', ['zh', 'en']), true);
  });
});

describe('实网回归：Translation provider 链与冷却', () => {
  test('providers 数组按顺序尝试，跳过失败的', async () => {
    const config = makeTestConfig({
      translation: {
        enabled: true,
        providers: ['google-gtx', 'mymemory', 'youdao'],
        contactEmail: 'test@example.com',
        timeoutMs: 1000,
        cacheTtlMs: 1000,
      },
    });
    const http = makeFakeHttp({
      'translate.googleapis.com': { status: 302, body: '<HTML><H1>302 Moved</H1>', location: 'https://www.google.com/sorry/index' },
      'api.mymemory.translated.net': { body: JSON.stringify({ responseData: { translatedText: 'Large language model' }, responseStatus: 200 }) },
    });
    const tr = new Translator(config, http);
    const out = await tr.translate('大语言模型', 'en');
    assert.equal(out.text, 'Large language model');
    assert.equal(out.provider, 'mymemory', '应跳过 google 用 mymemory');
  });

  test('Google 302 到验证页给出可分类原因', async () => {
    const config = makeTestConfig();
    const http = makeFakeHttp({
      'translate.googleapis.com': { status: 302, body: '<HTML>302 Moved</HTML>', location: 'https://www.google.com/sorry/index?continue=x' },
      'api.mymemory.translated.net': { error: { kind: 'network', message: 'down' } },
    });
    const tr = new Translator(config, http);
    const out = await tr.translate('测试', 'en');
    assert.equal(out.text, null);
    assert.includes(out.error, 'rate-limited');
  });

  test('非 JSON 响应报明确原因而不是解析异常', async () => {
    const config = makeTestConfig();
    const http = makeFakeHttp({
      'translate.googleapis.com': { status: 200, body: '<html>blocked</html>' },
      'api.mymemory.translated.net': { error: { kind: 'network', message: 'down' } },
    });
    const tr = new Translator(config, http);
    const out = await tr.translate('测试', 'en');
    assert.equal(out.text, null);
    assert.includes(out.error, 'non-JSON');
  });

  test('mymemory 请求带上 de= 邮箱参数', async () => {
    const config = makeTestConfig({
      translation: { enabled: true, providers: ['mymemory'], contactEmail: 'me@example.com', timeoutMs: 1000, cacheTtlMs: 1000 },
    });
    const http = makeFakeHttp({
      'api.mymemory.translated.net': { body: JSON.stringify({ responseData: { translatedText: 'ok' }, responseStatus: 200 }) },
    });
    const tr = new Translator(config, http);
    await tr.translate('测试', 'en');
    const call = http.calls.at(-1);
    assert.includes(call.url, 'de=me%40example.com', '必须带联系邮箱');
  });

  test('配额耗尽进入冷却，后续请求不再打该通道', async () => {
    const config = makeTestConfig({
      translation: { enabled: true, providers: ['mymemory', 'youdao'], contactEmail: 'x@y.z', timeoutMs: 1000, cacheTtlMs: 1000 },
    });
    const http = makeFakeHttp({
      'api.mymemory.translated.net': { body: JSON.stringify({ responseData: { translatedText: 'MYMEMORY WARNING: YOU USED ALL AVAILABLE FREE TRANSLATIONS' }, responseStatus: 200 }) },
      'aidemo.youdao.com': { body: JSON.stringify({ errorCode: '0', translation: ['有道译文'], l: 'zh-CHS' }) },
    });
    const tr = new Translator(config, http);
    const first = await tr.translate('测试一', 'en');
    assert.equal(first.provider, 'youdao', '应降级到有道');
    const callsBefore = http.calls.length;
    const second = await tr.translate('测试二', 'en');
    assert.equal(second.provider, 'youdao');
    const mymemoryCalls = http.calls.slice(callsBefore).filter((c) => c.url.includes('mymemory'));
    assert.arrayLength(mymemoryCalls, 0, '冷却期内不应再请求 mymemory');
    assert.ok(tr.stats.cooldowns >= 1, '应记录冷却次数');
  });

  test('有道支持多语言映射，不支持的语言明确报错', async () => {
    const config = makeTestConfig({
      translation: { enabled: true, providers: ['youdao'], contactEmail: 'x@y.z', timeoutMs: 1000, cacheTtlMs: 1000 },
    });
    const http = makeFakeHttp({
      'aidemo.youdao.com': { body: JSON.stringify({ errorCode: '0', translation: ['ok'], l: 'zh-CHS' }) },
    });
    const tr = new Translator(config, http);
    const ok = await tr.translate('测试', 'ja');
    assert.equal(ok.text, 'ok');
    const bad = await tr.translate('测试', 'sw');
    assert.equal(bad.text, null);
    assert.includes(bad.error, 'does not support');
  });
});
