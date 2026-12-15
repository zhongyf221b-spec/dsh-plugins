/**
 * 配置加载：默认值 + 配置文件 + 环境变量覆盖。
 * 密钥只以 { apiKeyEnv: "VAR_NAME" } 形式声明，运行时从 process.env 解析，配置里永不落明文。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, '..');

export const DEFAULTS = {
  proxy: {
    enabled: true,
    default: '',
    routes: { foreign: '', domestic: '' },
    bypass: ['127.0.0.1', 'localhost', '::1'],
  },
  http: {
    timeoutMs: 12000,
    maxRetries: 2,
    backoffInitialMs: 400,
    backoffMaxMs: 5000,
    concurrency: 8,
    maxResponseBytes: 8 * 1024 * 1024,
    userAgent:
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
    cacheTtlMs: 300000,
    cacheMaxEntries: 400,
  },
  search: {
    defaultLanguages: ['zh', 'en'],
    maxLanguages: 24,
    maxResults: 60,
    perSourceLimit: 10,
    perSourceTimeoutMs: 12000,
    totalBudgetMs: 45000,
    snippetMaxChars: 400,
    contentMaxChars: 12000,
    contentFetchLimit: 8,
  },
  translation: {
    enabled: true,
    provider: 'google-gtx',
    fallbackProvider: 'mymemory',
    timeoutMs: 8000,
    cacheTtlMs: 86400000,
  },
  session: {
    dir: 'sessions',
    ttlMs: 604800000,
    maxSessions: 200,
  },
  sources: { disabled: [], enabled: [] },
  credentials: {},
  logging: {
    level: 'info',
    redact: ['authorization', 'cookie', 'set-cookie', 'x-api-key', 'api_key', 'apikey', 'token'],
  },
};

function deepMerge(base, override) {
  if (!override || typeof override !== 'object' || Array.isArray(override)) {
    return override === undefined ? base : override;
  }
  const out = Array.isArray(base) ? [...base] : { ...base };
  for (const [k, v] of Object.entries(override)) {
    if (k.startsWith('$')) continue;
    if (v && typeof v === 'object' && !Array.isArray(v) && base && typeof base[k] === 'object' && !Array.isArray(base[k])) {
      out[k] = deepMerge(base[k], v);
    } else {
      out[k] = v;
    }
  }
  return out;
}

export function projectRoot() {
  return PROJECT_ROOT;
}

export function resolveConfigPath(explicit) {
  if (explicit) return path.resolve(explicit);
  const fromEnv = process.env.DSH_OMNISEARCH_CONFIG;
  if (fromEnv) return path.resolve(fromEnv);
  const inProject = path.join(PROJECT_ROOT, 'dsh-omnisearch.config.json');
  if (fs.existsSync(inProject)) return inProject;
  return null;
}

export function loadConfig(explicitPath) {
  const configPath = resolveConfigPath(explicitPath);
  let fileConfig = {};
  let loadError = null;
  if (configPath) {
    try {
      fileConfig = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    } catch (err) {
      loadError = `config parse failed: ${configPath}: ${err.message}`;
      fileConfig = {};
    }
  }
  const merged = deepMerge(structuredClone(DEFAULTS), fileConfig);
  const sessionDir = path.isAbsolute(merged.session.dir)
    ? merged.session.dir
    : path.join(PROJECT_ROOT, merged.session.dir);
  merged.session.dir = sessionDir;
  merged.__meta = {
    configPath: configPath ?? null,
    loadError,
    projectRoot: PROJECT_ROOT,
  };
  return merged;
}

/**
 * 解析某个来源的凭据：只返回环境变量的值，或 null。
 * 配置里出现疑似明文密钥时给出告警而不使用。
 */
export function resolveCredential(config, name) {
  const entry = config.credentials?.[name];
  if (!entry) return { value: null, reason: 'not-configured' };
  if (entry.apiKeyEnv) {
    const v = process.env[entry.apiKeyEnv];
    if (!v || v.trim() === '') return { value: null, reason: `env-missing:${entry.apiKeyEnv}` };
    return { value: v.trim(), reason: 'env' };
  }
  return { value: null, reason: 'no-apiKeyEnv' };
}

/** 判断主机应走哪条通道：'foreign' | 'domestic' | 'bypass' */
export function routeForHost(config, hostname) {
  const host = String(hostname || '').toLowerCase();
  const bypass = config.proxy.bypass || [];
  for (const b of bypass) {
    const bb = b.toLowerCase();
    if (host === bb || host.endsWith(`.${bb}`)) return 'bypass';
  }
  // 国内来源站点名单：走 domestic 通道（空字符串 = 直连）
  for (const suffix of DOMESTIC_SUFFIXES) {
    if (host === suffix || host.endsWith(`.${suffix}`)) return 'domestic';
  }
  return 'foreign';
}

/** 国内 / 直连更稳的域名后缀 */
export const DOMESTIC_SUFFIXES = [
  'baidu.com', 'bdstatic.com', 'so.com', '360.cn', 'sogou.com', 'sina.com.cn', 'sina.cn',
  'weibo.com', 'weibo.cn', 'zhihu.com', 'zhimg.com', 'bilibili.com', 'hdslb.com', 'b23.tv',
  'douyin.com', 'douban.com', 'csdn.net', 'juejin.cn', 'gitee.com', 'oschina.net',
  'cnblogs.com', 'segmentfault.com', '51cto.com', 'jianshu.com', 'sspai.com', '36kr.com',
  'ithome.com', 'tencent.com', 'qq.com', '163.com', 'aliyun.com', 'taobao.com', 'tmall.com',
  'jd.com', 'xiaohongshu.com', 'xhscdn.com', 'toutiao.com', 'bytedance.com', 'iqiyi.com',
  'youku.com', 'acfun.cn', 'kuaishou.com', 'v2ex.com', 'ruanyifeng.com', 'xiaozhuanlan.com',
  'cnki.net', 'wanfangdata.com.cn', 'cqvip.com', 'deepseek.com', 'moonshot.cn', 'moonshot.com',
  'modelscope.cn', 'aliyuncs.com', 'volces.com', 'baichuan-ai.com', 'zhipuai.cn', 'bigmodel.cn',
  'minimaxi.com', 'stepfun.com', '01.ai', 'sensetime.com', 'iflytek.com', 'tencentcloud.com',
  'huaweicloud.com', 'ctrip.com', 'dianping.com', 'meituan.com', 'pinduoduo.com', 'zhangyue.com',
  'qidian.com', 'jjwxc.net', 'hupu.com', 'tieba.baidu.com', 'douyinpic.com', 'weixin.qq.com',
  'mp.weixin.qq.com', 'zhihu.com', 'zaobao.com', 'wenxuecity.com', 'sina.com', 'ifeng.com',
  'thepaper.cn', 'jiemian.com', 'yicai.com', 'caixin.com', 'cls.cn', 'eastmoney.com',
];
