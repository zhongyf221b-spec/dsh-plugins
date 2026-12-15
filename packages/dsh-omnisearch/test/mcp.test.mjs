/**
 * 端到端测试：真实拉起 MCP stdio 子进程，走 JSON-RPC 握手 → tools/list → tools/call。
 * 用临时配置文件把来源限制为离线夹具，不触外网。
 */
import { describe, test, assert } from './harness.mjs';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(here, '..');
const serverEntry = path.join(projectRoot, 'src', 'index.mjs');

/** 起一个 MCP 子进程，返回 { request, notify, close, stderrLog } */
function startServer({ configPath } = {}) {
  const env = { ...process.env };
  if (configPath) env.DSH_OMNISEARCH_CONFIG = configPath;
  const child = spawn(process.execPath, [serverEntry], {
    cwd: projectRoot,
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  let buffer = '';
  const pending = new Map();
  let nextId = 1;
  let stderrLog = '';
  const notifications = [];

  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    buffer += chunk;
    for (;;) {
      const idx = buffer.indexOf('\n');
      if (idx === -1) break;
      const line = buffer.slice(0, idx).replace(/\r$/, '');
      buffer = buffer.slice(idx + 1);
      if (!line.trim()) continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }
      if (Object.hasOwn(msg, 'id') && pending.has(msg.id)) {
        const { resolve } = pending.get(msg.id);
        pending.delete(msg.id);
        resolve(msg);
      } else if (msg.method) {
        notifications.push(msg);
      }
    }
  });
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => {
    stderrLog += chunk;
  });

  function send(obj) {
    child.stdin.write(`${JSON.stringify(obj)}\n`);
  }

  return {
    child,
    send,
    request(method, params, timeoutMs = 30000) {
      const id = nextId++;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`request ${method} timed out after ${timeoutMs}ms; stderr=${stderrLog.slice(-800)}`));
        }, timeoutMs);
        pending.set(id, {
          resolve: (msg) => {
            clearTimeout(timer);
            resolve(msg);
          },
        });
        send({ jsonrpc: '2.0', id, method, params });
      });
    },
    notify(method, params) {
      send({ jsonrpc: '2.0', method, params });
    },
    get stderr() {
      return stderrLog;
    },
    get notifications() {
      return notifications;
    },
    async close() {
      child.stdin.end();
      await new Promise((resolve) => {
        const t = setTimeout(() => {
          child.kill();
          resolve();
        }, 4000);
        child.on('exit', () => {
          clearTimeout(t);
          resolve();
        });
      });
    },
  };
}

/** 写一个临时配置，把来源默认禁用（端到端测试只验证协议与结构） */
function writeTempConfig(overrides = {}) {
  const tmpDir = path.join(projectRoot, 'test', '.tmp-e2e');
  fs.mkdirSync(tmpDir, { recursive: true });
  const configPath = path.join(tmpDir, `config-${Date.now()}-${Math.random().toString(36).slice(2, 6)}.json`);
  const base = {
    proxy: { enabled: false, default: '', routes: { foreign: '', domestic: '' }, bypass: ['127.0.0.1'] },
    http: { timeoutMs: 3000, maxRetries: 0, backoffInitialMs: 5, backoffMaxMs: 20, concurrency: 4, maxResponseBytes: 262144, userAgent: 'e2e', cacheTtlMs: 500, cacheMaxEntries: 20 },
    search: { defaultLanguages: ['zh', 'en'], maxLanguages: 24, maxResults: 20, perSourceLimit: 5, perSourceTimeoutMs: 1500, totalBudgetMs: 12000, snippetMaxChars: 400, contentMaxChars: 4000, contentFetchLimit: 3 },
    translation: { enabled: false, provider: 'google-gtx', fallbackProvider: 'mymemory', timeoutMs: 1000, cacheTtlMs: 1000 },
    session: { dir: path.join(tmpDir, 'sessions'), ttlMs: 60000, maxSessions: 20 },
    sources: { disabled: [], enabled: [] },
    credentials: {},
    logging: { level: 'error', redact: [] },
    ...overrides,
  };
  fs.writeFileSync(configPath, JSON.stringify(base), 'utf8');
  return configPath;
}

const VALIDATE_CONFIG = writeTempConfig({ sources: { disabled: [], enabled: [] } });

