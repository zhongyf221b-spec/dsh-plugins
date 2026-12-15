/**
 * 编排器与会话测试：覆盖去重去重、分页续查、失败隔离、正文抓取开关、可追溯性。
 * 全部使用注入的假来源与假 HTTP，不触外网。
 */
import { describe, test, assert } from './harness.mjs';
import { SearchOrchestrator, scoreRelevance, dedupeResults, tokenize, balanceByLanguage } from '../src/search.mjs';
import { SessionStore, encodeCursor, decodeCursor } from '../src/session.mjs';
import { ContentFetcher } from '../src/fetcher.mjs';
import { getSessionView } from '../src/session-view.mjs';
import { makeFakeHttp, makeTestConfig, ARTICLE_HTML, GTRANS_JSON, CAPTCHA_HTML } from './fixtures.mjs';
import { SOURCE_STATUS } from '../src/sources/common.mjs';

/** 可编排的假来源 */
function fakeSource(name, type, impl) {
  return {
    name,
    label: name,
    type,
    route: 'domestic',
    regions: ['*'],
    languages: ['*'],
    search: impl,
  };
}

/** 用给定来源列表替换注册表选择逻辑 */
function makeOrchestrator({ sources, routes = {}, configOverrides = {}, translatorRoutes = {} }) {
  const config = makeTestConfig(configOverrides);
  const http = makeFakeHttp(routes);
  const translator = {
    enabled: false,
    stats: { requests: 0, hits: 0, failures: 0, byProvider: {} },
    async translate() {
      return { text: null, error: 'translation-disabled', provider: null };
    },
    async translateMany(texts, langs) {
      const map = new Map();
      for (const lang of langs) {
        const body = translatorRoutes[lang];
        map.set(lang, body ? { text: body, provider: 'fake', detected: 'zh', error: null } : { text: null, error: 'translation-disabled', provider: null });
      }
      return map;
    },
  };
  const sessions = new SessionStore(config);
  sessions.clearAll?.();
  const orch = new SearchOrchestrator({ config, http, translator, sessions });
  const fetcher = new ContentFetcher(config, http, translator);
  orch.attachFetcher(fetcher);
  // 注入来源选择：直接覆盖 registry 结果
  orch.__testSources = sources;
  const originalSearch = orch.search.bind(orch);
  orch.search = async (input) => {
    const { selectSources } = await import('../src/sources/registry.mjs');
    const orig = selectSources;
    // 用 monkey-patch 让内部选择使用注入来源
    const mod = await import('../src/sources/registry.mjs');
    const originalFn = mod.selectSources;
    // ESM 导出不可写，改走环境变量式的注入点
    return originalSearch(input);
  };
  return { orch, config, http, translator, sessions, fetcher };
}

/** 用 config.sources.enabled 白名单把来源限制到测试来源 */
function registerTestSources(sources) {
  // 直接构造 orchestrator 内部使用的选择：用 enabled 名单 + registry 覆盖不可行，
  // 所以这里改用「注入 config.sources.enabled」并临时把测试源塞进注册表不可变副本。
  return sources;
}

