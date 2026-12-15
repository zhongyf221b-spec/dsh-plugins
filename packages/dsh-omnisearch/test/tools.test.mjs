/**
 * 参数校验测试：验证 JSON Schema 与运行时校验都能拦住非法输入。
 */
import { describe, test, assert } from './harness.mjs';
import { tools, callTool, ValidationError } from '../src/tools.mjs';
import { SOURCE_TYPES } from '../src/sources/registry.mjs';

/** 断言 inputSchema 落在 DSH 支持的子集内 */
const CONSTRAINT_KEYWORDS = new Set(['type', 'oneOf', 'properties', 'required', 'additionalProperties', 'items', 'enum', 'const']);
const ANNOTATION_KEYWORDS = new Set(['description', 'title', 'default', 'examples']);
const SCHEMA_TYPES = new Set(['object', 'array', 'string', 'number', 'integer', 'boolean', 'null']);

function checkSchema(node, path, violations) {
  if (!node || typeof node !== 'object') {
    violations.push(`${path} is not an object`);
    return;
  }
  for (const key of Object.keys(node)) {
    if (CONSTRAINT_KEYWORDS.has(key)) continue;
    if (ANNOTATION_KEYWORDS.has(key)) continue;
    violations.push(`${path}.${key} is not in the supported subset`);
  }
  if (node.oneOf) {
    if (!Array.isArray(node.oneOf) || node.oneOf.length < 2) violations.push(`${path}.oneOf must have >= 2 schemas`);
    if (node.type) violations.push(`${path} cannot declare both type and oneOf`);
    (node.oneOf ?? []).forEach((sub, i) => checkSchema(sub, `${path}.oneOf[${i}]`, violations));
    return;
  }
  if (!node.type) {
    violations.push(`${path} missing type`);
    return;
  }
  if (!SCHEMA_TYPES.has(node.type)) violations.push(`${path}.type invalid: ${node.type}`);
  if (node.type === 'object') {
    if (node.properties) {
      for (const [k, v] of Object.entries(node.properties)) checkSchema(v, `${path}.properties.${k}`, violations);
    }
    if (node.required) {
      for (const k of node.required) {
        if (!node.properties || !(k in node.properties)) violations.push(`${path}.required names "${k}" not in properties`);
      }
    }
    if (node.additionalProperties !== undefined && typeof node.additionalProperties !== 'boolean') {
      violations.push(`${path}.additionalProperties must be boolean`);
    }
  }
  if (node.type === 'array' && node.items) checkSchema(node.items, `${path}.items`, violations);
  if (node.enum && !Array.isArray(node.enum)) violations.push(`${path}.enum must be array`);
}

describe('工具定义', () => {
  test('三个工具都存在且命名正确', () => {
    const names = tools.map((t) => t.name).sort();
    assert.deepEqual(names, ['fetch_source_content', 'get_search_session', 'multi_source_search']);
  });

  test('每个工具都有 description 与 inputSchema', () => {
    for (const t of tools) {
      assert.ok(t.description && t.description.length > 40, `${t.name} description 太短`);
      assert.ok(t.inputSchema, `${t.name} 缺 inputSchema`);
      assert.equal(t.inputSchema.type, 'object', `${t.name} schema 必须是 object`);
    }
  });

  test('全部 inputSchema 落在支持子集内', () => {
    for (const t of tools) {
      const violations = [];
      checkSchema(t.inputSchema, t.name, violations);
      assert.arrayLength(violations, 0, `${t.name} schema 违规: ${violations.join('; ')}`);
    }
  });

  test('multi_source_search 只要求 query', () => {
    const schema = tools.find((t) => t.name === 'multi_source_search').inputSchema;
    assert.deepEqual(schema.required, ['query']);
    assert.equal(schema.additionalProperties, false);
    assert.deepEqual(schema.properties.sources.items.enum, SOURCE_TYPES);
  });

  test('fetch_source_content 只要求 url', () => {
    const schema = tools.find((t) => t.name === 'fetch_source_content').inputSchema;
    assert.deepEqual(schema.required, ['url']);
  });

  test('get_search_session 只要求 session_id', () => {
    const schema = tools.find((t) => t.name === 'get_search_session').inputSchema;
    assert.deepEqual(schema.required, ['session_id']);
  });
});

