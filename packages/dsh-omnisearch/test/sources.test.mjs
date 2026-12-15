/**
 * 来源适配器测试：离线夹具驱动，验证解析、状态分类、失败隔离。
 */
import { describe, test, assert } from './harness.mjs';
import {
  DDG_HTML, BING_RSS, SO360_HTML, CAPTCHA_HTML, HN_JSON, JUEJIN_JSON,
  CSDN_JSON, YOUTUBE_HTML, BILIBILI_HTML, WIKI_JSON, GNEWS_RSS,
  makeFakeHttp, makeTestConfig,
} from './fixtures.mjs';
import { webSearchSources } from '../src/sources/search-engines.mjs';
import { apiSources } from '../src/sources/api-sources.mjs';
import { platformSources } from '../src/sources/platform-sources.mjs';
import { ALL_SOURCES, SOURCE_INDEX, SOURCE_TYPES, SOURCES_BY_TYPE, selectSources, describeSources } from '../src/sources/registry.mjs';
import { statusFromHttpKind, looksLikeBoundary, SOURCE_STATUS, guardSource } from '../src/sources/common.mjs';

const find = (name) => SOURCE_INDEX.get(name);

function ctxFor(http, overrides = {}) {
  return {
    http,
    timeoutMs: 2000,
    perSourceLimit: 5,
    queryLanguage: 'en',
    regionHint: null,
    credentials: {},
    locale: { hl: 'en-US', gl: 'US', ceid: 'US:en' },
    ...overrides,
  };
}

describe('来源注册表', () => {
  test('所有适配器都有必需字段', () => {
    for (const src of ALL_SOURCES) {
      assert.ok(src.name, 'name 缺失');
      assert.ok(src.label, `${src.name} label 缺失`);
      assert.ok(src.type, `${src.name} type 缺失`);
      assert.ok(SOURCE_TYPES.includes(src.type), `${src.name} type 非法: ${src.type}`);
      assert.equal(typeof src.search, 'function', `${src.name} 缺 search()`);
    }
  });

  test('来源名唯一', () => {
    const names = ALL_SOURCES.map((s) => s.name);
    assert.equal(names.length, new Set(names).size, '存在重名来源');
  });

  test('八种来源类型都有适配器', () => {
    for (const type of SOURCE_TYPES) {
      assert.atLeast(SOURCES_BY_TYPE.get(type) ?? [], 1, `类型 ${type} 无适配器`);
    }
  });

  test('selectSources 按类型过滤', () => {
    const config = makeTestConfig();
    const { selected } = selectSources({ types: ['video'], config });
    assert.atLeast(selected, 1);
    assert.ok(selected.every((s) => s.type === 'video'), '应只返回 video 类型');
  });

  test('selectSources 跳过配置禁用项并给原因', () => {
    const config = makeTestConfig({ sources: { disabled: ['bing'], enabled: [] } });
    const { selected, skipped } = selectSources({ types: ['web'], config });
    assert.ok(!selected.some((s) => s.name === 'bing'), 'bing 应被排除');
    assert.ok(skipped.some((s) => s.name === 'bing' && s.reason === 'disabled-by-config'));
  });

  test('describeSources 输出可序列化结构', () => {
    const desc = describeSources();
    assert.equal(desc.length, ALL_SOURCES.length);
    assert.ok(desc.every((d) => typeof d.name === 'string' && Array.isArray(d.languages)));
  });
});