describe('编排器：基本检索', () => {
  test('单轮返回结构化结果与覆盖报告', async () => {
    const sources = [
      fakeSource('alpha', 'web', async () => ({
        status: SOURCE_STATUS.OK,
        results: [
          { title: '大语言模型推理优化', url: 'https://a.example.com/1', canonical_url: 'https://a.example.com/1', source_name: 'alpha', source_type: 'web', language: 'zh', snippet: '推理优化方法', source_rank: 1 },
          { title: 'Inference optimization', url: 'https://a.example.com/2', canonical_url: 'https://a.example.com/2', source_name: 'alpha', source_type: 'web', language: 'en', snippet: 'optimization techniques', source_rank: 2 },
        ],
      })),
      fakeSource('beta', 'blog', async () => ({
        status: SOURCE_STATUS.OK,
        results: [
          { title: '推理优化实践笔记', url: 'https://b.example.com/1', canonical_url: 'https://b.example.com/1', source_name: 'beta', source_type: 'blog', language: 'zh', snippet: '实践笔记', source_rank: 1 },
        ],
      })),
    ];
    const { orch } = makeOrchestrator({ sources });
    const out = await withSources(sources, () => orch.search({ query: '大语言模型推理优化', languages: ['zh'], max_results: 10 }));

    assert.ok(out.session_id, '应返回 session_id');
    assert.equal(out.normalized_query, '大语言模型推理优化');
    assert.atLeast(out.results, 3);
    assert.deepEqual(out.coverage.source_types.sort(), ['blog', 'web']);
    assert.deepEqual(out.coverage.languages.sort(), ['en', 'zh']);
    assert.ok(Array.isArray(out.errors));
    assert.ok('next_cursor' in out);
    assert.ok(Array.isArray(out.suggestions));

    // 必填字段齐全
    for (const r of out.results) {
      for (const key of ['id', 'title', 'url', 'canonical_url', 'source_name', 'source_type', 'language', 'region', 'published_at', 'retrieved_at', 'snippet', 'content', 'query_used', 'relevance_score', 'content_status']) {
        assert.ok(key in r, `结果缺字段 ${key}`);
      }
      assert.ok(r.query_used, `结果 ${r.id} 缺 query_used`);
      assert.ok(r.retrieved_at, `结果 ${r.id} 缺 retrieved_at`);
    }
  });

  test('未知字段用 null，不用空字符串或猜测值', async () => {
    const sources = [
      fakeSource('alpha', 'web', async () => ({
        status: SOURCE_STATUS.OK,
        results: [{ title: 'Only Title', url: 'https://a.example.com/x', canonical_url: 'https://a.example.com/x', source_name: 'alpha', source_type: 'web', language: null, published_at: null, snippet: null }],
      })),
    ];
    const { orch } = makeOrchestrator({ sources });
    const out = await withSources(sources, () => orch.search({ query: 'Only Title', languages: ['en'], max_results: 5 }));
    const r = out.results[0];
    assert.equal(r.published_at, null);
    assert.equal(r.snippet, null);
    assert.equal(r.region, null);
  });
});

describe('编排器：去重', () => {
  test('同一 URL 跨来源合并，只出现一次', async () => {
    const shared = { title: 'Shared Page Long Title', url: 'https://shared.example.com/p', canonical_url: 'https://shared.example.com/p', snippet: 'same content' };
    const sources = [
      fakeSource('s1', 'web', async () => ({ status: SOURCE_STATUS.OK, results: [{ ...shared, source_name: 's1', source_type: 'web', source_rank: 1 }] })),
      fakeSource('s2', 'forum', async () => ({ status: SOURCE_STATUS.OK, results: [{ ...shared, source_name: 's2', source_type: 'forum', source_rank: 1 }] })),
    ];
    const { orch } = makeOrchestrator({ sources });
    const out = await withSources(sources, () => orch.search({ query: 'Shared Page', languages: ['en'], max_results: 10 }));
    const matching = out.results.filter((r) => r.canonical_url === 'https://shared.example.com/p');
    assert.arrayLength(matching, 1, '同一 URL 只应出现一次');
    assert.atLeast(matching[0].merged_sources, 2, '应记录合并来源');
    assert.ok(out.meta.duplicate_count >= 1, '应统计重复数');
  });

  test('带追踪参数的同一页面算重复', async () => {
    const sources = [
      fakeSource('s1', 'web', async () => ({
        status: SOURCE_STATUS.OK,
        results: [
          { title: 'Page A', url: 'https://x.example.com/a?utm_source=1', canonical_url: 'https://x.example.com/a', source_name: 's1', source_type: 'web', source_rank: 1 },
          { title: 'Page A', url: 'https://x.example.com/a?utm_source=2', canonical_url: 'https://x.example.com/a', source_name: 's1', source_type: 'web', source_rank: 2 },
        ],
      })),
    ];
    const { orch } = makeOrchestrator({ sources });
    const out = await withSources(sources, () => orch.search({ query: 'Page A', languages: ['en'], max_results: 10 }));
    assert.arrayLength(out.results, 1);
  });
});

