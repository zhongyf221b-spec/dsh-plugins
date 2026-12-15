/**
 * 测试入口：加载全部 *.test.mjs，跑完汇总，失败即非零退出。
 */
import process from 'node:process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { run } from './harness.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const files = fs.readdirSync(here).filter((f) => f.endsWith('.test.mjs')).sort();

// 清理上一次的临时会话目录
const tmpSessions = path.join(here, '.tmp-sessions');
seqCleanup(tmpSessions);

function seqCleanup(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
}

console.log(`dsh-omnisearch test suite — ${files.length} file(s)\n`);
for (const file of files) {
  console.log(`# ${file}`);
  await import(new URL(`./${file}`, import.meta.url).href);
}

const result = await run();
console.log(`\n${result.pass} passed, ${result.fail} failed`);
seqCleanup(tmpSessions);
if (result.fail > 0) {
  console.error('\nFAILURES:');
  for (const f of result.failures) console.error(` - ${f.label}: ${f.error.message}`);
  process.exit(1);
}
process.exit(0);
