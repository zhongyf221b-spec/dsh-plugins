#!/usr/bin/env node
/**
 * MCP stdio 服务端：换行分隔的 JSON-RPC 2.0。
 *
 * 实现范围：
 *  - initialize / notifications/initialized / ping
 *  - tools/list / tools/call
 *  - server/discover 显式返回 -32601，让客户端走 legacy 握手（与 DSH 内置 client 兼容）
 *
 * stdout 只用于协议帧；所有日志走 stderr，避免污染协议流。
 */
import process from 'node:process';
import { loadConfig } from './config.mjs';
import { HttpClient } from './http.mjs';
import { Translator } from './translate.mjs';
import { SessionStore } from './session.mjs';
import { ContentFetcher } from './fetcher.mjs';
import { SearchOrchestrator } from './search.mjs';
import { tools, callTool } from './tools.mjs';

const SERVER_INFO = { name: 'dsh-omnisearch', version: '0.1.0' };
const SUPPORTED_PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'];

const JSONRPC = '2.0';

function writeFrame(obj) {
  const line = `${JSON.stringify(obj)}\n`;
  process.stdout.write(line, 'utf8');
}

function log(level, message, extra) {
  const line = `[${new Date().toISOString()}] [${level}] ${message}${extra ? ` ${JSON.stringify(extra)}` : ''}\n`;
  process.stderr.write(line, 'utf8');
}

function errorResponse(id, code, message, data) {
  return { jsonrpc: JSONRPC, id: id ?? null, error: { code, message, ...(data !== undefined ? { data } : {}) } };
}

function okResponse(id, result) {
  return { jsonrpc: JSONRPC, id, result };
}

/** 创建运行时上下文一次，供所有请求复用 */
function createRuntime() {
  const config = loadConfig();
  const http = new HttpClient(config);
  const translator = new Translator(config, http);
  const sessions = new SessionStore(config);
  const fetcher = new ContentFetcher(config, http, translator);
  const orchestrator = new SearchOrchestrator({ config, http, translator, sessions });
  orchestrator.attachFetcher(fetcher);
  return { config, http, translator, sessions, fetcher, orchestrator };
}

async function main() {
  let runtime;
  try {
    runtime = createRuntime();
  } catch (err) {
    log('error', 'runtime init failed', { error: err.message });
    process.exit(1);
  }
  const { config } = runtime;
  log('info', 'dsh-omnisearch started', {
    config: config.__meta.configPath,
    sessionDir: config.session.dir,
    proxy: config.proxy.enabled ? config.proxy.routes : 'disabled',
  });
  if (config.__meta.loadError) log('warn', config.__meta.loadError);

  // 启动时清理过期会话
  try {
    const gc = runtime.sessions.gc();
    if (gc.removed > 0) log('info', `session gc removed ${gc.removed}`);
  } catch (err) {
    log('warn', `session gc failed: ${err.message}`);
  }

  let buffer = '';
  let initialized = false;

  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => {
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
      } catch (err) {
        writeFrame(errorResponse(null, -32700, 'Parse error', err.message));
        continue;
      }
      handleMessage(msg, runtime).catch((err) => {
        log('error', 'handler crashed', { error: err.message, stack: err.stack?.split('\n').slice(0, 4).join(' | ') });
        if (msg && typeof msg === 'object' && 'id' in msg) {
          writeFrame(errorResponse(msg.id, -32603, 'Internal error', err.message));
        }
      });
    }
  });

  process.stdin.on('end', () => {
    log('info', 'stdin closed, exiting');
    process.exit(0);
  });

  async function handleMessage(msg, rt) {
    if (!msg || typeof msg !== 'object') {
      writeFrame(errorResponse(null, -32600, 'Invalid Request'));
      return;
    }
    const { id, method, params } = msg;
    const isRequest = Object.hasOwn(msg, 'id');

    // 通知：无 id，不回包
    if (!isRequest) {
      if (method === 'notifications/initialized') {
        initialized = true;
        log('info', 'client initialized');
      } else if (method === 'notifications/cancelled') {
        // 取消语义：本实现为无状态快进，记录即可
      }
      return;
    }

    switch (method) {
      case 'initialize': {
        // 协商到客户端请求的版本；不支持则回落到最新支持版本
        const requested = params?.protocolVersion;
        const version = SUPPORTED_PROTOCOL_VERSIONS.includes(requested) ? requested : SUPPORTED_PROTOCOL_VERSIONS[0];
        initialized = true;
        writeFrame(
          okResponse(id, {
            protocolVersion: version,
            capabilities: { tools: { listChanged: false } },
            serverInfo: SERVER_INFO,
            instructions:
              '多源网络资料检索。multi_source_search 做多语言、跨地区、可续查的检索；fetch_source_content 抓正文并可附译文；get_search_session 查看会话覆盖与游标。多个源命中访问边界时会在 errors 中标注 boundary。',
          }),
        );
        return;
      }
      case 'ping': {
        writeFrame(okResponse(id, {}));
        return;
      }
      case 'tools/list': {
        writeFrame(okResponse(id, { tools }));
        return;
      }
      case 'tools/call': {
        const name = params?.name;
        const args = params?.arguments ?? {};
        if (!name || !tools.some((t) => t.name === name)) {
          writeFrame(errorResponse(id, -32602, `Unknown tool: ${name}`));
          return;
        }
        try {
          const result = await callTool(name, args, rt);
          writeFrame(okResponse(id, result));
        } catch (err) {
          // 工具级失败：返回 isError 的可读结果，而不是协议错误
          log('warn', `tool ${name} failed`, { error: err.message });
          writeFrame(
            okResponse(id, {
              content: [{ type: 'text', text: JSON.stringify({ tool: name, status: 'error', error: err.message }, null, 2) }],
              isError: true,
            }),
          );
        }
        return;
      }
      case 'resources/list': {
        writeFrame(okResponse(id, { resources: [] }));
        return;
      }
      case 'prompts/list': {
        writeFrame(okResponse(id, { prompts: [] }));
        return;
      }
      case 'server/discover': {
        // 显式不支持 modern 探测，让客户端回退到 legacy initialize
        writeFrame(errorResponse(id, -32601, 'Method not found'));
        return;
      }
      default: {
        writeFrame(errorResponse(id, -32601, `Method not found: ${method}`));
      }
    }
  }
}

main().catch((err) => {
  log('error', 'fatal', { error: err.message, stack: err.stack });
  process.exit(1);
});
