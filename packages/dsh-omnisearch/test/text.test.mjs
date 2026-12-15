/**
 * 纯函数单测：URL 规范化、去重、语言识别、HTML 提取、日期解析、游标编码。
 */
import { describe, test, assert } from './harness.mjs';
import {
  normalizeUrl, canonicalPath, hostOf, contentFingerprint, titleNormalize,
  decodeEntities, stripTags, htmlToText, extractTitle, extractMainText,
  extractLinks, detectLanguage, regionFromUrl, parseDate, parseTimeRange,
  withinRange, truncate, parseFeed, unwrapRedirect, absolutize,
} from '../src/text.mjs';
import { encodeCursor, decodeCursor } from '../src/session.mjs';
import { tokenize, dedupeResults, scoreRelevance, normalizeQuery } from '../src/search.mjs';

describe('URL 规范化', () => {
  test('小写主机、去 www、去片段、排序参数', () => {
    const out = normalizeUrl('HTTPS://WWW.Example.COM:443/Path/?b=2&a=1#frag');
    assert.equal(out, 'https://example.com/Path?a=1&b=2');
  });

  test('移除追踪参数', () => {
    const out = normalizeUrl('https://example.com/a?utm_source=news&utm_medium=email&keep=1&gclid=xyz');
    assert.equal(out, 'https://example.com/a?keep=1');
  });

  test('保留有意义参数（视频 id）', () => {
    const out = normalizeUrl('https://www.youtube.com/watch?v=abc123&utm_source=x');
    assert.equal(out, 'https://youtube.com/watch?v=abc123');
  });

  test('去尾斜杠但保留根路径', () => {
    assert.equal(normalizeUrl('https://example.com/path/'), 'https://example.com/path');
    assert.equal(normalizeUrl('https://example.com/'), 'https://example.com/');
  });

  test('展开 DuckDuckGo 跳转', () => {
    const out = normalizeUrl('https://duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Ftarget%3Futm_source%3Dx');
    assert.equal(out, 'https://example.com/target');
  });

  test('展开 Bing 跳转', () => {
    const b64 = Buffer.from('https://example.com/bing-target').toString('base64url');
    const out = unwrapRedirect(`https://www.bing.com/ck/a?u=a1${b64}`);
    assert.equal(out, 'https://example.com/bing-target');
  });

  test('非法 URL 返回 null', () => {
    assert.equal(normalizeUrl('not a url'), null);
    assert.equal(normalizeUrl('javascript:alert(1)'), null);
    assert.equal(normalizeUrl(''), null);
  });

  test('canonicalPath 去掉查询串', () => {
    assert.equal(canonicalPath('https://example.com/a?x=1&y=2'), 'https://example.com/a');
  });

  test('hostOf 去 www', () => {
    assert.equal(hostOf('https://www.example.com/x'), 'example.com');
    assert.equal(hostOf('bad'), '');
  });

  test('absolutize 处理协议相对与非法协议', () => {
    assert.equal(absolutize('//cdn.example.com/a.js', 'https://example.com'), 'https://cdn.example.com/a.js');
    assert.equal(absolutize('/rel', 'https://example.com/a/b'), 'https://example.com/rel');
    assert.equal(absolutize('javascript:void(0)', 'https://example.com'), null);
    assert.equal(absolutize('#anchor', 'https://example.com'), null);
  });
});