describe('参数运行时校验', () => {
  const runtime = {
    config: { search: { contentMaxChars: 12000 } },
    orchestrator: { search: async () => ({ ok: true, session_id: 'os-x', results: [], coverage: {}, errors: [], suggestions: [] }) },
    fetcher: { fetch: async () => ({ ok: true }) },
    sessions: {
      load: (id) => (id === 'os-real' ? { session_id: 'os-real', rounds: [], executed_queries: [], seen_urls: [], errors: [], source_status: {}, cursor_state: {} } : null),
      dirUsable: true,
    },
  };

  test('缺少 query 报错且字段名明确', async () => {
    const err = await assert.rejects(() => callTool('multi_source_search', {}, runtime), 'query');
    assert.equal(err.field, 'query');
    assert.equal(err.code, 'invalid_argument');
  });

  test('query 类型错误被拦住', async () => {
    await assert.rejects(() => callTool('multi_source_search', { query: 42 }, runtime), 'must be a string');
  });

  test('query 超长被拦住', async () => {
    await assert.rejects(() => callTool('multi_source_search', { query: 'x'.repeat(500) }, runtime), 'exceeds');
  });

  test('sources 含非法值报错并列出允许值', async () => {
    const err = await assert.rejects(() => callTool('multi_source_search', { query: 'x', sources: ['web', 'nonsense'] }, runtime), 'unsupported value');
    assert.includes(err.message, 'web');
  });

  test('max_results 越界被拦住', async () => {
    await assert.rejects(() => callTool('multi_source_search', { query: 'x', max_results: 999 }, runtime), 'max_results');
    await assert.rejects(() => callTool('multi_source_search', { query: 'x', max_results: 0 }, runtime), 'max_results');
  });

  test('max_results 非整数被拦住', async () => {
    await assert.rejects(() => callTool('multi_source_search', { query: 'x', max_results: 2.5 }, runtime), 'integer');
  });

  test('include_content 非布尔被拦住', async () => {
    await assert.rejects(() => callTool('multi_source_search', { query: 'x', include_content: 'yes' }, runtime), 'boolean');
  });

  test('time_range 非法格式被拦住', async () => {
    await assert.rejects(() => callTool('multi_source_search', { query: 'x', time_range: 'last century' }, runtime), 'time_range');
  });

  test('time_range 支持 day/week/month/year', async () => {
    const out = await callTool('multi_source_search', { query: 'x', time_range: 'week' }, runtime);
    assert.ok(out.structuredContent);
  });

  test('time_range 支持 from..to', async () => {
    const out = await callTool('multi_source_search', { query: 'x', time_range: '2024-01-01..2024-12-31' }, runtime);
    assert.ok(out.structuredContent);
  });

  test('url 必须是 http(s)', async () => {
    await assert.rejects(() => callTool('fetch_source_content', { url: 'file:///etc/passwd' }, runtime), 'http');
    await assert.rejects(() => callTool('fetch_source_content', { url: 'javascript:alert(1)' }, runtime), 'http');
  });

  test('url 缺失报错', async () => {
    await assert.rejects(() => callTool('fetch_source_content', {}, runtime), 'url');
  });

  test('session 不存在给出明确错误', async () => {
    await assert.rejects(() => callTool('get_search_session', { session_id: 'os-missing' }, runtime), 'session not found');
  });

  test('session 存在时正常返回', async () => {
    const out = await callTool('get_search_session', { session_id: 'os-real' }, runtime);
    assert.ok(out.structuredContent);
    assert.equal(out.structuredContent.session_id, 'os-real');
  });

  test('未知工具名报错', async () => {
    await assert.rejects(() => callTool('nope', {}, runtime), 'unknown tool');
  });

  test('arguments 不是对象时报错', async () => {
    await assert.rejects(() => callTool('multi_source_search', [], runtime), 'must be an object');
    await assert.rejects(() => callTool('multi_source_search', null, runtime), 'must be an object');
  });

  test('返回结构符合 MCP CallToolResult 形状', async () => {
    const out = await callTool('multi_source_search', { query: 'x' }, runtime);
    assert.ok(Array.isArray(out.content), 'content 必须是数组');
    assert.equal(out.content[0].type, 'text');
    assert.equal(typeof out.content[0].text, 'string');
    assert.ok(out.structuredContent, '应返回 structuredContent');
    // text 必须是可解析 JSON，便于客户端兜底
    const parsed = JSON.parse(out.content[0].text);
    assert.ok(parsed);
  });
});

describe('Schema 与运行时校验一致', () => {
  test('schema 声明的 optional 字段在运行时真的有默认值', async () => {
    let captured = null;
    const rt = {
      ...({ config: { search: { contentMaxChars: 12000 } }, fetcher: {}, sessions: { load: () => null, dirUsable: true } }),
      orchestrator: {
        search: async (input) => {
          captured = input;
          return { session_id: 'os-y', results: [], coverage: {}, errors: [], suggestions: [] };
        },
      },
    };
    await callTool('multi_source_search', { query: 'only query' }, rt);
    assert.equal(captured.max_results, 20, 'max_results 默认应为 20');
    assert.equal(captured.include_content, false, 'include_content 默认应为 false');
    assert.equal(captured.objective, undefined);
    assert.equal(captured.sources, undefined);
    assert.equal(captured.cursor, undefined);
  });
});
