import { execFile } from "child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import * as http from "http";
import type { AddressInfo } from "net";
import { tmpdir } from "os";
import * as path from "path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

const CLI_PATH = path.resolve(__dirname, "../../src/index.ts");

type RunRequest = { trajectories: Array<{ id: string; trajectory: unknown }> };
type Reply = { status: number; body: string };
type CliResult = { stdout: string; stderr: string; exitCode: number };

const json = (status: number, body: unknown): Reply => ({
  status,
  body: JSON.stringify(body),
});
const lines = (...results: object[]): Reply => ({
  status: 200,
  body: results.map((line) => `\n${JSON.stringify(line)}\n`).join(""),
});

describe("signal run CLI integration — with mock server", () => {
  let dir: string;
  let server: http.Server;
  let port: number;
  let runs: RunRequest[] = [];
  let check: Reply;
  let answer: (request: RunRequest) => Reply;

  const runCli = (input: string, extra: string[] = []): Promise<CliResult> =>
    new Promise((resolve) => {
      execFile(
        "npx",
        [
          "tsx",
          CLI_PATH,
          "signal",
          "run",
          input,
          "--signals",
          path.join(dir, "signals.yaml"),
          "--project-id",
          "fake-project",
          "--base-url",
          "http://localhost",
          "--port",
          String(port),
          ...extra,
        ],
        {
          cwd: path.resolve(__dirname, "../.."),
          env: {
            ...process.env,
            LMNR_LOG_LEVEL: "info",
            XDG_CONFIG_HOME: dir,
          },
        },
        (error, stdout, stderr) =>
          resolve({ stdout, stderr, exitCode: Number(error?.code ?? 0) }),
      );
    });

  beforeAll(async () => {
    dir = mkdtempSync(path.join(tmpdir(), "lmnr-signal-run-"));
    mkdirSync(path.join(dir, "lmnr"));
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
    writeFileSync(
      path.join(dir, "signals.yaml"),
      "- { name: s, prompt: p, mode: optimized, fields: { ok: { type: boolean } } }\n",
    );
    mkdirSync(path.join(dir, "runs"));
    writeFileSync(path.join(dir, "runs", "v1.json"), '{\n"steps": []\n}');
    writeFileSync(
      path.join(dir, "runs", "v2.jsonl"),
      '{"type":"meta","meta":{"schema_version":"ATIF-v2.0","document_type":"trajectories"}}\n' +
        '{"type":"trajectory","trajectory_id":"t"}\n',
    );
    writeFileSync(path.join(dir, "runs", "log.jsonl"), "{}\n");
    server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        let reply = check;
        if (req.url === "/v1/cli/signals/run") {
          const request = JSON.parse(Buffer.concat(chunks).toString());
          runs.push(request);
          reply = answer(request);
        }
        res.writeHead(reply.status);
        res.end(reply.body);
      });
    });
    await new Promise<void>((resolve) => server.listen(0, resolve));
    port = (server.address() as AddressInfo).port;
  });

  beforeEach(() => {
    runs = [];
    check = json(200, { ok: true });
    answer = () =>
      lines(
        { id: "v1", signal: "s", run_id: "1", route: "hybrid", result: null },
        { id: "v2", signal: "s", run_id: "2", route: "decision", result: {} },
      );
  });

  afterAll(() => {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("sends v1 and v2 files and counts a null result as an answer", async () => {
    const { stdout, stderr, exitCode } = await runCli(path.join(dir, "runs"));
    expect(stderr).toContain("2 answered (1 found nothing), 0 failed");
    expect(stderr).toContain("log.jsonl");
    expect(exitCode).toBe(0);
    expect(
      stdout
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line).id),
    ).toEqual(["v1", "v2"]);
    expect(runs).toHaveLength(1);
    expect(runs[0].trajectories).toEqual([
      { id: "v1", trajectory: { steps: [] } },
      {
        id: "v2",
        trajectory: [
          {
            type: "meta",
            meta: {
              schema_version: "ATIF-v2.0",
              document_type: "trajectories",
            },
          },
          { type: "trajectory", trajectory_id: "t" },
        ],
      },
    ]);
  });

  it("sends nothing when the check refuses", async () => {
    check = json(403, {
      error: "Limit exceeded",
      code: "signal_limit_exceeded",
    });
    const { stderr, exitCode } = await runCli(path.join(dir, "runs"));
    expect(exitCode).toBe(1);
    expect(stderr).toContain("Limit exceeded");
    expect(runs).toHaveLength(0);
  });

  it("runs without the check, and says when the server has no Signals API", async () => {
    check = { status: 404, body: "" };
    expect((await runCli(path.join(dir, "runs"))).exitCode).toBe(0);

    answer = () => ({ status: 404, body: "" });
    const { stderr, exitCode } = await runCli(path.join(dir, "runs"));
    expect(exitCode).toBe(1);
    expect(stderr).toContain("doesn't have the Signals API");
  });

  it("names the file a 400 is about", async () => {
    answer = () =>
      json(400, {
        error: "invalid request",
        details: ["trajectories[1]: no steps", "signals[0]: bad"],
      });
    const { stderr, exitCode } = await runCli(path.join(dir, "runs"));
    expect(exitCode).toBe(25);
    expect(stderr).toContain("v2.jsonl: no steps");
    expect(stderr).toContain("signals[0]: bad");
  });

  it("exits 26 for a failed run, and for one without a result", async () => {
    answer = () =>
      lines(
        {
          id: "v1",
          signal: "s",
          run_id: "1",
          error: { code: "x", message: "" },
        },
        { id: "v2", signal: "s", run_id: "2", route: "decision", result: {} },
      );
    expect((await runCli(path.join(dir, "runs"))).exitCode).toBe(26);

    answer = () => ({ status: 502, body: "bad gateway" });
    const { stderr, exitCode } = await runCli(path.join(dir, "runs"));
    expect(exitCode).toBe(26);
    expect(stderr).toContain("Only 0 of 2 runs answered; 1 request failed");
  });

  it("keeps the open requests' answers when a later request is refused", async () => {
    const big = mkdtempSync(path.join(dir, "big-"));
    const text = "x".repeat(3 * 1024 * 1024);
    for (const name of ["a", "b"]) {
      writeFileSync(
        path.join(big, `${name}.json`),
        JSON.stringify({ steps: [{ text }] }),
      );
    }
    answer = ({ trajectories }) =>
      trajectories[0].id === "a"
        ? lines({ id: "a", signal: "s", run_id: "1", result: {} })
        : json(503, { error: "Modes are temporarily unavailable" });
    const { stdout, stderr, exitCode } = await runCli(big);
    expect(exitCode).toBe(1);
    expect(JSON.parse(stdout).id).toBe("a");
    expect(stderr).toContain("1 of 2 runs");
    expect(stderr).toContain("temporarily unavailable");
  });
});
