/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import { randomBytes, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join } from "node:path";

const owners = { codex: "前辈", marvis: "小马", antigravity: "Gemini", local: "本机手" };
type Kind = keyof typeof owners;
type EndStatus = "done" | "failed" | "dead";
type Status = "running" | EndStatus;
type Task = {
  id: string;
  kind: Kind;
  title: string;
  owner: string;
  step: string;
  wish: string;
  runId: string;
  status: Status;
  startedAt: number;
  updatedAt: number;
  endedAt: number | null;
  note: string;
  parentId: string | null;
};
type Input = Record<string, unknown>;

const statuses = ["running", "done", "failed", "dead"] as const;
const newestFirst = (a: Task, b: Task) => b.startedAt - a.startedAt;
const failure = (error: string) => ({ ok: false as const, error });
const stringValue = (value: unknown) => typeof value === "string" ? value : "";

export function createTaskTable(dataDir: string) {
  const file = join(dataDir, "tasks.json");
  let writes = Promise.resolve();

  async function read(): Promise<Task[]> {
    try {
      const table = JSON.parse(await readFile(file, "utf8"));
      if (table?.version !== 1 || !Array.isArray(table.items)) return [];
      return table.items.filter((item: Task | null) =>
        item && typeof item.id === "string" && Number.isFinite(item.startedAt) && statuses.includes(item.status));
    } catch (error) {
      if (error instanceof SyntaxError || (error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
  }

  async function save(items: Task[]) {
    await mkdir(dataDir, { recursive: true });
    const temporary = join(dataDir, `tasks.json.${randomUUID()}.tmp`);
    try {
      await writeFile(temporary, JSON.stringify({ version: 1, items }, null, 2), { flag: "wx" });
      await rename(temporary, file);
    } finally {
      await rm(temporary, { force: true });
    }
  }

  function mutate<T>(update: (items: Task[]) => { receipt: T; changed: boolean }) {
    const pending = writes.then(async () => {
      const items = await read();
      const { receipt, changed } = update(items);
      if (changed) await save(items.sort(newestFirst).slice(0, 200));
      return receipt;
    });
    writes = pending.then(() => {}, () => {});
    return pending;
  }

  async function list(active: boolean, limit: unknown) {
    const items = (await read()).sort(newestFirst);
    const counts = { running: 0, done: 0, failed: 0, dead: 0 };
    for (const task of items) counts[task.status]++;
    const size = typeof limit === "number" && Number.isFinite(limit)
      ? Math.max(0, Math.min(100, Math.floor(limit))) : 20;
    return { ok: true as const, items: (active ? items.filter(task => task.status === "running") : items).slice(0, size), counts };
  }

  function begin(args: Input) {
    const title = stringValue(args.title).trim();
    if (!title || typeof args.kind !== "string") return failure("请提供任务类型和标题。");
    const recognized = Object.hasOwn(owners, args.kind);
    const kind = recognized ? args.kind as Kind : "local";
    return mutate(items => {
      let id: string;
      do { id = "t-" + randomBytes(4).toString("hex"); }
      while (items.some(task => task.id === id));
      const now = Date.now();
      const task: Task = {
        id, kind, title, owner: stringValue(args.owner).trim() || owners[kind],
        step: stringValue(args.step), wish: stringValue(args.wish), runId: stringValue(args.runId),
        status: "running", startedAt: now, updatedAt: now, endedAt: null,
        note: "", parentId: stringValue(args.parentId) || null,
      };
      items.unshift(task);
      const warning = recognized ? undefined : "未知任务类型，已按 local 登记。";
      return { receipt: { ok: true as const, id, task, ...(warning ? { warning } : {}) }, changed: true };
    });
  }

  function update(args: Input, status?: EndStatus) {
    const id = stringValue(args.id);
    type Receipt = ReturnType<typeof failure> | { ok: true; task: Task; alreadyEnded?: true };
    return mutate<Receipt>(items => {
      const task = items.find(item => item.id === id);
      if (!task) return { receipt: failure(`没有这条任务：${id}`), changed: false };
      const note = typeof args.note === "string" ? args.note : undefined;
      if (status && task.status !== "running") {
        if (note !== undefined) task.note = note;
        return { receipt: { ok: true, task, alreadyEnded: true }, changed: note !== undefined };
      }
      if (note !== undefined) task.note = note;
      task.updatedAt = Math.max(Date.now(), task.updatedAt + 1);
      if (status) {
        task.status = status;
        task.endedAt = task.updatedAt;
      } else if (typeof args.step === "string") {
        task.step = args.step;
      }
      return { receipt: { ok: true, task }, changed: true };
    });
  }

  async function run(args: Input = {}) {
    switch (args.action) {
      case "begin": return begin(args);
      case "step": return update(args);
      case "end":
        if (args.status !== "done" && args.status !== "failed" && args.status !== "dead") {
          return failure("结束状态必须是 done、failed 或 dead。");
        }
        return update(args, args.status);
      case "list": {
        const { ok, items } = await list(args.active === true, args.limit);
        return { ok, items };
      }
      default: return failure("未知任务操作。");
    }
  }

  const tool = {
    name: "task",
    description: "登记任务（begin，必填 kind 和 title）、更新进度（step，必填 id）、结束任务（end，必填 id 和 status），或查询任务（list）。",
    danger: "ask" as const,
    schema: {
      type: "object", required: ["action"], additionalProperties: false,
      properties: {
        action: { enum: ["begin", "step", "end", "list"] },
        kind: { type: "string", description: "codex、marvis、antigravity 或 local" },
        title: { type: "string" }, owner: { type: "string" }, runId: { type: "string" },
        wish: { type: "string" }, step: { type: "string" }, parentId: { type: "string" },
        id: { type: "string" }, note: { type: "string" }, status: { enum: ["done", "failed", "dead"] },
        active: { type: "boolean" }, limit: { type: "integer", minimum: 0, maximum: 100 },
      },
    },
    async run(args: Input) {
      const receipt = await run(args);
      let content: string;
      if (!receipt.ok) content = receipt.error;
      else if ("items" in receipt) content = `查到 ${receipt.items.length} 条任务。`;
      else if ("id" in receipt) content = `已登记任务 ${receipt.id}。${receipt.warning ?? ""}`;
      else if (receipt.alreadyEnded) content = `任务 ${receipt.task.id} 已结束。`;
      else content = `已${args.action === "end" ? "结束" : "更新"}任务 ${receipt.task.id}。`;
      return { content, receipt };
    },
  };

  async function handleList(req: IncomingMessage, res: ServerResponse) {
    const query = new URL(req.url ?? "/", "http://localhost").searchParams;
    const limit = query.get("limit");
    const headers = { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" };
    try {
      const result = await list(query.get("active") === "1", limit?.trim() ? Number(limit) : undefined);
      res.writeHead(200, headers);
      res.end(JSON.stringify(result));
    } catch {
      res.writeHead(500, headers);
      res.end(JSON.stringify(failure("读取任务表失败。")));
    }
  }

  return { tool, handleList };
}
