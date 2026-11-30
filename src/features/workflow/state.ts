import { createHash } from "node:crypto";
import { dirname, join, resolve } from "node:path";
import { Worker } from "node:worker_threads";
import { Type } from "typebox";
import type { ParentTool } from "../../core/tool-bridge.ts";
import { workflowJson } from "./journal-json.ts";

const keyPattern = /^[A-Za-z0-9_.:/-]{1,128}$/;
const validKey = (value: unknown): value is string => typeof value === "string" && keyPattern.test(value);
export const WORKFLOW_STATE_ACTIVITY = "workflow_state";
export type StateReceipt = { found: false } | { found: true; value: unknown };
export interface WorkflowState {
  execute(id: string, input: unknown, signal?: AbortSignal, frontier?: number): Promise<unknown>;
  position(signal?: AbortSignal): Promise<number>;
  lookup(id: string, hash: string, signal?: AbortSignal): Promise<StateReceipt>;
  close(): Promise<void>;
}

export function normalizeStateInput(input: unknown): string {
  const raw: unknown = JSON.parse(workflowJson(input, true));
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("Workflow state expects an operation object.");
  const { op, key, prefix, after, limit, expectedRevision, value, ...extra } = raw as Record<string, unknown>;
  if (Object.keys(extra).length) throw new Error("Unknown workflow state field.");
  if (op === "list") {
    if (key !== undefined || expectedRevision !== undefined || value !== undefined || (prefix !== undefined && prefix !== "" && !validKey(prefix))
      || (after !== undefined && !validKey(after)) || (limit !== undefined && (!Number.isInteger(limit) || Number(limit) < 1 || Number(limit) > 64))) {
      throw new Error("Invalid workflow state list arguments.");
    }
    return JSON.stringify({ op, prefix: prefix ?? "", after, limit: limit ?? 32 });
  }
  if (!validKey(key) || prefix !== undefined || after !== undefined || limit !== undefined) throw new Error("Invalid workflow state key or arguments.");
  if (op === "get" && expectedRevision === undefined && value === undefined) return JSON.stringify({ op, key });
  if ((op !== "set" && op !== "delete") || (expectedRevision !== undefined && expectedRevision !== null && (!Number.isSafeInteger(expectedRevision) || Number(expectedRevision) < 1))
    || (op === "set" ? value === undefined : value !== undefined)) throw new Error("Invalid workflow state mutation arguments.");
  if (value !== undefined && Buffer.byteLength(JSON.stringify(value)) > 16 * 1024) throw new Error("Workflow state values are limited to 16 KiB.");
  return JSON.stringify({ op, key, expectedRevision, value });
}

export function hashStateInput(input: unknown): string {
  return createHash("sha256").update(normalizeStateInput(input)).digest("hex");
}

export function createWorkflowStateTool(state: WorkflowState, key: string, attempt: number, lifetime: AbortSignal): ParentTool {
  let call = 0;
  return {
    name: WORKFLOW_STATE_ACTIVITY,
    description: "Private state for this workflow run. get uses key; set uses key and JSON value; delete uses key; list accepts prefix/after/limit. Mutations optionally take expectedRevision (null = absent).",
    parameters: Type.Object({ op: Type.Union([Type.Literal("get"), Type.Literal("set"), Type.Literal("delete"), Type.Literal("list")]),
      key: Type.Optional(Type.String()), value: Type.Optional(Type.Unknown()), expectedRevision: Type.Optional(Type.Union([Type.Integer(), Type.Null()])),
      prefix: Type.Optional(Type.String()), after: Type.Optional(Type.String()), limit: Type.Optional(Type.Integer()) }, { additionalProperties: false }),
    async invoke(input, signal) {
      try {
        const value = await state.execute(`agent/${key}/${attempt}/${++call}`, input, AbortSignal.any([signal, lifetime]));
        return { result: { content: [{ type: "text", text: JSON.stringify(value) }], details: {} }, isError: false };
      } catch (error) {
        return { result: { content: [{ type: "text", text: error instanceof Error ? error.message : "Workflow state failed." }], details: {} }, isError: true };
      }
    },
  };
}

