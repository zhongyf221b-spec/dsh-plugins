/**
 * 工具定义与参数校验。
 *
 * 约束：inputSchema 必须落在 DSH 支持的 JSON Schema 子集内
 * （type/oneOf/properties/required/additionalProperties/items/enum/const + annotations），
 * 不能用 format/min/max/pattern 等关键字，所以取值范围在运行时校验。
 */
import { SOURCE_TYPES } from './sources/registry.mjs';
import { getSessionView } from './session-view.mjs';

/** 运行时参数校验 */
class ValidationError extends Error {
  constructor(message, field) {
    super(message);
    this.name = 'ValidationError';
    this.field = field ?? null;
    this.code = 'invalid_argument';
  }
}

function ensureObject(value, field) {
  if (value === undefined || value === null) return {};
  if (typeof value !== 'object' || Array.isArray(value)) throw new ValidationError(`${field} must be an object`, field);
  return value;
}

function readString(obj, key, { required = false, maxChars = 2000 } = {}) {
  const v = obj[key];
  if (v === undefined || v === null) {
    if (required) throw new ValidationError(`${key} is required`, key);
    return undefined;
  }
  if (typeof v !== 'string') throw new ValidationError(`${key} must be a string`, key);
  const trimmed = v.trim();
  if (trimmed === '' && required) throw new ValidationError(`${key} must not be empty`, key);
  if (trimmed.length > maxChars) throw new ValidationError(`${key} exceeds ${maxChars} characters`, key);
  return trimmed;
}

function readInt(obj, key, { min, max, fallback } = {}) {
  const v = obj[key];
  if (v === undefined || v === null) return fallback;
  const n = Number(v);
  if (!Number.isFinite(n) || !Number.isInteger(n)) throw new ValidationError(`${key} must be an integer`, key);
  if (min !== undefined && n < min) throw new ValidationError(`${key} must be >= ${min}`, key);
  if (max !== undefined && n > max) throw new ValidationError(`${key} must be <= ${max}`, key);
  return n;
}

function readBool(obj, key, fallback = false) {
  const v = obj[key];
  if (v === undefined || v === null) return fallback;
  if (typeof v !== 'boolean') throw new ValidationError(`${key} must be a boolean`, key);
  return v;
}

function readStringArray(obj, key, { allowed, maxItems = 64 } = {}) {
  const v = obj[key];
  if (v === undefined || v === null) return undefined;
  if (!Array.isArray(v)) throw new ValidationError(`${key} must be an array of strings`, key);
  if (v.length > maxItems) throw new ValidationError(`${key} exceeds ${maxItems} items`, key);
  const out = [];
  for (const item of v) {
    if (typeof item !== 'string') throw new ValidationError(`${key} must contain only strings`, key);
    const s = item.trim();
    if (!s) continue;
    if (allowed && !allowed.includes(s)) throw new ValidationError(`${key} contains unsupported value "${s}"; allowed: ${allowed.join(', ')}`, key);
    if (!out.includes(s)) out.push(s);
  }
  return out;
}

function readTimeRange(obj, key) {
  const v = obj[key];
  if (v === undefined || v === null) return undefined;
  if (typeof v === 'string') {
    const s = v.trim();
    if (!s) return undefined;
    const presets = ['day', 'week', 'month', 'year'];
    if (presets.includes(s)) return s;
    // 起止用 .. 或 , 分隔
    const parts = s.split(/\.\.|,/).map((x) => x.trim()).filter(Boolean);
    if (parts.length >= 1 && parts.length <= 2) {
      // 每一段必须是可解析日期，否则视为非法输入
      for (const part of parts) {
        if (!/^\d{4}[-/.]\d{1,2}([-/.]\d{1,2})?$/.test(part) && Number.isNaN(Date.parse(part))) {
          throw new ValidationError(`${key} contains an unparseable date: "${part}"`, key);
        }
      }
      return parts.length === 2 ? { from: parts[0], to: parts[1] } : { from: parts[0] };
    }
    throw new ValidationError(`${key} must be day/week/month/year or "from..to"`, key);
  }
  if (typeof v === 'object' && !Array.isArray(v)) {
    const out = {};
    if (typeof v.from === 'string') out.from = v.from;
    if (typeof v.to === 'string') out.to = v.to;
    if (Object.keys(out).length === 0) throw new ValidationError(`${key} object needs from and/or to`, key);
    for (const [k, val] of Object.entries(out)) {
      if (!/^\d{4}[-/.]\d{1,2}([-/.]\d{1,2})?$/.test(val) && Number.isNaN(Date.parse(val))) {
        throw new ValidationError(`${key}.${k} is not a parseable date: "${val}"`, key);
      }
    }
    return out;
  }
  throw new ValidationError(`${key} must be a string or an object with from/to`, key);
}

