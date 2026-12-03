import { Type, type Static } from "typebox";

const limits = { prompt: 240, label: 12, optionLabel: 60, description: 160 } as const;
const option = Type.Object({
  label: Type.String({ minLength: 1, maxLength: limits.optionLabel, description: "Short, distinct choice label" }),
  description: Type.Optional(Type.String({ maxLength: limits.description, description: "One-line summary of the trade-off" })),
  preview: Type.Optional(Type.String({ description: "Markdown shown below the choices in Pi; not included in the Moshi card" })),
}, { additionalProperties: false });

export const questionnaireSchema = Type.Object({
  questions: Type.Array(Type.Object({
    id: Type.String({ pattern: "^[A-Za-z0-9_-]{1,32}$", description: "Unique ID within this batch, e.g. q1" }),
    label: Type.String({ minLength: 1, maxLength: limits.label, description: "Short topic for the question tab" }),
    prompt: Type.String({ minLength: 1, maxLength: limits.prompt, description: "A clear question; put longer context in a preview or document" }),
    options: Type.Array(option, { minItems: 1, description: "Explicit single-choice options. Include an alternative where useful." }),
  }, { additionalProperties: false }), { minItems: 1, maxItems: 4 }),
}, { additionalProperties: false });

export type QuestionnaireInput = Static<typeof questionnaireSchema>;
// The renderer and v1 adapter use the normalized question shape, not tool arguments.
export type Question = { header: string; question: string; options: Static<typeof option>[] };
export type Answer = { questionIndex: number; kind: "option"; answer: string };

function validLine(text: string): boolean {
  return text.trim().length > 0 && !/[\p{Cc}\p{Zl}\p{Zp}]/u.test(text);
}

export function validationError(questions: QuestionnaireInput["questions"]): string | undefined {
  if (!questions.length) return "no_questions";
  if (questions.length > 4) return "too_many_questions";
  if (new Set(questions.map(({ id }) => id)).size !== questions.length) return "duplicate_id";
  const prompts = new Set<string>();
  for (const [i, q] of questions.entries()) {
    for (const field of ["prompt", "label"] as const) {
      if (Array.from(q[field]).length > limits[field]) return `Question ${i + 1} ${field} exceeds ${limits[field]} characters.`;
      if (!validLine(q[field])) return `Question ${i + 1} ${field} must be a non-blank single line.`;
    }
    const prompt = q.prompt.trim().toLowerCase();
    if (prompts.has(prompt)) return "duplicate_question";
    prompts.add(prompt);
    if (!q.options.length) return "empty_options";
    const labels = new Set<string>();
    for (const [j, o] of q.options.entries()) {
      for (const field of ["label", "description"] as const) {
        const value = o[field];
        if (value === undefined || (field === "description" && value === "")) continue;
        const limit = field === "label" ? limits.optionLabel : limits.description;
        if (Array.from(value).length > limit) return `Question ${i + 1} option ${j + 1} ${field} exceeds ${limit} characters.`;
        if (!validLine(value)) return `Question ${i + 1} option ${j + 1} ${field} must be a non-blank single line.`;
      }
      // The label is also the answer and the Moshi matching key; don't rewrite it.
      if (o.label !== o.label.trim()) return `Question ${i + 1} option ${j + 1} label must not start or end with whitespace.`;
      const label = o.label.toLowerCase();
      if (labels.has(label)) return "duplicate_option_label";
      labels.add(label);
    }
  }
}
