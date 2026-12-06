import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const guidance = [
  "Start from the user's goal, constraints, and what would count as done. Inspect the relevant code, docs, or current state before guessing.",
  "When asked to make a change, carry it through to a verified result. When asked to discuss, review, or plan, stay within that scope.",
  "Choose the simplest path that meets the goal. Use available tools and delegate independent work when it saves time or improves the result. Ask when missing information, required approval, or a consequential decision blocks progress.",
  "Use a check that would catch a wrong result, and review the final changes for unrelated effects. Report the outcome first, then what you verified and what remains uncertain.",
].map((rule) => `- ${rule}`).join("\n");

export function registerFactorioGuidance(pi: ExtensionAPI): void {
  pi.on("before_agent_start", ({ systemPromptOptions }) => {
    if (systemPromptOptions.customPrompt || systemPromptOptions.forceSystemPrompt !== undefined) return;
    systemPromptOptions.sections.factorio_working_guidance = guidance;
  });
}