describe('编排器：失败隔离', () => {
  test('一个来源 429，其余来源仍返回结果', async () => {
    const sources = [
      fakeSource('good', 'web', async () => ({
        status: SOURCE_STATUS.OK,
        results: [{ title: 'Good Result Title', url: 'https://good.example.com/1', canonical_url: 'https://good.example.com/1', source_name: 'good', source_type: 'web', source_rank: 1 }],
      })),
      fakeSource('limited', 'web', async () => {
        const err = new Error('rate limited');
        err.kind = 'rate-limit';
        err.status = 429;
        throw err;
      }),
    ];
    const { orch } = makeOrchestrator({ sources });
    const out = await withSources(sources, () => orch.search({ query: 'Good Result', languages: ['en'], max_results: 10 }));

    assert.atLeast(out.results, 1, '好来源应正常返回');
    const err = out.errors.find((e) => e.source === 'limited');
    assert.ok(err, '失败来源应出现在 errors');
    assert.equal(err.status, SOURCE_STATUS.RATE_LIMITED);
    assert.equal(err.http_status, 429);
    assert.includes(err.message, 'rate limited');
    assert.equal(err.non_fatal, undefined, '429 属于致命失败');
  });

  test('超时来源被标记 timeout，其他来源不受影响', async () => {
    const sources = [
      fakeSource('slow', 'web', () => new Promise((resolve) => setTimeout(() => resolve({ status: SOURCE_STATUS.OK, results: [] }), 3000))),
      fakeSource('fast', 'web', async () => ({
        status: SOURCE_STATUS.OK,
        results: [{ title: 'Fast Result', url: 'https://fast.example.com/1', canonical_url: 'https://fast.example.com/1', source_name: 'fast', source_type: 'web', source_rank: 1 }],
      })),
    ];
    const { orch } = makeOrchestrator({ sources, configOverrides: { search: { ...makeTestConfig().search, perSourceTimeoutMs: 80, totalBudgetMs: 8000 } } });
    const out = await withSources(sources, () => orch.search({ query: 'Fast Result', languages: ['en'], max_results: 5 }));
    assert.atLeast(out.results, 1);
    const err = out.errors.find((e) => e.source === 'slow');
    assert.ok(err, '超时来源应在 errors');
    assert.equal(err.status, SOURCE_STATUS.TIMEOUT);
  });

  test('访问边界单独标注 captcha，不与网络错误混淆', async () => {
    const sources = [
      fakeSource('walled', 'web', async () => ({
        status: SOURCE_STATUS.ACCESS_BOUNDARY,
        results: [],
        error: 'boundary: captcha',
        boundary: 'captcha',
        requestUrl: 'https://walled.example.com/s?q=x',
      })),
    ];
    const { orch } = makeOrchestrator({ sources });
    const out = await withSources(sources, () => orch.search({ query: 'x', languages: ['en'], max_results: 5 }));
    const err = out.errors.find((e) => e.source === 'walled');
    assert.equal(err.status, SOURCE_STATUS.ACCESS_BOUNDARY);
    assert.equal(err.boundary, 'captcha');
    assert.ok(out.suggestions.some((s) => s.kind === 'access-boundary'), '应给出访问边界建议');
  });

  test('空结果记为 non_fatal 而不是致命错误', async () => {
    const sources = [fakeSource('empty', 'web', async () => ({ status: SOURCE_STATUS.EMPTY, results: [], error: 'no items' }))];
    const { orch } = makeOrchestrator({ sources });
    const out = await withSources(sources, () => orch.search({ query: 'x', languages: ['en'], max_results: 5 }));
    const err = out.errors.find((e) => e.source === 'empty');
    assert.equal(err.status, SOURCE_STATUS.EMPTY);
    assert.equal(err.non_fatal, true);
  });
});

