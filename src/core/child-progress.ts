export type ChildProgress =
  | { kind: "starting" | "provider" | "generating" | "human" | "supervisor" | "retrying" | "compacting" | "processing" | "finishing" }
  | { kind: "tool"; name?: string };

export function childProgressLabel(progress: ChildProgress): string {
  switch (progress.kind) {
    case "starting": return "Starting";
    case "provider": return "Waiting for provider";
    case "generating": return "Generating response";
    case "human": return "Waiting for human";
    case "supervisor": return "Waiting for supervisor";
    case "retrying": return "Retrying provider";
    case "compacting": return "Compacting context";
    case "processing": return "Processing tool result";
    case "finishing": return "Finishing";
    case "tool": return progress.name ? `Running tool: ${progress.name}` : "Running tool";
  }
}
