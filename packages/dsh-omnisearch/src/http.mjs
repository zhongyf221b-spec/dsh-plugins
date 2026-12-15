/**
 * 网络层：双通道（直连 / HTTP CONNECT 代理）、超时、指数退避、并发上限、TTL 缓存。
 *
 * 为什么不用全局 fetch：Node 的 fetch 依赖 undici，代理要通过 dispatcher 注入，
 * 且部分网关按 TLS 指纹拦 undici。这里直接用 node:http/https + CONNECT 隧道，
 * 行为可预测、错误可分类，且零外部依赖。
 */
import http from 'node:http';
import https from 'node:https';
import tls from 'node:tls';
import zlib from 'node:zlib';
import { routeForHost } from './config.mjs';

/** 可重试的失败类型 */
const RETRYABLE_KINDS = new Set(['timeout', 'network', 'rate-limit', 'server']);

export class HttpError extends Error {
  constructor(kind, message, extra = {}) {
    super(message);
    this.name = 'HttpError';
    this.kind = kind;
    this.status = extra.status ?? null;
    this.url = extra.url ?? null;
    this.retryable = RETRYABLE_KINDS.has(kind);
    this.detail = extra.detail ?? null;
  }
}

/** 把 HTTP 状态映射到错误类型，避免统一写成 "search failed" */
export function classifyStatus(status) {
  if (status === 429) return 'rate-limit';
  if (status === 401) return 'unauthorized';
  if (status === 403) return 'forbidden';
  if (status === 404) return 'not-found';
  if (status === 408) return 'timeout';
  if (status >= 500) return 'server';
  if (status >= 400) return 'client-error';
  return null;
}

/** 解密响应体（gzip / deflate / br），返回 Buffer */
function decodeBody(buffer, encoding) {
  const enc = String(encoding || '').toLowerCase().trim();
  try {
    if (enc === 'gzip' || enc === 'x-gzip') return zlib.gunzipSync(buffer);
    if (enc === 'deflate') {
      try {
        return zlib.inflateSync(buffer);
      } catch {
        return zlib.inflateRawSync(buffer);
      }
    }
    if (enc === 'br') return zlib.brotliDecompressSync(buffer);
  } catch {
    return buffer;
  }
  return buffer;
}

/** 解析 proxy 字符串为 { host, port } 或 null */
export function parseProxy(proxyUrl) {
  if (!proxyUrl) return null;
  try {
    const u = new URL(proxyUrl.includes('://') ? proxyUrl : `http://${proxyUrl}`);
    const port = Number(u.port || (u.protocol === 'https:' ? 443 : 80));
    return { host: u.hostname, port, protocol: u.protocol, auth: u.username ? `${u.username}:${u.password}` : null };
  } catch {
    return null;
  }
}

