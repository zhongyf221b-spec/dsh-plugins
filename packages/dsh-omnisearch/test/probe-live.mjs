/**
 * 实网探测脚本：逐个来源跑一次真实检索，输出各源的真实状态。
 * 用于验收「哪些源可用、哪些命中访问边界」，不参与自动化测试。
 */
import { loadConfig } from '../src/config.mjs';
import { HttpClient } from '../src/http.mjs';
import { Translator } from '../src/translate.mjs';
import { ALL_SOURCES, describeSources } from '../src/sources/registry.mjs';
import { guardSource } from '../src/sources/common.mjs';

const config = loadConfig();
const http = new HttpClient(config);
const translator = new Translator(config, http);

const query = process.argv[2] ?? '大语言模型';
const types = process.argv[3] ? process.argv[3].split(',') : null;
const targets = types ? ALL_SOURCES.filter((s) => types.includes(s.type)) : ALL_SOURCES;

console.log(`probe-live: query="${query}" sources=${targets.length} langs=${config.search.defaultLanguages.join(',')}\n`);

const rows = await Promise.all(
  targets.map(async (src) => {
    const lang = (src.languages ?? ['*']).includes('*') ? config.search.defaultLanguages[0] : src.languages[0];
    const ctx = {
      http,
      timeoutMs: config.search.perSourceTimeoutMs,
      perSourceLimit: 5,
      queryLanguage: lang,
      regionHint: null,
      credentials: {},
      locale: { hl: 'zh-CN', gl: 'CN', ceid: 'CN:zh-Hans' },
    };
    const outcome = await guardSource(src, () => src.search(query, ctx), config.search.perSourceTimeoutMs);
    return { src, outcome };
  }),
);

const pad = (s, n) => String(s).padEnd(n).slice(0, n);
console.log(pad('SOURCE', 18), pad('TYPE', 9), pad('STATUS', 18), pad('N', 4), pad('MS', 7), 'NOTE');
console.log('-'.repeat(110));
for (const { src, outcome } of rows.sort((a, b) => a.src.name.localeCompare(b.src.name))) {
  const note = outcome.error ? String(outcome.error).slice(0, 50) : outcome.results[0]?.title?.slice(0, 40) ?? '';
  console.log(pad(src.name, 18), pad(src.type, 9), pad(outcome.status, 18), pad(outcome.results.length, 4), pad(outcome.elapsedMs, 7), note);
}

const ok = rows.filter((r) => r.outcome.status === 'ok');
const boundary = rows.filter((r) => r.outcome.status === 'access-boundary');
const other = rows.filter((r) => r.outcome.status !== 'ok' && r.outcome.status !== 'access-boundary');
console.log(`\nsummary: ok=${ok.length} access-boundary=${boundary.length} other-failures=${other.length} total=${rows.length}`);
console.log(`ok sources: ${ok.map((r) => r.src.name).join(', ') || '(none)'}`);
if (boundary.length) console.log(`boundary sources: ${boundary.map((r) => `${r.src.name}(${r.outcome.boundary})`).join(', ')}`);
if (other.length) console.log(`other: ${other.map((r) => `${r.src.name}(${r.outcome.status})`).join(', ')}`);
