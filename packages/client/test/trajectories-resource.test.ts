import * as assert from "node:assert";
import { describe, it, mock } from "node:test";

import { LaminarApiError } from "../src/resources";
import { TrajectoriesResource } from "../src/resources/trajectories";

const resource = () =>
  new TrajectoriesResource("https://api.test.com:443", {
    type: "userToken",
    token: "jwt",
    projectId: "proj-1",
  });

void describe("TrajectoriesResource.upload", () => {
  void it("posts the trajectories to the project and returns the results", async () => {
    const results = [{ index: 0, status: "imported", traceId: "t" }];
    const mockFetch = mock.fn(() => ({
      ok: true,
      json: () => ({ trajectories: results }),
    }));
    global.fetch = mockFetch as any;

    const trajectories = [{ schema_version: "ATIF-v1.8" }, "text"];
    assert.deepStrictEqual(await resource().upload(trajectories), results);

    const [url, init] = (mockFetch.mock.calls[0] as any).arguments as [
      string,
      RequestInit,
    ];
    assert.strictEqual(url, "https://api.test.com:443/v1/cli/trajectories");
    assert.strictEqual(
      (init.headers as Record<string, string>)["x-lmnr-project-id"],
      "proj-1",
    );
    assert.deepStrictEqual(JSON.parse(init.body as string), { trajectories });
  });

  void it("raises the server's message with its status", async () => {
    global.fetch = mock.fn(() => ({
      ok: false,
      status: 403,
      text: () => '{"error":"Workspace data limit exceeded"}',
    })) as any;
    await assert.rejects(resource().upload([{}]), (error: unknown) => {
      assert.ok(error instanceof LaminarApiError);
      assert.strictEqual(error.status, 403);
      assert.match(error.message, /Workspace data limit exceeded/);
      return true;
    });
  });
});
