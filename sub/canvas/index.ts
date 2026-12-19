/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 *
 * 思维画布：从思维空间里拆出来的子插件。
 *
 * 三件事想清楚才这么写：
 * 1. 画布是独立的 node 进程，端口和脚本都由自己管，不再塞进父插件的设置页。
 * 2. 画布进程「跟着思维空间走」：父插件一停，宿主会先把子插件停掉，这里的
 *    effect 清理负责把进程一起收掉。不要这个行为，就在设置页把开关关掉。
 * 3. 画布要连的是「这个宿主」，但地址不猜、也不读宿主的 config.json：
 *    由用户在设置页确认一次（第一次打开自动填当前地址），存在自己的配置里。
 */
import type { Context } from "whalelife";
import type { ChildProcess } from "node:child_process";
import { execFile, spawn, spawnSync } from "node:child_process";
import { closeSync, existsSync, openSync, readFileSync, readdirSync, readlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import { connect as netConnect, isIP } from "node:net";

/** 展示用字段：日常版宿主认识 displayName，上游宿主没有。类型上补一次，
 *  运行时原样传过去，不认识的宿主会忽略它，不影响工具本身。 */
declare module "whalelife" {
  interface ToolDefinition<Arguments = Record<string, unknown>, Result = unknown> {
    displayName?: string;
  }
}

const here = dirname(fileURLToPath(import.meta.url));
const pagePath = "/plugins/thinking-space/canvas/";
const actionPath = "/plugins/thinking-space/canvas/action";
const settingsPath = "/plugins/thinking-space/canvas/settings";
const chatLinkPath = "/plugins/thinking-space/canvas/chat-link";
const scriptName = "whalelife-workbench.cjs";

const DEFAULTS = {
  /**
   * 画布自己监听的端口。宿主端口不能和它一样。
   * 不给默认值：端口由用户在设置页显式填写，没填就不启动（原因见 README「端口」一节）。
   */
  port: 0,
  /** 空着就用插件目录里那份脚本。 */
  canvasScript: "",
  /** 思维空间停掉时，画布进程一起收掉。默认开。 */
  stopWithSpace: true,
  /** 本实例的归属标识：只用来认自己拉起来的画布，不进设置页。 */
  ownerToken: "",
  /**
   * 这个宿主自己的地址（例如 http://127.0.0.1:9270）。画布靠它连回宿主。
   * 不猜端口、不读宿主的 config/config.json：地址由用户在设置页确认一次。
   */
  upstreamUrl: "",
  /**
   * 画布监听的地址：127.0.0.1 只允许本机访问；填 0.0.0.0（或某块网卡 IP）才允许局域网访问。
   * NAS / Docker 里要让别的机器打开画布，就得填 0.0.0.0 并把端口映射出去。
   */
  bindHost: "127.0.0.1",
  /** 浏览器从别的机器访问画布时用的地址（如 http://192.168.1.10:9281）。留空用 http://127.0.0.1:<端口>/。 */
  publicUrl: "",
  /** 画布里聊天接到哪个会话：current 跟随主窗口 / session 固定一个 / none 不接入。 */
  chatLinkMode: "current" as "current" | "session" | "none",
  /** chatLinkMode=session 时用的会话 id。 */
  chatLinkSession: "",
  /** 画布聊天框从主会话同步多少条最近消息。默认 6。 */
  chatSyncLimit: 6,
  /** 画布/网页按钮触发的实跑用哪一档权限：宿主不传档位，只能由用户在这里给。 */
  /** undefined = 用户还没在这里给过；不归一成 ask，否则补 token 写盘时会把旧 full 冲掉。 */
  runPermission: undefined as "ask" | "full" | undefined,
};
type Config = typeof DEFAULTS;

/** 只收 http(s) 地址，存成不带结尾斜杠的形式；别的一律当空。 */
function normalizeUrl(value: unknown): string {
  const raw = typeof value === "string" ? value.trim() : "";
  if (!raw) return "";
  try {
    const url = new URL(raw);
    if (url.protocol !== "http:" && url.protocol !== "https:") return "";
    return (url.origin + url.pathname).replace(/\/+$/, "");
  } catch { return ""; }
}

/** 地址里的端口。没写端口就按协议默认值。 */
function portOf(value: string): number | null {
  try {
    const url = new URL(value);
    const port = Number(url.port || (url.protocol === "https:" ? 443 : 80));
    return Number.isInteger(port) && port > 0 && port <= 65535 ? port : null;
  } catch { return null; }
}

/** 地址里的子路径。宿主挂在 /review-prefix 这种前缀下时，转发必须带上它。 */
function pathOf(value: string): string {
  try { return new URL(value).pathname.replace(/\/+$/, ""); } catch { return ""; }
}

/** 只保留 http(s) 的 origin（协议 + 主机 + 端口），不带路径；不合法返回空串。 */
function normalizeOrigin(value: unknown): string {
  const raw = typeof value === "string" ? value.trim() : "";
  if (!raw) return "";
  try {
    const url = new URL(raw);
    if (url.protocol !== "http:" && url.protocol !== "https:") return "";
    return url.origin;
  } catch { return ""; }
}

/** 画布监听地址只收 IP 字面量（127.0.0.1 / 0.0.0.0 / :: / 网卡 IP）；空串按默认 127.0.0.1。 */
function normalizeBindHost(value: unknown): string {
  const raw = typeof value === "string" ? value.trim() : "";
  if (!raw) return DEFAULTS.bindHost;
  return isIP(raw) ? raw : "";
}

const IS_WINDOWS = process.platform === "win32";
const IS_LINUX = process.platform === "linux";

type PortListener = { listening: boolean; pid: number | null };

function sleep(ms: number): Promise<void> {
  return new Promise(done => setTimeout(done, ms));
}

/** 包一层 execFile：不经过 shell，带超时和输出上限，Windows / POSIX 行为一致。 */
function runCommand(cmd: string, args: string[], timeout = 5000): Promise<{ code: number; out: string; err: string }> {
  return new Promise((done) => {
    execFile(cmd, args, { windowsHide: true, timeout, maxBuffer: 256 * 1024 }, (error, stdout, stderr) => {
      const raw = (error as { code?: unknown } | null)?.code;
      const code = error ? (typeof raw === "number" ? raw : 1) : 0;
      done({ code, out: String(stdout ?? ""), err: String(stderr ?? "") });
    });
  });
}

/**
 * Linux：从 /proc/net/tcp{,6} 找到监听该端口的 socket inode。
 * 不依赖 ss / lsof / netstat —— 精简容器里这些工具常常没装，/proc 一定在。
 */
function linuxListenInodes(port: number): Set<string> {
  const inodes = new Set<string>();
  const portHex = port.toString(16).toUpperCase().padStart(4, "0");
  for (const name of ["/proc/net/tcp", "/proc/net/tcp6"]) {
    let text = "";
    try { text = readFileSync(name, "utf8"); } catch { continue; }
    for (const line of text.split("\n").slice(1)) {
      const cols = line.trim().split(/\s+/);
      if (cols.length < 10) continue;
      const local = cols[1].split(":");
      if (local.length !== 2) continue;
      // 0A = TCP_LISTEN；local[1] 是端口的大写十六进制
      if (cols[3] !== "0A" || local[1].toUpperCase() !== portHex) continue;
      if (cols[9] && cols[9] !== "0") inodes.add(cols[9]);
    }
  }
  return inodes;
}

/** Linux：遍历 /proc/<pid>/fd，把 socket inode 映射回 PID。读不到的进程直接跳过。 */
function linuxPidsForInodes(inodes: Set<string>): number[] {
  const pids: number[] = [];
  if (!inodes.size) return pids;
  let entries: string[];
  try { entries = readdirSync("/proc"); } catch { return pids; }
  for (const name of entries) {
    if (!/^\d+$/.test(name)) continue;
    let fds: string[];
    try { fds = readdirSync(`/proc/${name}/fd`); } catch { continue; }
    for (const fd of fds) {
      let link = "";
      try { link = readlinkSync(`/proc/${name}/fd/${fd}`); } catch { continue; }
      if (link.startsWith("socket:[") && inodes.has(link.slice(8, -1))) {
        pids.push(Number(name));
        break;
      }
    }
  }
  return pids;
}

/** Linux：命令行参数以 NUL 分隔，拼成空格分隔的一行。 */
function linuxCmdlineOf(pid: number): string {
  try { return readFileSync(`/proc/${pid}/cmdline`, "utf8").replace(/\0+/g, " ").trim(); } catch { return ""; }
}

/** 没有 lsof 时的兜底：试连一下本机回环端口，能连上就说明有人在听。 */
function probeLoopback(port: number, host: string): Promise<boolean> {
  return new Promise((done) => {
    const socket = netConnect({ host, port });
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      socket.removeAllListeners();
      socket.destroy();
      done(ok);
    };
    socket.setTimeout(400, () => finish(false));
    socket.once("connect", () => finish(true));
    socket.once("error", () => finish(false));
  });
}

