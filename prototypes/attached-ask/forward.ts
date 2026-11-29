import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { fileURLToPath } from "node:url";
import type { registerAsk } from "../../src/features/ask/index.ts";
import { demonstration } from "./question.ts";

const fixture = fileURLToPath(new URL("./child.ts", import.meta.url));
const cli = fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent/rpc-entry"));

export function startChild(cwd: string): ChildProcessWithoutNullStreams {
  return spawn(process.execPath, [cli, "--offline", "--no-session", "--no-extensions", "--no-tools",
    "--no-skills", "--no-themes", "--no-prompt-templates", "--no-context-files", "-e", fixture], {
    cwd, env: { ...process.env, PI_CODING_AGENT_DIR: cwd }, stdio: "pipe",
  });
}

type Questionnaire = ReturnType<typeof registerAsk>;
type Ask = (input: Parameters<Questionnaire>[0], signal: AbortSignal) => ReturnType<Questionnaire>;

async function* readRecords(child: ChildProcessWithoutNullStreams) {
  let remainder = "";
  for await (const chunk of child.stdout.setEncoding("utf8")) {
    remainder += chunk;
    let lf: number;
    while ((lf = remainder.indexOf("\n")) !== -1) {
      if (lf > 64 * 1024) throw new Error("Oversized Pi RPC record.");
      const line = remainder.slice(0, lf);
      remainder = remainder.slice(lf + 1);
      if (line.trim()) {
        const record: unknown = JSON.parse(line);
        if (typeof record !== "object" || record === null || Array.isArray(record)) {
          throw new Error("Invalid Pi RPC record.");
        }
        yield record as Record<string, unknown>;
      }
    }
    if (remainder.length > 64 * 1024) throw new Error("Oversized Pi RPC record.");
  }
  if (remainder) throw new Error("Incomplete Pi RPC record.");
}

// Own this one child's pipes until they close. No events carry request data or replies.
export async function forwardAttachedAsk(child: ChildProcessWithoutNullStreams, ask: Ask): Promise<string | undefined> {
  const lifetime = new AbortController();
  const abort = () => lifetime.abort();
  const closed = new Promise<void>((resolve) => child.once("close", () => resolve()));
  child.once("exit", abort);
  child.once("error", abort);
  child.stdin.on("error", abort);
  child.stdout.once("end", abort);
  child.stderr.resume();

  let timer: NodeJS.Timeout | undefined;
  const deadline = () => {
    clearTimeout(timer);
    timer = setTimeout(() => child.kill("SIGKILL"), 5000);
  };
  const send = (record: object) => child.stdin.write(JSON.stringify(record) + "\n");
  let sentReply = false;
  let answer: string | undefined;
  deadline();
  try {
    send({ type: "prompt", id: "demo", message: "/factorio-rpc-demo-child" });
    for await (const record of readRecords(child)) {
      if (lifetime.signal.aborted) break;
      if (record.type === "response" && record.id === "demo" && record.success !== true) {
        throw new Error("Pi child rejected the demo command.");
      }
      if (record.type !== "extension_ui_request") continue;
      if (record.method === "select" && !sentReply) {
        const { id, title, options } = record;
        // The demo is intentionally limited to the fixture, not every child UI request.
        const [question] = demonstration.questions;
        if (typeof id !== "string" || !id || title !== `${question.question} (1/1)` || !Array.isArray(options)
          || options.length !== question.options.length
          || !question.options.every(({ label }, i) => label === options[i])) {
          throw new Error("Unexpected question from Pi child.");
        }
        clearTimeout(timer);
        const result = await ask(demonstration, lifetime.signal);
        if (lifetime.signal.aborted) return undefined;
        answer = result.details.answers[0]?.answer;
        sentReply = true;
        deadline();
        send({ type: "extension_ui_response", id, ...(answer === undefined ? { cancelled: true } : { value: answer }) });
      } else if (record.method === "notify" && sentReply) {
        if (record.message !== (answer ?? "cancelled")) throw new Error("Pi child did not receive the expected reply.");
        return answer;
      }
    }
    throw new Error(sentReply ? "Pi child did not confirm the reply." : "Pi child exited before asking a question.");
  } finally {
    abort();
    child.stdin.end();
    deadline();
    await closed;
    clearTimeout(timer);
  }
}
