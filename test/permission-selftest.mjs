/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
/* 回归：#59 —— 调用方传入的 confirmSideEffects 不能改变宿主给的权限档位。
 *
 * 这家宿主里 permission 是「覆盖值」：core/permission.ts 的 decision(mode, danger, override)
 * 里 override ?? mode。所以插件只要给下游传 permission:"full"，就等于替用户放行，
 * 跟调用方自己在参数里写一句 true 没有任何区别——作者点出的正是这条。
 *
 * 这里用无副作用的假工具探到底层调用，只看传给 ctx.tools.call 的 session.permission 是什么。
 */
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { apply, explainPermissionDenial, sessionPermission } from "../index.ts";

const here = fileURLToPath(new URL("..", import.meta.url));

/* ---------- 纯函数：认得出才用，认不出就当没给 ---------- */
assert.equal(sessionPermission({ permission: "full" }), "full");
assert.equal(sessionPermission({ permission: "ask" }), "ask");
assert.equal(sessionPermission({ permission: "off" }), "off");
assert.equal(sessionPermission({ permission: "full " }), undefined, "带空格不当合法值");
assert.equal(sessionPermission({ permission: "FUll" }), undefined, "大小写不当合法值");
assert.equal(sessionPermission({}), undefined);
assert.equal(sessionPermission(undefined), undefined);
console.log("PASS sessionPermission 只认 off/ask/full");

/* ---------- 假宿主 ---------- */
const store = {
  schemaVersion: 1,
  skills: [{
    id: "perm-probe",
    name: "权限探针",
    kind: "composite",
    description: "",
    params: [],
    // 两步都指向一个 ask 档的假工具；它是副作用工具吗？不是，所以这里靠 danger 走 sideEffects。
    steps: [
      { id: "n1", tool: "probe_tool", plugin: "test", params: {}, next: "n2", dependsOn: [] },
      { id: "n2", tool: "probe_tool", plugin: "test", params: {}, next: null, dependsOn: ["n1"] },
    ],
    danger: "ask",
    revision: 1,
  }, {
    // 第二步：完全不写 dependsOn，走的是那条传统的串行 for 循环。
    id: "perm-probe-serial",
    name: "权限探针（串行）",
    kind: "composite",
    description: "",
    params: [],
    steps: [
      { id: "n1", tool: "probe_tool", plugin: "test", params: {}, next: "n2" },
      { id: "n2", tool: "probe_tool", plugin: "test", params: {}, next: null },
    ],
    danger: "ask",
    revision: 1,
  }],
};
const catalog = [
  { name: "probe_tool", description: "无副作用假工具", plugin: "test", danger: "ask", displayName: "", inputSchema: null, outputSchema: null },
];
const calls = [];
const denial = { mode: "ok" };
const tools = new Map();
const ctx = {
  config: {
    read: async (file) => (String(file).endsWith("skills.json") ? JSON.parse(JSON.stringify(store)) : {}),
    write: async () => ({ ok: true }),
    path: (name) => join(here, "data", name),
  },
  tools: {
    register: (def) => { tools.set(def.name, def); },
    registerTransient: (def) => { tools.set(def.name, def); },
    list: async () => catalog.map(item => ({ name: item.name, description: item.description, danger: item.danger })),
    catalog: async () => catalog,
    call: async (name, args, session) => {
      calls.push({ name, args, permission: session?.permission, hasKey: !!session && Object.hasOwn(session, "permission") });
      if (denial.mode === "throw") throw new Error("需要审批；M0 暂不支持审批，请修改权限后重启");
      if (denial.mode === "receipt") return { ok: false, result: "需要审批；M0 暂不支持审批，请修改权限后重启" };
      return { ok: true, result: { ok: true, value: "探针结果" } };
    },
  },
  web: { page: () => {}, api: () => {} },
  on: () => {},
  provide: () => {},
  logger: { info() {}, warn() {}, error() {}, debug() {} },
  models: { connection: async () => ({ id: "m", model: "m" }) },
  llm: { chat: async () => ({ text: "{}" }) },
};

apply(ctx);
const run = tools.get("space_run");
assert.ok(run, "space_run 应该已注册");

const runOnce = async (session, extra = {}, id = "perm-probe") => {
  calls.length = 0;
  const out = await run.run({ id, confirmSideEffects: true, ...extra }, session);
  return { out, calls: [...calls] };
};

/* 宿主档位 ask：调用方填了 confirmSideEffects:true，也不能变成 full */
{
  const { out, calls } = await runOnce({ id: "web_probe", permission: "ask" });
  assert.equal(out.status, "ok", "技能该跑完（假工具不会真被拦）");
  assert.equal(calls.length, 2);
  for (const call of calls) {
    assert.equal(call.permission, "ask", "下游拿到的是宿主档位，不是 full");
  }
  console.log("PASS 宿主 ask + confirmSideEffects:true → 下游仍是 ask");
}