export async function openWorkflowState(sessionFile: string, sessionId: string, runId: string, create: boolean, runDirectory?: string): Promise<WorkflowState> {
  if (!/^[a-f0-9-]{36}$/.test(runId) || !sessionFile || !sessionId) throw new Error("Invalid workflow state identity.");
  const identity = createHash("sha256").update(JSON.stringify([resolve(sessionFile), sessionId, runId])).digest("hex");
  const directory = runDirectory ?? join(dirname(sessionFile), ".factorio-workflow-state");
  const worker = new Worker(new URL("./state-worker.mjs", import.meta.url), {
    workerData: { directory, path: join(directory, runDirectory ? "state.sqlite" : `${identity}.sqlite`), create, identity },
    execArgv: [],
  });
  let closed = false;
  let sequence = 0;
  const pending = new Map<number, { resolve(value: StateReceipt): void; reject(reason: Error): void; aborted?: AbortSignal; timer: NodeJS.Timeout }>();
  const fail = (message: string) => {
    closed = true;
    for (const request of pending.values()) { clearTimeout(request.timer); request.reject(new Error(message)); }
    pending.clear();
  };
  let termination: Promise<number> | undefined;
  const stop = () => termination ??= worker.terminate();
  worker.on("error", () => { fail("Workflow state service failed; check durable receipts before retrying."); });
  worker.on("exit", () => { fail("Workflow state service closed; check durable receipts before retrying."); });
  try {
    await new Promise<void>((resolve, reject) => {
      const rejectOpen = () => reject(new Error("Could not open private workflow state. Missing or invalid state is not recreated."));
      const timer = setTimeout(rejectOpen, 5_000);
      worker.once("error", rejectOpen);
      worker.once("exit", rejectOpen);
      worker.once("message", ({ ready }) => { if (ready === true) resolve(); else rejectOpen(); });
      worker.once("message", () => clearTimeout(timer));
      worker.once("exit", () => clearTimeout(timer));
    });
  } catch (error) { await stop(); throw error; }
  worker.on("message", ({ serial, result, error }) => {
    const request = pending.get(serial);
    if (!request) return;
    pending.delete(serial);
    clearTimeout(request.timer);
    if (error) request.reject(new Error(error));
    else if (request.aborted?.aborted) request.reject(new Error("Workflow state call was cancelled; a committed write is not undone."));
    else request.resolve(result);
  });
  function request(id: string, hash: string, input: string | undefined, signal?: AbortSignal, frontier?: number, position = false): Promise<StateReceipt> {
    signal?.throwIfAborted();
    if (!/^[A-Za-z0-9_./:-]{1,256}$/.test(id)) throw new Error("Invalid workflow state operation ID.");
    if (closed) throw new Error("Workflow state is closed.");
    if (pending.size >= 32) throw new Error("Workflow state queue is full.");
    if (!/^[a-f0-9]{64}$/.test(hash)) throw new Error("Invalid workflow state request hash.");
    const serial = ++sequence;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        fail("Workflow state service timed out; check durable receipts before retrying.");
        void stop();
      }, 10_000);
      pending.set(serial, { resolve, reject, aborted: signal, timer });
      worker.postMessage({ serial, id, hash, input: input === undefined ? undefined : JSON.parse(input), lookup: input === undefined, frontier, position });
    });
  }
  return {
    async execute(id, input, signal, frontier) {
      const normalized = normalizeStateInput(input);
      const receipt = await request(id, createHash("sha256").update(normalized).digest("hex"), normalized, signal, frontier);
      if (!receipt.found) throw new Error("Workflow state transaction returned no receipt.");
      return receipt.value;
    },
    async position(signal) {
      const receipt = await request("position", "0".repeat(64), undefined, signal, undefined, true);
      if (!receipt.found || typeof receipt.value !== "number") throw new Error("Workflow state could not read its committed position.");
      return receipt.value;
    },
    async lookup(id, hash, signal) { return request(id, hash, undefined, signal); },
    async close() { fail("Workflow state is closed; a committed write is not undone."); await stop(); },
  };
}
