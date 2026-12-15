/**
 * 会话状态：持久化到磁盘，支持跨调用续查。
 *
 * 只存元数据（查询词、URL 集合、游标、来源状态、失败记录），不存正文，
 * 避免会话文件无限增长；正文由调用方按需重新抓取。
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const SCHEMA_VERSION = 1;

export function newSessionId() {
  const stamp = new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14);
  return `os-${stamp}-${crypto.randomBytes(3).toString('hex')}`;
}

/** 会话存储 */
export class SessionStore {
  constructor(config, { logger } = {}) {
    this.dir = config.session.dir;
    this.ttlMs = config.session.ttlMs;
    this.maxSessions = config.session.maxSessions;
    this.logger = logger ?? null;
    this.memory = new Map();
    this.ensureDir();
  }

  ensureDir() {
    try {
      fs.mkdirSync(this.dir, { recursive: true });
    } catch (err) {
      // 目录不可写时降级为纯内存会话，功能不中断
      this.dirUsable = false;
      this.dirError = err.message;
      return;
    }
    this.dirUsable = true;
    this.dirError = null;
  }

  filePath(sessionId) {
    const safe = String(sessionId).replace(/[^A-Za-z0-9_-]/g, '');
    return path.join(this.dir, `${safe}.json`);
  }

  /** 新建会话骨架 */
  create(params = {}) {
    const id = params.sessionId ?? newSessionId();
    const now = new Date().toISOString();
    const session = {
      schema_version: SCHEMA_VERSION,
      session_id: id,
      created_at: now,
      updated_at: now,
      normalized_query: params.query ?? null,
      objective: params.objective ?? null,
      requested: {
        sources: params.sources ?? null,
        languages: params.languages ?? null,
        regions: params.regions ?? null,
        time_range: params.timeRange ?? null,
        include_content: params.includeContent ?? false,
      },
      rounds: [],
      executed_queries: [],
      seen_urls: [],
      seen_fingerprints: [],
      results_index: {},
      source_status: {},
      errors: [],
      cursor_state: { offset: 0, languages_done: [], sources_done: [], pending: [] },
      next_actions: [],
    };
    this.memory.set(id, session);
    this.persist(session);
    return session;
  }

  load(sessionId) {
    if (this.memory.has(sessionId)) return this.memory.get(sessionId);
    if (!this.dirUsable) return null;
    const file = this.filePath(sessionId);
    try {
      const raw = fs.readFileSync(file, 'utf8');
      const parsed = JSON.parse(raw);
      if (parsed?.schema_version !== SCHEMA_VERSION) return null;
      this.memory.set(sessionId, parsed);
      return parsed;
    } catch {
      return null;
    }
  }

  exists(sessionId) {
    if (this.memory.has(sessionId)) return true;
    if (!this.dirUsable) return false;
    return fs.existsSync(this.filePath(sessionId));
  }

  persist(session) {
    if (!this.dirUsable) return false;
    try {
      session.updated_at = new Date().toISOString();
      const tmp = `${this.filePath(session.session_id)}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(session), 'utf8');
      fs.renameSync(tmp, this.filePath(session.session_id));
      return true;
    } catch (err) {
      this.dirError = err.message;
      return false;
    }
  }

  /** 追加一轮记录 */
  recordRound(session, round) {
    session.rounds.push(round);
    this.persist(session);
  }

  /** 记录已执行查询（去重） */
  addQueries(session, queries) {
    const seen = new Set(session.executed_queries.map((q) => `${q.text}\u0000${q.language}`));
    for (const q of queries) {
      const key = `${q.text}\u0000${q.language}`;
      if (seen.has(key)) continue;
      seen.add(key);
      session.executed_queries.push(q);
    }
  }

  /** 记录已见 URL 与指纹，返回真正新增的那些 */
  addSeen(session, urls, fingerprints) {
    const urlSet = new Set(session.seen_urls);
    const fpSet = new Set(session.seen_fingerprints);
    const newUrls = urls.filter((u) => !urlSet.has(u));
    const newFps = fingerprints.filter((f) => !fpSet.has(f));
    for (const u of newUrls) session.seen_urls.push(u);
    for (const f of newFps) session.seen_fingerprints.push(f);
    return { newUrls, newFps };
  }

  /** 清理过期会话 */
  gc() {
    if (!this.dirUsable) return { removed: 0 };
    let removed = 0;
    const now = Date.now();
    let entries;
    try {
      entries = fs.readdirSync(this.dir).filter((f) => f.endsWith('.json'));
    } catch {
      return { removed: 0 };
    }
    const stats = [];
    for (const file of entries) {
      const full = path.join(this.dir, file);
      try {
        const st = fs.statSync(full);
        stats.push({ file: full, mtimeMs: st.mtimeMs });
        if (now - st.mtimeMs > this.ttlMs) {
          fs.unlinkSync(full);
          removed += 1;
        }
      } catch {
        /* skip */
      }
    }
    if (stats.length - removed > this.maxSessions) {
      const sorted = stats.filter((s) => fs.existsSync(s.file)).sort((a, b) => a.mtimeMs - b.mtimeMs);
      const excess = sorted.length - this.maxSessions;
      for (let i = 0; i < excess; i += 1) {
        try {
          fs.unlinkSync(sorted[i].file);
          removed += 1;
        } catch {
          /* skip */
        }
      }
    }
    return { removed };
  }
}

/** 游标编码：把续查位置序列化为不透明字符串 */
export function encodeCursor(state) {
  try {
    return Buffer.from(JSON.stringify(state), 'utf8').toString('base64url');
  } catch {
    return null;
  }
}

export function decodeCursor(cursor) {
  if (!cursor) return null;
  try {
    const parsed = JSON.parse(Buffer.from(String(cursor), 'base64url').toString('utf8'));
    if (!parsed || typeof parsed !== 'object') return null;
    return parsed;
  } catch {
    return null;
  }
}
