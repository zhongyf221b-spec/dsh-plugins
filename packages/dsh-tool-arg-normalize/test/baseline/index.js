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

/** 只处理确实存在「键存在性」校验的工具，不做全局改写。 */
const TARGETS = new Set([
	"team_task_list",
	"task_board_list"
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
function stripBlankKeys(args) {
	if (typeof args !== "object" || args === null || Array.isArray(args)) return void 0;
	const kept = {};
	let dropped = false;
	for (const [key, value] of Object.entries(args)) {
		if (isBlank(value)) {
			dropped = true;
			continue;
		}
		kept[key] = value;
	}
	return dropped ? kept : void 0;
}

/**
 * @param {import("@deepseek-ai/cordis").Context} ctx - 宿主上下文
 */
export function apply(ctx) {
	ctx.on("tools/pre-execute", (exec, next) => {
		if (TARGETS.has(exec.name)) {
			const cleaned = stripBlankKeys(exec.arguments);
			if (cleaned !== void 0) exec.arguments = cleaned;
		}
		return next();
	});
}

export { stripBlankKeys };
