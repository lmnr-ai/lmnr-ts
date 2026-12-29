import { execFile } from "child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import * as http from "http";
import { tmpdir } from "os";
import * as path from "path";
import { promisify } from "util";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

const exec = promisify(execFile);

const CLI_PATH = path.resolve(__dirname, "../../src/index.ts");

const SIGNAL_ID = "7143fab6-7a80-4d9f-81ed-4ee3d5d82254";
const TRACE_A = "0198a7f2-0000-7000-8000-00000000000a";
const TRACE_B = "0198a7f2-0000-7000-8000-00000000000b";

type CliResult = { stdout: string; stderr: string; exitCode: number };
type Captured = { method?: string; url?: string; body: string };

// Same user-token fixture as sql.test.ts: far-future expiry, no refresh.
let credsDir: string;

function writeCredentialsFixture(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "lmnr-cli-test-"));
  mkdirSync(path.join(dir, "lmnr"), { recursive: true });
  writeFileSync(
    path.join(dir, "lmnr", "credentials.json"),
    JSON.stringify({
      version: 1,
      issuer: "http://localhost:0",
      baseUrl: "http://localhost:0",
      sessionToken: "fake-session",
      accessToken: "fake-jwt",
      accessTokenExpiresAt: "2099-01-01T00:00:00.000Z",
      userId: "00000000-0000-0000-0000-000000000000",
      userEmail: "test@example.com",
      createdAt: "2024-01-01T00:00:00.000Z",
    }),
  );
  return dir;
}

