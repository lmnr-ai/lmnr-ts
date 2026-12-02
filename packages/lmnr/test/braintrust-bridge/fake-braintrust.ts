/**
 * A local Braintrust API for the bridge tests and the fixture recorder:
 * answers login, project / experiment registration and `/version`, accepts
 * uploads (direct `/logs3` and the overflow path), and keeps every request.
 * Same as lmnr-python's `tests/test_braintrust/conftest.py::FakeBraintrust`.
 */
import { createServer, type Server } from "node:http";
import { type AddressInfo } from "node:net";
import { gunzipSync } from "node:zlib";

export const PROJECT_ID = "11111111-1111-1111-1111-111111111111";
export const EXPERIMENT_ID = "22222222-2222-2222-2222-222222222222";

export interface FakeRequest {
  method: string;
  path: string;
  body: string;
}

export class FakeBraintrust {
  readonly requests: FakeRequest[] = [];
  url = "";
  private server: Server | undefined;

  constructor(private readonly logs3PayloadMaxBytes: number | null = null) {}

  async start(): Promise<this> {
    this.server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        let body = Buffer.concat(chunks);
        if (body[0] === 0x1f && body[1] === 0x8b) body = gunzipSync(body);
        const path = req.url ?? "/";
        this.requests.push({
          method: req.method ?? "GET",
          path,
          body: body.toString("utf8"),
        });
        const out = JSON.stringify(this.response(path));
        res.writeHead(200, { "content-type": "application/json" });
        res.end(out);
      });
    });
    await new Promise<void>((resolve) =>
      this.server!.listen(0, "127.0.0.1", resolve),
    );
    this.url = `http://127.0.0.1:${(this.server!.address() as AddressInfo).port}`;
    return this;
  }

  /**
   * The same API as a `fetch` implementation (`initLogger({ fetch })`), for
   * processes that must be able to exit with nothing listening.
   */
  readonly fetch = async (input: any, init?: any): Promise<Response> => {
    if (!this.url) this.url = "http://braintrust.test";
    const url = new URL(String(input instanceof Request ? input.url : input));
    let body: Buffer = Buffer.alloc(0);
    if (typeof init?.body === "string") body = Buffer.from(init.body);
    else if (init?.body) body = Buffer.from(init.body as Uint8Array);
    if (body[0] === 0x1f && body[1] === 0x8b) body = gunzipSync(body);
    const path = url.pathname + url.search;
    this.requests.push({
      method: init?.method ?? "GET",
      path,
      body: body.toString("utf8"),
    });
    return Response.json(this.response(path));
  };

  private response(path: string): unknown {
    if (path.includes("apikey/login")) {
      return {
        org_info: [
          {
            id: "org1",
            name: "org",
            api_url: this.url,
            proxy_url: this.url,
            git_metadata: null,
          },
        ],
      };
    }
    if (path.startsWith("/logs3/overflow")) {
      return {
        method: "PUT",
        signedUrl: `${this.url}/object-store/logs3-overflow`,
        headers: {},
        key: "logs3-overflow",
      };
    }
    if (path.startsWith("/logs3") || path.startsWith("/object-store")) {
      return {};
    }
    if (path.includes("experiment")) {
      const experiment = {
        id: EXPERIMENT_ID,
        name: "e",
        project_id: PROJECT_ID,
        created: "2026-01-01T00:00:00Z",
      };
      return {
        ...experiment,
        project: { id: PROJECT_ID, name: "p" },
        experiment,
      };
    }
    if (path.includes("project")) {
      const project = { id: PROJECT_ID, name: "p", org_id: "org1" };
      return { ...project, project };
    }
    if (path.includes("version")) {
      return { logs3_payload_max_bytes: this.logs3PayloadMaxBytes };
    }
    return {};
  }

  /** The log upload requests (`/logs3`, overflow, object store). */
  uploads(): FakeRequest[] {
    return this.requests.filter(
      (r) => r.path.startsWith("/logs3") || r.path.startsWith("/object-store"),
    );
  }

  /** Every row Braintrust uploaded, directly or through the overflow path. */
  rows(): Record<string, any>[] {
    const rows: Record<string, any>[] = [];
    for (const { path, body } of this.uploads()) {
      if (path !== "/logs3" && !path.startsWith("/object-store")) continue;
      const payload = JSON.parse(body);
      if (Array.isArray(payload.rows)) rows.push(...payload.rows);
    }
    return rows;
  }

  async close(): Promise<void> {
    await new Promise<void>((resolve) => this.server?.close(() => resolve()));
  }
}
