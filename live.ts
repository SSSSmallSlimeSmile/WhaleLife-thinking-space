/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import { open, readFile, readdir, stat } from "node:fs/promises";
import { join } from "node:path";

type LiveOptions = {
  tasksPath: string;
  executionsDir: string;
  sessionsDir: string;
  /** codex 插件的 data/runs：每次运行一个目录，meta.json 里有 started / ended / pid。 */
  codexRunsDir: string;
  /** codex 插件的 data/live：marvis / antigravity 这类同步调用的临时登记，跑完就删。 */
  agentsDir: string;
  now: number;
};

type LiveItem = {
  id: string;
  kind: "dispatched" | "tool" | "model";
  executor: string;
  title: string;
  startedAt: number;
  updatedAt: number;
  stale: boolean;
};

type Archive = { path: string; name: string; mtime: number };
const SESSION_LIMIT = 3;
const LINE_LIMIT = 200;
const STALE_MS = 300_000;

function parse(text: string) {
  try { return JSON.parse(text); } catch { return undefined; }
}

function timestamp(value: unknown, fallback: number): number {
  const at = typeof value === "string" ? Date.parse(value) : value;
  return typeof at === "number" && Number.isFinite(at) ? at : fallback;
}

function executorFor(tool: string, args: unknown): string {
  if (tool === "mcp_call" && /marvis_run|agent\.run/.test(JSON.stringify(args) ?? "")) return "marvis";
  if (tool === "codex_run" || tool === "codex_tail") return "codex";
  if (tool === "antigravity_run") return "antigravity";
  if (tool.startsWith("hands_")) return "hands";
  return "self";
}

async function readTasks(path: string, now: number): Promise<LiveItem[]> {
  const raw = await readFile(path, "utf8").catch(error => {
    if (error.code === "ENOENT") return "";
    throw error;
  });
  const table = parse(raw);
  if (!Array.isArray(table?.items)) return [];
  const items: LiveItem[] = [];
  for (const task of table.items) {
    if (task?.status !== "running" || typeof task.id !== "string" || !task.id) continue;
    const startedAt = timestamp(task.startedAt, now);
    const updatedAt = timestamp(task.lastHeartbeat, timestamp(task.updatedAt, startedAt));
    items.push({
      id: task.id, kind: "dispatched",
      executor: typeof task.owner === "string" && task.owner.trim() ? task.owner : "self",
      title: typeof task.title === "string" ? task.title : task.id,
      startedAt, updatedAt, stale: now - updatedAt > STALE_MS,
    });
  }
  return items;
}