function readLogTail(file: string, limit = 400): string {
  try {
    const text = readFileSync(file, "utf8").trim().replace(/\s*\n\s*/g, " / ");
    return text.length > limit ? "…" + text.slice(-limit) : text;
  } catch { return ""; }
}

function escape(value: unknown) {
  return String(value ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function html(title: string, body: string) {
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escape(title)}</title>
<style>
:root{--line:rgba(127,127,127,.28);--surface:rgba(127,127,127,.06);--ink:inherit}
body{margin:0;padding:28px 22px 60px;font:15px/1.6 -apple-system,"Segoe UI","Microsoft YaHei",sans-serif;max-width:860px;margin:0 auto}
h1{font-size:19px;margin:0 0 18px}
.panel{border:1px solid var(--line);border-radius:14px;padding:18px 20px;margin:0 0 14px;background:var(--surface)}
.panel>h2{margin:0 0 12px;padding-bottom:10px;font-size:15px;font-weight:700;border-bottom:1px solid var(--line)}
.badge{display:inline-block;margin-right:8px;padding:2px 10px;border:1px solid var(--line);border-radius:999px;font-size:12px}
.badge.warn{border-color:#c98;color:#a63}
.muted{opacity:.7;font-size:13px;line-height:1.7}
.hint-list{margin:6px 0 0}
.hint-list span{display:block;margin:0 0 3px}
.hint-list b{font-weight:600;opacity:.85}
.field{font-weight:600;font-size:14px;margin:16px 0 6px}
input[type=text],input[type=number]{width:100%;max-width:420px;padding:9px 11px;border:1px solid var(--line);border-radius:9px;background:transparent;color:inherit;font:inherit}
.check{display:flex;gap:8px;align-items:flex-start;margin:12px 0;font-size:14px}
button{padding:9px 18px;border-radius:9px;border:1px solid var(--line);background:transparent;color:inherit;font:inherit;font-weight:600;cursor:pointer}
button.primary{border-color:#4a8;color:#2a7}
.notice{padding:10px 12px;border:1px solid var(--line);border-radius:10px;margin:0 0 14px;font-size:14px}
.open-canvas{display:inline-flex;align-items:center;gap:6px;margin-left:10px;padding:10px 22px;border-radius:10px;background:#6158d9;color:#fff!important;text-decoration:none;font-weight:700;font-size:17px;letter-spacing:.02em;box-shadow:0 4px 14px rgba(97,88,217,.28)}
.open-canvas:hover{background:#4d45bd}
a{color:inherit}
</style></head><body><h1>${escape(title)}</h1>${body}</body></html>`;
}

function decodeOutput(raw: string): string {
  // PowerShell 5.1 往管道里写的是控制台代码页（中文机器是 GBK）。整段能严格解成
  // UTF-8 就说明是 UTF-8；解不成再按 GBK 回退。
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.from(raw, "utf8"));
    return text;
  } catch {
    try { return new TextDecoder("gbk").decode(Buffer.from(raw, "utf8")); } catch { return raw; }
  }
}

export async function apply(ctx: Context) {
  let cfg: Config = { ...DEFAULTS };
  const load = async () => {
    try {
      const saved = await ctx.config.read<Partial<Config>>("config.json");
      const port = Math.floor(Number(saved?.port));
      const script = typeof saved?.canvasScript === "string" ? saved.canvasScript.trim() : "";
      cfg = {
        port: Number.isInteger(port) && port > 0 && port <= 65535 ? port : 0,
        canvasScript: script,
        stopWithSpace: saved?.stopWithSpace !== false,
        ownerToken: typeof saved?.ownerToken === "string" ? saved.ownerToken.trim() : "",
        upstreamUrl: normalizeUrl(saved?.upstreamUrl),
        bindHost: normalizeBindHost(saved?.bindHost) || DEFAULTS.bindHost,
        publicUrl: normalizeOrigin(saved?.publicUrl),
        chatLinkMode: saved?.chatLinkMode === "session" || saved?.chatLinkMode === "none" ? saved.chatLinkMode : "current",
        chatLinkSession: typeof saved?.chatLinkSession === "string" && /^[A-Za-z0-9_-]{0,80}$/.test(saved.chatLinkSession) ? saved.chatLinkSession : "",
    chatSyncLimit: Number.isInteger(saved?.chatSyncLimit) && (saved!.chatSyncLimit as number) >= 1 && (saved!.chatSyncLimit as number) <= 200 ? (saved!.chatSyncLimit as number) : 6,
    runPermission: saved?.runPermission === "full" ? "full" : saved?.runPermission === "ask" ? "ask" : undefined,
      };
    } catch { /* 读不到就用默认 */ }
    // 归属标识要跨重载存活：重载后 canvasHostPid 没了，但进程还是这个实例拉起来的。
    if (!/^[0-9a-f]{8,32}$/.test(cfg.ownerToken)) {
      cfg.ownerToken = randomUUID().replace(/-/g, "").slice(0, 16);
      try { await ctx.config.save("config.json", cfg); } catch { /* 存不下就先用本次的 */ }
    }
  };
  await load();

  let canvasError: string | undefined;
  /** 这个实例亲手拉起来的画布，宿主退出时按它收。 */
  let canvasHostPid: number | null = null;
  /** 拉起来时留在手上的进程句柄：宿主停插件时会话只给 1 秒，靠它能立刻结束。 */
  let canvasChild: ChildProcess | null = null;
  /** 最近一次「命令行里的归属标识对得上」的 PID。句柄没了才用它兜底。 */
  let verifiedPid: number | null = null;

  // 脚本落成临时 .ps1 再 -File 执行：双引号里的 $ 不会被外层命令行先展开。
  function ps(script: string): Promise<{ code: number; out: string; err: string }> {
    const file = join(tmpdir(), `canvas-${randomUUID().slice(0, 12)}.ps1`);
    const body = "\uFEFF" + "$OutputEncoding=[Console]::OutputEncoding=[Text.Encoding]::UTF8\n" + script + "\n";
    try { writeFileSync(file, body, "utf8"); } catch (error) {
      return Promise.resolve({ code: 1, out: "", err: `写临时脚本失败：${error instanceof Error ? error.message : ""}` });
    }
    return new Promise((done) => {
      execFile("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", file],
        { windowsHide: true, timeout: 20000 },
        (error, stdout, stderr) => {
          try { unlinkSync(file); } catch { /* 临时文件删不掉不算失败 */ }
          const raw = (error as { code?: unknown } | null)?.code;
          const code = error ? (typeof raw === "number" ? raw : 1) : 0;
          done({ code, out: decodeOutput(String(stdout ?? "")), err: decodeOutput(String(stderr ?? "")) });
        });
    });
  }

  // ---- 跨平台：查端口占用 / 读命令行 --------------------------------------
  // Windows 仍然走 PowerShell（Get-NetTCPConnection / Win32_Process）；
  // Linux 直接读 /proc（不依赖 ss/lsof，精简容器里也能用）；macOS 等走 lsof/ps 兜底。

  /** 谁在监听 cfg.port。pid 为 null 表示有人在听但当前平台读不到它的 PID（权限不够等）。 */
  async function portListener(): Promise<PortListener> {
    if (!(cfg.port > 0)) return { listening: false, pid: null };
    if (IS_WINDOWS) {
      const result = await ps(`(Get-NetTCPConnection -LocalPort ${cfg.port} -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1).OwningProcess`);
      const pid = Number(result.out.trim());
      return Number.isInteger(pid) && pid > 0 ? { listening: true, pid } : { listening: false, pid: null };
    }
    if (IS_LINUX) {
      const inodes = linuxListenInodes(cfg.port);
      if (!inodes.size) return { listening: false, pid: null };
      const pids = linuxPidsForInodes(inodes);
      return { listening: true, pid: pids.length ? pids[0] : null };
    }
    // macOS / 其它 POSIX：优先 lsof；没有 lsof 就只探端口通不通，拿不到 PID。
    const lsof = await runCommand("lsof", ["-nP", `-iTCP:${cfg.port}`, "-sTCP:LISTEN", "-Fpc"]);
    if (/ENOENT/.test(lsof.err)) {
      const listening = (await probeLoopback(cfg.port, "127.0.0.1")) || (await probeLoopback(cfg.port, "::1"));
      return { listening, pid: null };
    }
    const found = /^p(\d+)$/m.exec(lsof.out);
    const pid = found ? Number(found[1]) : 0;
    return Number.isInteger(pid) && pid > 0 ? { listening: true, pid } : { listening: false, pid: null };
  }
  async function canvasPid(): Promise<number | null> {
    return (await portListener()).pid;
  }
  async function cmdlineOf(pid: number): Promise<string> {
    if (IS_WINDOWS) {
      const result = await ps(`(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}" -ErrorAction SilentlyContinue).CommandLine`);
      return result.out.trim();
    }
    if (IS_LINUX) return linuxCmdlineOf(pid);
    const result = await runCommand("ps", ["-p", String(pid), "-o", "command="]);
    return result.out.trim();
  }

  /** 从命令行里取归属标识。光比脚本名不够：两个实例跑的是同一个 whalelife-workbench.cjs。 */
  function claimOf(cmd: string): string {
    const found = /--owner\s+([0-9a-zA-Z_-]+)/.exec(cmd);
    return found ? found[1] : "";
  }

  /** 这个 PID 是不是本实例亲手拉起来的。PID 会被系统复用，所以每次都重读命令行。 */
  async function isOurs(pid: number): Promise<boolean> {
    if (!cfg.ownerToken) return false;
    const ok = claimOf(await cmdlineOf(pid)) === cfg.ownerToken;
    // 归属只在内部判断，对外只说「不是本实例启动的」，不转述进程参数。
    if (ok) verifiedPid = pid;
    else if (verifiedPid === pid) verifiedPid = null;
    return ok;
  }

  /** 画布要连的宿主端口：从用户填的地址里取，不去读宿主的 config.json。 */
  function upstreamPort(): number | null {
    return portOf(cfg.upstreamUrl);
  }

  /** 起画布之前先敲一下宿主：连不上就不起，免得画布起来后一直连不上。 */
  async function probeUpstream(url: string): Promise<boolean> {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 1500);
      try {
        await fetch(`${url}/api/status`, { signal: controller.signal, headers: { accept: "application/json" } });
        // 拿到响应就算宿主在：401/404 也是「有人在答」，只有连不上才是没在。
        return true;
      } finally { clearTimeout(timer); }
    } catch { return false; }
  }

  function locateScript(): string {
    if (cfg.canvasScript) return cfg.canvasScript;
    const beside = join(here, scriptName);
    if (existsSync(beside)) return beside;
    const inCanvas = join(here, "canvas", scriptName);
    if (existsSync(inCanvas)) return inCanvas;
    return "";
  }

  /** 设置页「前往画布」按钮的地址：填了 publicUrl 就用它，否则是本机回环。 */
  function canvasLink(): string {
    return (cfg.publicUrl || `http://127.0.0.1:${cfg.port || 0}`) + "/";
  }

  async function state() {
    const listener = await portListener();
    const pid = listener.pid;
    return {
      running: listener.listening,
      pid,
      owned: pid !== null ? await isOurs(pid) : false,
      port: cfg.port,
      portSet: cfg.port > 0,
      upstreamUrl: cfg.upstreamUrl,
      upstreamPort: upstreamPort(),
      bindHost: cfg.bindHost,
      publicUrl: cfg.publicUrl,
      link: canvasLink(),
      platform: process.platform,
      script: locateScript(),
      stopWithSpace: cfg.stopWithSpace,
      error: canvasError ?? null,
    };
  }

  async function start(): Promise<string> {
    const listener = await portListener();
    if (listener.listening) {
      if (listener.pid !== null && await isOurs(listener.pid)) {
        canvasHostPid = listener.pid;
        canvasError = undefined;
        return `画布已经在跑了（PID ${listener.pid}，端口 ${cfg.port}，本实例启动的）。`;
      }
      canvasError = listener.pid !== null
        ? `端口 ${cfg.port} 已经被占用（PID ${listener.pid}），但不是这个实例启动的画布，没有接管它。把端口改成别的，或者先自己把它停掉再启动。`
        : `端口 ${cfg.port} 已经被占用，但当前系统读不到占用进程的 PID，没法确认是不是这个实例的画布，没有接管它。把端口改成别的再试。`;
      return canvasError;
    }
    const script = locateScript();
    if (!script) { canvasError = "找不到画布脚本：插件目录里没有 " + scriptName + "，也没在设置里指定路径。"; return canvasError; }
    if (!existsSync(script)) { canvasError = `找不到脚本：${script}`; return canvasError; }
    if (!(cfg.port > 0)) {
      canvasError = "还没设画布端口：在下面的设置里填一个（例如 9281，不能和宿主端口相同）再启动。端口没有默认值，没填就不起画布。";
      return canvasError;
    }
    const upstream = upstreamPort();
    if (!cfg.upstreamUrl || upstream === null) {
      canvasError = "还没设宿主地址：在下面的设置里填这台宿主的地址（例如 http://127.0.0.1:9270）再启动。地址没配就不起画布，免得连到别的实例上。";
      return canvasError;
    }
    if (upstream === cfg.port) {
      canvasError = `画布端口 ${cfg.port} 不能和宿主端口相同，把画布端口改成别的再启动。`;
      return canvasError;
    }
    if (!(await probeUpstream(cfg.upstreamUrl))) {
      canvasError = `连不上宿主：${cfg.upstreamUrl}。确认宿主在跑、地址和端口没填错，改完再启动。`;
      return canvasError;
    }
    const logFile = join(tmpdir(), `whalelife-canvas-${process.pid}-${cfg.port}.log`);
    let child: ChildProcess;
    try {
      const args = [script, "--port", String(cfg.port), "--host", cfg.bindHost,
        "--upstream-url", cfg.upstreamUrl, "--upstream-path", pathOf(cfg.upstreamUrl),
        "--owner", cfg.ownerToken, "--parent-pid", String(process.ppid)];
      if (cfg.publicUrl) {
        try { args.push("--allow-host", new URL(cfg.publicUrl).hostname); } catch { /* load/save 时已校验 */ }
      }
      // 子进程的 stdout/stderr 落到临时日志里：起不来时把日志尾带回来，不用再登机器翻。
      let fd: number | undefined;
      try { fd = openSync(logFile, "w"); } catch { fd = undefined; }
      try {
        // --parent-pid 给脚本自己兜底：宿主被硬杀时插件来不及收尾，画布发现自己成了孤儿就退出。
        child = spawn(process.execPath, args, {
          cwd: dirname(script), detached: true,
          stdio: fd === undefined ? "ignore" : ["ignore", fd, fd], windowsHide: true,
        });
      } finally {
        if (fd !== undefined) { try { closeSync(fd); } catch { /* 已关 */ } }
      }
      child.unref();
      canvasChild = child;
      canvasHostPid = child.pid ?? null;
      const owner = canvasHostPid;
      child.once("exit", () => {
        if (canvasChild === child) canvasChild = null;
        if (canvasHostPid === owner) { canvasHostPid = null; verifiedPid = null; }
      });
    } catch (error) {
      canvasError = `拉不起来：${error instanceof Error ? error.message : ""}`;
      return canvasError;
    }
    let exited: number | NodeJS.Signals | null = null;
    for (let i = 0; i < 24; i += 1) {
      await sleep(250);
      const now = await portListener();
      if (now.listening) {
        const pid = now.pid ?? child.pid ?? null;
        if (pid !== null) canvasHostPid = pid;
        canvasError = undefined;
        return `画布起来了（PID ${pid ?? "未知"}，端口 ${cfg.port}，监听 ${cfg.bindHost}，连宿主 ${upstream}）。`;
      }
      if (child.exitCode !== null || child.signalCode !== null) { exited = child.exitCode ?? child.signalCode; break; }
    }
    const tail = readLogTail(logFile);
    const why = exited !== null
      ? `脚本已退出（${typeof exited === "number" ? "退出码 " + exited : "信号 " + exited}）。`
      : "脚本已经拉起，但 6 秒内没等到端口。";
    canvasError = `${why}${tail ? " 输出：" + tail : " 日志文件：" + logFile}`;
    return canvasError;
  }

  async function stop(): Promise<string> {
    const listener = await portListener();
    if (!listener.listening) { canvasHostPid = null; canvasError = undefined; return "本来就没在跑。"; }
    const pid = listener.pid;
    if (pid === null) {
      canvasError = `端口 ${cfg.port} 上有进程在监听，但当前系统读不到它的 PID（可能属于别的用户），没法核对归属，没有动它。`;
      return canvasError;
    }
    if (!(await isOurs(pid))) {
      canvasError = `端口 ${cfg.port} 上的进程（PID ${pid}）不是这个实例启动的画布，没有动它。`
        + `是另一个实例的画布就去那个实例里停；是你自己开的就手动结束。`;
      return canvasError;
    }
    if (IS_WINDOWS) {
      await ps(`taskkill /PID ${pid} /F | Out-Null`);
    } else {
      // POSIX：先 SIGTERM，等一会儿；还占着端口再 SIGKILL（不依赖 taskkill / lsof）。
      try { process.kill(pid, "SIGTERM"); } catch { /* 已经退了 */ }
      for (let i = 0; i < 10; i += 1) {
        await sleep(150);
        if (!(await portListener()).listening) break;
      }
      if ((await portListener()).listening) {
        try { process.kill(pid, "SIGKILL"); } catch { /* 已经退了 */ }
        for (let i = 0; i < 10; i += 1) {
          await sleep(150);
          if (!(await portListener()).listening) break;
        }
      }
    }
    if ((await portListener()).listening) { canvasError = `停不下来（PID ${pid}）。`; return canvasError; }
    canvasHostPid = null;
    canvasError = undefined;
    return `画布已停（PID ${pid}）。`;
  }

  // 跟着思维空间走：父插件停 → 宿主先停子插件 → 这里把画布进程一起收掉。
  //
  // 这一段的预算只有 1 秒：宿主 plugin-process.ts 的 stopTimeoutMs 默认 1000，
  // 超时直接 SIGKILL 子插件，清理函数里剩下的话一句都跑不到。以前在这里用
  // PowerShell 查一次命令行要 0.4–0.6 秒，机器一忙就超时 —— 画布就成了孤儿，
  // 端口一直占着。所以收尾只做快事，一次进程查询都不做。
  function kill(pid: number) {
    try {
      if (IS_WINDOWS) {
        spawnSync("taskkill", ["/PID", String(pid), "/F"], { windowsHide: true, stdio: "ignore", timeout: 400 });
      } else {
        // 收尾预算只有 1 秒：先发 SIGTERM；250ms 后还活着再补一刀 SIGKILL。
        // 定时器 unref，不拖住插件退出；就算宿主在这之前 SIGKILL 了插件，SIGTERM 也已经发出去了。
        try { process.kill(pid, "SIGTERM"); } catch { return; }
        setTimeout(() => { try { process.kill(pid, "SIGKILL"); } catch { /* 已经退了 */ } }, 250).unref?.();
      }
    } catch { /* 已经退了就算了 */ }
  }

  ctx.effect(() => () => {
    if (!cfg.stopWithSpace) return;
    const child = canvasChild;
    const pid = canvasHostPid;
    const verified = verifiedPid;
    canvasChild = null;
    canvasHostPid = null;
    verifiedPid = null;
    // 句柄还在：这就是本进程 spawn 出来的那个进程。Windows 在句柄没关之前不会
    // 复用这个 PID，所以不必再读命令行核对归属，直接结束最快也最准。
    if (child && child.exitCode === null && child.pid) { kill(child.pid); return; }
    // 句柄没了（插件重载过，画布还在跑）：只杀本进程确实核对过归属的那个 PID。
    if (pid && pid === verified) kill(pid);
  });

  ctx.tools.register({
    name: "canvas_status", displayName: "看画布状态", danger: "safe",
    description: "查思维画布在不在跑：端口、监听地址、PID、连的是哪个宿主端口、脚本路径、是否随思维空间一起停。只读。",
    schema: { type: "object", properties: {}, additionalProperties: false },
    async run() { return { status: "ok", ...(await state()) }; },
  });

  ctx.tools.register({
    name: "canvas_start", displayName: "启动画布", danger: "ask",
    description: "拉起思维画布的 node 进程：端口、监听地址、宿主地址都取插件设置；起不来时带回子进程输出/退出码。",
    schema: { type: "object", properties: {}, additionalProperties: false },
    async run() { const note = await start(); return { status: canvasError ? "failed" : "ok", note, ...(await state()) }; },
  });

  ctx.tools.register({
    name: "canvas_stop", displayName: "停止画布", danger: "ask",
    description: "停掉本实例拉起来的画布进程。归属对不上就拒绝，不误杀别的实例或本地别的服务。",
    schema: { type: "object", properties: {}, additionalProperties: false },
    async run() { const note = await stop(); return { status: canvasError ? "failed" : "ok", note, ...(await state()) }; },
  });

  function panel(current: Awaited<ReturnType<typeof state>>, note: string) {
    return html("思维画布", `${note ? `<p class="notice">${escape(note)}</p>` : ""}
<section class="panel">
  <h2>状态</h2>
  <p><span class="badge${current.running ? "" : " warn"}">${current.running ? (current.pid !== null ? `运行中 · PID ${current.pid}` : "运行中") : "没在跑"}</span><span class="badge${current.portSet ? "" : " warn"}">端口 ${current.portSet ? current.port : "没设"}</span><span class="badge">监听 ${escape(current.bindHost)}</span><span class="badge">连宿主 ${current.upstreamUrl || "没设"}</span>${current.running ? `<span class="badge${current.owned ? "" : " warn"}">${current.owned ? "本实例启动" : "别的实例/外部进程"}</span>` : ""}</p>
  <p class="muted">画布是独立的 node 脚本，开机不会自己起来。要用的时候点启动，不用了点停止。${current.error ? `上次出错：${escape(current.error)}` : ""}</p>
  <p class="muted">脚本：<code>${escape(current.script || "（没找到）")}</code></p>
  <p>
    <form method="post" action="${actionPath}" style="display:inline-flex;margin:0"><input type="hidden" name="action" value="start"><button class="primary" type="submit">启动画布</button></form>
    <form method="post" action="${actionPath}" style="display:inline-flex;margin:0 0 0 10px"><input type="hidden" name="action" value="stop"><button type="submit">停止</button></form>
    ${current.running ? `<a class="open-canvas" href="${escape(current.link)}" target="_blank" rel="noopener">前往画布 →</a>` : ""}
  </p>
</section>
<section class="panel">
  <h2>设置</h2>
  <form method="post" action="${settingsPath}">
    <div class="field">画布端口</div>
    <input type="number" name="port" min="1024" max="65535" required value="${current.portSet ? current.port : ""}" placeholder="例如 9281">
    <p class="muted" style="margin-top:6px">必填，没有默认值。不能和宿主端口相同，改完要重启画布才生效。</p>

    <div class="field">宿主地址</div>
    <input type="text" name="upstreamUrl" id="upstreamUrl" value="${escape(cfg.upstreamUrl)}" placeholder="http://127.0.0.1:9270">
    <p class="muted" style="margin-top:6px">画布连回哪个宿主，写成 http://主机:端口。第一次打开这个页面会自动填上当前地址，确认一下再保存；改了这里画布要重启才生效。</p>

    <div class="field">画布监听地址</div>
    <input type="text" name="bindHost" value="${escape(cfg.bindHost)}" placeholder="127.0.0.1">
    <p class="muted" style="margin-top:6px">默认 127.0.0.1 只允许本机访问。要让局域网里别的设备打开（NAS / Docker 部署要这样用），填 0.0.0.0 并把端口映射出去；也可以填某块网卡的 IP。改完要重启画布才生效。</p>

    <div class="field">画布外部访问地址</div>
    <input type="text" name="publicUrl" value="${escape(cfg.publicUrl)}" placeholder="http://192.168.1.10:9281">
    <p class="muted" style="margin-top:6px">可选。用别的设备在浏览器里打开画布时填这里，比如 http://NAS的IP:画布端口；「前往画布」按钮和访问校验都用它。留空就用 http://127.0.0.1:画布端口/。改完要重启画布才生效。</p>

    <div class="field">画布脚本路径</div>
    <input type="text" name="canvasScript" value="${escape(cfg.canvasScript)}">
    <p class="muted" style="margin-top:6px">留空就用插件目录里的 ${scriptName}。只有想换成别处的副本时才填。</p>

    <label class="check" style="margin-top:18px"><input type="checkbox" name="stopWithSpace"${current.stopWithSpace ? " checked" : ""}><span>思维空间停掉时，画布一起收掉</span></label>
    <p class="muted">默认勾。勾着时停用思维空间会顺手停掉画布进程；不勾就各停各的，画布会一直挂到宿主退出或你手动停。</p>

    <div class="field">画布按钮实跑时用哪一档权限</div>
    <select name="runPermission" id="run-permission">
      <option value=""${cfg.runPermission ? "" : " selected"}>未设置（沿用升级前那份旧值）</option>
      <option value="ask"${cfg.runPermission === "ask" ? " selected" : ""}>ask（缺省，需要审批的工具会失败）</option>
      <option value="full"${cfg.runPermission === "full" ? " selected" : ""}>full（认可「在画布上亲手点实跑」等同本会话同意）</option>
    </select>
    <p class="muted hint-list">
      <span><b>为什么要在这里给</b>：宿主传给插件的会话里不带权限档位，插件自己也不抬。这一档是你在配置里显式给出的。</span>
      <span><b>ask</b>：M0 没有审批流，实跑会在第一个需要确认的工具处停下并报「需要审批」。</span>
      <span><b>full</b>：画布和网页按钮发出的实跑、续跑，每一步都按这一档走；不会因此把别的入口也放开。</span>
      <span>改完不用重启，下一次实跑就生效。</span>
    </p>

    <div class="field">画布里的聊天接到哪个会话</div>
    <select name="chatLinkMode" id="chat-link-mode">
      <option value="current"${cfg.chatLinkMode === "current" ? " selected" : ""}>跟随主窗口当前会话</option>
      <option value="session"${cfg.chatLinkMode === "session" ? " selected" : ""}>固定接一个会话</option>
      <option value="none"${cfg.chatLinkMode === "none" ? " selected" : ""}>不接入（不读上文、不写历史）</option>
    </select>
    <p class="muted hint-list">
      <span><b>跟随</b>：画布里说的话等于在主窗口当前会话里说，历史、记忆、上下文共用。</span>
      <span><b>固定接一个会话</b>：下面这份列表才生效，画布一直写进那一个，主窗口切走也不跟着变。</span>
      <span><b>不接入</b>：不写历史、不记记忆，每次从零开始，翻不到刚才聊过什么。</span>
    </p>
    <div class="field" style="margin-top:14px">聊天框同步多少条最近消息</div>
    <input type="number" name="chatSyncLimit" min="1" max="200" value="${cfg.chatSyncLimit}" style="width:120px">
    <p class="muted" style="margin-top:6px">画布聊天框打开时会从主会话拉这么多条最近消息垫底。默认 6，越小越干净，越大越能接上前情。</p>
    <select name="chatLinkSession" id="chat-link-session" data-saved="${escape(cfg.chatLinkSession)}" style="margin-top:8px">
      <option value="${escape(cfg.chatLinkSession)}">${escape(cfg.chatLinkSession || "— 先选一个会话 —")}</option>
    </select>

    <p style="margin-top:16px"><button class="primary" type="submit">保存设置</button></p>
  </form>
  <script>(function(){var i=document.getElementById("upstreamUrl");if(i&&!i.value)i.value=location.origin;})();</script>
  <script>
  (function () {
    var mode = document.getElementById("chat-link-mode");
    var row = document.getElementById("chat-link-session");
    if (!mode || !row) return;
    var saved = row.getAttribute("data-saved") || "";
    function sync() { row.style.display = mode.value === "session" ? "" : "none"; }
    mode.addEventListener("change", sync);
    sync();
    fetch("/api/session/list", { credentials: "same-origin", cache: "no-store" })
      .then(function (r) { return r.json(); })
      .then(function (d) {
        var items = (d && d.items) || [];
        var keep = null, sorted = items.slice().sort(function (a, b) {
          return String(b.updatedAt || "").localeCompare(String(a.updatedAt || ""));
        });
        row.innerHTML = "";
        row.appendChild(new Option("— 先选一个会话 —", ""));
        sorted.forEach(function (it) {
          if (!it || typeof it.id !== "string") return;
          var label = String(it.name || it.id).slice(0, 40) + " · " + it.id;
          var opt = new Option(label, it.id, false, it.id === saved);
          if (it.id === saved) keep = opt;
          row.appendChild(opt);
        });
        if (saved && !keep) row.appendChild(new Option(saved + "（已不在列表）", saved, true, true));
        else if (saved) row.value = saved;
        sync();
      })
      .catch(function () {});
  })();
  </script>
</section>`);
  }

  ctx.web.page(pagePath, async (req: any, res: any) => {
    try {
      const note = String(new URL(req.url ?? "/", "http://local").searchParams.get("note") ?? "");
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
      res.end(panel(await state(), note));
    } catch (error) {
      res.writeHead(503, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
      res.end(html("思维画布", `<p>暂时读不到画布状态：${escape(error instanceof Error ? error.message : "")}</p>`));
    }
  }, { title: "思维画布", settings: true });

  ctx.web.api(actionPath, async (req: any, res: any) => {
    let note = "";
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const raw = Buffer.concat(chunks).toString("utf8");
      const form = new URLSearchParams(raw);
      note = form.get("action") === "stop" ? await stop() : await start();
    } catch (error) {
      note = `没做成：${error instanceof Error ? error.message : ""}`;
    }
    res.writeHead(303, { Location: pagePath + "?note=" + encodeURIComponent(note) });
    res.end();
  });

  ctx.web.api(settingsPath, async (req: any, res: any) => {
    let note = "";
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const form = new URLSearchParams(Buffer.concat(chunks).toString("utf8"));
      const rawPort = Math.floor(Number(form.get("port")));
      if (!(Number.isInteger(rawPort) && rawPort >= 1024 && rawPort <= 65535)) {
        note = "画布端口要填 1024–65535 之间的整数，这次没存。端口没有默认值。";
        res.writeHead(303, { Location: pagePath + "?note=" + encodeURIComponent(note) });
        res.end();
        return;
      }
      const nextPort = rawPort;
      const script = String(form.get("canvasScript") ?? "").trim().slice(0, 500);
      const stopWithSpace = form.get("stopWithSpace") === "on";
      const rawUrl = String(form.get("upstreamUrl") ?? "").trim();
      const nextUrl = normalizeUrl(rawUrl);
      if (rawUrl && !nextUrl) {
        note = "宿主地址要写成 http://主机:端口 的形式，这次没存。";
        res.writeHead(303, { Location: pagePath + "?note=" + encodeURIComponent(note) });
        res.end();
        return;
      }
      if (nextUrl && portOf(nextUrl) === nextPort) {
        note = "画布端口不能和宿主端口相同，这次没存。";
        res.writeHead(303, { Location: pagePath + "?note=" + encodeURIComponent(note) });
        res.end();
        return;
      }
      const rawBind = String(form.get("bindHost") ?? "").trim() || DEFAULTS.bindHost;
      const nextBindHost = normalizeBindHost(rawBind);
      if (!nextBindHost) {
        note = "画布监听地址要填 IP 地址（例如 127.0.0.1 或 0.0.0.0），这次没存。";
        res.writeHead(303, { Location: pagePath + "?note=" + encodeURIComponent(note) });
        res.end();
        return;
      }
      const rawPublic = String(form.get("publicUrl") ?? "").trim();
      const nextPublicUrl = rawPublic ? normalizeOrigin(rawPublic) : "";
      if (rawPublic && !nextPublicUrl) {
        note = "画布外部访问地址要写成 http://主机:端口 的形式，这次没存。";
        res.writeHead(303, { Location: pagePath + "?note=" + encodeURIComponent(note) });
        res.end();
        return;
      }
      const modeRaw = String(form.get("chatLinkMode") ?? "current");
      const nextMode: Config["chatLinkMode"] = modeRaw === "session" || modeRaw === "none" ? modeRaw : "current";
      const sessionRaw = String(form.get("chatLinkSession") ?? "").trim().slice(0, 80);
      const nextChatSession = /^[A-Za-z0-9_-]{0,80}$/.test(sessionRaw) ? sessionRaw : "";
      const rawLimit = Math.floor(Number(form.get("chatSyncLimit")));
      const nextSyncLimit = Number.isInteger(rawLimit) && rawLimit >= 1 && rawLimit <= 200 ? rawLimit : 6;
      const permRaw = form.get("runPermission");
      const nextRunPermission: Config["runPermission"] = permRaw === "full" ? "full" : permRaw === "ask" ? "ask" : undefined;
      cfg = { port: nextPort, canvasScript: script, stopWithSpace, ownerToken: cfg.ownerToken, upstreamUrl: nextUrl,
        bindHost: nextBindHost, publicUrl: nextPublicUrl,
        chatLinkMode: nextMode, chatLinkSession: nextChatSession, chatSyncLimit: nextSyncLimit, runPermission: nextRunPermission };
      // 未设置时不写这个键：JSON.stringify 会丢掉 undefined，磁盘上就不会凭空多出一个 ask。
      await ctx.config.save("config.json", cfg);
      note = "设置存下了。端口改动要重启画布才生效。";
    } catch (error) {
      note = `没存成：${error instanceof Error ? error.message : ""}`;
    }
    res.writeHead(303, { Location: pagePath + "?note=" + encodeURIComponent(note) });
    res.end();
  });

  // 画布前端读这个，决定聊天接到哪个会话。只回模式和会话 id。
  ctx.web.page(chatLinkPath, async (_req: any, res: any) => {
    res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
    res.end(JSON.stringify({ ok: true, mode: cfg.chatLinkMode, sessionId: cfg.chatLinkSession, syncLimit: cfg.chatSyncLimit, runPermission: cfg.runPermission ?? "" }));
  }, { title: "画布聊天接哪个会话", navigation: false });

  ctx.logger.info(`思维画布：端口 ${cfg.port || "（没设）"}，监听 ${cfg.bindHost}，连宿主 ${cfg.upstreamUrl || "（没设）"}，随思维空间停止 ${cfg.stopWithSpace ? "开" : "关"}`);
}