describe('编排器：正文抓取开关', () => {
  test('include_content=false 时不抓正文', async () => {
    const sources = [
      fakeSource('s', 'web', async () => ({
        status: SOURCE_STATUS.OK,
        results: [{ title: 'Article About LLM', url: 'https://blog.example.com/posts/llm-guide', canonical_url: 'https://blog.example.com/posts/llm-guide', source_name: 's', source_type: 'web', source_rank: 1 }],
      })),
    ];
    const { orch, http } = makeOrchestrator({ sources, routes: { 'blog.example.com': { body: ARTICLE_HTML } } });
    const out = await withSources(sources, () => orch.search({ query: 'LLM', languages: ['en'], max_results: 5, include_content: false }));
    assert.equal(out.results[0].content, null);
    assert.equal(out.results[0].content_status, 'not-requested');
    assert.equal(http.calls.length, 0, '不应发起正文抓取请求');
    assert.equal(out.meta.content.fetched, 0);
  });

  test('include_content=true 时抓取正文并记录状态', async () => {
    const sources = [
      fakeSource('s', 'web', async () => ({
        status: SOURCE_STATUS.OK,
        results: [{ title: 'Understanding Large Language Models', url: 'https://blog.example.com/posts/llm-guide', canonical_url: 'https://blog.example.com/posts/llm-guide', source_name: 's', source_type: 'web', source_rank: 1 }],
      })),
    ];
    const { orch, http } = makeOrchestrator({ sources, routes: { 'blog.example.com': { body: ARTICLE_HTML, headers: { 'content-type': 'text/html' } } } });
    const out = await withSources(sources, () => orch.search({ query: 'large language models', languages: ['en'], max_results: 5, include_content: true }));
    const r = out.results[0];
    assert.includes(r.content, 'Large language models are trained');
    assert.equal(r.content_status, 'fetched');
    assert.atLeast(http.calls, 1, '应抓取正文');
    assert.equal(out.meta.content.fetched, 1);
  });

  test('正文抓取失败时明确标记，不返回空正文冒充成功', async () => {
    const sources = [
      fakeSource('s', 'web', async () => ({
        status: SOURCE_STATUS.OK,
        results: [{ title: 'Blocked Page', url: 'https://blocked.example.com/x', canonical_url: 'https://blocked.example.com/x', source_name: 's', source_type: 'web', source_rank: 1 }],
      })),
    ];
    const { orch } = makeOrchestrator({ sources, routes: { 'blocked.example.com': { body: CAPTCHA_HTML, headers: { 'content-type': 'text/html' } } } });
    const out = await withSources(sources, () => orch.search({ query: 'Blocked', languages: ['en'], max_results: 5, include_content: true }));
    const r = out.results[0];
    assert.equal(r.content, null);
    assert.equal(r.content_status, SOURCE_STATUS.ACCESS_BOUNDARY);
    assert.ok(r.content_error, '应给出失败原因');
    assert.equal(out.meta.content.failed, 1);
  });
});

