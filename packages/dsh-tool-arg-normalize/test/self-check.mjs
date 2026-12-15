/**
 * 自检：确认归一化只摘空值占位，不碰有语义的 false / 数字。
 * 运行：node test/self-check.mjs  → 退出码 0 为通过
 */
import assert from "node:assert";
import { stripBlankKeys } from "../lib/index.js";

/** 复刻 app.asar 内 team_task_list 的原始校验（agent-team index.js:223）。 */
function builtinCheck(args) {
	if (args.owner !== void 0 && args.unowned !== void 0) {
		throw new Error("owner and unowned filters cannot be combined");
	}
	return "OK";
}

// 1) 截图里那次真实入参：七键全填，owner/status 是空串占位 → 原本必报错
const messy = { cursor: 0, limit: 100, owner: "", ready: false, status: "", unowned: false };
assert.throws(() => builtinCheck(messy), /cannot be combined/, "原始入参应当复现报错");
const cleaned = stripBlankKeys(messy);
assert.deepStrictEqual(cleaned, { cursor: 0, limit: 100, ready: false, unowned: false }, "只应摘掉空串键");
assert.strictEqual(builtinCheck(cleaned), "OK", "归一化后应当通过校验");

// 2) false 必须保留：unowned:false / ready:false 是有意义的筛选
assert.ok("unowned" in cleaned && cleaned.unowned === false, "unowned:false 不得被删");
assert.ok("ready" in cleaned && cleaned.ready === false, "ready:false 不得被删");

// 3) 数字 0 必须保留（cursor 从 0 开始）
assert.strictEqual(cleaned.cursor, 0, "cursor:0 不得被删");

// 4) 真实冲突（两个键都有值）不被抹平：这是用户的错，应当继续报错
const realConflict = { owner: "lead", unowned: true };
assert.strictEqual(stripBlankKeys(realConflict), void 0, "有值的冲突不应被改写");
assert.throws(() => builtinCheck(realConflict), /cannot be combined/, "真冲突仍应报错，不能被掩盖");

// 5) 无空值时返回 undefined（表示无需替换，避免无谓地换掉对象）
assert.strictEqual(stripBlankKeys({ status: "pending" }), void 0, "干净入参不应触发替换");
assert.strictEqual(stripBlankKeys({}), void 0, "空对象不应触发替换");
assert.deepStrictEqual(stripBlankKeys({ owner: "  " }), {}, "纯空白键被删后应为空对象");

// 6) 空白字符串也算占位
assert.deepStrictEqual(stripBlankKeys({ owner: "   ", status: "pending" }), { status: "pending" });

// 7) 非对象入参不炸
assert.strictEqual(stripBlankKeys(null), void 0);
assert.strictEqual(stripBlankKeys([]), void 0);
assert.strictEqual(stripBlankKeys("x"), void 0);

console.log("self-check OK：空值占位被摘除，false/0 保留，真冲突不被掩盖");

// 8) task_board_list 侧：status/parentId/tag 空串会静默清空，归一化后应恢复
const boardTasks = [{ id: "t1", status: "todo" }, { id: "t2", status: "done" }];
const boardFilter = (args) =>
  boardTasks.filter((task) => !(args.status !== void 0 && task.status !== args.status));
assert.strictEqual(boardFilter({}).length, 2, "不传 status 应为全部");
assert.strictEqual(boardFilter({ status: "" }).length, 0, "空串占位会静默清空（证明问题存在）");
assert.strictEqual(boardFilter(stripBlankKeys({ status: "" })).length, 2, "归一化后应恢复全部");

console.log("self-check OK（含 task_board_list 静默清空回归）");
