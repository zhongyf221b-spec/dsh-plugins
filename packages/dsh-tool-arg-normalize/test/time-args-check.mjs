/**
 * 时间参数归一化测试（全部经由 apply() 注册的**真实钩子**驱动，不直接调内部函数）。
 *
 * 对照实验：
 *   - 旧版 = 备份的 index.js（无 normalizeTimeArgs）
 *   - 新版 = 当前 index.js
 * 同一份入参同时喂给两版钩子，比较 asOf 空串传给 parseTimeParam 的行为差异。
 *
 * 运行：node test/time-args-check.mjs → 退出码 0 通过
 */
import assert from "node:assert";
import { apply as applyNew } from "../lib/index.js";
import { apply as applyOld } from "./baseline/index.js";

/* ---------- 复刻 engram 端 parseTimeParam：收到就解析，空串解析失败 ---------- */
function parseTimeParam(raw) {
	if (raw === void 0) return { ok: true, at: null };
	const t = Date.parse(raw);
	if (Number.isNaN(t)) throw new Error("invalid date: " + JSON.stringify(raw));
	return { ok: true, at: t };
}

/** engram_search 的工具体：先跑钩子，再按 parseTimeParam 处理 asOf。 */
function engramSearchBody(args) {
	let asOf;
	if ("asOf" in args) asOf = parseTimeParam(args.asOf);
	return { ok: true, asOf, keys: Object.keys(args) };
}

/* ---------- 用 apply(ctx) 注册真实钩子，构造宿主 waterfall ---------- */
function makeHost(applyFn) {
	const listeners = [];
	const ctx = { on: (evt, fn) => { if (evt === "tools/pre-execute") listeners.push(fn); return () => {}; } };
	applyFn(ctx);
	assert.strictEqual(listeners.length, 1, "应注册一个 pre-execute 监听");
	// 宿主 waterfall：钩子可改写 exec.arguments，然后交给工具体
	return async (name, args, body) => {
		const exec = { name, arguments: args };
		return listeners[0](exec, () => body(exec.arguments));
	};
}

const hostNew = makeHost(applyNew);
const hostOld = makeHost(applyOld);

const run = async (host, name, args, body) => {
	try { return { ok: true, value: await host(name, args, body) }; }
	catch (e) { return { ok: false, error: e.message }; }
};

/* ================= 1) 核心对照：asOf 空串 ================= */
const badArgs = { asOf: "", query: "x" };

const oldRun = await run(hostOld, "engram_search", { ...badArgs }, engramSearchBody);
const newRun = await run(hostNew, "engram_search", { ...badArgs }, engramSearchBody);

assert.strictEqual(oldRun.ok, false, "旧版应因空 asOf 报错（基线行为）");
assert.match(oldRun.error, /invalid date/, "旧版失败原因应是 parseTimeParam 拒绝空串");
assert.strictEqual(newRun.ok, true, "新版应通过钩子摘掉空 asOf");
assert.deepStrictEqual(newRun.value.keys, ["query"], "只应摘 asOf，query 保留");
console.log("PASS 1) 空 asOf：旧版失败 → 新版通过（query 保留）");

/* ================= 2) 空白串 / null / undefined 同样摘除 ================= */
for (const v of ["   ", null, void 0]) {
	const r = await run(hostNew, "engram_search", { asOf: v, query: "q" }, engramSearchBody);
	assert.strictEqual(r.ok, true, JSON.stringify(v) + " 应通过");
	assert.ok(!r.value.keys.includes("asOf"), JSON.stringify(v) + " 的 asOf 应被摘掉");
}
console.log("PASS 2) 空白串 / null / undefined 均摘除");

/* ================= 3) 有效日期原样透传 ================= */
const dated = await run(hostNew, "engram_search", { asOf: "2026-03-01", query: "q" }, engramSearchBody);
assert.strictEqual(dated.ok, true);
assert.ok(dated.value.keys.includes("asOf"), "有效日期不得被摘");
console.log("PASS 3) 有效日期原样保留");