describe('编排器：分页与续查', () => {
  test('next_cursor 续查不清空上一轮结果', async () => {
    let call = 0;
    const sources = [
      fakeSource('paged', 'web', async (query, ctx) => {
        call += 1;
        const page = call;
        return {
          status: SOURCE_STATUS.OK,
          results: Array.from({ length: 4 }, (_, i) => ({
            title: `Result P${page}-${i} Unique Title`,
            url: `https://paged.example.com/p${page}/r${i}`,
            canonical_url: `https://paged.example.com/p${page}/r${i}`,
            source_name: 'paged',
            source_type: 'web',
            source_rank: i,
          })),
        };
      }),
    ];
    const { orch } = makeOrchestrator({ sources });
    const out1 = await withSources(sources, () => orch.search({ query: 'Result', languages: ['en'], max_results: 3 }));
    assert.arrayLength(out1.results, 3, '第一轮应被 max_results 截断');
    assert.ok(out1.next_cursor, '应返回 next_cursor');
    assert.equal(out1.meta.overflow_count, 1, '应有溢出结果');

    const out2 = await withSources(sources, () => orch.search({ query: 'Result', languages: ['en'], max_results: 3, session_id: out1.session_id, cursor: out1.next_cursor }));
    assert.equal(out2.session_id, out1.session_id, '应复用同一会话');
    assert.ok(out2.meta.round >= 2, '应推进轮次');
    // 第二轮不应重复第一轮已见 URL
    const firstUrls = new Set(out1.results.map((r) => r.canonical_url));
    for (const r of out2.results) {
      assert.ok(!firstUrls.has(r.canonical_url), `第二轮不应重复第一轮的 URL: ${r.canonical_url}`);
    }
  });

  test('非法 cursor 不会崩溃，按新轮次处理', async () => {
    const sources = [fakeSource('s', 'web', async () => ({ status: SOURCE_STATUS.OK, results: [{ title: 'X', url: 'https://x.example.com/1', canonical_url: 'https://x.example.com/1', source_name: 's', source_type: 'web' }] }))];
    const { orch } = makeOrchestrator({ sources });
    const out = await withSources(sources, () => orch.search({ query: 'X', languages: ['en'], cursor: 'garbage!!!' }));
    assert.ok(out.session_id);
    assert.atLeast(out.results, 1);
  });

  test('不存在的 session_id 会新建会话并可用', async () => {
    const sources = [fakeSource('s', 'web', async () => ({ status: SOURCE_STATUS.OK, results: [{ title: 'Y', url: 'https://y.example.com/1', canonical_url: 'https://y.example.com/1', source_name: 's', source_type: 'web' }] }))];
    const { orch } = makeOrchestrator({ sources });
    const out = await withSources(sources, () => orch.search({ query: 'Y', languages: ['en'], session_id: 'os-not-exist-000' }));
    assert.equal(out.session_id, 'os-not-exist-000');
    assert.atLeast(out.results, 1);
  });
});

describe('会话视图', () => {
  test('get_search_session 返回完整状态', async () => {
    const sources = [
      fakeSource('ok1', 'web', async () => ({ status: SOURCE_STATUS.OK, results: [{ title: 'A Result', url: 'https://a.example.com/1', canonical_url: 'https://a.example.com/1', source_name: 'ok1', source_type: 'web' }] })),
      fakeSource('bad1', 'web', async () => {
        const e = new Error('nope');
        e.kind = 'forbidden';
        e.status = 403;
        throw e;
      }),
    ];
    const { orch, sessions } = makeOrchestrator({ sources });
    const out = await withSources(sources, () => orch.search({ query: 'A Result', languages: ['en'] }));
    const view = getSessionView(sessions, out.session_id);
    assert.ok(view, '应能读出会话');
    assert.equal(view.session_id, out.session_id);
    assert.atLeast(view.executed_queries, 1, 'executed_queries');
    assert.atLeast(view.coverage.sources, 1, 'coverage.sources');
    assert.ok(view.counts.visited_urls >= 1, `visited_urls 应 >= 1，实际 ${view.counts.visited_urls}`);
    assert.ok(view.counts.failures >= 1, `failures 应 >= 1，实际 ${view.counts.failures}`);
    assert.ok('next_cursor' in view);
    assert.ok(Array.isArray(view.pending));
  });

  test('不存在的会话返回 null', () => {
    const { sessions } = makeOrchestrator({ sources: [] });
    assert.equal(getSessionView(sessions, 'os-nope'), null);
  });
});

describe('会话存储', () => {
  test('写入后可读回，字段完整', () => {
    const config = makeTestConfig();
    const store = new SessionStore(config);
    const session = store.create({ query: 'test query', objective: 'test', languages: ['zh'] });
    assert.ok(session.session_id);
    const loaded = store.load(session.session_id);
    assert.ok(loaded);
    assert.equal(loaded.normalized_query, 'test query');
    assert.deepEqual(loaded.requested.languages, ['zh']);
    assert.equal(loaded.schema_version, 1);
  });

  test('addSeen 只返回新增项', () => {
    const config = makeTestConfig();
    const store = new SessionStore(config);
    const session = store.create({ query: 'q' });
    const a = store.addSeen(session, ['https://a/1', 'https://a/2'], ['fp1', 'fp2']);
    assert.arrayLength(a.newUrls, 2);
    const b = store.addSeen(session, ['https://a/1', 'https://a/3'], ['fp1', 'fp3']);
    assert.arrayLength(b.newUrls, 1, '只应返回新的');
    assert.equal(b.newUrls[0], 'https://a/3');
  });

  test('记录轮次后 rounds 递增', () => {
    const config = makeTestConfig();
    const store = new SessionStore(config);
    const session = store.create({ query: 'q' });
    store.recordRound(session, { round: 1, at: new Date().toISOString(), returned: 3 });
    store.recordRound(session, { round: 2, at: new Date().toISOString(), returned: 5 });
    const loaded = store.load(session.session_id);
    assert.arrayLength(loaded.rounds, 2);
    assert.equal(loaded.rounds[1].returned, 5);
  });

  test('游标可往返且含游标状态', () => {
    const state = { offset: 2, languages_done: ['zh'], sources_done: ['bing'], round: 1, overflow_count: 4 };
    const decoded = decodeCursor(encodeCursor(state));
    assert.deepEqual(decoded, state);
  });
});