describe('去重与指纹', () => {
  test('相同 URL 不同追踪参数算同一条', () => {
    const results = [
      { title: 'A', url: 'https://example.com/x?utm_source=1', canonical_url: normalizeUrl('https://example.com/x?utm_source=1'), source_name: 's1', snippet: 'same' },
      { title: 'A', url: 'https://example.com/x?utm_source=2', canonical_url: normalizeUrl('https://example.com/x?utm_source=2'), source_name: 's2', snippet: 'same' },
    ];
    const { kept, duplicates } = dedupeResults(results);
    assert.arrayLength(kept, 1, '同 URL 应合并');
    assert.arrayLength(duplicates, 1, '应记录 1 条重复');
    assert.deepEqual(kept[0].merged_sources, ['s1', 's2'], '应合并来源');
  });

  test('不同 URL 但标题与摘要相同也合并', () => {
    const results = [
      { title: 'Identical Title For Test', url: 'https://a.example.com/1', canonical_url: 'https://a.example.com/1', source_name: 's1', snippet: 'identical snippet text here' },
      { title: 'Identical Title For Test', url: 'https://b.example.com/2', canonical_url: 'https://b.example.com/2', source_name: 's2', snippet: 'identical snippet text here' },
    ];
    const { kept } = dedupeResults(results);
    assert.arrayLength(kept, 1, '标题+摘要一致应合并');
  });

  test('标题过短时不做标题级合并，避免误杀', () => {
    const results = [
      { title: 'Home', url: 'https://a.example.com/', canonical_url: 'https://a.example.com/', source_name: 's1', snippet: 'a' },
      { title: 'Home', url: 'https://b.example.com/', canonical_url: 'https://b.example.com/', source_name: 's2', snippet: 'b' },
    ];
    const { kept } = dedupeResults(results);
    assert.arrayLength(kept, 2, '短标题不应合并');
  });

  test('合并时保留有正文的版本', () => {
    const results = [
      { title: 'Same Page Title Long', url: 'https://example.com/p', canonical_url: 'https://example.com/p', source_name: 's1', snippet: 'x', content: null },
      { title: 'Same Page Title Long', url: 'https://example.com/p', canonical_url: 'https://example.com/p', source_name: 's2', snippet: 'y', content: 'full body text' },
    ];
    const { kept } = dedupeResults(results);
    assert.arrayLength(kept, 1);
    assert.equal(kept[0].content, 'full body text', '应保留有正文的版本');
  });

  test('无 URL 的结果被丢弃并记录原因', () => {
    const { kept, duplicates } = dedupeResults([{ title: 'x', url: null, canonical_url: null }]);
    assert.arrayLength(kept, 0);
    assert.equal(duplicates[0].reason, 'invalid-url');
  });

  test('指纹对相同输入稳定、对不同输入不同', () => {
    const a = contentFingerprint({ title: 'Same', snippet: 'body', content: null, canonicalUrl: 'https://a/1' });
    const b = contentFingerprint({ title: 'Same', snippet: 'body', content: null, canonicalUrl: 'https://a/1' });
    const c = contentFingerprint({ title: 'Different', snippet: 'other', content: null, canonicalUrl: 'https://a/2' });
    assert.equal(a, b);
    assert.notEqual(a, c);
    assert.equal(a.length, 16);
  });

  test('titleNormalize 去标点与大小写', () => {
    assert.equal(titleNormalize('Hello, World!'), 'hello world');
    assert.equal(titleNormalize('  多个   空格  '), '多个 空格');
  });
});

describe('HTML 提取', () => {
  test('decodeEntities 处理命名与数字实体', () => {
    assert.equal(decodeEntities('a &amp; b &lt;tag&gt; &quot;q&quot; &#39;s&#39;'), 'a & b <tag> "q" \'s\'');
    assert.equal(decodeEntities('&#x4e2d;&#25991;'), '中文');
    assert.equal(decodeEntities('&unknown;'), '&unknown;');
  });

  test('stripTags 去脚本与标签', () => {
    const out = stripTags('<div>Hello<script>bad()</script><b>World</b></div>');
    assert.equal(out, 'Hello World');
  });

  test('htmlToText 保留段落换行', () => {
    const out = htmlToText('<p>First</p><p>Second</p>');
    assert.includes(out, 'First\nSecond');
  });

  test('extractTitle 取 title 并解码', () => {
    assert.equal(extractTitle('<html><head><title>A &amp; B</title></head></html>'), 'A & B');
    assert.equal(extractTitle('<html></html>'), '');
  });

  test('extractMainText 优先 article 并排除导航', () => {
    const html = `<html><body><nav>Menu</nav><article><p>Body paragraph one.</p><p>Body paragraph two.</p></article><footer>Foot</footer></body></html>`;
    const out = extractMainText(html);
    assert.includes(out, 'Body paragraph one');
    assert.includes(out, 'Body paragraph two');
    assert.notIncludes(out, 'Menu');
    assert.notIncludes(out, 'Foot');
  });

  test('extractLinks 绝对化、去重、标记外链', () => {
    const html = '<a href="/a">A</a><a href="/a">A again</a><a href="https://other.com/x">X</a>';
    const links = extractLinks(html, 'https://example.com/base');
    assert.arrayLength(links, 2, '重复链接应去掉');
    assert.equal(links[0].url, 'https://example.com/a');
    assert.equal(links[1].external, true);
  });
});

