/**
 * 摘掉可选筛选参数里的「空值占位」，让内置工具的校验看到的是「没传」而不是「传了空」。
 *
 * 背景（根因来自 app.asar，只读确认）：
 * - dsh-tool-agent-team/lib/index.js:223 用的是键存在性判断
 *   `if (args.owner !== void 0 && args.unowned !== void 0) throw ...`，
 *   只要键在就报「owner and unowned filters cannot be combined」，
 *   不看值是否为空 —— 于是 `owner: ""` / `status: ""` 这类占位会被当成真筛选。
 * - 模型侧习惯把 schema 里所有属性都填一遍，值为空串，因此必然踩中。
 *
 * 边界（只删「无意义空值」，绝不动有语义的 false）：
 * - 只删 `undefined` / `null` / 空串或纯空白的字符串。
 * - `false` 一律保留：`unowned:false`、`ready:false`、`rootsOnly:false` 在建卡板与任务板里
 *   都是有意义的筛选值（见 agent-team 的 filtered 表达式），删了会改变结果语义。
 *
 * 生效方式：宿主每次调用工具前经 tools/pre-execute，此时 exec 尚未冻结
 * （pipeline.js 的 Object.freeze(exec) 在结果通知阶段才执行），
 * 且 dispatchToolBody 读的是 exec.arguments，因此整体替换属性对工具体可见。
 *
 * @module dsh-tool-arg-normalize
 */

import { createHash } from "node:crypto";

// 只列出允许省略的查询字段。选择会话、权限和写入内容均不改写。
const fields = new Map([
	["team_task_list", ["cursor", "limit", "owner", "ready", "status", "unowned"]],
	["task_board_list", ["includeArchived", "limit", "offset", "parentId", "query", "rootsOnly", "status", "tag"]],
	["engram_search", ["asOf", "limit", "room"]],
	["engram_timeline", ["since", "until"]],
	["engram_episode_timeline", ["since", "until", "limit", "windowMinutes"]],
	["session_search", ["created_at_from", "created_at_to", "event_time_from", "event_time_to"]],
	["session_event_search", ["time_from", "time_to"]]
]);

/** 无意义空值判定：undefined / null / 空白字符串。false 与 0 属于有效值，不在此列。 */
function isBlank(value) {
	if (value === void 0 || value === null) return true;
	return typeof value === "string" && value.trim() === "";
}

/**
 * 返回去掉空值键后的新对象；没有可删的键时返回 undefined，表示无需替换。
 * @param {Record<string, unknown>} args - 模型传入的原始参数对象
 */
function stripBlankKeys(args, keys) {
	if (typeof args !== "object" || args === null || Array.isArray(args)) return void 0;
	let cleaned;
	for (const key of keys ?? Object.keys(args)) {
		if (!Object.hasOwn(args, key) || !isBlank(args[key])) continue;
		cleaned ??= { ...args };
		delete cleaned[key];
	}
	return cleaned;
}

/**
 * 只摘指定时间字段里的无意义空值，其它字段一律原样保留。
 *
 * 边界：
 * - 非空值（含真实无效日期、非空冲突的 since/until）一律透传，交给工具自己拒绝，
 *   不在本层做日期合法性判断，也不吞掉用户的真实输入。
 * - 无空值时返回**原对象**（保持身份不变），调用方据此判断是否需要替换。
 * - 非目标工具返回 undefined，表示不接管。
 *
 * @param {string} toolName - 工具名
 * @param {Record<string, unknown>} args - 模型传入的原始参数对象
 * @returns {Record<string, unknown> | undefined} 新对象 / 原对象 / undefined（不接管）
 */
function normalizeTimeArgs(toolName, args) {
	const dates = fields.get(toolName)?.filter(k => ["asOf", "since", "until"].includes(k));
	if (!dates?.length) return void 0;
	if (typeof args !== "object" || args === null || Array.isArray(args)) return void 0;
	return stripBlankKeys(args, dates) ?? args;
}

const sandboxTools = new Set(["bash", "pwsh", "edit", "write", "run_code"]);
const tree = "windows_computer_use_accessibility_tree";

// 只识别已知参数校验错误，不缓存审批拒绝、网络错误、执行失败或工具输出。
function hint(name, message) {
	const text = message.replace(/^Error: /, "");
	if (sandboxTools.has(name) && /^(sandbox escalation .*not strictly wider|invalid justification:|invalid escalation: (sandbox_permissions|justification)|invalid arguments: sandbox_permissions must be one of)/i.test(text))
		return "检查 sandbox_permissions 与 justification 的配对和权限范围；普通调用省略这两个键。真实权限拒绝不得绕过。";
	if (name === tree && /browserTab.*(?:windowTitle|processId|nativeWindowHandle)/i.test(text))
		return "核实目标，只保留一组定位参数，不要用空串占位。";
	if (name === "team_task_list" && text.startsWith("owner and unowned filters cannot be combined"))
		return "owner 和 unowned 只能选一个，不用的键请省略。";
	if (fields.has(name) && /不是可解析时间|must be an ISO 8601 timestamp/.test(text))
		return "日期请使用带时区的 ISO 8601 时间，不筛选就省略日期键。";
}

function fingerprint(exec) {
	const id = exec.agent?.id;
	if (typeof id !== "string" || !id) return;
	try {
		return createHash("sha256").update(JSON.stringify([id, exec.name, exec.arguments])).digest("hex");
	} catch { return; } // 非 JSON 调用不参与重复判断
}

/**
 * @param {import("@deepseek-ai/cordis").Context} ctx - 宿主上下文
 */
export function apply(ctx) {
	const failures = new Map();
	const blocked = new WeakSet();
	const counts = { cleaned: 0, errors: 0, blocked: 0 };
	function count(key, name) {
		const n = ++counts[key];
		if (n === 1 || n % 25 === 0) ctx.logger?.info?.(`[arg-normalize] ${name} ${key} ${JSON.stringify(counts)}`);
	}
	ctx.on("tools/pre-execute", (exec, next) => {
		const keys = fields.get(exec.name);
		if (!keys && !sandboxTools.has(exec.name) && exec.name !== tree) return next();
		const cleaned = keys && stripBlankKeys(exec.arguments, keys);
		if (cleaned && !Object.isFrozen(exec)) {
			exec.arguments = cleaned;
			count("cleaned", exec.name);
		}
		const now = Date.now();
		for (const [key, entry] of failures) {
			if (entry.until > now) break;
			failures.delete(key);
		}
		const previous = failures.size && failures.get(fingerprint(exec));
		if (previous && previous.until > now) {
			blocked.add(exec);
			count("blocked", exec.name);
			return { kind: "deny", reason: `相同参数刚刚校验失败，本次未执行。${previous.tip}` };
		}
		return next();
	});
	ctx.on("tools/result", (exec, result) => {
		if (!result.isError || blocked.has(exec)) return;
		const tip = hint(exec.name, result.error?.message ?? "");
		if (!tip) return;
		count("errors", exec.name);
		const key = fingerprint(exec);
		if (!key) return;
		failures.delete(key);
		if (failures.size >= 128) failures.delete(failures.keys().next().value);
		failures.set(key, { tip, until: Date.now() + 30000 });
	});
}

export { stripBlankKeys, normalizeTimeArgs };
