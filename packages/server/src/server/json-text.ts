import { randomUUID } from "node:crypto";

// Stands for a `JsonText` until its text goes in. Nothing a message holds can be the same.
const PLACEHOLDER = randomUUID();
let pendingTexts: string[] | null = null;

/** A part of an outgoing message that is JSON text already, to send without parsing it. */
export class JsonText<T> {
  constructor(private readonly text: string) {}

  parse(): T {
    return JSON.parse(this.text) as T;
  }

  /** What any other serializer gets is the value itself. */
  toJSON(): unknown {
    if (!pendingTexts) return this.parse();
    pendingTexts.push(this.text);
    return PLACEHOLDER;
  }
}

/** `JSON.stringify` that copies the text of each `JsonText` as it is. */
export function stringifyWithJsonText(value: unknown): string {
  const texts: string[] = [];
  pendingTexts = texts;
  let json: string;
  try {
    json = JSON.stringify(value);
  } finally {
    pendingTexts = null;
  }
  for (const text of texts) json = json.replace(`"${PLACEHOLDER}"`, () => text);
  return json;
}