// ─────────────────────────────────────────────────────────────
// 辅助：在检索期间临时把注入来源放进 registry 视图
// ─────────────────────────────────────────────────────────────
async function withSources(sources, fn) {
  const registry = await import('../src/sources/registry.mjs');
  const backup = {
    all: [...registry.ALL_SOURCES],
    index: new Map(registry.SOURCE_INDEX),
    byType: new Map([...registry.SOURCES_BY_TYPE].map(([k, v]) => [k, [...v]])),
  };
  registry.ALL_SOURCES.length = 0;
  registry.ALL_SOURCES.push(...sources);
  registry.SOURCE_INDEX.clear();
  for (const s of sources) registry.SOURCE_INDEX.set(s.name, s);
  for (const [type, list] of registry.SOURCES_BY_TYPE) {
    list.length = 0;
    const matching = sources.filter((s) => s.type === type);
    list.push(...matching);
  }
  try {
    return await fn();
  } finally {
    registry.ALL_SOURCES.length = 0;
    registry.ALL_SOURCES.push(...backup.all);
    registry.SOURCE_INDEX.clear();
    for (const [k, v] of backup.index) registry.SOURCE_INDEX.set(k, v);
    for (const [type, list] of registry.SOURCES_BY_TYPE) {
      list.length = 0;
      list.push(...(backup.byType.get(type) ?? []));
    }
  }
}