/** 单次请求；不重试，供上层包裹 */
function requestOnce(url, options) {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const u = new URL(url);
    const isHttps = u.protocol === 'https:';
    const proxy = options.proxy;
    const headers = { ...options.headers };
    const timeout = options.timeoutMs;

    const finish = (err, payload) => {
      const elapsed = Date.now() - started;
      if (err) {
        reject(err.kind ? err : new HttpError(err.kindName ?? 'network', err.message, { url, detail: elapsed }));
      } else {
        resolve({ ...payload, elapsedMs: elapsed });
      }
    };

    const consume = (res) => {
      const chunks = [];
      let total = 0;
      let aborted = false;
      res.on('data', (chunk) => {
        total += chunk.length;
        if (options.maxBytes && total > options.maxBytes) {
          aborted = true;
          res.destroy();
          finish(new HttpError('response-too-large', `response exceeded ${options.maxBytes} bytes`, { url, status: res.statusCode }));
          return;
        }
        chunks.push(chunk);
      });
      res.on('end', () => {
        if (aborted) return;
        const raw = Buffer.concat(chunks);
        const decoded = decodeBody(raw, res.headers['content-encoding']);
        const location = res.headers.location ? new URL(res.headers.location, url).toString() : null;
        const status = res.statusCode ?? 0;
        const kind = classifyStatus(status);
        finish(null, {
          status,
          headers: res.headers,
          body: decoded.toString(options.encoding || 'utf8'),
          bytes: decoded.length,
          rawBytes: raw.length,
          location,
          finalUrl: url,
          kind,
        });
      });
      res.on('error', (err) => finish(new HttpError('network', err.message, { url })));
    };

    const onReqError = (err) => {
      const name = err.name || '';
      const kindName = name === 'AbortError' || /timeout/i.test(err.message) ? 'timeout' : 'network';
      finish(new HttpError(kindName, err.message, { url }));
    };

    if (!proxy) {
      const mod = isHttps ? https : http;
      const req = mod.request(
        {
          host: u.hostname,
          port: u.port || (isHttps ? 443 : 80),
          path: `${u.pathname}${u.search}`,
          method: options.method || 'GET',
          headers: { ...headers, Host: u.host },
          timeout,
          servername: isHttps ? u.hostname : undefined,
        },
        consume,
      );
      req.on('timeout', () => {
        req.destroy();
        finish(new HttpError('timeout', `timeout after ${timeout}ms`, { url }));
      });
      req.on('error', onReqError);
      if (options.body) req.write(options.body);
      req.end();
      return;
    }

    const proxyAuthHeaders = proxy.auth ? { 'Proxy-Authorization': `Basic ${Buffer.from(proxy.auth).toString('base64')}` } : {};

    if (!isHttps) {
      // 明文 HTTP 走绝对形式请求
      const req = http.request(
        {
          host: proxy.host,
          port: proxy.port,
          path: url,
          method: options.method || 'GET',
          headers: { ...headers, Host: u.host, ...proxyAuthHeaders },
          timeout,
        },
        consume,
      );
      req.on('timeout', () => {
        req.destroy();
        finish(new HttpError('timeout', `timeout after ${timeout}ms via proxy`, { url }));
      });
      req.on('error', onReqError);
      if (options.body) req.write(options.body);
      req.end();
      return;
    }

    const targetPort = u.port || 443;
    const connectReq = http.request({
      host: proxy.host,
      port: proxy.port,
      method: 'CONNECT',
      path: `${u.hostname}:${targetPort}`,
      headers: { Host: `${u.hostname}:${targetPort}`, ...proxyAuthHeaders },
      timeout,
    });
    connectReq.on('connect', (res, socket) => {
      if (res.statusCode !== 200) {
        socket.destroy();
        finish(new HttpError('proxy-error', `proxy CONNECT returned ${res.statusCode}`, { url, status: res.statusCode }));
        return;
      }
      const req = https.request(
        {
          host: u.hostname,
          port: targetPort,
          path: `${u.pathname}${u.search}`,
          method: options.method || 'GET',
          headers: { ...headers, Host: u.host },
          timeout,
          createConnection: () => tls.connect({ socket, servername: u.hostname }),
        },
        consume,
      );
      req.on('timeout', () => {
        req.destroy();
        finish(new HttpError('timeout', `timeout after ${timeout}ms via tunnel`, { url }));
      });
      req.on('error', onReqError);
      if (options.body) req.write(options.body);
      req.end();
    });
    connectReq.on('timeout', () => {
      connectReq.destroy();
      finish(new HttpError('timeout', `proxy CONNECT timeout after ${timeout}ms`, { url }));
    });
    connectReq.on('error', onReqError);
    connectReq.end();
  });
}