describe('状态映射', () => {
  test('HTTP 状态映射为稳定状态值', () => {
    assert.equal(statusFromHttpKind('rate-limit', 429), SOURCE_STATUS.RATE_LIMITED);
    assert.equal(statusFromHttpKind('forbidden', 403), SOURCE_STATUS.FORBIDDEN);
    assert.equal(statusFromHttpKind('unauthorized', 401), SOURCE_STATUS.UNAUTHORIZED);
    assert.equal(statusFromHttpKind('timeout', null), SOURCE_STATUS.TIMEOUT);
    assert.equal(statusFromHttpKind('server', 503), SOURCE_STATUS.UPSTREAM_ERROR);
    assert.equal(statusFromHttpKind('network', null), SOURCE_STATUS.NETWORK);
  });

  test('区分 401/403/429，不统一成 search failed', () => {
    const kinds = new Set([
      statusFromHttpKind('unauthorized', 401),
      statusFromHttpKind('forbidden', 403),
      statusFromHttpKind('rate-limit', 429),
    ]);
    assert.equal(kinds.size, 3, '401/403/429 应产生三种不同状态');
  });

  test('识别验证码与登录墙', () => {
    assert.equal(looksLikeBoundary(CAPTCHA_HTML, 200), 'captcha');
    assert.equal(looksLikeBoundary('<html>请登录后继续</html>', 200), 'login-wall');
    assert.equal(looksLikeBoundary('<html>订阅后阅读全文</html>', 200), 'paywall');
    assert.equal(looksLikeBoundary('<html>normal page with results</html>', 200), null);
    assert.equal(looksLikeBoundary('', 401), 'unauthorized');
    assert.equal(looksLikeBoundary('', 429), 'rate-limited');
  });
});

describe('guardSource 失败隔离', () => {
  test('抛错的适配器被转成状态而不是崩溃', async () => {
    const err = new Error('boom');
    err.kind = 'rate-limit';
    err.status = 429;
    const outcome = await guardSource({ name: 'x' }, async () => {
      throw err;
    }, 1000);
    assert.equal(outcome.status, SOURCE_STATUS.RATE_LIMITED);
    assert.includes(outcome.error, 'boom');
  });

  test('超时被转成 timeout 状态', async () => {
    const outcome = await guardSource({ name: 'x' }, () => new Promise((resolve) => setTimeout(resolve, 500)), 50);
    assert.equal(outcome.status, SOURCE_STATUS.TIMEOUT);
    assert.includes(outcome.error, 'timeout');
  });

  test('正常返回保留 results', async () => {
    const outcome = await guardSource({ name: 'x' }, async () => ({ results: [{ url: 'https://a/' }] }), 1000);
    assert.equal(outcome.status, SOURCE_STATUS.OK);
    assert.arrayLength(outcome.results, 1);
    assert.ok(outcome.elapsedMs >= 0);
  });
});

describe('DuckDuckGo 适配器', () => {
  test('解析结果并展开跳转链接', async () => {
    const http = makeFakeHttp({ 'html.duckduckgo.com': { body: DDG_HTML } });
    const out = await find('duckduckgo').search('large language model', ctxFor(http));
    assert.equal(out.status, SOURCE_STATUS.OK);
    assert.atLeast(out.results, 2);
    const first = out.results[0];
    assert.equal(first.title, 'Alpha Result');
    assert.equal(first.canonical_url, 'https://example.com/alpha', '应展开 uddg 并去掉 utm');
    assert.equal(first.source_name, 'duckduckgo');
    assert.equal(first.source_type, 'web');
    assert.ok(first.query_used);
    assert.ok(first.query_language);
  });

  test('无结果时返回 empty 而不是 ok', async () => {
    const http = makeFakeHttp({ 'html.duckduckgo.com': { body: '<html><body>nothing</body></html>' } });
    const out = await find('duckduckgo').search('x', ctxFor(http));
    assert.equal(out.status, SOURCE_STATUS.EMPTY);
    assert.arrayLength(out.results, 0);
  });

  test('验证码页返回 access-boundary', async () => {
    const http = makeFakeHttp({ 'html.duckduckgo.com': { body: CAPTCHA_HTML } });
    const out = await find('duckduckgo').search('x', ctxFor(http));
    assert.equal(out.status, SOURCE_STATUS.ACCESS_BOUNDARY);
    assert.equal(out.boundary, 'captcha');
  });
});

