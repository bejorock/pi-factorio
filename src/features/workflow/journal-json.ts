export const WORKFLOW_JOURNAL_RECORD_BYTES = 64 * 1024;

/** Encode bounded JSON data without invoking getters or toJSON. */
export function workflowJson(value: unknown, strict = false): string {
  const stack = new Set<object>();
  let nodes = 0;
  let stringUnits = 0;
  const quote = (text: string) => {
    stringUnits += text.length;
    if (stringUnits > WORKFLOW_JOURNAL_RECORD_BYTES) throw new Error("Workflow journal activity data exceeds 64 KiB.");
    return JSON.stringify(text);
  };
  const encode = (item: unknown, depth: number): string => {
    if (++nodes > 50_000 || depth > 32) throw new Error("Workflow journal JSON exceeds its complexity limit.");
    if (item === null || typeof item === "boolean") return JSON.stringify(item);
    if (typeof item === "string") return quote(item);
    if (typeof item === "number" && Number.isFinite(item) && !Object.is(item, -0)) return JSON.stringify(item);
    if (!item || typeof item !== "object" || stack.has(item)) throw new Error("Workflow journal values must be JSON data.");
    if (strict && Object.getOwnPropertySymbols(item).length) throw new Error("Workflow journal does not store symbols.");
    stack.add(item);
    let result: string;
    if (Array.isArray(item)) {
      if (item.length > 50_000 || Object.keys(item).length !== item.length) throw new Error("Workflow journal arrays must be bounded and dense.");
      result = `[${Array.from({ length: item.length }, (_, i) => {
        const descriptor = Object.getOwnPropertyDescriptor(item, String(i));
        if (!descriptor || !descriptor.enumerable || !("value" in descriptor)) throw new Error("Workflow journal arrays must be dense data arrays.");
        return encode(descriptor.value, depth + 1);
      }).join(",")}]`;
    } else {
      if (Object.getPrototypeOf(item) !== Object.prototype && Object.getPrototypeOf(item) !== null) throw new Error("Workflow journal requires plain objects.");
      const fields: string[] = [];
      for (const key of Object.keys(item)) {
        const descriptor = Object.getOwnPropertyDescriptor(item, key);
        if (!descriptor || !("value" in descriptor)) throw new Error("Workflow journal does not store getters.");
        // Existing Pi tool results may include optional own fields with undefined values.
        if (strict || descriptor.value !== undefined) fields.push(`${quote(key)}:${encode(descriptor.value, depth + 1)}`);
      }
      result = `{${fields.join(",")}}`;
    }
    stack.delete(item);
    if (Buffer.byteLength(result) > WORKFLOW_JOURNAL_RECORD_BYTES) throw new Error("Workflow journal activity data exceeds 64 KiB.");
    return result;
  };
  return encode(value, 0);
}