describe('语言识别', () => {
  test('中文', () => {
    assert.equal(detectLanguage('大语言模型的推理优化是一个重要的研究方向'), 'zh');
  });

  test('英文', () => {
    assert.equal(detectLanguage('Large language models are trained on vast corpora of text and they learn patterns'), 'en');
  });

  test('日文（含假名）', () => {
    assert.equal(detectLanguage('これは大規模言語モデルのテストです'), 'ja');
  });

  test('韩文', () => {
    assert.equal(detectLanguage('대규모 언어 모델은 텍스트 데이터로 학습합니다'), 'ko');
  });

  test('俄文', () => {
    assert.equal(detectLanguage('Большие языковые модели обучаются на текстах'), 'ru');
  });

  test('阿拉伯文', () => {
    assert.equal(detectLanguage('النماذج اللغوية الكبيرة تتعلم من النصوص'), 'ar');
  });

  test('德文（变音符号）', () => {
    assert.equal(detectLanguage('Große Sprachmodelle werden mit Texten trainiert und können Fragen beantworten'), 'de');
  });

  test('空输入返回 und', () => {
    assert.equal(detectLanguage(''), 'und');
    assert.equal(detectLanguage(null), 'und');
  });
});

describe('地区推断', () => {
  test('ccTLD 映射', () => {
    assert.equal(regionFromUrl('https://example.cn/a'), 'CN');
    assert.equal(regionFromUrl('https://example.co.jp/a'), 'JP');
    assert.equal(regionFromUrl('https://example.de/a'), 'DE');
  });

  test('未知 TLD 返回 null', () => {
    assert.equal(regionFromUrl('https://example.com/a'), null);
  });
});

describe('日期解析', () => {
  test('ISO 与 RFC', () => {
    assert.includes(parseDate('2026-11-18T03:22:00Z'), '2026-11-18');
    assert.includes(parseDate('Wed, 18 Nov 2026 03:22:00 GMT'), '2026-11-18');
  });

  test('中文日期', () => {
    assert.includes(parseDate('2026年11月18日'), '2026-11-18');
  });

  test('相对时间', () => {
    const out = parseDate('3天前');
    assert.ok(out, '应能解析相对时间');
    const diffDays = (Date.now() - Date.parse(out)) / 86400000;
    assert.ok(Math.abs(diffDays - 3) < 0.1, `相对时间偏差过大: ${diffDays}`);
  });

  test('无法解析返回 null 而不是编造', () => {
    assert.equal(parseDate('not a date'), null);
    assert.equal(parseDate(''), null);
    assert.equal(parseDate(null), null);
  });

  test('越界年份被拒绝', () => {
    assert.equal(parseDate('0001-01-01'), null);
  });
});

describe('时间范围', () => {
  test('预设区间', () => {
    const r = parseTimeRange('week');
    assert.ok(r.from && r.to);
    assert.equal(r.label, 'week');
  });

  test('from..to 字符串', () => {
    const r = parseTimeRange({ from: '2026-01-01', to: '2026-12-31' });
    assert.includes(r.from, '2026-01-01');
  });

  test('未知时间不被误判为超范围', () => {
    const r = parseTimeRange('month');
    assert.equal(withinRange(null, r), null, '未知时间应返回 null 而非 false');
  });

  test('明确超范围返回 false', () => {
    const r = parseTimeRange({ from: '2026-01-01', to: '2026-01-31' });
    assert.equal(withinRange('2026-06-01T00:00:00Z', r), false);
  });
});

describe('RSS 解析', () => {
  test('解析 item 与 pubDate', async () => {
    const { BING_RSS } = await import('./fixtures.mjs');
    const items = parseFeed(BING_RSS, 'https://cn.bing.com/');
    assert.arrayLength(items, 2);
    assert.equal(items[0].title, 'News One');
    assert.equal(items[0].url, 'https://news.example.com/one');
    assert.includes(items[0].publishedAt, '2026-11-18');
  });

  test('空 feed 返回空数组', () => {
    assert.arrayLength(parseFeed('', 'https://x/'), 0);
    assert.arrayLength(parseFeed('<rss><channel></channel></rss>', 'https://x/'), 0);
  });

  test('Atom entry 也能解析', () => {
    const atom = `<?xml version="1.0"?><feed><entry><title>Atom One</title><link href="https://atom.example.com/1"/><summary>Atom summary</summary><published>2026-10-01T00:00:00Z</published></entry></feed>`;
    const items = parseFeed(atom, 'https://atom.example.com/');
    assert.arrayLength(items, 1);
    assert.equal(items[0].url, 'https://atom.example.com/1');
  });
});