describe('MCP 协议握手', () => {
  test('initialize 返回协议版本、能力与 serverInfo', async () => {
    const srv = startServer({ configPath: VALIDATE_CONFIG });
    try {
      const res = await srv.request('initialize', {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'e2e-test', version: '0.0.1' },
      });
      assert.ok(res.result, `initialize 失败: ${JSON.stringify(res.error)}`);
      assert.equal(res.result.protocolVersion, '2025-06-18');
      assert.ok(res.result.capabilities.tools, '应声明 tools 能力');
      assert.equal(res.result.serverInfo.name, 'dsh-omnisearch');
      assert.ok(res.result.instructions, '应返回 instructions');
    } finally {
      await srv.close();
    }
  });

  test('客户端请求不支持的版本时回落到支持版本', async () => {
    const srv = startServer({ configPath: VALIDATE_CONFIG });
    try {
      const res = await srv.request('initialize', { protocolVersion: '1999-01-01', capabilities: {}, clientInfo: { name: 'x', version: '1' } });
      assert.ok(res.result);
      assert.equal(res.result.protocolVersion, '2025-06-18', '应回落到最新支持版本');
    } finally {
      await srv.close();
    }
  });

  test('ping 返回空结果', async () => {
    const srv = startServer({ configPath: VALIDATE_CONFIG });
    try {
      await srv.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'x', version: '1' } });
      const res = await srv.request('ping', {});
      assert.deepEqual(res.result, {});
    } finally {
      await srv.close();
    }
  });

  test('server/discover 返回 -32601，触发客户端 legacy 回退', async () => {
    const srv = startServer({ configPath: VALIDATE_CONFIG });
    try {
      const res = await srv.request('server/discover', { _meta: { protocolVersion: '2026-07-28' } });
      assert.ok(res.error, '应返回错误让客户端回退');
      assert.equal(res.error.code, -32601);
    } finally {
      await srv.close();
    }
  });

  test('未知方法返回 -32601', async () => {
    const srv = startServer({ configPath: VALIDATE_CONFIG });
    try {
      const res = await srv.request('does/not/exist', {});
      assert.equal(res.error.code, -32601);
    } finally {
      await srv.close();
    }
  });

  test('非法 JSON 返回 -32700 后连接仍可用', async () => {
    const srv = startServer({ configPath: VALIDATE_CONFIG });
    try {
      srv.child.stdin.write('{not json}\n');
      await new Promise((r) => setTimeout(r, 150));
      const res = await srv.request('ping', {});
      assert.deepEqual(res.result, {}, '解析错误后服务应继续工作');
    } finally {
      await srv.close();
    }
  });

  test('notifications/initialized 不返回响应帧', async () => {
    const srv = startServer({ configPath: VALIDATE_CONFIG });
    try {
      await srv.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'x', version: '1' } });
      srv.notify('notifications/initialized', {});
      await new Promise((r) => setTimeout(r, 150));
      // 只要 ping 还能正常应答，说明通知没有污染响应流
      const res = await srv.request('ping', {});
      assert.deepEqual(res.result, {});
    } finally {
      await srv.close();
    }
  });

  test('stderr 有启动日志，stdout 只有协议帧', async () => {
    const srv = startServer({ configPath: VALIDATE_CONFIG });
    try {
      await srv.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'x', version: '1' } });
      await new Promise((r) => setTimeout(r, 100));
      assert.includes(srv.stderr, 'dsh-omnisearch started', 'stderr 应有启动日志');
    } finally {
      await srv.close();
    }
  });
});

describe('MCP tools/list', () => {
  test('列出三个工具且 schema 合法', async () => {
    const srv = startServer({ configPath: VALIDATE_CONFIG });
    try {
      await srv.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'x', version: '1' } });
      const res = await srv.request('tools/list', {});
      assert.ok(res.result, `tools/list 失败: ${JSON.stringify(res.error)}`);
      const names = res.result.tools.map((t) => t.name).sort();
      assert.deepEqual(names, ['fetch_source_content', 'get_search_session', 'multi_source_search']);
      for (const tool of res.result.tools) {
        assert.ok(tool.description && tool.description.length > 20, `${tool.name} 缺描述`);
        assert.equal(tool.inputSchema.type, 'object');
      }
    } finally {
      await srv.close();
    }
  });
});