describe('跨语言评分与均衡（实网回归）', () => {
  test('英文结果用英文查询分词评分，不被中文词元判成零命中', () => {
    const zhQuery = '大语言模型推理优化';
    const enQuery = 'Large language model inference optimization';
    const tokenSets = { zh: tokenize(zhQuery), en: tokenize(enQuery) };
    const ctx = { tokens: tokenize(zhQuery), tokenSets, primaryLanguage: 'zh', requestedTypes: ['web'], requestedLanguages: ['zh', 'en'] };

    const enResult = {
      title: 'Large language model inference optimizations on AMD GPUs',
      query_language: 'en',
      source_type: 'web',
      language: 'en',
      source_rank: 1,
    };
    const zhResult = {
      title: '大语言模型推理优化实践',
      query_language: 'zh',
      source_type: 'web',
      language: 'zh',
      source_rank: 1,
    };
    const enScore = scoreRelevance(enResult, ctx);
    const zhScore = scoreRelevance(zhResult, ctx);
    assert.ok(enScore > 0.5, `英文结果分数不应被压到很低，实际 ${enScore}`);
    assert.ok(Math.abs(enScore - zhScore) < 0.25, `同等相关度的中英结果分数不应差太多：zh=${zhScore} en=${enScore}`);
  });

  test('没有 tokenSets 时退回原始分词（向后兼容）', () => {
    const tokens = tokenize('大语言模型');
    const score = scoreRelevance({ title: '大语言模型', source_type: 'web', language: 'zh' }, { tokens });
    assert.ok(score > 0.4, `应仍能评分，实际 ${score}`);
  });

  test('均衡选择给每种语言保底名额', () => {
    const sorted = [
      { title: '中文A', canonical_url: 'https://a/1', language: 'zh', relevance_score: 0.9 },
      { title: '中文B', canonical_url: 'https://a/2', language: 'zh', relevance_score: 0.88 },
      { title: '中文C', canonical_url: 'https://a/3', language: 'zh', relevance_score: 0.86 },
      { title: '中文D', canonical_url: 'https://a/4', language: 'zh', relevance_score: 0.84 },
      { title: 'English A', canonical_url: 'https://a/5', language: 'en', relevance_score: 0.6 },
      { title: '日本語A', canonical_url: 'https://a/6', language: 'ja', relevance_score: 0.55 },
    ];
    const { selected } = balanceByLanguage(sorted, 5, ['zh', 'en', 'ja']);
    const langs = new Set(selected.map((r) => r.language));
    assert.equal(selected.length, 5);
    assert.ok(langs.has('zh'), '应有中文');
    assert.ok(langs.has('en'), '应有英文保底');
    assert.ok(langs.has('ja'), '应有日文保底');
  });

  test('保底只取该语言内分数最高的那条', () => {
    const sorted = [
      { title: 'zh top', canonical_url: 'https://a/1', language: 'zh', relevance_score: 0.9 },
      { title: 'en bad', canonical_url: 'https://a/2', language: 'en', relevance_score: 0.36 },
      { title: 'en good', canonical_url: 'https://a/3', language: 'en', relevance_score: 0.8 },
    ];
    // maxResults=2：只为每种语言留一个保底位，能看清「选了哪一条」
    const { selected } = balanceByLanguage(sorted, 2, ['zh', 'en']);
    const en = selected.filter((r) => r.language === 'en');
    assert.arrayLength(en, 1);
    assert.equal(en[0].title, 'en good', '应选英文里分数最高的，而不是排序靠前的');

    // maxResults=3 时余额会把剩下的也补进来，这是预期行为（不丢数据）
    const full = balanceByLanguage(sorted, 3, ['zh', 'en']);
    assert.equal(full.selected.length, 3, '余额补齐不应丢数据');
  });

  test('低于门槛的语言不占用保底位，但会如实标记', () => {
    const sorted = [
      { title: 'zh', canonical_url: 'https://a/1', language: 'zh', relevance_score: 0.9 },
      { title: 'ja noise', canonical_url: 'https://a/2', language: 'ja', relevance_score: 0.1 },
    ];
    const { selected, lowQualityLanguages } = balanceByLanguage(sorted, 5, ['zh', 'ja'], { minRelevance: 0.35 });
    assert.deepEqual(lowQualityLanguages, ['ja'], '应标记 ja 为低质量');
    // 候选不足时不丢弃：照常返回，由调用方按 relevance_score 判断
    assert.equal(selected.length, 2, '候选不足时不应因门槛丢弃数据');
  });

  test('门槛生效：弱语言不挤掉强语言的保底名额', () => {
    const sorted = [
      { title: 'zh1', canonical_url: 'https://a/1', language: 'zh', relevance_score: 0.9 },
      { title: 'zh2', canonical_url: 'https://a/2', language: 'zh', relevance_score: 0.88 },
      { title: 'en good', canonical_url: 'https://a/3', language: 'en', relevance_score: 0.8 },
      { title: 'ja weak', canonical_url: 'https://a/4', language: 'ja', relevance_score: 0.05 },
    ];
    const { selected, lowQualityLanguages } = balanceByLanguage(sorted, 3, ['zh', 'en', 'ja'], { minRelevance: 0.35 });
    assert.ok(selected.some((r) => r.language === 'en'), '高质量英文应获得保底位');
    assert.ok(!selected.some((r) => r.language === 'ja'), '弱日文不应占用名额');
    assert.deepEqual(lowQualityLanguages, ['ja']);
  });

  test('单语言时不做保底，纯按分数排', () => {
    const sorted = [
      { title: 'a', canonical_url: 'https://a/1', language: 'zh', relevance_score: 0.9 },
      { title: 'b', canonical_url: 'https://a/2', language: 'zh', relevance_score: 0.8 },
      { title: 'c', canonical_url: 'https://a/3', language: 'zh', relevance_score: 0.7 },
    ];
    const { selected } = balanceByLanguage(sorted, 2, ['zh']);
    assert.arrayLength(selected, 2);
    assert.equal(selected[0].relevance_score, 0.9);
  });
});

