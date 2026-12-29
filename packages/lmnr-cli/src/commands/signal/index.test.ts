import { describe, expect, it } from "vitest";

import { describeFields } from "./index";

void describe("describeFields", () => {
  void it("names the answers each field explains", () => {
    const fields = describeFields({
      frustrated: {
        type: "boolean",
        options: [{ value: true, explain: true }],
      },
      sev: { type: "enum", options: [{ value: "low" }, { value: "high" }] },
      format: {
        type: "score",
        options: [{ description: "no" }, { description: "yes", explain: true }],
      },
    });
    expect(fields).toBe("frustrated (explains true), sev, format (explains 1)");
  });

  void it("names the fields of a server that returns only a JSON Schema", () => {
    const schema = {
      type: "object",
      properties: { reason: { type: "string" }, sev: { type: "string" } },
    };
    expect(describeFields(undefined, schema)).toBe("reason, sev");
  });
});