/* 宿主档位 full：照原样转发 */
{
  const { calls } = await runOnce({ id: "web_probe", permission: "full" });
  assert.ok(calls.every(call => call.permission === "full"));
  console.log("PASS 宿主 full → 下游 full（原样继承）");
}

/* 宿主没给档位：不传这个键，不给一个凭空抬起来的 full */
{
  const { calls } = await runOnce({ id: "web_probe" });
  assert.ok(calls.length > 0);
  assert.ok(calls.every(call => call.hasKey === false), "不该凭空塞一个 permission");
  console.log("PASS 宿主没给档位 → 不传 permission 键");
}

/* 宿主档位 off：也不能被 confirmSideEffects 抬起来 */
{
  const { calls } = await runOnce({ id: "web_probe", permission: "off" });
  assert.ok(calls.every(call => call.permission === "off"));
  console.log("PASS 宿主 off → 下游仍是 off");
}

/* 事件节点内部派活：同样继承，不写死 full */
{
  const dispatch = tools.get("event_dispatch");
  assert.ok(dispatch, "event_dispatch 应该已注册");
  calls.length = 0;
  const out = await dispatch.run({ executor: "marvis", task: "只回一个字", timeout: 3 }, { id: "web_probe", permission: "ask" });
  assert.ok(out && typeof out === "object");
  assert.equal(calls.length, 1, "应该派出去一次");
  assert.equal(calls[0].permission, "ask", "事件节点转发的是宿主档位");
  console.log("PASS event_dispatch 下游拿到的是宿主档位，不是 full");
}

/* 串行路径（不写 dependsOn）：同样只继承，不抬档 */
{
  const { out, calls } = await runOnce({ id: "web_probe", permission: "ask" }, {}, "perm-probe-serial");
  assert.equal(out.status, "ok");
  assert.equal(calls.length, 2, "串行两步都该被调用");
  assert.ok(calls.every(call => call.permission === "ask"), "串行路径也是继承会话档位");
  console.log("PASS 串行路径（无 dependsOn）同样不抬档");
}

/* 宿主拒绝时，错误里要说明是权限，不能让人以为工具坏了 */
{
  denial.mode = "throw";
  const dispatch = tools.get("event_dispatch");
  try {
    calls.length = 0;
    const out = await dispatch.run({ executor: "marvis", task: "只回一个字", timeout: 3 }, { id: "web_probe", permission: "ask" });
    assert.equal(out.ok, false);
    assert.match(out.error, /权限档位是 ask/, "要指出当前档位");
    assert.match(out.error, /插件不替你抬档/, "要说明插件没提权");
    console.log("PASS 宿主拒绝时点明是权限，不是工具坏了");
  } finally {
    denial.mode = "ok";
  }
}

/* 宿主用失败回执拒绝（不抛错）：这是真正会发生的那条路，不能被当成功摘要 */
for (const executor of ["marvis", "codex"]) {
  denial.mode = "receipt";
  try {
    calls.length = 0;
    const dispatch = tools.get("event_dispatch");
    const out = await dispatch.run({ executor, task: "只回一个字", timeout: 3 }, { id: "web_probe", permission: "ask" });
    assert.equal(out.ok, false, executor + "：失败回执不能被当成成功");
    assert.match(out.error, /权限档位是 ask/, executor + "：要指出档位");
    assert.match(out.error, /插件不替你抬档/, executor + "：要说明插件没提权");
    assert.doesNotMatch(out.summary || "", /需要审批/, executor + "：拒绝文字不该出现在成功摘要里");
  } finally {
    denial.mode = "ok";
  }
}
console.log("PASS 宿主失败回执 → marvis/codex 都报失败并说明是权限");

/* 正常文案不该被误判成权限拒绝 */
{
  const said = explainPermissionDenial("部署配置错误：该流程不需要审批", "x", "ask");
  assert.equal(said, "部署配置错误：该流程不需要审批");
  const closed = explainPermissionDenial("连接失败：远端报告工具已关闭", "x", "ask");
  assert.equal(closed, "连接失败：远端报告工具已关闭");
  const real = explainPermissionDenial("需要审批；M0 暂不支持审批，请修改权限后重启", "x", "ask");
  assert.match(real, /插件不替你抬档/);
  console.log("PASS 正则不误伤正常文案，真拒绝才改写");
}

/* 清掉这次跑留下的落盘记录 */
for (const day of ["traces", "runs", "observations"]) {
  try { rmSync(join(here, "data", day), { recursive: true, force: true }); } catch { /* 没写过就算了 */ }
}
console.log("ALL PASS");