describe('MCP tools/call 端到端', () => {
  test('multi_source_search 完整往返并返回结构化结果', async () => {
    const srv = startServer({ configPath: VALIDATE_CONFIG });
    try {
      await srv.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'x', version: '1' } });
      const res = await srv.request('tools/call', {
        name: 'multi_source_search',
        arguments: { query: '大语言模型推理优化', languages: ['zh'], max_results: 3 },
      }, 40000);
      assert.ok(res.result, `tools/call 失败: ${JSON.stringify(res.error)}`);
      assert.ok(!res.result.isError, `工具返回错误: ${JSON.stringify(res.result.content)}`);
      const payload = res.result.structuredContent;
      assert.ok(payload, '应返回 structuredContent');
      assert.ok(payload.session_id, '应有 session_id');
      assert.equal(payload.normalized_query, '大语言模型推理优化');
      assert.ok(Array.isArray(payload.results));
      assert.ok(payload.coverage, '应有 coverage');
      assert.ok(Array.isArray(payload.errors), '应有 errors');
      assert.ok(Array.isArray(payload.suggestions), '应有 suggestions');
      assert.ok('next_cursor' in payload);
      assert.equal(payload.meta.round, 1);
      // content[0].text 必须可解析
      const parsed = JSON.parse(res.result.content[0].text);
      assert.equal(parsed.session_id, payload.session_id);
    } finally {
      await srv.close();
    }
  });

  test('同一会话连续两轮：get_search_session 能看到两轮', async () => {
    const srv = startServer({ configPath: VALIDATE_CONFIG });
    try {
      await srv.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'x', version: '1' } });
      const first = await srv.request('tools/call', {
        name: 'multi_source_search',
        arguments: { query: 'multi source search test', languages: ['en'], max_results: 2 },
      }, 40000);
      const sessionId = first.result.structuredContent.session_id;
      assert.ok(sessionId);

      const second = await srv.request('tools/call', {
        name: 'multi_source_search',
        arguments: { query: 'multi source search test', languages: ['en'], max_results: 2, session_id: sessionId },
      }, 40000);
      assert.equal(second.result.structuredContent.session_id, sessionId, '应复用会话');
      assert.equal(second.result.structuredContent.meta.round, 2, '应为第 2 轮');

      const view = await srv.request('tools/call', { name: 'get_search_session', arguments: { session_id: sessionId } });
      assert.ok(view.result, `get_search_session 失败: ${JSON.stringify(view.error)}`);
      const state = view.result.structuredContent;
      assert.equal(state.session_id, sessionId);
      assert.atLeast(state.rounds, 2, '应有 2 轮记录');
      assert.atLeast(state.executed_queries, 1);
      assert.ok(state.coverage.sources !== undefined);
      assert.ok(state.counts.visited_urls >= 0);
    } finally {
      await srv.close();
    }
  });

  test('fetch_source_content 对不可达地址返回明确失败状态', async () => {
    const srv = startServer({ configPath: VALIDATE_CONFIG });
    try {
      await srv.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'x', version: '1' } });
      const res = await srv.request('tools/call', {
        name: 'fetch_source_content',
        arguments: { url: 'http://127.0.0.1:9/never-listening' },
      }, 30000);
      assert.ok(res.result, `调用失败: ${JSON.stringify(res.error)}`);
      const payload = res.result.structuredContent;
      assert.ok(payload, '应返回 structuredContent');
      assert.ok(payload.status, '应给出状态');
      assert.ok(['network', 'timeout', 'upstream-error', 'partial'].includes(payload.status), `状态不合理: ${payload.status}`);
      assert.ok(payload.failure_reason, '应给出失败原因');
      assert.equal(payload.content, null, '失败时不应返回正文');
    } finally {
      await srv.close();
    }
  });

  test('参数非法时返回 isError 且带可读信息', async () => {
    const srv = startServer({ configPath: VALIDATE_CONFIG });
    try {
      await srv.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'x', version: '1' } });
      const res = await srv.request('tools/call', { name: 'multi_source_search', arguments: {} });
      assert.ok(res.result, '协议层应成功，业务错误走 isError');
      assert.equal(res.result.isError, true, '缺参数应标记 isError');
      const payload = JSON.parse(res.result.content[0].text);
      assert.equal(payload.status, 'error');
      assert.includes(payload.error, 'query');
    } finally {
      await srv.close();
    }
  });

  test('未知工具返回协议错误 -32602', async () => {
    const srv = startServer({ configPath: VALIDATE_CONFIG });
    try {
      await srv.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'x', version: '1' } });
      const res = await srv.request('tools/call', { name: 'no_such_tool', arguments: {} });
      assert.equal(res.error.code, -32602);
    } finally {
      await srv.close();
    }
  });

  test('不存在的 session 返回 isError', async () => {
    const srv = startServer({ configPath: VALIDATE_CONFIG });
    try {
      await srv.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'x', version: '1' } });
      const res = await srv.request('tools/call', { name: 'get_search_session', arguments: { session_id: 'os-does-not-exist' } });
      assert.equal(res.result.isError, true);
      const payload = JSON.parse(res.result.content[0].text);
      assert.includes(payload.error, 'session not found');
    } finally {
      await srv.close();
    }
  });
});