// ─────────────────────────────────────────────────────────────
// 工具 1：multi_source_search
// ─────────────────────────────────────────────────────────────
const multiSourceSearchSchema = {
  type: 'object',
  properties: {
    query: {
      type: 'string',
      description:
        '必填。核心实体或短关键词，保留原始语言（工具会自行翻译扩检）。'
        + '【重要】用短词，不要写整句：arXiv/GitHub/HuggingFace/StackExchange 等结构化来源按关键词匹配，'
        + '自然语言长句会让它们全部返回空。限定性的描述放进 objective。'
        + '正例："FlashAttention-3"、"vLLM"、"RAG 检索增强"；反例："FlashAttention-3 在 Hopper 架构上的性能优化"。',
    },
    objective: {
      type: 'string',
      description:
        '可选。检索目的、限定条件与期望证据类型，用于排序与下一轮建议。'
        + '这里放「Hopper 架构」「要实测数据」「只要官方文档」这类限定语——它们不会被当作关键词发给结构化来源，因此不会破坏匹配。',
    },
    sources: {
      type: 'array',
      items: { type: 'string', enum: SOURCE_TYPES },
      description: '可选。来源类型子集，默认全部。可选值：web/forum/blog/news/video/qna/docs/resource。',
    },
    languages: {
      type: 'array',
      items: { type: 'string' },
      description: '可选。目标语言 ISO 639-1 列表，默认 ["zh","en"]；传 ["all"] 扩到 60+ 语言（受 maxLanguages 上限约束）。',
    },
    regions: {
      type: 'array',
      items: { type: 'string' },
      description: '可选。地区/国家代码过滤（如 CN/US/JP）。默认不限制。',
    },
    time_range: {
      description: '可选。day/week/month/year，或 "2024-01-01..2024-12-31"，或 {from,to}。',
      oneOf: [{ type: 'string' }, { type: 'object', properties: { from: { type: 'string' }, to: { type: 'string' } }, additionalProperties: false }],
    },
    max_results: {
      type: 'integer',
      description: '可选。本轮返回结果上限，默认 20，最高 60。多出的部分留给 next_cursor 续取。',
    },
    include_content: {
      type: 'boolean',
      description: '可选。默认 false，只返回标题/URL/摘要；true 时对入选的高相关结果抓正文（受 contentFetchLimit 限制）。',
    },
    session_id: {
      type: 'string',
      description: '可选。延续既有检索会话；不传则新建。',
    },
    cursor: {
      type: 'string',
      description: '可选。上一轮返回的 next_cursor，用于继续翻页或扩大语言/来源覆盖。',
    },
  },
  required: ['query'],
  additionalProperties: false,
};

async function runMultiSourceSearch(args, runtime) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) throw new ValidationError('arguments must be an object');
  const input = {
    query: readString(args, 'query', { required: true, maxChars: 400 }),
    objective: readString(args, 'objective', { maxChars: 800 }),
    sources: readStringArray(args, 'sources', { allowed: SOURCE_TYPES }),
    languages: readStringArray(args, 'languages', { maxItems: 80 }),
    regions: readStringArray(args, 'regions', { maxItems: 50 }),
    time_range: readTimeRange(args, 'time_range'),
    max_results: readInt(args, 'max_results', { min: 1, max: 60, fallback: 20 }),
    include_content: readBool(args, 'include_content', false),
    session_id: readString(args, 'session_id', { maxChars: 120 }),
    cursor: readString(args, 'cursor', { maxChars: 20000 }),
  };
  const output = await runtime.orchestrator.search(input);
  return {
    content: [{ type: 'text', text: JSON.stringify(output, null, 2) }],
    structuredContent: output,
  };
}

// ─────────────────────────────────────────────────────────────
// 工具 2：fetch_source_content
// ─────────────────────────────────────────────────────────────
const fetchSourceContentSchema = {
  type: 'object',
  properties: {
    url: { type: 'string', description: '必填。要抓取的页面 URL（http/https）。' },
    include_links: { type: 'boolean', description: '可选。默认 false；true 时一并返回页面内链接。' },
    max_chars: { type: 'integer', description: '可选。正文长度上限，默认 12000，最高 60000。' },
    translate_to: { type: 'string', description: '可选。目标语言代码，返回附加译文摘要（不覆盖原文）。' },
  },
  required: ['url'],
  additionalProperties: false,
};