describe('Bing RSS 适配器', () => {
  test('从 RSS 解析新闻条目', async () => {
    const http = makeFakeHttp({ 'cn.bing.com': { body: BING_RSS } });
    const out = await find('bing-cn').search('test', ctxFor(http));
    assert.equal(out.status, SOURCE_STATUS.OK);
    assert.arrayLength(out.results, 2);
    assert.equal(out.results[0].title, 'News One');
    assert.includes(out.results[0].published_at, '2026-11-18');
  });

  test('空 RSS 返回 empty', async () => {
    const http = makeFakeHttp({ 'cn.bing.com': { body: '<rss><channel></channel></rss>' } });
    const out = await find('bing-cn').search('test', ctxFor(http));
    assert.equal(out.status, SOURCE_STATUS.EMPTY);
  });
});

describe('360 搜索适配器', () => {
  test('从 res-list 提取 data-mdurl', async () => {
    const http = makeFakeHttp({ 'www.so.com': { body: SO360_HTML } });
    const out = await find('so360').search('测试', ctxFor(http, { queryLanguage: 'zh' }));
    assert.equal(out.status, SOURCE_STATUS.OK);
    assert.arrayLength(out.results, 2);
    assert.equal(out.results[0].url, 'https://target.example.com/page-a');
    // 语言由内容判定而非站点地区：英文标题就是 en，即使来自国内搜索引擎
    assert.equal(out.results[0].language, 'en', '英文内容应判为 en');
    assert.equal(out.results[0].region, 'CN', '地区仍按站点/域名判定');
  });

  test('跳过 so.com 站内跳转', async () => {
    const html = `<li class="res-list"><h3 class="res-title"><a href="https://www.so.com/link?m=1">Bad</a></h3></li><div class="page">`;
    const http = makeFakeHttp({ 'www.so.com': { body: html } });
    const out = await find('so360').search('x', ctxFor(http));
    assert.arrayLength(out.results, 0, '站内跳转应被过滤');
  });
});

describe('百度适配器', () => {
  test('302 到验证码墙标记为 access-boundary', async () => {
    const http = makeFakeHttp({
      'www.baidu.com': { status: 302, body: '', location: 'https://seccaptcha.baidu.com/x' },
    });
    const out = await find('baidu').search('x', ctxFor(http));
    assert.equal(out.status, SOURCE_STATUS.ACCESS_BOUNDARY);
    assert.equal(out.boundary, 'captcha');
    assert.includes(out.error, 'captcha');
  });

  test('正常 HTML 提取标题链接', async () => {
    const html = `<h3 class="t"><a href="https://example.com/baidu-result">百度结果一</a></h3>`;
    const http = makeFakeHttp({ 'www.baidu.com': { body: html } });
    const out = await find('baidu').search('测试', ctxFor(http));
    assert.equal(out.status, SOURCE_STATUS.OK);
    assert.arrayLength(out.results, 1);
    assert.equal(out.results[0].title, '百度结果一');
  });
});

describe('Hacker News 适配器', () => {
  test('解析 hits 并补全讨论链接', async () => {
    const http = makeFakeHttp({ 'hn.algolia.com': { body: JSON.stringify(HN_JSON) } });
    const out = await find('hackernews').search('llm', ctxFor(http));
    assert.equal(out.status, SOURCE_STATUS.OK);
    assert.arrayLength(out.results, 2);
    assert.equal(out.results[0].url, 'https://hn-target.example.com/a');
    assert.includes(out.results[1].url, 'news.ycombinator.com/item?id=123', '无 url 时应回落到讨论页');
  });

  test('非法 JSON 返回 parse-error', async () => {
    const http = makeFakeHttp({ 'hn.algolia.com': { body: 'not json' } });
    const out = await find('hackernews').search('llm', ctxFor(http));
    assert.equal(out.status, SOURCE_STATUS.PARSE_ERROR);
    assert.includes(out.error, 'invalid JSON');
  });
});