/* ================= 4) 非空非法日期不得改写（两版一致） ================= */
const invalidArgs = { asOf: "not-a-date", query: "q" };
const o4 = await run(hostOld, "engram_search", { ...invalidArgs }, engramSearchBody);
const n4 = await run(hostNew, "engram_search", { ...invalidArgs }, engramSearchBody);
assert.strictEqual(o4.ok, false, "旧版拒绝非法日期");
assert.strictEqual(n4.ok, false, "新版同样拒绝");
assert.strictEqual(o4.error, n4.error, "两版报错完全一致（说明未改写参数）");
console.log("PASS 4) 非空非法日期：两版行为一致，均交工具拒绝");

/* ================= 5) timeline 两工具的 since/until ================= */
for (const tool of ["engram_timeline", "engram_episode_timeline"]) {
	const body = (args) => ({ keys: Object.keys(args) });
	const r = await run(hostNew, tool, { since: "", until: "  ", topic: "t" }, body);
	assert.strictEqual(r.ok, true);
	assert.deepStrictEqual(r.value.keys, ["topic"], tool + " 只摘 since/until");
	const r2 = await run(hostNew, tool, { since: "2026-01-01", until: "2026-02-01" }, body);
	assert.deepStrictEqual(r2.value.keys, ["since", "until"], tool + " 两个有效值全保留");
}
console.log("PASS 5) timeline 两工具 since/until 处理正确");

/* ================= 6) 不相关工具完全不受影响 ================= */
for (const tool of ["bash", "edit", "write", "engram_facts"]) {
	const body = (args) => ({ same: true, keys: Object.keys(args) });
	const args = { asOf: "", since: "", until: "", command: "x", content: "" };
	const r = await run(hostNew, tool, args, body);
	assert.strictEqual(r.ok, true, tool + " 应正常通过");
	assert.deepStrictEqual(r.value.keys, Object.keys(args), tool + " 参数不得被改动");
}
console.log("PASS 6) bash / edit / write / engram_facts 参数零变化");

/* ================= 7) 无空值时对象身份不变（不触发赋值） ================= */
const clean = { asOf: "2026-03-01", query: "q" };
let sawIdentity = null;
await hostNew("engram_search", clean, (args) => { sawIdentity = args === clean; return {}; });
assert.strictEqual(sawIdentity, true, "无空值时应保持同一对象引用");
console.log("PASS 7) 无空值时对象身份不变");

/* ================= 8) 冻结对象不得被赋值（钩子先判 timed !== arguments） ================= */
const frozen = Object.freeze({ asOf: "2026-03-01", query: "q" });
let frozenOk = true;
try {
	await hostNew("engram_search", frozen, (args) => ({ keys: Object.keys(args) }));
} catch (e) { frozenOk = false; }
assert.strictEqual(frozenOk, true, "冻结对象无空值时不应触发写操作");
console.log("PASS 8) 冻结对象（无空值）不触发赋值");

/* ================= 9) __proto__ 作为自有字段应保留 ================= */
const withProto = { asOf: "", query: "q" };
Object.defineProperty(withProto, "__proto__", { value: "own-value", enumerable: true, configurable: true, writable: true });
const r9 = await run(hostNew, "engram_search", withProto, (args) => ({ keys: Object.keys(args), proto: Object.getOwnPropertyDescriptor(args, "__proto__")?.value }));
assert.strictEqual(r9.ok, true);
assert.deepStrictEqual(r9.value.keys.sort(), ["__proto__", "query"], "只摘 asOf，__proto__ 自有字段必须保留");
assert.strictEqual(r9.value.proto, "own-value", "__proto__ 的值应原样保留");
console.log("PASS 9) __proto__ 自有字段保留");

console.log("\ntime-args-check 全部通过（对照旧版 + 真实钩子）");
