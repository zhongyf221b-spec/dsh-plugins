/**
 * 极简测试框架：零依赖、断言失败即退出非零。
 * 提供 test()/describe()/assert helpers，末尾统一汇总。
 */
import process from 'node:process';

const suites = [];
let current = null;

export function describe(name, fn) {
  const suite = { name, tests: [] };
  suites.push(suite);
  const prev = current;
  current = suite;
  try {
    fn();
  } finally {
    current = prev;
  }
}

export function test(name, fn) {
  if (!current) {
    current = { name: '(root)', tests: [] };
    suites.push(current);
  }
  current.tests.push({ name, fn });
}

export const assert = {
  ok(value, message = 'expected truthy') {
    if (!value) throw new Error(`assert.ok failed: ${message}`);
  },
  equal(actual, expected, message = '') {
    if (actual !== expected) {
      throw new Error(`assert.equal failed: ${message}\n  actual:   ${JSON.stringify(actual)}\n  expected: ${JSON.stringify(expected)}`);
    }
  },
  notEqual(actual, expected, message = '') {
    if (actual === expected) throw new Error(`assert.notEqual failed: ${message} (both ${JSON.stringify(actual)})`);
  },
  deepEqual(actual, expected, message = '') {
    const a = JSON.stringify(actual);
    const b = JSON.stringify(expected);
    if (a !== b) throw new Error(`assert.deepEqual failed: ${message}\n  actual:   ${a}\n  expected: ${b}`);
  },
  includes(haystack, needle, message = '') {
    if (!String(haystack).includes(needle)) throw new Error(`assert.includes failed: ${message}\n  haystack: ${String(haystack).slice(0, 300)}\n  needle:   ${needle}`);
  },
  notIncludes(haystack, needle, message = '') {
    if (String(haystack).includes(needle)) throw new Error(`assert.notIncludes failed: ${message}\n  needle: ${needle}`);
  },
  arrayLength(arr, n, message = '') {
    if (!Array.isArray(arr)) throw new Error(`assert.arrayLength failed: not an array (${message})`);
    if (arr.length !== n) throw new Error(`assert.arrayLength failed: ${message}\n  actual length: ${arr.length}\n  expected: ${n}\n  value: ${JSON.stringify(arr).slice(0, 400)}`);
  },
  atLeast(arr, n, message = '') {
    if (!Array.isArray(arr) || arr.length < n) {
      throw new Error(`assert.atLeast failed: ${message}\n  actual length: ${Array.isArray(arr) ? arr.length : 'not-array'}\n  expected >= ${n}`);
    }
  },
  throws(fn, matcher, message = '') {
    let threw = false;
    let err = null;
    try {
      fn();
    } catch (e) {
      threw = true;
      err = e;
    }
    if (!threw) throw new Error(`assert.throws failed: did not throw (${message})`);
    if (matcher) {
      const text = String(err?.message ?? '');
      if (matcher instanceof RegExp) {
        if (!matcher.test(text)) throw new Error(`assert.throws failed: message "${text}" did not match ${matcher} (${message})`);
      } else if (typeof matcher === 'string' && !text.includes(matcher)) {
        throw new Error(`assert.throws failed: message "${text}" did not include "${matcher}" (${message})`);
      }
    }
    return err;
  },
  async rejects(fn, matcher, message = '') {
    let threw = false;
    let err = null;
    try {
      await fn();
    } catch (e) {
      threw = true;
      err = e;
    }
    if (!threw) throw new Error(`assert.rejects failed: did not reject (${message})`);
    if (matcher) {
      const text = String(err?.message ?? '');
      if (matcher instanceof RegExp) {
        if (!matcher.test(text)) throw new Error(`assert.rejects failed: message "${text}" did not match ${matcher} (${message})`);
      } else if (typeof matcher === 'string' && !text.includes(matcher)) {
        throw new Error(`assert.rejects failed: message "${text}" did not include "${matcher}" (${message})`);
      }
    }
    return err;
  },
};

/** 运行全部用例，返回 { pass, fail, failures } */
export async function run() {
  let pass = 0;
  const failures = [];
  for (const suite of suites) {
    for (const t of suite.tests) {
      const label = `${suite.name} › ${t.name}`;
      try {
        await t.fn();
        pass += 1;
        process.stdout.write(`  ok   ${label}\n`);
      } catch (err) {
        failures.push({ label, error: err });
        process.stdout.write(`  FAIL ${label}\n       ${String(err.message).split('\n').join('\n       ')}\n`);
      }
    }
  }
  return { pass, fail: failures.length, failures };
}
