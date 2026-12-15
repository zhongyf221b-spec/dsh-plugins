// 模拟宿主 pipeline：pre-execute 钩子 -> dispatchToolBody(tool.execute(exec.arguments))
import { apply } from "../lib/index.js";
import assert from "node:assert";

// 最小 ctx 桩：记录注册的监听器，并按宿主顺序调用（async (exec, next)）
const listeners = [];
const ctx = { on: (evt, fn) => { if (evt === "tools/pre-execute") listeners.push(fn); return () => {}; } };
apply(ctx);
assert.strictEqual(listeners.length, 1, "应注册一个 pre-execute 监听");

// 内置工具体：完全按 agent-team index.js:223 的写法
const toolBody = (args) => {
  if (args.owner !== void 0 && args.unowned !== void 0) throw new Error("owner and unowned filters cannot be combined");
  return { ok: true, saw: args };
};

// 宿主 waterfall：请求入参透传，钩子可换掉 exec.arguments
const waterfall = async (exec) => listeners[0](exec, () => toolBody(exec.arguments));

const cases = [
  ["截图真实入参(空串占位)", { cursor: 0, limit: 100, owner: "", ready: false, status: "pending", unowned: false }, true],
  ["owner/status 都空", { owner: "", status: "" }, true],
  ["干净入参", { status: "pending", unowned: true }, true],
  ["真冲突(都有值)", { owner: "lead", unowned: true }, false],
];

let pass = 0;
for (const [label, args, shouldPass] of cases) {
  const exec = { name: "team_task_list", arguments: args };
  let err;
  try { await waterfall(exec); } catch (e) { err = e.message; }
  const ok = shouldPass ? err === undefined : err !== undefined;
  console.log((ok ? "PASS" : "FAIL"), label, "→", err ?? "无报错");
  if (ok) pass++;
}
console.log(`\n${pass}/${cases.length} 通过`);
process.exit(pass === cases.length ? 0 : 1);