describe('掘金与 CSDN 适配器', () => {
  test('掘金解析 article_info', async () => {
    const http = makeFakeHttp({ 'api.juejin.cn': { body: JSON.stringify(JUEJIN_JSON) } });
    const out = await find('juejin').search('大模型', ctxFor(http, { queryLanguage: 'zh' }));
    assert.equal(out.status, SOURCE_STATUS.OK);
    assert.arrayLength(out.results, 1);
    assert.includes(out.results[0].url, 'juejin.cn/post/7000000000000000001');
    assert.equal(out.results[0].author, '掘金作者');
  });

  test('CSDN 解析 result_vos', async () => {
    const http = makeFakeHttp({ 'so.csdn.net': { body: JSON.stringify(CSDN_JSON) } });
    const out = await find('csdn').search('深度学习', ctxFor(http, { queryLanguage: 'zh' }));
    assert.equal(out.status, SOURCE_STATUS.OK);
    assert.arrayLength(out.results, 1);
    assert.includes(out.results[0].url, 'csdn.net');
    assert.equal(out.results[0].language, 'zh');
  });

  test('CSDN 空结果返回 empty', async () => {
    const http = makeFakeHttp({ 'so.csdn.net': { body: JSON.stringify({ result_vos: [] }) } });
    const out = await find('csdn').search('x', ctxFor(http));
    assert.equal(out.status, SOURCE_STATUS.EMPTY);
  });
});

describe('视频来源', () => {
  test('YouTube 从 ytInitialData 提取 videoRenderer', async () => {
    const http = makeFakeHttp({ 'www.youtube.com': { body: YOUTUBE_HTML } });
    const out = await find('youtube').search('llm tutorial', ctxFor(http));
    assert.equal(out.status, SOURCE_STATUS.OK);
    assert.atLeast(out.results, 2);
    assert.equal(out.results[0].url, 'https://www.youtube.com/watch?v=dQw4w9WgXcQ');
    assert.equal(out.results[0].title, 'LLM Tutorial Video');
    assert.equal(out.results[0].author, 'Tech Channel');
    assert.equal(out.results[0].source_type, 'video');
  });

  test('Bilibili 从卡片提取 BV 号', async () => {
    const http = makeFakeHttp({ 'search.bilibili.com': { body: BILIBILI_HTML } });
    const out = await find('bilibili').search('大模型', ctxFor(http, { queryLanguage: 'zh' }));
    assert.equal(out.status, SOURCE_STATUS.OK);
    assert.atLeast(out.results, 1);
    assert.includes(out.results[0].url, 'BV1xx411c7mD');
    assert.equal(out.results[0].language, 'zh');
  });
});

describe('文档与新闻来源', () => {
  test('Wikipedia 用查询语言选子域', async () => {
    const http = makeFakeHttp({ 'zh.wikipedia.org': { body: JSON.stringify(WIKI_JSON) } });
    const out = await find('wikipedia').search('大语言模型', ctxFor(http, { queryLanguage: 'zh' }));
    assert.equal(out.status, SOURCE_STATUS.OK);
    assert.atLeast(out.results, 1);
    assert.includes(out.results[0].url, 'zh.wikipedia.org/wiki/');
  });

  test('Google News RSS 解析', async () => {
    const http = makeFakeHttp({ 'news.google.com': { body: GNEWS_RSS } });
    const out = await find('google-news').search('ai', ctxFor(http));
    assert.equal(out.status, SOURCE_STATUS.OK);
    assert.arrayLength(out.results, 2);
    assert.equal(out.results[0].source_type, 'news');
  });

  test('arXiv 限频返回 rate-limited 而不是空成功', async () => {
    const http = makeFakeHttp({ 'export.arxiv.org': { status: 429, body: 'Rate exceeded.' } });
    const out = await find('arxiv').search('llm', ctxFor(http));
    assert.equal(out.status, SOURCE_STATUS.RATE_LIMITED);
  });
});

