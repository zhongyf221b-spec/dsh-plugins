/**
 * guard-check：参数守卫的断言测试（纯模拟，不联网、不写文件、不调真实工具）。
 *
 * 运行：node test/guard-check.mjs  → 退出码 0 为通过
 *
 * 模拟的宿主契约（与 index.js 的 apply 对齐）：
 * - ctx.on("tools/pre-execute", (exec, next) => ...)  next() 返回 { kind: "allow" }
 * - ctx.on("tools/result",      (exec, result) => ...) result = { isError, error: { message } }
 * - exec.agent.id 为字符串；exec.callId 区分同一会话内的不同调用
 *
 * 覆盖点：时间参数 / 未知键保留 / 权限字段保留 / 失败后同会话同参 deny /
 *         跨会话、改参、超窗口放行 / 成功与普通错误不拦 / 空值保留 / 数组-0-false 保留
 */
import assert from "node:assert/strict";
import { apply } from "../lib/index.js";

// ---------- 可控时钟：实现内部用 Date.now() 计算 30s 窗口，需可推进 ----------
const realNow = Date.now;
let clockOffset = 0;
Date.now = () => realNow() + clockOffset;
const advance = (ms) => {
	clockOffset += ms;
};

// ---------- 宿主环境模拟 ----------
const ALLOW = { kind: "allow" };
const DENY_KIND = "deny";

/** 极简 ctx：记录注册的回调，供测试按类型触发。 */
function makeCtx() {
	const listeners = new Map();
	const ctx = {
		on(event, fn) {
			if (!listeners.has(event)) listeners.set(event, []);
			listeners.get(event).push(fn);
			return () => {};
		},
	};
	return {
		ctx,
		emitPre(exec) {
			const fns = listeners.get("tools/pre-execute") ?? [];
			// 宿主是 waterfall：逐层 next() 传递
			let called = false;
			for (const fn of fns) {
				const r = fn(exec, () => {
					called = true;
					return ALLOW;
				});
				if (r !== undefined) return r;
			}
			return called ? ALLOW : undefined;
		},
		/** tools/result 是观察型事件，返回值忽略；这里只为覆盖时序不抛错。 */
		emitResult(exec, result) {
			for (const fn of listeners.get("tools/result") ?? []) fn(exec, result);
		},
		count(event) {
			return (listeners.get(event) ?? []).length;
		},
	};
}

/** 构造一次工具调用。 */
function call(name, args, { session = "s1", callId = "c1" } = {}) {
	return { name, arguments: args, agent: { id: session }, callId };
}

// ---------- 1. 钩子注册 ----------
const env = makeCtx();
apply(env.ctx);
assert.equal(env.count("tools/pre-execute"), 1, "应注册 1 个 pre-execute 监听");

// ---------- 2. session_search.created_at_from：空串应省略，合法日期保留 ----------
{
	const blank = call("session_search", { query: "q", created_at_from: "" });
	env.emitPre(blank);
	assert.ok(
		!Object.hasOwn(blank.arguments, "created_at_from"),
		"session_search.created_at_from 空串应被省略",
	);
	assert.equal(blank.arguments.query, "q", "非空查询键应保留");

	const blankSpace = call("session_search", { query: "q", created_at_from: "   " });
	env.emitPre(blankSpace);
	assert.ok(
		!Object.hasOwn(blankSpace.arguments, "created_at_from"),
		"纯空白日期同样应被省略",
	);

	const valid = call("session_search", { query: "q", created_at_from: "2026-12-01" });
	env.emitPre(valid);
	assert.equal(
		valid.arguments.created_at_from,
		"2026-12-01",
		"合法日期必须保留，不得被本层吞掉",
	);
}

// ---------- 3. session_event_search.time_to 同理：空省略、合法保留 ----------
{
	const blank = call("session_event_search", { query: "q", time_to: "" });
	env.emitPre(blank);
	assert.ok(
		!Object.hasOwn(blank.arguments, "time_to"),
		"session_event_search.time_to 空串应被省略",
	);

	const valid = call("session_event_search", {
		query: "q",
		time_to: "2026-12-01T00:00:00+08:00",
	});
	env.emitPre(valid);
	assert.equal(
		valid.arguments.time_to,
		"2026-12-01T00:00:00+08:00",
		"带时区 ISO 日期必须保留",
	);
}

// ---------- 4. engram_search.limit：空白摘掉，0 保留 ----------
{
	const blank = call("engram_search", { query: "q", limit: "" });
	env.emitPre(blank);
	assert.ok(!Object.hasOwn(blank.arguments, "limit"), "engram_search.limit 空白应被摘掉");

	const zero = call("engram_search", { query: "q", limit: 0 });
	env.emitPre(zero);
	assert.equal(zero.arguments.limit, 0, "limit=0 属有效值，必须保留");
}

// ---------- 5. team_task_list 未知键保留（含未知键为空值的情况） ----------
{
	const exec = call("team_task_list", { status: "todo", someUnknownKey: "keep-me" });
	env.emitPre(exec);
	assert.equal(exec.arguments.someUnknownKey, "keep-me", "未知非空键不得被删除");
	assert.equal(exec.arguments.status, "todo");

	const unknownBlank = call("team_task_list", { status: "todo", anotherUnknown: "" });
	env.emitPre(unknownBlank);
	assert.ok(
		Object.hasOwn(unknownBlank.arguments, "anotherUnknown"),
		"未知键即使为空值也应保留——只清理清单内字段",
	);
	assert.equal(unknownBlank.arguments.anotherUnknown, "");
}

