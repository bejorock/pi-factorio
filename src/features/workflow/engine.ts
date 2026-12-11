import { WORKFLOW_SUBAGENT } from "./tool-api.ts";

export interface ActivityRequest {
  readonly sequence: number;
  readonly name: string;
  readonly input: unknown;
  readonly phase?: string;
}

/** Dispatch settles only once the activity has finished, including cancellation cleanup. */
export type ActivityDispatcher = (request: ActivityRequest, signal: AbortSignal) => unknown;

export interface WorkflowContext {
  readonly activity: (name: string, input: unknown) => Promise<unknown>;
  readonly signal: AbortSignal;
}

export type WorkflowScript<Input, Output> = (
  input: Input,
  context: WorkflowContext,
) => Output | PromiseLike<Output>;

export type WorkflowResult<Output> =
  | { status: "completed"; value: Output }
  | { status: "failed"; error: unknown }
  | { status: "cancelled"; reason: unknown };

export interface WorkflowOptions {
  readonly dispatch: ActivityDispatcher;
  readonly dispatchAgent?: ActivityDispatcher;
  readonly signal?: AbortSignal;
  readonly getActivityPhase?: () => string | undefined;
}

/** In-process orchestration for trusted scripts; cancellation is cooperative. */
export async function runWorkflow<Input, Output>(
  script: WorkflowScript<Input, Output>,
  input: Input,
  { dispatch, dispatchAgent, signal: externalSignal, getActivityPhase }: WorkflowOptions,
): Promise<WorkflowResult<Output>> {
  const controller = new AbortController();
  const signal = externalSignal ? AbortSignal.any([externalSignal, controller.signal]) : controller.signal;
  if (signal.aborted) return { status: "cancelled", reason: signal.reason };

  const pending = new Set<Promise<unknown>>();
  let open = true;
  let sequence = 0;
  let agentSequence = 0;

  const activity: WorkflowContext["activity"] = (name, input) => {
    if (!open) return Promise.reject(new Error("Workflow context is no longer active."));
    if (signal.aborted) return Promise.reject(signal.reason);
    if (typeof name !== "string" || !name.trim()) return Promise.reject(new Error("Activity name is required."));
    const agent = name === WORKFLOW_SUBAGENT;
    const phase = getActivityPhase?.();
    const request = { sequence: agent ? ++agentSequence : ++sequence, name, input, ...(phase === undefined ? {} : { phase }) };

    // Register before dispatching, including when the adapter might throw synchronously.
    const call = Promise.resolve().then(async () => {
      signal.throwIfAborted();
      try {
        if (!agent) return await dispatch(request, signal);
        if (!dispatchAgent) throw new Error("tools.subagent requires the workflow's agent dispatcher.");
        return await dispatchAgent(request, signal);
      } finally {
        signal.throwIfAborted();
      }
    });
    pending.add(call);
    const remove = () => { pending.delete(call); };
    // Observe rejection even if the script forgot to await the call; the caller still sees it.
    void call.then(remove, remove);
    return call;
  };

  let result: WorkflowResult<Output>;
  try {
    const value = await script(input, { activity, signal });
    signal.throwIfAborted();
    if (pending.size) throw new Error("Workflow returned with pending activities; await them before returning.");
    result = { status: "completed", value };
  } catch (error) {
    result = signal.aborted ? { status: "cancelled", reason: signal.reason } : { status: "failed", error };
  }

  open = false;
  if (result.status !== "completed") {
    controller.abort(result.status === "failed" ? result.error : result.reason);
    await Promise.allSettled(pending);
  }
  return result;
}
