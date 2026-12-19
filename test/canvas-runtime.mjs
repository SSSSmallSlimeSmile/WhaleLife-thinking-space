// 画布跨平台回归：workbench 的 Host/Origin 访问控制（含局域网绑定），以及画布子插件在当前系统上的启动/停止/收尾。
// 覆盖 Windows（PowerShell）、Linux（/proc）、macOS（lsof）三条路径共用同一套断言。
import assert from "node:assert/strict";
import http from "node:http";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { cpSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const repo = fileURLToPath(new URL("../", import.meta.url));
const workbenchScript = join(repo, "sub", "canvas", "whalelife-workbench.cjs");
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function listen(handler) {
  const server = http.createServer(handler);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return server;
}

async function freePort() {
  const server = await listen((req, res) => res.end());
  const port = server.address().port;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

function request(port, path, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, path, method: "GET", headers }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString("utf8") }));
    });
    req.on("error", reject);
    req.setTimeout(5000, () => req.destroy(new Error("request timeout")));
    req.end();
  });
}

async function startWorkbench(args, extraEnv = {}) {
  const child = spawn(process.execPath, [workbenchScript, ...args], {
    stdio: ["ignore", "pipe", "pipe"], windowsHide: true,
    env: { ...process.env, WORKBENCH_WATCH_PARENT: "0", ...extraEnv },
  });
  const closed = once(child, "close");
  let err = "";
  child.stderr.on("data", (c) => { err += String(c); });
  const startup = await Promise.race([once(child.stdout, "data"), closed, sleep(8000).then(() => ["timeout"])]);
  const line = String(startup[0] ?? "");
  if (!/许愿一个功能/.test(line)) throw new Error("workbench 没起来：" + line + " / " + err);
  return { child, closed, line };
}

async function testAccessControl() {
  const echo = await listen((req, res) => {
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    res.end(JSON.stringify({ url: req.url, host: req.headers.host, origin: req.headers.origin }));
  });
  const upstream = echo.address().port;
  const upUrl = `http://127.0.0.1:${upstream}`;

  // --- 绑 0.0.0.0：局域网可访问，但只放过 IP 字面量 Host 与 --allow-host 点名的名字 ---
  const lanPort = await freePort();
  const lan = await startWorkbench(["--port", String(lanPort), "--host", "0.0.0.0", "--allow-host", "canvas.test",
    "--upstream-url", upUrl, "--owner", "probe", "--parent-pid", String(process.pid)]);
  try {
    assert.match(lan.line, /监听 0\.0\.0\.0/);
    const lanIp = `192.168.50.9:${lanPort}`;
    let r = await request(lanPort, "/plugins/thinking-space/flows", { Host: lanIp });
    assert.equal(r.status, 200);
    assert.deepEqual(JSON.parse(r.body), { url: "/plugins/thinking-space/flows", host: `127.0.0.1:${upstream}`, origin: upUrl });
    console.log("PASS  局域网 IP Host 可访问：" + lanIp);

    r = await request(lanPort, "/plugins/thinking-space/flows", { Host: `evil.example:${lanPort}` });
    assert.equal(r.status, 403);
    console.log("PASS  未点名的域名 Host 被拒（防 DNS rebinding）");

    r = await request(lanPort, "/plugins/thinking-space/flows", { Host: `canvas.test:${lanPort}`, Origin: `http://canvas.test:${lanPort}`, "Sec-Fetch-Site": "same-origin" });
    assert.equal(r.status, 200);
    console.log("PASS  --allow-host 点名的主机名同源可访问");

    r = await request(lanPort, "/plugins/thinking-space/flows", { Host: `canvas.test:${lanPort}`, Origin: "http://evil.example" });
    assert.equal(r.status, 403);
    console.log("PASS  跨站 Origin 被拒");

    r = await request(lanPort, "/", { Host: lanIp, "Sec-Fetch-Mode": "navigate", "Sec-Fetch-Dest": "document" });
    assert.equal(r.status, 200);
    assert.match(r.headers["content-type"] || "", /text\/html/);
    console.log("PASS  局域网 Host 可打开画布首页");

    r = await request(lanPort, "/plugins/thinking-space/flows", { Host: `127.0.0.1:${lanPort}` });
    assert.equal(r.status, 200);
    console.log("PASS  本机回环 Host 照常可访问");
  } finally {
    lan.child.kill();
    await Promise.all([lan.closed, new Promise((resolve) => echo.close(resolve))]);
  }

  // --- 默认绑 127.0.0.1：外部 Host 一律拒绝，保持原来的语义 ---
  const echo2 = await listen((req, res) => res.end("{}"));
  const localPort = await freePort();
  const local = await startWorkbench(["--port", String(localPort), "--upstream-url", `http://127.0.0.1:${echo2.address().port}`,
    "--owner", "probe", "--parent-pid", String(process.pid)]);
  try {
    let r = await request(localPort, "/plugins/thinking-space/flows", { Host: `192.168.50.9:${localPort}` });
    assert.equal(r.status, 403);
    r = await request(localPort, "/plugins/thinking-space/flows", { Host: `127.0.0.1:${localPort}` });
    assert.equal(r.status, 200);
    console.log("PASS  默认回环绑定下外部 Host 仍被拒");
  } finally {
    local.child.kill();
    await Promise.all([local.closed, new Promise((resolve) => echo2.close(resolve))]);
  }
}