/** 并发信号量：排队等待计入超时预算，避免排到超时后才执行 */
class Semaphore {
  constructor(limit) {
    this.limit = Math.max(1, limit | 0);
    this.active = 0;
    this.queue = [];
    this.queuedTotal = 0;
    this.queueTimeouts = 0;
    this.maxQueueWaitMs = 0;
  }
  acquire(timeoutMs = Infinity) {
    if (this.active < this.limit) {
      this.active += 1;
      return Promise.resolve();
    }
    this.queuedTotal += 1;
    const startedAt = Date.now();
    return new Promise((resolve, reject) => {
      const entry = { resolve, reject, startedAt, timer: null };
      if (Number.isFinite(timeoutMs)) {
        entry.timer = setTimeout(() => {
          const idx = this.queue.indexOf(entry);
          if (idx >= 0) this.queue.splice(idx, 1);
          this.queueTimeouts += 1;
          reject(new HttpError('timeout', `queue wait exceeded ${timeoutMs}ms before a concurrency slot was free`, {}));
        }, Math.max(1, timeoutMs));
        entry.timer.unref?.();
      }
      this.queue.push(entry);
    });
  }
  release() {
    const next = this.queue.shift();
    if (next) {
      if (next.timer) clearTimeout(next.timer);
      this.maxQueueWaitMs = Math.max(this.maxQueueWaitMs, Date.now() - next.startedAt);
      next.resolve();
    } else {
      this.active = Math.max(0, this.active - 1);
    }
  }
  async run(fn, timeoutMs = Infinity) {
    await this.acquire(timeoutMs);
    try {
      return await fn();
    } finally {
      this.release();
    }
  }
  get stats() {
    return { queued_total: this.queuedTotal, queue_timeouts: this.queueTimeouts, max_queue_wait_ms: this.maxQueueWaitMs, active: this.active, queued: this.queue.length };
  }
}

/** 简单 TTL 缓存（LRU 剪枝） */
export class TtlCache {
  constructor({ ttlMs = 300000, maxEntries = 400 } = {}) {
    this.ttlMs = ttlMs;
    this.maxEntries = maxEntries;
    this.map = new Map();
    this.hits = 0;
    this.misses = 0;
  }
  get(key) {
    const entry = this.map.get(key);
    if (!entry) {
      this.misses += 1;
      return undefined;
    }
    if (entry.expiresAt <= Date.now()) {
      this.map.delete(key);
      this.misses += 1;
      return undefined;
    }
    // refresh LRU position
    this.map.delete(key);
    this.map.set(key, entry);
    this.hits += 1;
    return entry.value;
  }
  set(key, value, ttlMs = this.ttlMs) {
    if (ttlMs <= 0) return;
    if (this.map.has(key)) this.map.delete(key);
    this.map.set(key, { value, expiresAt: Date.now() + ttlMs });
    while (this.map.size > this.maxEntries) {
      const oldest = this.map.keys().next();
      if (oldest.done) break;
      this.map.delete(oldest.value);
    }
  }
  clear() {
    this.map.clear();
  }
  get size() {
    return this.map.size;
  }
}

/**
 * HTTP 客户端。按目标主机自动选择代理或直连。
 */
export class HttpClient {
  constructor(config, { logger } = {}) {
    this.config = config;
    this.timeoutMs = config.http.timeoutMs;
    this.maxRetries = config.http.maxRetries;
    this.backoffInitial = config.http.backoffInitialMs;
    this.backoffMax = config.http.backoffMaxMs;
    this.maxBytes = config.http.maxResponseBytes;
    this.userAgent = config.http.userAgent;
    this.semaphore = new Semaphore(config.http.concurrency);
    this.cache = new TtlCache({ ttlMs: config.http.cacheTtlMs, maxEntries: config.http.cacheMaxEntries });
    this.logger = logger ?? null;
    this.stats = { requests: 0, retries: 0, failures: 0, cacheHits: 0 };
    this.routeStats = { foreign: 0, domestic: 0, bypass: 0 };
  }

  proxyFor(url) {
    const u = new URL(url);
    const route = routeForHost(this.config, u.hostname);
    this.routeStats[route] = (this.routeStats[route] ?? 0) + 1;
    if (!this.config.proxy.enabled || route === 'bypass') return { proxy: null, route };
    const raw = this.config.proxy.routes?.[route] ?? this.config.proxy.default ?? '';
    return { proxy: parseProxy(raw), route };
  }

