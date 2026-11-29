import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerAsk } from "../../src/features/ask/index.ts";
import { demonstration } from "./question.ts";

export default function childExtension(pi: ExtensionAPI): void {
  const ask = registerAsk(pi);
  pi.registerCommand("factorio-rpc-demo-child", {
    description: "Ask a fixed question without calling a model",
    async handler(_args, ctx) {
      if (ctx.mode !== "rpc") throw new Error("This fixture only runs in RPC mode.");
      const result = await ask(demonstration, ctx);
      ctx.ui.notify(result.details.answers[0]?.answer ?? "cancelled", "info");
    },
  });
}