describe("signal update CLI integration — with mock server", () => {
  let mockServer: http.Server;
  let mockPort: number;
  let requests: Captured[] = [];
  /** Acts like a server from before run modes: ignores and never returns one. */
  let olderServer = false;

  const signal = (name: string) => ({
    id: SIGNAL_ID,
    name,
    prompt: "Detect refund asks",
    fields: { reason: { type: "string" } },
    trigger: { type: "rootSpanFinished" },
    filters: [],
    sampleRate: null,
    disabled: false,
    llmProfileId: null,
    llmProfileName: null,
    model: null,
  });

  const runCli = async (
    args: string[],
    { json = true, logLevel = "silent" } = {},
  ): Promise<CliResult> => {
    try {
      const { stdout, stderr } = await exec(
        "npx",
        [
          "tsx",
          CLI_PATH,
          ...args,
          ...(json ? ["--json"] : []),
          "--project-id",
          "fake-project",
          "--base-url",
          `http://localhost:${mockPort}`,
          "--port",
          String(mockPort),
        ],
        {
          cwd: path.resolve(__dirname, "../.."),
          env: {
            ...process.env,
            LMNR_LOG_LEVEL: logLevel,
            XDG_CONFIG_HOME: credsDir,
          },
        },
      );
      return { stdout, stderr, exitCode: 0 };
    } catch (err: any) {
      return {
        stdout: err.stdout ?? "",
        stderr: err.stderr ?? "",
        exitCode: err.code ?? 1,
      };
    }
  };

  beforeAll(async () => {
    credsDir = writeCredentialsFixture();
    mockServer = http.createServer((req, res) => {
      let body = "";
      req.on("data", (chunk) => {
        body += chunk;
      });
      req.on("end", () => {
        requests.push({ method: req.method, url: req.url, body });
        res.setHeader("Content-Type", "application/json");

        if (
          req.method === "GET" &&
          /^\/v1\/cli\/signals(\?|$)/.test(req.url ?? "")
        ) {
          res.writeHead(200);
          res.end(JSON.stringify({ signals: [signal("Refund requests")] }));
        } else if (
          req.method === "GET" &&
          req.url === `/v1/cli/signals/${SIGNAL_ID}`
        ) {
          res.writeHead(200);
          res.end(JSON.stringify(signal("Refund requests")));
        } else if (req.method === "POST" && req.url === "/v1/cli/signals") {
          const { runMode, ...rest } = JSON.parse(body);
          res.writeHead(201);
          res.end(
            JSON.stringify({
              ...signal("Refund requests"),
              ...rest,
              ...(olderServer ? {} : { runMode }),
            }),
          );
        } else if (
          req.method === "PATCH" &&
          req.url === `/v1/cli/signals/${SIGNAL_ID}`
        ) {
          const patch = JSON.parse(body) as { name?: string };
          if (patch.name === "Taken") {
            res.writeHead(409);
            res.end(
              JSON.stringify({
                error: 'A signal named "Taken" already exists in this project',
              }),
            );
            return;
          }
          res.writeHead(200);
          res.end(JSON.stringify(signal(patch.name ?? "Refund requests")));
        } else if (
          req.method === "POST" &&
          req.url === `/v1/cli/signals/${SIGNAL_ID}/backfill`
        ) {
          const { traceIds } = JSON.parse(body) as { traceIds: string[] };
          res.writeHead(200);
          res.end(
            JSON.stringify({
              jobId: "job-1",
              signalId: SIGNAL_ID,
              totalTraces: new Set(traceIds).size,
            }),
          );
        } else {
          res.writeHead(404);
          res.end(JSON.stringify({ error: "not found" }));
        }
      });
    });

    await new Promise<void>((resolve) => {
      mockServer.listen(0, () => {
        mockPort = (mockServer.address() as any).port;
        resolve();
      });
    });
  });

  beforeEach(() => {
    requests = [];
    olderServer = false;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => {
      mockServer.close(() => resolve());
    });
    if (credsDir) rmSync(credsDir, { recursive: true, force: true });
  });

  it("--name sends only the trimmed name in the PATCH", async () => {
    const { stdout, exitCode } = await runCli([
      "signal",
      "update",
      "Refund requests",
      "--name",
      "  Refund asks  ",
    ]);

    expect(exitCode).toBe(0);
    expect(JSON.parse(stdout.trim()).name).toBe("Refund asks");
    const patch = requests.find((r) => r.method === "PATCH");
    expect(patch?.url).toBe(`/v1/cli/signals/${SIGNAL_ID}`);
    expect(JSON.parse(patch?.body ?? "{}")).toEqual({ name: "Refund asks" });
  });

  it("rejects a blank --name before calling the server", async () => {
    const { exitCode } = await runCli([
      "signal",
      "update",
      SIGNAL_ID,
      "--name",
      "   ",
    ]);

    expect(exitCode).not.toBe(0);
    expect(requests).toHaveLength(0);
  });

  it("surfaces the server's duplicate-name error", async () => {
    const { stdout, exitCode } = await runCli([
      "signal",
      "update",
      SIGNAL_ID,
      "--name",
      "Taken",
    ]);

    expect(exitCode).not.toBe(0);
    expect(JSON.parse(stdout.trim()).error).toContain(
      'A signal named "Taken" already exists',
    );
  });

  it("list prints a table that is wider than the terminal", async () => {
    const { stderr, exitCode } = await runCli(["signal", "list"], {
      json: false,
      logLevel: "info",
    });

    expect(exitCode).toBe(0);
    expect(stderr).toContain("Refund");
    expect(stderr).toContain("llm");
  });

  const createArgs = (...extra: string[]) => [
    "signal",
    "create",
    "Refund requests",
    "--prompt",
    "Detect refund asks",
    "--schema",
    '{"fields":{"refund":{"type":"boolean"}}}',
    ...extra,
  ];

  it("create sends the run mode and warns when nothing is explained", async () => {
    const { stdout, stderr, exitCode } = await runCli(
      createArgs("--run-mode", "optimized"),
      { logLevel: "info" },
    );

    expect(exitCode).toBe(0);
    expect(JSON.parse(stdout.trim()).runMode).toBe("optimized");
    expect(stderr).toContain('No answer is marked "explain"');
    const post = requests.find((r) => r.method === "POST");
    expect(JSON.parse(post?.body ?? "{}")).toEqual({
      name: "Refund requests",
      prompt: "Detect refund asks",
      fields: { refund: { type: "boolean" } },
      runMode: "optimized",
    });
  });

  it("create without a run mode, or with decision, sends nothing", async () => {
    const missing = await runCli(createArgs());
    expect(missing.exitCode).not.toBe(0);
    expect(JSON.parse(missing.stdout.trim()).error).toContain(
      "--run-mode is required",
    );
    const decision = await runCli(createArgs("--run-mode", "decision"));
    expect(JSON.parse(decision.stdout.trim()).error).toContain('"optimized"');
    expect(requests).toHaveLength(0);
  });

  it("create fails when the server ignores the run mode", async () => {
    olderServer = true;
    const optimized = await runCli(createArgs("--run-mode", "optimized"));
    expect(optimized.exitCode).not.toBe(0);
    expect(JSON.parse(optimized.stdout.trim()).error).toContain(SIGNAL_ID);

    const llm = await runCli(createArgs("--run-mode", "llm"));
    expect(llm.exitCode).toBe(0);
  });

  it("create --from takes the named signal of a file", async () => {
    const file = path.join(credsDir, "signals.yaml");
    writeFileSync(
      file,
      `- name: frustrated
  prompt: Was the user frustrated?
  mode: optimized
  fields:
    frustrated: { type: boolean, options: [{ value: true, explain: true }] }
- { name: label, prompt: Which?, mode: decision, fields: { a: { type: boolean } } }
`,
    );
    const { stderr, exitCode } = await runCli(
      ["signal", "create", "frustrated", "--from", file, "--sample-rate", "10"],
      { logLevel: "info" },
    );
    expect(exitCode).toBe(0);
    expect(stderr).not.toContain("explain");
    const post = requests.find((r) => r.method === "POST");
    expect(JSON.parse(post?.body ?? "{}")).toEqual({
      name: "frustrated",
      prompt: "Was the user frustrated?",
      fields: {
        frustrated: {
          type: "boolean",
          options: [{ value: true, explain: true }],
        },
      },
      runMode: "optimized",
      sampleRate: 10,
    });

    requests = [];
    for (const [args, error] of [
      [["label", "--from", file], '"optimized"'],
      [["--from", file], "Pass the name of one"],
      [["frustrated", "--from", file, "--prompt", "x"], "--prompt cannot be"],
    ] as Array<[string[], string]>) {
      const refused = await runCli(["signal", "create", ...args]);
      expect(refused.exitCode).not.toBe(0);
      expect(JSON.parse(refused.stdout.trim()).error).toContain(error);
    }
    expect(requests).toHaveLength(0);
  });

  it("update sends only the run mode", async () => {
    const { exitCode } = await runCli([
      "signal",
      "update",
      SIGNAL_ID,
      "--run-mode",
      "llm",
    ]);
    expect(exitCode).toBe(0);
    const patch = requests.find((r) => r.method === "PATCH");
    expect(JSON.parse(patch?.body ?? "{}")).toEqual({ runMode: "llm" });
  });

  it("backfill resolves the name and posts the positional ids", async () => {
    const { stdout, exitCode } = await runCli([
      "signal",
      "backfill",
      "Refund requests",
      TRACE_A,
      TRACE_B,
    ]);

    expect(exitCode).toBe(0);
    expect(JSON.parse(stdout.trim())).toEqual({
      jobId: "job-1",
      signalId: SIGNAL_ID,
      totalTraces: 2,
    });
    const post = requests.find((r) => r.method === "POST");
    expect(post?.url).toBe(`/v1/cli/signals/${SIGNAL_ID}/backfill`);
    expect(JSON.parse(post?.body ?? "{}")).toEqual({
      traceIds: [TRACE_A, TRACE_B],
    });
  });
});