describe('文本工具', () => {
  test('truncate 保留词边界', () => {
    const out = truncate('one two three four five', 12);
    assert.ok(out.length <= 13, `长度超限: ${out.length}`);
    assert.includes(out, '…');
  });

  test('短文本不截断', () => {
    assert.equal(truncate('short', 100), 'short');
  });

  test('normalizeQuery 只做空白整理', () => {
    assert.equal(normalizeQuery('  large   language　model  '), 'large language model');
  });
});

describe('分词', () => {
  test('英文与数字', () => {
    const tokens = tokenize('LLM inference optimization 2026');
    assert.includes(tokens, 'llm');
    assert.includes(tokens, 'inference');
    assert.includes(tokens, '2026');
  });

  test('中文滑窗', () => {
    const tokens = tokenize('大语言模型');
    assert.includes(tokens, '大语');
    assert.includes(tokens, '语言');
    assert.includes(tokens, '大语言');
  });

  test('空输入', () => {
    assert.arrayLength(tokenize(''), 0);
  });
});

describe('相关性打分', () => {
  test('标题命中高于摘要命中', () => {
    const tokens = ['large', 'language', 'model'];
    const inTitle = scoreRelevance(
      { title: 'Large language model guide', snippet: 'other', source_type: 'web', language: 'en', source_rank: 1 },
      { tokens, requestedTypes: ['web'], requestedLanguages: ['en'] },
    );
    const inSnippet = scoreRelevance(
      { title: 'Other guide', snippet: 'large language model', source_type: 'web', language: 'en', source_rank: 1 },
      { tokens, requestedTypes: ['web'], requestedLanguages: ['en'] },
    );
    assert.ok(inTitle > inSnippet, `标题命中应更高: ${inTitle} vs ${inSnippet}`);
  });

  test('分数落在 0..1', () => {
    const score = scoreRelevance(
      { title: 'a', snippet: 'b', source_type: 'web', language: 'en' },
      { tokens: ['zzz'], requestedTypes: ['web'], requestedLanguages: ['en'] },
    );
    assert.ok(score >= 0 && score <= 1, `分数越界: ${score}`);
  });

  test('来源类型不匹配降权', () => {
    const tokens = ['model'];
    const match = scoreRelevance({ title: 'model', source_type: 'web', language: 'en' }, { tokens, requestedTypes: ['web'] });
    const mismatch = scoreRelevance({ title: 'model', source_type: 'video', language: 'en' }, { tokens, requestedTypes: ['web'] });
    assert.ok(match > mismatch, `类型匹配应更高: ${match} vs ${mismatch}`);
  });
});

describe('游标编码', () => {
  test('往返一致', () => {
    const state = { offset: 3, languages_done: ['zh', 'en'], sources_done: ['bing'], round: 2 };
    const cursor = encodeCursor(state);
    assert.ok(cursor);
    assert.deepEqual(decodeCursor(cursor), state);
  });

  test('非法游标返回 null 而不是抛错', () => {
    assert.equal(decodeCursor('!!!not-base64!!!'), null);
    assert.equal(decodeCursor(''), null);
    assert.equal(decodeCursor(null), null);
  });
});

describe('拉丁语系判别加固（实网回归）', () => {
  test('arXiv 编号前缀不干扰英文判定', () => {
    assert.equal(
      detectLanguage('[2408.03130] Inference Optimizations for Large Language Models We present inference optimizations for large language models.'),
      'en',
      '共用词 for 不应把英文判成丹麦语',
    );
  });

  test('共用词不足以判定小语种', () => {
    // 只有英文与北欧语共用的词时，应判为英文
    assert.equal(detectLanguage('We work for the team and this is our model'), 'en');
  });

  test('有独有字符时仍能正确识别小语种', () => {
    assert.equal(detectLanguage('Det är en stor språkmodell som kan svara på frågor'), 'sv');
    assert.equal(detectLanguage('Dette er en stor sprogmodel der kan svare på spørgsmål'), 'da');
    assert.equal(detectLanguage('Große Sprachmodelle werden mit Texten trainiert'), 'de');
  });

  test('多语言混合时按主导语言判定', () => {
    // 中文只占 8%，主导语言是英文 —— 应判 en
    assert.equal(detectLanguage('[2408.03130] Inference Optimizations for Large Language Models 大语言模型'), 'en');
    // 中文占主导时判 zh
    assert.equal(detectLanguage('大语言模型的推理优化是当前研究热点，本文介绍量化与蒸馏技术 GPT'), 'zh');
  });
});