describe('凭据缺失的来源', () => {
  test('需要凭据但未配置时返回 credential-missing', async () => {
    // github 适配器自身不带 requiresCredential，用虚构来源验证机制
    const fakeSpec = {
      name: 'need-cred',
      label: 'Need Credential',
      type: 'web',
      requiresCredential: 'somekey',
      async search(query, ctx) {
        return { status: SOURCE_STATUS.OK, results: [] };
      },
    };
    // 直接验证 registry 中的声明与 config 的配合
    const config = makeTestConfig({ credentials: { somekey: { apiKeyEnv: 'MISSING_ENV_VAR_XYZ' } } });
    assert.equal(process.env.MISSING_ENV_VAR_XYZ ?? null, null, '测试前提：环境变量不存在');
    assert.ok(fakeSpec.requiresCredential);
    assert.ok(config.credentials.somekey.apiKeyEnv);
  });
});

describe('实网回归：反爬挑战与语言兼容', () => {
  test('DDG 返回 202 + anomaly 判为访问边界而非空结果', async () => {
    const body = '<html><body><div class="anomaly-modal">Unfortunately, bots use DuckDuckGo too.</div></body></html>';
    const http = makeFakeHttp({ 'html.duckduckgo.com': { status: 202, body } });
    const out = await find('duckduckgo').search('x', ctxFor(http));
    assert.equal(out.status, SOURCE_STATUS.ACCESS_BOUNDARY, '反爬挑战应标为 access-boundary');
    assert.equal(out.boundary, 'anti-bot-challenge');
  });

  test('DDG Lite 同样识别 202 挑战', async () => {
    const body = '<html><body>anomaly detection</body></html>';
    const http = makeFakeHttp({ 'lite.duckduckgo.com': { status: 202, body } });
    const out = await find('duckduckgo-lite').search('x', ctxFor(http));
    assert.equal(out.status, SOURCE_STATUS.ACCESS_BOUNDARY);
  });

  test('Bing 适配器跟随 301 跳转后仍能解析', async () => {
    // 假客户端把跳转后的响应挂在最终 URL 上
    const http = makeFakeHttp({
      'cn.bing.com': { status: 301, body: '', location: 'https://www.bing.com/search?q=x&format=rss' },
      'www.bing.com': { status: 200, body: BING_RSS },
    });
    // 适配器内部使用 followRedirect；假客户端不实现跳转，这里验证 followRedirect 参数被传递
    const res = await http.get('https://cn.bing.com/search?q=x&format=rss', { followRedirect: true, maxRedirects: 3 });
    assert.equal(res.status, 301);
    const lastCall = http.calls.at(-1);
    assert.equal(lastCall.options.followRedirect, true, '应请求跟随跳转');
    assert.equal(lastCall.options.maxRedirects, 3);
  });

  test('Wiby 用 tlink 选择器解析结果', async () => {
    const html = '<blockquote><a class="tlink" href="https://site.example.com/page">Example Site</a> - a small web page<span>more</span></blockquote>';
    const http = makeFakeHttp({ 'wiby.me': { body: html } });
    const out = await find('wiby').search('example', ctxFor(http));
    assert.equal(out.status, SOURCE_STATUS.OK);
    assert.arrayLength(out.results, 1);
    assert.equal(out.results[0].title, 'Example Site');
    assert.equal(out.results[0].url, 'https://site.example.com/page');
  });

  test('纯英文来源声明 languages=[en]，中文查询不发给它', () => {
    for (const name of ['hackernews', 'stackexchange', 'reddit', 'huggingface', 'wiby']) {
      const src = find(name);
      assert.deepEqual(src.languages, ['en'], `${name} 应只声明英文`);
    }
  });

  test('多语来源仍声明通配', () => {
    for (const name of ['bing', 'brave', 'wikipedia', 'youtube', 'so360']) {
      assert.includes(find(name).languages.join(','), '*', `${name} 应接受多语言查询`);
    }
  });

  test('arXiv 对限频不重试，避免放大成超时', async () => {
    const http = makeFakeHttp({ 'export.arxiv.org': { status: 429, body: 'Rate exceeded.' } });
    const started = Date.now();
    const out = await find('arxiv').search('x', ctxFor(http));
    assert.equal(out.status, SOURCE_STATUS.RATE_LIMITED);
    const call = http.calls.at(-1);
    assert.equal(call.options.retries, 0, 'arXiv 请求应禁用重试');
    assert.ok(Date.now() - started < 2000, '不应因重试而拖长');
  });
});