  /**
   * 带重试的 GET。
   * @returns {Promise<{status:number, body:string, url:string, route:string, elapsedMs:number, cached:boolean}>}
   */
  async get(url, options = {}) {
    const cacheKey = `GET ${url} ${options.cacheKeySuffix ?? ''}`;
    const useCache = options.cache !== false;
    if (useCache) {
      const cached = this.cache.get(cacheKey);
      if (cached) {
        this.stats.cacheHits += 1;
        return { ...cached, cached: true };
      }
    }

    const attemptCount = Math.max(1, (options.retries ?? this.maxRetries) + 1);
    let lastError = null;
    for (let attempt = 0; attempt < attemptCount; attempt += 1) {
      const { proxy, route } = options.forceProxy !== undefined
        ? { proxy: parseProxy(options.forceProxy), route: options.forceRoute ?? 'forced' }
        : this.proxyFor(url);
      try {
        this.stats.requests += 1;
        // 排队等待与请求执行分开计时：
        //  - timeoutMs 只约束这一次请求的传输耗时，不从入队开始算
        //  - queueTimeoutMs 约束排队时长（默认 10 倍 timeoutMs 或调用方给的总预算）
        // 混在一起会导致「并发被占满时，排在后面的任务还没开始就被判超时」。
        const requestMs = options.timeoutMs ?? this.timeoutMs;
        const queueBudgetMs = options.queueTimeoutMs ?? Math.max(requestMs * 10, requestMs);
        const queuedAt = Date.now();
        const res = await this.semaphore.run(() =>
          requestOnce(url, {
            proxy,
            timeoutMs: requestMs,
            maxBytes: options.maxBytes ?? this.maxBytes,
            headers: {
              'user-agent': options.userAgent ?? this.userAgent,
              accept: options.accept ?? 'text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8',
              'accept-language': options.acceptLanguage ?? 'zh-CN,zh;q=0.9,en;q=0.8',
              'accept-encoding': 'gzip, deflate',
              ...(options.headers ?? {}),
            },
            method: 'GET',
            body: null,
            encoding: options.encoding,
          }),
          queueBudgetMs,
        );

        if (res.kind) {
          throw new HttpError(res.kind, `HTTP ${res.status}`, { url, status: res.status });
        }

        const result = {
          status: res.status,
          body: res.body,
          url,
          finalUrl: res.finalUrl,
          location: res.location,
          route,
          elapsedMs: Date.now() - queuedAt,
          requestMs: res.elapsedMs,
          queueWaitMs: Date.now() - queuedAt - res.elapsedMs,
          bytes: res.bytes,
          headers: res.headers,
          cached: false,
        };
        if (options.followRedirect && res.location && res.status >= 300 && res.status < 400) {
          const redirectUrl = res.location;
          const followed = await this.get(redirectUrl, { ...options, followRedirect: (options.maxRedirects ?? 3) > 0, maxRedirects: (options.maxRedirects ?? 3) - 1 });
          return { ...followed, finalUrl: followed.finalUrl ?? redirectUrl };
        }
        if (useCache) this.cache.set(cacheKey, result, options.cacheTtlMs ?? this.config.http.cacheTtlMs);
        return result;
      } catch (err) {
        lastError = err instanceof HttpError ? err : new HttpError('network', err.message, { url });
        const retryable = lastError.retryable && attempt + 1 < attemptCount;
        if (!retryable) {
          this.stats.failures += 1;
          throw lastError;
        }
        this.stats.retries += 1;
        const delay = Math.min(this.backoffMax, this.backoffInitial * 2 ** attempt) * (0.7 + Math.random() * 0.6);
        await new Promise((r) => setTimeout(r, Math.round(delay)));
      }
    }
    this.stats.failures += 1;
    throw lastError ?? new HttpError('network', 'request failed', { url });
  }

  /** 便捷方法：GET 并解析 JSON，失败抛出可分类错误 */
  async getJson(url, options = {}) {
    const res = await this.get(url, { ...options, accept: options.accept ?? 'application/json,text/plain;q=0.9,*/*;q=0.5' });
    try {
      return { ...res, json: JSON.parse(res.body) };
    } catch (err) {
      throw new HttpError('parse-error', `invalid JSON from ${url}: ${err.message}`, { url, status: res.status, detail: res.body.slice(0, 200) });
    }
  }

  /** 便捷方法：GET 并解析 XML（返回文本，由调用方用正则提取） */
  async getText(url, options = {}) {
    return this.get(url, options);
  }
}
