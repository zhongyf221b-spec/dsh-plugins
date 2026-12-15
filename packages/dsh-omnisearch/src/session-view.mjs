/**
 * 会话视图：把持久化的会话状态整理成 get_search_session 的输出。
 */
import { LANGUAGE_NAMES } from './translate.mjs';

/**
 * @param {import('./session.mjs').SessionStore} store
 * @param {string} sessionId
 * @returns {object|null}
 */
export function getSessionView(store, sessionId) {
  const session = store.load(sessionId);
  if (!session) return null;

  const rounds = session.rounds ?? [];
  const executed = session.executed_queries ?? [];
  const sourceStatus = Object.values(session.source_status ?? {});
  const seenUrls = session.seen_urls ?? [];

  // 覆盖：按来源与语言聚合
  const bySource = new Map();
  for (const st of sourceStatus) {
    const cur = bySource.get(st.source) ?? { source: st.source, statuses: new Set(), count: 0, last_at: null, errors: [] };
    cur.statuses.add(st.status);
    cur.count += st.count ?? 0;
    if (!cur.last_at || (st.last_at && st.last_at > cur.last_at)) cur.last_at = st.last_at;
    if (st.error) cur.errors.push(st.error);
    bySource.set(st.source, cur);
  }

  const sourcesCovered = [...new Set(sourceStatus.filter((s) => s.status === 'ok').map((s) => s.source))].sort();
  const languagesCovered = [...new Set(executed.map((q) => q.language).filter(Boolean))].sort();

  // 失败记录：按状态分组
  const failures = (session.errors ?? []).map((e) => ({
    source: e.source,
    source_type: e.source_type ?? null,
    query: e.query ?? null,
    language: e.language ?? null,
    status: e.status,
    error_type: e.error_type ?? e.status,
    http_status: e.http_status ?? null,
    boundary: e.boundary ?? null,
    message: e.message,
    non_fatal: e.non_fatal ?? false,
  }));
  const failuresByStatus = {};
  for (const f of failures) {
    failuresByStatus[f.status] = (failuresByStatus[f.status] ?? 0) + 1;
  }

  // 未完成方向：从最后一条 next_actions 与游标状态推断
  const pending = [];
  const cursor = session.cursor_state ?? {};
  const lastRound = rounds.at(-1);

  if (lastRound) {
    const cursorLangs = new Set(cursor.languages_done ?? []);
    const cursorSources = new Set(cursor.sources_done ?? []);
    const allQueries = session.executed_queries ?? [];
    const pendingLangs = [...new Set(allQueries.map((q) => q.language))].filter((l) => !cursorLangs.has(l));
    if (pendingLangs.length > 0 && cursor.next_cursor) {
      pending.push({ kind: 'language', detail: `未完成语言：${pendingLangs.map((l) => LANGUAGE_NAMES[l] ?? l).join(', ')}`, codes: pendingLangs });
    }
    if (cursorSources.size > 0 && lastRound.overflow > 0) {
      pending.push({ kind: 'pagination', detail: `上一轮有 ${lastRound.overflow} 条结果未返回` });
    }
  }

  const totalReturned = rounds.reduce((acc, r) => acc + (r.returned ?? 0), 0);
  const totalRaw = rounds.reduce((acc, r) => acc + (r.raw_results ?? 0), 0);

  return {
    session_id: session.session_id,
    created_at: session.created_at,
    updated_at: session.updated_at,
    normalized_query: session.normalized_query,
    objective: session.objective,
    requested: session.requested,
    rounds: rounds.map((r) => ({
      round: r.round,
      at: r.at,
      query: r.query,
      languages: r.languages,
      sources: r.sources,
      raw_results: r.raw_results,
      deduped: r.deduped,
      returned: r.returned,
      overflow: r.overflow,
      elapsed_ms: r.elapsed_ms,
    })),
    executed_queries: executed,
    coverage: {
      sources: sourcesCovered,
      source_status: Object.fromEntries(
        [...bySource.values()].map((v) => [v.source, { statuses: [...v.statuses].sort(), count: v.count, last_at: v.last_at }]),
      ),
      languages: languagesCovered,
      language_names: Object.fromEntries(languagesCovered.map((l) => [l, LANGUAGE_NAMES[l] ?? l])),
      result_count_by_round: rounds.map((r) => ({ round: r.round, returned: r.returned ?? 0 })),
    },
    counts: {
      visited_urls: seenUrls.length,
      unique_results: totalReturned,
      raw_results_total: totalRaw,
      rounds: rounds.length,
      failures: failures.length,
      failures_by_status: failuresByStatus,
    },
    failures,
    next_cursor: buildCursorSummary(session),
    pending,
    next_actions: session.next_actions ?? [],
    persisted: Boolean(store.dirUsable),
  };
}

/** 汇总游标可用性，不暴露内部编码细节 */
function buildCursorSummary(session) {
  const cursor = session.cursor_state ?? {};
  const rounds = session.rounds ?? [];
  const last = rounds.at(-1);
  if (!last) return { available: false, reason: 'no-rounds-yet' };
  const hasMore = (cursor.languages_done?.length ?? 0) + (cursor.sources_done?.length ?? 0) > 0;
  return {
    available: hasMore || (last.overflow ?? 0) > 0,
    completed_languages: cursor.languages_done ?? [],
    completed_sources: cursor.sources_done ?? [],
    overflow_from_last_round: last.overflow ?? 0,
  };
}
