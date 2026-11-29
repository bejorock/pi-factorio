import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { registerAsk } from "../../src/features/ask/index.ts";
import { forwardAttachedAsk, startChild } from "./forward.ts";

export default function parentDemo(pi: ExtensionAPI): void {
  const ask = registerAsk(pi);
  let running = false;
  pi.registerCommand("factorio-rpc-demo", {
    description: "Forward one offline child question to this Pi session",
    async handler(_args, ctx) {
      if (running) return;
      running = true;
      let childDir: string | undefined;
      try {
        childDir = await mkdtemp(join(tmpdir(), "factorio-child-demo-"));
        const received = await forwardAttachedAsk(startChild(childDir), (input, signal) => ask(input, ctx, signal));
        ctx.ui.notify(received === undefined ? "Demo ended without a selection." : `Child received: ${received}`, "info");
      } finally {
        running = false;
        if (childDir) await rm(childDir, { recursive: true, force: true });
      }
    },
  });
}