async function testCanvasPlugin() {
  const upstream = await listen((req, res) => {
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    res.end(JSON.stringify({ url: req.url, host: req.headers.host, origin: req.headers.origin, personaName: "test" }));
  });
  const upPort = upstream.address().port;
  const canvasPort = await freePort();
  const dir = mkdtempSync(join(tmpdir(), "canvas-runtime-"));
  let stopTool = null;
  let statusTool = null;
  try {
    mkdirSync(join(dir, "sub", "canvas"), { recursive: true });
    writeFileSync(join(dir, "package.json"), '{"type":"module"}');
    for (const name of ["index.ts", "whalelife-workbench.cjs", "index.html"]) {
      cpSync(join(repo, "sub", "canvas", name), join(dir, "sub", "canvas", name));
    }
    const mod = await import(pathToFileURL(join(dir, "sub", "canvas", "index.ts")).href);

    // 模拟 NAS / Docker：监听 0.0.0.0，外部访问地址是 http://canvas.test:<端口>（插件要把 --host / --allow-host 传给 workbench）。
    const saved = new Map([["config.json", {
      port: canvasPort, upstreamUrl: `http://127.0.0.1:${upPort}`, bindHost: "0.0.0.0", publicUrl: `http://canvas.test:${canvasPort}`, stopWithSpace: true,
    }]]);
    const tools = new Map();
    const effects = [];
    const ctx = {
      config: {
        read: async (file) => structuredClone(saved.get(file) ?? {}),
        save: async (file, value) => { saved.set(file, structuredClone(value)); },
      },
      tools: { register(tool) { tools.set(tool.name, tool); return () => tools.delete(tool.name); } },
      web: { page() {}, api() {} },
      effect(fn) { const cleanup = fn(); if (typeof cleanup === "function") effects.push(cleanup); },
      logger: { info() {}, warn() {}, error() {} },
    };
    await mod.apply(ctx);
    statusTool = tools.get("canvas_status");
    const startTool = tools.get("canvas_start");
    stopTool = tools.get("canvas_stop");
    assert.ok(statusTool && startTool && stopTool, "canvas_* 工具没注册");

    const s0 = await statusTool.run();
    assert.equal(s0.status, "ok");
    assert.equal(s0.running, false);
    assert.equal(s0.port, canvasPort);
    assert.equal(s0.bindHost, "0.0.0.0");
    assert.equal(s0.link, `http://canvas.test:${canvasPort}/`);
    console.log("PASS  [" + process.platform + "] 初始状态：没在跑");

    const r1 = await startTool.run();
    assert.equal(r1.status, "ok", "canvas_start 失败：" + JSON.stringify(r1));
    assert.equal(r1.running, true);
    assert.ok(r1.pid > 0, "应该能读到 PID：" + JSON.stringify(r1));
    assert.equal(r1.owned, true);
    console.log("PASS  [" + process.platform + "] canvas_start 启动并识别归属 PID " + r1.pid);

    const page = await fetch(`http://127.0.0.1:${canvasPort}/`, { signal: AbortSignal.timeout(5000) });
    assert.equal(page.status, 200);
    assert.match(page.headers.get("content-type") || "", /text\/html/);
    const proxied = await fetch(`http://127.0.0.1:${canvasPort}/plugins/thinking-space/flows`, { signal: AbortSignal.timeout(5000) });
    assert.equal(proxied.status, 200);
    assert.deepEqual(await proxied.json(), { url: "/plugins/thinking-space/flows", host: `127.0.0.1:${upPort}`, origin: `http://127.0.0.1:${upPort}`, personaName: "test" });
    console.log("PASS  [" + process.platform + "] 画布首页与宿主代理可访问");

    const byPublic = await request(canvasPort, "/plugins/thinking-space/flows", { Host: `canvas.test:${canvasPort}`, Origin: `http://canvas.test:${canvasPort}` });
    assert.equal(byPublic.status, 200, "外部访问地址的主机名应该被放行");
    const byEvil = await request(canvasPort, "/plugins/thinking-space/flows", { Host: `evil.example:${canvasPort}` });
    assert.equal(byEvil.status, 403, "未点名的主机名应该被拒");
    console.log("PASS  [" + process.platform + "] --host / --allow-host 已正确传给 workbench");

    const again = await startTool.run();
    assert.match(again.note, /已经在跑/);
    assert.equal(again.pid, r1.pid);
    console.log("PASS  [" + process.platform + "] 重复启动不拉第二个进程");

    const s1 = await stopTool.run();
    assert.equal(s1.status, "ok", "canvas_stop 失败：" + JSON.stringify(s1));
    assert.equal(s1.running, false);
    assert.match(s1.note, /画布已停/);
    console.log("PASS  [" + process.platform + "] canvas_stop 停掉并释放端口");

    const r2 = await startTool.run();
    assert.equal(r2.status, "ok", "第二次 canvas_start 失败：" + JSON.stringify(r2));
    assert.equal(r2.running, true);
    for (const cleanup of effects) cleanup();
    let gone = false;
    for (let i = 0; i < 30; i += 1) {
      await sleep(150);
      if (!(await statusTool.run()).running) { gone = true; break; }
    }
    assert.equal(gone, true, "停用插件后的收尾没有把画布收掉");
    console.log("PASS  [" + process.platform + "] 停用插件时画布一起收掉");
  } finally {
    // 断言失败时也别留下画布子进程占着临时目录（Windows 上目录被进程当 cwd 时删不掉）。
    try {
      if (stopTool) await stopTool.run();
      const st = statusTool ? await statusTool.run() : null;
      if (st?.running && st.pid) process.kill(st.pid);
    } catch { /* 尽力而为 */ }
    await sleep(300);
    await new Promise((resolve) => upstream.close(resolve));
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 });
  }
}

await testAccessControl();
await testCanvasPlugin();
console.log("canvas-runtime OK");