async function recentSessions(dir: string) {
  const entries = await readdir(dir, { withFileTypes: true }).catch(error => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  const sessions: { name: string; files: Archive[]; mtime: number }[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const sessionDir = join(dir, entry.name);
    const files: Archive[] = [];
    const children = await readdir(sessionDir, { withFileTypes: true }).catch(() => []);
    for (const child of children) {
      if (!child.isFile() || !child.name.endsWith(".jsonl")) continue;
      const path = join(sessionDir, child.name);
      const info = await stat(path).catch(() => undefined);
      if (info?.isFile()) files.push({ path, name: child.name, mtime: info.mtimeMs });
    }
    files.sort((a, b) => b.mtime - a.mtime || a.name.localeCompare(b.name));
    if (files.length) sessions.push({ name: entry.name, files, mtime: files[0].mtime });
  }
  return sessions.sort((a, b) => b.mtime - a.mtime || a.name.localeCompare(b.name)).slice(0, SESSION_LIMIT);
}

async function tailLines(path: string, limit: number): Promise<string[]> {
  const file = await open(path, "r");
  try {
    let offset = (await file.stat()).size;
    let newlines = 0;
    const chunks: Buffer[] = [];
    while (offset > 0 && newlines <= limit) {
      const size = Math.min(offset, 64 * 1024);
      offset -= size;
      const buffer = Buffer.allocUnsafe(size);
      const { bytesRead } = await file.read(buffer, 0, size, offset);
      const chunk = buffer.subarray(0, bytesRead);
      for (const byte of chunk) if (byte === 10) newlines++;
      chunks.push(chunk);
    }
    const lines = Buffer.concat(chunks.reverse()).toString("utf8").split(/\r?\n/);
    if (lines.at(-1) === "") lines.pop();
    return lines.slice(-limit);
  } finally {
    await file.close();
  }
}

function pendingItems(lines: string[], session: string, archive: Archive, now: number) {
  const tools = new Map<string, LiveItem>();
  const models = new Map<string, LiveItem>();
  for (const line of lines) {
    const row = parse(line);
    const data = row?.data ?? {};
    if (row?.kind === "finish") {
      tools.clear();
      models.clear();
    } else if (row?.kind === "tool_start" || row?.kind === "tool_result") {
      if (typeof data.call !== "string" || !data.call) continue;
      if (row.kind === "tool_result") {
        tools.delete(data.call);
        continue;
      }
      const tool = typeof data.tool === "string" ? data.tool : "";
      const at = timestamp(row.ts, archive.mtime);
      tools.set(data.call, {
        id: data.call, kind: "tool", title: tool, executor: executorFor(tool, data.arguments),
        startedAt: at, updatedAt: at, stale: now - at > STALE_MS,
      });
    } else if (row?.kind === "model_start" || row?.kind === "model_result") {
      const key = JSON.stringify([data.round ?? null, data.retry ?? null]);
      if (row.kind === "model_result") {
        models.delete(key);
        continue;
      }
      const at = timestamp(row.ts, archive.mtime);
      models.set(key, {
        id: `model:${session}/${archive.name}:${key}`, kind: "model", title: "模型在想", executor: "self",
        startedAt: at, updatedAt: at, stale: now - at > STALE_MS,
      });
    }
  }
  return [...tools.values(), ...models.values()];
}

/** 进程还在不在。EPERM 表示存在但没权限碰，也算活着。 */
function alive(pid: unknown): boolean {
  if (typeof pid !== "number" || !Number.isFinite(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (error: any) { return error?.code === "EPERM"; }
}

function short(text: unknown, limit: number): string {
  const s = typeof text === "string" ? text.replace(/\s+/g, " ").trim() : "";
  return s.length > limit ? s.slice(0, limit) + "…" : s;
}

/** codex_run 是后台派发，工具调用本身立刻返回，档案里也配不出「还没完成的调用」。
 *  所以直接读它自己的 runs 目录：ended 没写、pid 还活着，就是在跑。 */
async function readCodexRuns(dir: string, now: number): Promise<LiveItem[]> {
  const entries = await readdir(dir, { withFileTypes: true }).catch(error => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  const items: LiveItem[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const raw = await readFile(join(dir, entry.name, "meta.json"), "utf8").catch(() => "");
    const meta = parse(raw);
    if (!meta || typeof meta.id !== "string" || !meta.id) continue;
    if (typeof meta.ended === "number") continue;
    // 先看进程。pid 活着就是在跑 —— codex exec -o 起手就建一份空的 last.txt，
    // 拿「last.txt 存在」当收尾信号会把正在跑的误判成跑完（真实踩过）。
    if (typeof meta.pid === "number") {
      if (!alive(meta.pid)) continue;
    } else {
      // 没 pid 才退回看产物：last.txt 有正文 = 收尾了。
      const finished = await stat(join(dir, entry.name, "last.txt")).catch(() => undefined);
      if (finished && finished.size > 0) continue;
      // 也没正文：按 meta.json 的新鲜度兜底，五分钟没动静就当残留。
      const info = await stat(join(dir, entry.name, "meta.json")).catch(() => undefined);
      if (!info || now - info.mtimeMs > STALE_MS) continue;
    }
    const startedAt = timestamp(meta.started, now);
    items.push({
      id: "codex:" + meta.id, kind: "dispatched", executor: "codex",
      title: short(meta.prompt, 80) || entry.name,
      startedAt, updatedAt: now, stale: false,
    });
  }
  return items;
}

/** marvis_run / antigravity_run 是同步等结果，中途不落盘。codex 插件起手写一条登记，结束删掉。 */
async function readAgents(dir: string, now: number): Promise<LiveItem[]> {
  const entries = await readdir(dir, { withFileTypes: true }).catch(error => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  const items: LiveItem[] = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
    const raw = await readFile(join(dir, entry.name), "utf8").catch(() => "");
    const row = parse(raw);
    if (!row || typeof row.id !== "string" || !row.id) continue;
    const startedAt = timestamp(row.started, now);
    items.push({
      id: "agent:" + row.id, kind: "dispatched",
      executor: typeof row.kind === "string" && row.kind.trim() ? row.kind.trim() : "agent",
      title: short(row.title, 80) || "派出去的活",
      startedAt, updatedAt: now, stale: false,
    });
  }
  return items;
}

/** 同一个人、几乎同一时刻的两条登记，是同一件事的两个来源：
 *  event_dispatch 自己写任务表，codex 插件又为 marvis/antigravity 写一条临时登记。
 *  合并成一条，保留任务表那条（id 以 t- 开头，能带 step / wish）。 */
const canonicalExec = (name: string) => (
  { "小马": "marvis", "前辈": "codex", "Gemini": "antigravity", "本机手": "hands", "勘": "self", "勘·跑": "hands", "勘·想": "self" } as Record<string, string>
)[name] ?? name;

function collapse(items: LiveItem[]): LiveItem[] {
  // 本机手跑 event_dispatch 这一格的时候，被派出去的那条已经在列表里了，别重复显示两张卡。
  const wrappers = items.filter(item => item.executor === "self" && /^event_dispatch$/.test(item.title));
  const dispatched = items.filter(item => item.kind === "dispatched");
  const kept: LiveItem[] = [];
  for (const item of items) {
    const same = kept.find(other =>
      canonicalExec(other.executor) === canonicalExec(item.executor) &&
      Math.abs(other.startedAt - item.startedAt) < 3000);
    if (!same) { kept.push(item); continue; }
    const keepTaskRow = same.id.startsWith("t-") || item.id.startsWith("t-");
    const winner = keepTaskRow === same.id.startsWith("t-") ? same : item;
    kept[kept.indexOf(same)] = winner;
  }
  return kept.filter(item => !wrappers.includes(item) ||
    !dispatched.some(other => Math.abs(other.startedAt - item.startedAt) < 10_000));
}

export async function buildLive({ tasksPath, executionsDir, codexRunsDir, agentsDir, now }: LiveOptions): Promise<{ items: LiveItem[] }> {
  const [tasks, codex, agents, sessions] = await Promise.all([
    readTasks(tasksPath, now),
    readCodexRuns(codexRunsDir, now),
    readAgents(agentsDir, now),
    recentSessions(executionsDir),
  ]);
  const items = new Map<string, LiveItem>();
  for (const item of [...tasks, ...codex, ...agents]) if (!items.has(item.id)) items.set(item.id, item);
  for (const session of sessions) {
    let remaining = LINE_LIMIT;
    for (const archive of session.files) {
      if (remaining === 0) break;
      const lines = await tailLines(archive.path, remaining).catch(() => []);
      remaining -= lines.length;
      for (const item of pendingItems(lines, session.name, archive, now)) {
        if (!items.has(item.id)) items.set(item.id, item);
      }
    }
  }
  return { items: collapse([...items.values()]).sort((a, b) => b.startedAt - a.startedAt) };
}