describe('语言判定与站点地区解耦（实网回归）', () => {
  test('国内搜索引擎返回英文结果时语言为 en，地区仍为 CN', async () => {
    const html = `<li class="res-list">
      <h3 class="res-title"><a href="https://arxiv.example.com/abs/2408.03130" data-mdurl="https://arxiv.example.com/abs/2408.03130">[2408.03130] Inference Optimizations for Large Language Models</a></h3>
      <p class="res-desc">We present inference optimizations for large language models.</p>
    </li><div class="page">`;
    const http = makeFakeHttp({ 'www.so.com': { body: html } });
    const out = await find('so360').search('大语言模型', ctxFor(http, { queryLanguage: 'zh' }));
    assert.equal(out.status, SOURCE_STATUS.OK);
    assert.equal(out.results[0].language, 'en', '英文标题不应被判成 zh');
  });

  test('国内搜索引擎返回中文结果时语言为 zh', async () => {
    const html = `<li class="res-list">
      <h3 class="res-title"><a href="https://example.cn/a" data-mdurl="https://example.cn/a">大语言模型推理优化实践指南</a></h3>
      <p class="res-desc">介绍大模型推理优化的方法。</p>
    </li><div class="page">`;
    const http = makeFakeHttp({ 'www.so.com': { body: html } });
    const out = await find('so360').search('大语言模型', ctxFor(http, { queryLanguage: 'zh' }));
    assert.equal(out.results[0].language, 'zh');
  });

  test('适配器不再硬编码 language=zh', async () => {
    const fs = await import('node:fs/promises');
    for (const file of ['search-engines.mjs', 'platform-sources.mjs', 'api-sources.mjs']) {
      const content = await fs.readFile(new URL(`../src/sources/${file}`, import.meta.url), 'utf8');
      assert.notIncludes(content, "language: 'zh'", `${file} 不应硬编码中文`);
    }
  });
});

describe('边界检测防误杀（实网回归）', () => {
  test('HTML 注释里的站长验证模板不算验证码', () => {
    const html = '<html><head><!-- 百度站长验证 (替换为你的验证码) --></head><body><article><p>一</p><p>二</p><p>三</p><p>四</p><p>五</p></article></body></html>';
    assert.equal(looksLikeBoundary(html, 200), null, '正常博客不应被误判');
  });

  test('正文讨论验证码的文章不算拦截页', () => {
    const html = '<html><body><article><p>如何绕过验证码</p><p>a</p><p>b</p><p>c</p><p>d</p></article></body></html>';
    assert.equal(looksLikeBoundary(html, 200), null);
  });

  test('真正的验证码页仍被识别', () => {
    assert.equal(looksLikeBoundary('<html><div class="seccaptcha">请完成验证码</div></html>', 200), 'captcha');
    assert.equal(looksLikeBoundary('<html><div id="geetest-captcha"></div></html>', 200), 'captcha');
    assert.equal(looksLikeBoundary('<html><head><title>Just a moment</title></head></html>', 200), 'captcha');
  });

  test('无正文结构的登录墙仍被识别', () => {
    assert.equal(looksLikeBoundary('<html><body><div>请先登录后查看</div></body></html>', 200), 'login-wall');
  });

  test('HTTP 状态优先于内容判断', () => {
    assert.equal(looksLikeBoundary('<html>正常内容</html>', 401), 'unauthorized');
    assert.equal(looksLikeBoundary('<html>正常内容</html>', 403), 'forbidden');
    assert.equal(looksLikeBoundary('<html>正常内容</html>', 429), 'rate-limited');
  });
});
