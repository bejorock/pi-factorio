import { Type, type Static } from "typebox";

const limits = { question: 240, header: 12, label: 60, description: 160 } as const;
const option = Type.Object({
  label: Type.String({ minLength: 1, maxLength: limits.label, description: "Short, distinct choice label" }),
  description: Type.Optional(Type.String({ maxLength: limits.description, description: "One-line summary of the trade-off" })),
  preview: Type.Optional(Type.String({ description: "Markdown shown below the choices in Pi; not included in the Moshi card" })),
}, { additionalProperties: false });

const question = Type.Object({
  question: Type.String({ minLength: 1, maxLength: limits.question, description: "A clear question; put longer context in a preview or document" }),
  header: Type.String({ minLength: 1, maxLength: limits.header, description: "Short topic for the question tab" }),
  options: Type.Array(option, { minItems: 1, description: "Explicit single-choice options. Include an alternative where useful." }),
}, { additionalProperties: false });

export const questionnaire = Type.Object({
  questions: Type.Array(question, { minItems: 1, maxItems: 4 }),
}, { additionalProperties: false });

export const nativeQuestionnaire = Type.Object({
  questions: Type.Array(Type.Object({
    id: Type.String({ pattern: "^[A-Za-z0-9_-]{1,32}$", description: "Unique ID within this batch, e.g. q1" }),
    label: question.properties.header,
    prompt: question.properties.question,
    options: question.properties.options,
  }, { additionalProperties: false }), { minItems: 1, maxItems: 4 }),
}, { additionalProperties: false });

export type Question = Static<typeof question>;
export type Answer = { questionIndex: number; kind: "option"; answer: string };

function validLine(text: string): boolean {
  return text.trim().length > 0 && !/[\p{Cc}\p{Zl}\p{Zp}]/u.test(text);
}

export function validationError(questions: Question[]): string | undefined {
  if (!questions.length) return "no_questions";
  if (questions.length > 4) return "too_many_questions";
  const prompts = new Set<string>();
  for (const [i, q] of questions.entries()) {
    for (const field of ["question", "header"] as const) {
      if (Array.from(q[field]).length > limits[field]) return `Question ${i + 1} ${field} exceeds ${limits[field]} characters.`;
      if (!validLine(q[field])) return `Question ${i + 1} ${field} must be a non-blank single line.`;
    }
    const prompt = q.question.trim().toLowerCase();
    if (prompts.has(prompt)) return "duplicate_question";
    prompts.add(prompt);
    if (!q.options.length) return "empty_options";
    const labels = new Set<string>();
    for (const [j, o] of q.options.entries()) {
      for (const field of ["label", "description"] as const) {
        const value = o[field];
        if (value === undefined || (field === "description" && value === "")) continue;
        if (Array.from(value).length > limits[field]) return `Question ${i + 1} option ${j + 1} ${field} exceeds ${limits[field]} characters.`;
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
