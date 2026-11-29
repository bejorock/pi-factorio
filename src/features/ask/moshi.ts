import { lstatSync } from "node:fs";
import { createConnection } from "node:net";
import { homedir } from "node:os";
import { join, basename } from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { Question } from "./questions.ts";

function findSocket(): string | undefined {
  const override = process.env.MOSHI_SOCKET_PATH;
  if (process.platform === "win32") return override ?? "\\\\.\\pipe\\moshi-hook";
  const paths = override ? [override] : process.platform === "darwin"
    ? [join(homedir(), "Library", "Application Support", "Moshi", "moshi-hook.sock")]
    : [
        ...(process.env.XDG_RUNTIME_DIR ? [join(process.env.XDG_RUNTIME_DIR, "moshi-hook.sock")] : []),
        ...(process.getuid ? [`/run/user/${process.getuid()}/moshi-hook.sock`] : []),
        "/tmp/moshi-hook.sock",
      ];
  const uid = process.getuid?.();
  // In particular, don't send question content to another user's socket in /tmp.
  return paths.find((path) => {
    try {
      const entry = lstatSync(path);
      return entry.isSocket() && entry.uid === uid;
    } catch { return false; }
  });
}

function send(path: string, envelope: object): Promise<void> {
  const payload = `${JSON.stringify(envelope)}\n`;
  return new Promise((resolve) => {
    const socket = createConnection({ path });
    const finish = () => {
      clearTimeout(timer);
      socket.destroy();
      resolve();
    };
    const timer = setTimeout(finish, 250);
    // Discard any acknowledgement. There is intentionally no remote-answer reader.
    socket.resume();
    socket.once("error", finish);
    socket.once("close", finish);
    socket.once("connect", () => socket.end(payload));
  });
}

function clipPreview(preview: string): string {
  const limit = 8192;
  if (Buffer.byteLength(preview) <= limit) return preview;
  let bytes = 0;
  let prefix = "";
  for (const char of preview) {
    bytes += Buffer.byteLength(char);
    if (bytes > limit - Buffer.byteLength("…")) break;
    prefix += char;
  }
  return `${prefix}…`;
}

function terminalIdentity() {
  const env = process.env;
  return {
    terminalKind: env.HERDR_ENV === "1" ? "herdr" : env.TMUX ? "tmux" : env.ZELLIJ ? "zellij" : undefined,
    herdrPane: env.HERDR_PANE_ID,
    herdrSession: env.HERDR_SESSION,
    herdrWorkspaceId: env.HERDR_WORKSPACE_ID,
    herdrTabId: env.HERDR_TAB_ID,
    tmuxPane: env.TMUX_PANE,
    tmuxSocket: env.TMUX?.split(",")[0],
    zellijSession: env.ZELLIJ_SESSION_NAME,
    zellijPane: env.ZELLIJ_PANE_ID,
  };
}

// Follow pi-workflow's native Moshi framing, separate from Factorio's metadata-only bus.
export function createMoshiCard(ctx: ExtensionContext, toolUseId: string, questions: Question[]) {
  if (process.env.FACTORIO_MOSHI_ASK !== "1" || process.env.PI_SUBAGENT_CHILD === "1") return;
  const path = findSocket();
  if (!path) return;
  let opened: Promise<void> | undefined;
  let closed = false;
  const base = {
    type: "session.update", source: "pi", sessionId: ctx.sessionManager.getSessionId(),
    transcriptPath: ctx.sessionManager.getSessionFile(), cwd: ctx.cwd, projectName: basename(ctx.cwd),
    modelName: ctx.model?.id, ...terminalIdentity(),
  };
  const prompt = { kind: "question", toolUseId };
  const publish = (event: object) => send(path, { ...base, requestedAt: new Date().toISOString(), ...event });
  return {
    open() {
      if (closed || opened) return;
      opened = Promise.resolve().then(() => publish({
        eventName: "QuestionAsked", category: "approval_required", toolName: "ask",
        title: "Pi has a question", subtitle: "Answer in terminal", message: questions[0]?.question,
        interactivePrompt: { ...prompt, questions: questions.map(({ question, header, options }) => ({
          question, header, multiSelect: false,
          options: options.map(({ label, description, preview }) => ({ label, description, preview: preview && clipPreview(preview) })),
        })) },
      })).catch(() => {});
    },
    async close() {
      if (closed) return;
      closed = true;
      if (!opened) return;
      await opened;
      await Promise.resolve().then(() => publish({ eventName: "QuestionResolved", interactivePrompt: prompt })).catch(() => {});
    },
  };
}