async function runFetchSourceContent(args, runtime) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) throw new ValidationError('arguments must be an object');
  const url = readString(args, 'url', { required: true, maxChars: 2000 });
  if (!/^https?:\/\//i.test(url)) throw new ValidationError('url must start with http:// or https://', 'url');
  const output = await runtime.fetcher.fetch(url, {
    includeLinks: readBool(args, 'include_links', false),
    maxChars: readInt(args, 'max_chars', { min: 200, max: 60000, fallback: runtime.config.search.contentMaxChars }),
    translateTo: readString(args, 'translate_to', { maxChars: 12 }),
  });
  return {
    content: [{ type: 'text', text: JSON.stringify(output, null, 2) }],
    structuredContent: output,
  };
}

// ─────────────────────────────────────────────────────────────
// 工具 3：get_search_session
// ─────────────────────────────────────────────────────────────
const getSearchSessionSchema = {
  type: 'object',
  properties: {
    session_id: { type: 'string', description: '必填。要查看的会话 id。' },
  },
  required: ['session_id'],
  additionalProperties: false,
};

async function runGetSearchSession(args, runtime) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) throw new ValidationError('arguments must be an object');
  const sessionId = readString(args, 'session_id', { required: true, maxChars: 120 });
  const view = getSessionView(runtime.sessions, sessionId);
  if (!view) throw new ValidationError(`session not found: ${sessionId}`, 'session_id');
  return {
    content: [{ type: 'text', text: JSON.stringify(view, null, 2) }],
    structuredContent: view,
  };
}

/** 供 tools/list 使用 */
export const tools = [
  {
    name: 'multi_source_search',
    description:
      '主题级资料检索：覆盖八类内容来源（web 网页 / news 新闻 / qna 问答 / forum 论坛 / blog 博客 / docs 论文与百科 / video 视频 / resource 代码仓库与模型库），支持 76 种语言的查询扩展与跨语言评分，带跨轮次去重与可续查会话。'
      + '\n\n【何时用我】需要论文/arXiv/Crossref、GitHub/npm/HuggingFace、V2EX/Reddit/HackerNews/知乎讨论、B站/YouTube 视频时；需要非中英语言或跨地区检索时；同一主题要分多轮搜集且避免重复时；需要知道「哪些来源没搜到、为什么」时。'
      + '\n\n【何时用别的】只想快速查几个网页链接，用 web_search（数秒返回质量更高）；需要多引擎交叉验证同一说法，用 multi_search；只看单个平台，用 platform_search。'
      + '\n\n【典型组合】web_search 先定位 → 本工具按 sources 补足八类来源 → fetch_source_content 抓关键页正文。'
      + '\n\n命中验证码/登录墙的来源会在 errors 里标注 access-boundary，不影响其他来源，也不代表检索失败。',
    inputSchema: multiSourceSearchSchema,
  },
  {
    name: 'fetch_source_content',
    description:
      '抓取单个页面的正文与元数据：原始/最终 URL、标题、作者、发布时间、抓取时间、检测到的原文语言、正文摘录、页面状态与失败原因，可选返回页面内链接、可选返回指定语言的译文摘要（译文与原文分开返回，不覆盖原文）。'
      + '\n\n【何时用我】需要对某条结果深读、需要作者/发布时间等元数据、需要译文、需要判断页面是否可信可用时。'
      + '\n\n【何时用别的】只要纯文本、不要元数据且追求速度，用 web_fetch。'
      + '\n\nstatus 含义：ok 拿到正文；partial 正文过短或 JS 渲染；access-boundary 命中验证码/登录墙/付费墙，此时 content 为 null 且 hint 给出替代方案；network/timeout 可重试一次。'
      + '\n\n摘要不是正文：content_status 为 not-requested 的检索结果只有摘要，不能当作已读全文。',
    inputSchema: fetchSourceContentSchema,
  },
  {
    name: 'get_search_session',
    description:
      '查看一次检索会话的完整状态：已执行查询、已覆盖的来源与语言、已访问 URL 数、去重后结果数、失败记录（含 access-boundary 与限频）、可继续使用的 cursor、尚未完成的检索方向。'
      + '\n\n【何时用我】多轮检索后想确认覆盖了哪些来源与语言、判断是否还有未搜的方向、排查「为什么这个来源没结果」、或需要拿到 next_cursor 继续检索时。',
    inputSchema: getSearchSessionSchema,
  },
];

/** 路由执行 */
export async function callTool(name, args, runtime) {
  switch (name) {
    case 'multi_source_search': return runMultiSourceSearch(args, runtime);
    case 'fetch_source_content': return runFetchSourceContent(args, runtime);
    case 'get_search_session': return runGetSearchSession(args, runtime);
    default: throw new ValidationError(`unknown tool: ${name}`);
  }
}

export { ValidationError };