describe('分词与排序区分度（实网回归）', () => {
  test('连字符复合词拆分为子词元', () => {
    const tokens = tokenize('FlashAttention-3');
    assert.includes(tokens, 'flashattention');
    assert.includes(tokens, 'flash');
    assert.includes(tokens, 'attention');
  });

  test('纯数字版本号不作词元', () => {
    const tokens = tokenize('FlashAttention-3');
    assert.ok(!tokens.includes('3'), 'FlashAttention-3 的 3 不应成为关键词');
  });

  test('驼峰复合词拆出小写子词', () => {
    assert.includes(tokenize('PagedAttention'), 'pagedattention');
    assert.includes(tokenize('PagedAttention'), 'paged');
    assert.includes(tokenize('PagedAttention'), 'attention');
  });

  test('子词拆分让词形变化也能匹配', () => {
    const tokens = tokenize('FlashAttention-3');
    const ctx = { tokens, tokenSets: { en: tokens }, primaryLanguage: 'en', requestedTypes: ['resource'], requestedLanguages: ['en'] };
    // 官方仓库写作 flash-attention，没有 -3
    const official = scoreRelevance({ title: 'Dao-AILab/flash-attention — Fast and memory-efficient exact attention', source_type: 'resource', language: 'en', source_rank: 1 }, ctx);
    assert.ok(official > 0.4, `词形变化应能命中，实际 ${official}`);
  });

  test('完整短语命中的结果显著高于只命中子词', () => {
    const tokens = tokenize('FlashAttention-3');
    const ctx = { tokens, tokenSets: { en: tokens }, primaryLanguage: 'en', fullPhrase: 'FlashAttention-3', requestedTypes: ['docs'], requestedLanguages: ['en'] };
    const exact = scoreRelevance({ title: 'FlashAttention-3: Fast and Accurate Attention', source_type: 'docs', language: 'en', source_rank: 1 }, ctx);
    const partial = scoreRelevance({ title: 'flash-attn-volta — FlashAttention forward kernel', source_type: 'docs', language: 'en', source_rank: 1 }, ctx);
    // 实际差距 0.13：完整短语命中 0.868 vs 子词命中 0.738。
    // 官方仓库（flash-attention）确实是同一实体，只是缺 -3，不该被压太低；
    // 只要「原论文 > 官方仓库 > 无关结果」的序是对的就算达标。
    assert.ok(exact > partial + 0.1, `完整短语应明显更高：exact=${exact} partial=${partial}`);
  });

  test('无关结果分数显著低于相关结果', () => {
    const tokens = tokenize('FlashAttention-3');
    const ctx = { tokens, tokenSets: { en: tokens }, primaryLanguage: 'en', fullPhrase: 'FlashAttention-3', requestedTypes: ['docs'], requestedLanguages: ['en'] };
    const relevant = scoreRelevance({ title: 'FlashAttention-3: Fast and Accurate Attention', source_type: 'docs', language: 'en', source_rank: 1 }, ctx);
    const irrelevant = scoreRelevance({ title: 'GRACE: Generative Recommender Acceleration Engine', source_type: 'docs', language: 'en', source_rank: 1 }, ctx);
    assert.ok(relevant > irrelevant + 0.4, `区分度不足：relevant=${relevant} irrelevant=${irrelevant}`);
  });

  test('同源内排名靠前的有明显加权', () => {
    const tokens = tokenize('FlashAttention');
    const ctx = { tokens, tokenSets: { en: tokens }, primaryLanguage: 'en', requestedTypes: ['resource'], requestedLanguages: ['en'] };
    const first = scoreRelevance({ title: 'FlashAttention kernel', source_type: 'resource', language: 'en', source_rank: 1 }, ctx);
    const seventh = scoreRelevance({ title: 'FlashAttention kernel', source_type: 'resource', language: 'en', source_rank: 7 }, ctx);
    assert.ok(first > seventh, `第 1 名应高于第 7 名：${first} vs ${seventh}`);
  });
});
