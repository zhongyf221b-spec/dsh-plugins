/**
 * 来源注册表：按来源类型分组，供检索编排选择。
 * 新增平台只需实现 { name, label, type, route, search } 并在这里注册。
 */
import { webSearchSources } from './search-engines.mjs';
import { apiSources } from './api-sources.mjs';
import { platformSources } from './platform-sources.mjs';

/** 来源类型（与工具入参 sources 对齐） */
export const SOURCE_TYPES = ['web', 'forum', 'blog', 'news', 'video', 'qna', 'docs', 'resource'];

export const ALL_SOURCES = [...webSearchSources, ...apiSources, ...platformSources];

/** name → source 映射 */
export const SOURCE_INDEX = new Map(ALL_SOURCES.map((s) => [s.name, s]));

/** 类型 → 来源列表 */
export const SOURCES_BY_TYPE = (() => {
  const map = new Map();
  for (const type of SOURCE_TYPES) map.set(type, []);
  for (const src of ALL_SOURCES) {
    if (!map.has(src.type)) map.set(src.type, []);
    map.get(src.type).push(src);
  }
  return map;
})();

/** 所有可声明的语言集合（来源于各适配器声明的可用语言并集） */
export function declaredLanguages() {
  const set = new Set();
  for (const s of ALL_SOURCES) {
    for (const lang of s.languages ?? ['*']) if (lang !== '*') set.add(lang);
  }
  return [...set];
}

/**
 * 按请求的 sources / 语言 / 显式启用禁用选择来源。
 * @returns {{selected: object[], skipped: Array<{name:string, reason:string}>}}
 */
export function selectSources({ types, config, languages = [], explicit = [] }) {
  const disabled = new Set(config.sources?.disabled ?? []);
  const enabledOnly = config.sources?.enabled?.length ? new Set(config.sources.enabled) : null;
  const wanted = types && types.length ? new Set(types) : new Set(SOURCE_TYPES);
  const selected = [];
  const skipped = [];

  const pool = explicit && explicit.length ? explicit.map((n) => SOURCE_INDEX.get(n)).filter(Boolean) : ALL_SOURCES;

  for (const src of pool) {
    if (!wanted.has(src.type) && !(explicit && explicit.length)) {
      skipped.push({ name: src.name, reason: 'type-not-requested' });
      continue;
    }
    if (disabled.has(src.name)) {
      skipped.push({ name: src.name, reason: 'disabled-by-config' });
      continue;
    }
    if (enabledOnly && !enabledOnly.has(src.name)) {
      skipped.push({ name: src.name, reason: 'not-in-enabled-list' });
      continue;
    }
    selected.push(src);
  }
  return { selected, skipped };
}

/** 适配器自述的能力清单（用于 README 与 coverage 校验） */
export function describeSources() {
  return ALL_SOURCES.map((s) => ({
    name: s.name,
    label: s.label,
    type: s.type,
    route: s.route ?? 'auto',
    languages: s.languages ?? ['*'],
    regions: s.regions ?? ['*'],
    requiresCredential: s.requiresCredential ?? null,
  }));
}
