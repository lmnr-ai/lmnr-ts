import type { ToolDefinition } from "./types";

/** Values that many calls share, each stored once under a key. */
class Shared<T> {
  private readonly keys = new Map<string, string>();
  private readonly values = new Map<string, T>();

  constructor(private readonly prefix: string) {}

  key(value: T): string {
    const text = JSON.stringify(value);
    let key = this.keys.get(text);
    if (key === undefined) {
      key = `${this.prefix}-${this.keys.size + 1}`;
      this.keys.set(text, key);
      this.values.set(key, value);
    }
    return key;
  }

  get(key: string): T {
    return this.values.get(key)!;
  }
}

/** What a session's calls were configured with, its subagents' included. */
export class Defs {
  readonly tools = new Shared<ToolDefinition[]>("tools");
  readonly prompts = new Shared<string>("prompt");
}