// ---------- 6. bash 权限字段完全保留 ----------
{
	const args = {
		command: "pwd",
		description: "print dir",
		sandbox_permissions: "workspace-write",
		justification: "只读查看",
		timeoutMs: 1000,
		run_in_background: false,
	};
	const exec = call("bash", { ...args });
	env.emitPre(exec);
	assert.deepEqual(exec.arguments, args, "bash 权限字段与非空参数应逐键保留");
}

// ---------- 7. 空值保留：edit.new_string 空串不得被摘 ----------
{
	const exec = call("edit", { file_path: "x", old_string: "a", new_string: "" });
	env.emitPre(exec);
	assert.ok(Object.hasOwn(exec.arguments, "new_string"), "edit.new_string 空串是删除语义，必须保留");
	assert.equal(exec.arguments.new_string, "");
}

// ---------- 8. 数组 / 0 / false 保留 ----------
{
	const exec = call("team_task_list", { tags: [], cursor: 0, unowned: false });
	env.emitPre(exec);
	assert.deepEqual(exec.arguments.tags, [], "空数组保留");
	assert.equal(exec.arguments.cursor, 0, "0 保留");
	assert.equal(exec.arguments.unowned, false, "false 保留");
}

// ---------- 9. 失败后守卫：同会话 / 同参 / 新 callId → deny ----------
const ESCALATION =
	'sandbox escalation to "workspace-write" is not strictly wider than this call\'s current "danger-full-access" mode';
{
	const first = call("bash", { command: "pwd", sandbox_permissions: "workspace-write" }, {
		session: "sA",
		callId: "cA1",
	});
	env.emitPre(first);
	env.emitResult(first, { isError: true, error: { message: ESCALATION } });

	const retry = call("bash", { command: "pwd", sandbox_permissions: "workspace-write" }, {
		session: "sA",
		callId: "cA2",
	});
	const verdict = env.emitPre(retry);
	assert.equal(verdict?.kind, DENY_KIND, "同会话同参新 callId 应被 deny");
}

// ---------- 10. 跨会话放行 ----------
{
	const other = call("bash", { command: "pwd", sandbox_permissions: "workspace-write" }, {
		session: "sB",
		callId: "cB1",
	});
	assert.equal(env.emitPre(other)?.kind, "allow", "跨会话应放行");
}

// ---------- 11. 改参放行 ----------
{
	const changed = call("bash", { command: "whoami", sandbox_permissions: "workspace-write" }, {
		session: "sA",
		callId: "cA3",
	});
	assert.equal(env.emitPre(changed)?.kind, "allow", "参数改变应放行");
}

// ---------- 12. 超窗口放行（30 秒） ----------
{
	const later = call("bash", { command: "pwd", sandbox_permissions: "workspace-write" }, {
		session: "sA",
		callId: "cA4",
	});
	advance(31_000);
	assert.equal(env.emitPre(later)?.kind, "allow", "超过 30 秒窗口应放行");
	advance(-31_000);
}

// ---------- 13. 成功结果不拦 ----------
{
	const ok = call("bash", { command: "pwd" }, { session: "sC", callId: "cC1" });
	env.emitPre(ok);
	env.emitResult(ok, { isError: false });
	const again = call("bash", { command: "pwd" }, { session: "sC", callId: "cC2" });
	assert.equal(env.emitPre(again)?.kind, "allow", "成功结果不应触发拦截");
}

// ---------- 14. 普通错误不拦 ----------
{
	const fail = call("bash", { command: "pwd" }, { session: "sD", callId: "cD1" });
	env.emitPre(fail);
	env.emitResult(fail, { isError: true, error: { message: "command not found: xyz" } });
	const retry = call("bash", { command: "pwd" }, { session: "sD", callId: "cD2" });
	assert.equal(env.emitPre(retry)?.kind, "allow", "与沙箱升级无关的普通错误不应拦截");
}

// ---------- 15. 计数日志去敏：只报数字，不含参数值与会话 id ----------
{
	const logs = [];
	const logEnv = { ...makeCtx() };
	logEnv.ctx.logger = {
		info: (line) => logs.push(String(line)),
	};
	apply(logEnv.ctx);
	for (let i = 0; i < 3; i++) {
		logEnv.emitPre(call("team_task_list", { status: "", owner: "" }, { session: `sess-${i}`, callId: `x${i}` }));
	}
	assert.ok(logs.length > 0, "应产生计数日志");
	const joined = logs.join("\n");
	assert.ok(!/sess-\d/.test(joined), "日志不得包含会话 id");
	assert.ok(!/"owner"/.test(joined), "日志不得包含参数键名细节之外的原值");
	assert.ok(/\[arg-normalize\]/.test(joined), "日志应带统一前缀");
	assert.ok(/"cleaned":\d+/.test(joined), "日志应只含计数");
}

console.log("guard-check OK：空日期/空白 limit 被省略，合法日期保留，未知键全保留，");
console.log("              沙箱升级后同会话同参 deny，跨会话/改参/超时/成功/普通错误均放行，");
console.log("              计数日志已去敏");
