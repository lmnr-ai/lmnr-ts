import type { ToolDefinition } from "./types";

/**
 * The tool sets a session's calls were offered, each stored once however many
 * calls and subagents share it.
 */
export class ToolSets {
  private readonly sets: ToolDefinition[][] = [];
  private readonly keys = new Map<string, string>();

  key(tools: ToolDefinition[]): string {
    const text = JSON.stringify(tools);
    let key = this.keys.get(text);
    if (key === undefined) {
      this.sets.push(tools);
      key = `tools-${this.sets.length}`;
      this.keys.set(text, key);
    }
    return key;
  }

  get(key: string): ToolDefinition[] {
    return this.sets[Number(key.slice("tools-".length)) - 1];
  }
}
