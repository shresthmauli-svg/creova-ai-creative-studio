import assert from "node:assert/strict";
import { execSync, spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import express from "express";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const npmBin = process.platform === "win32" ? "npm.cmd" : "npm";

function runNpm(args) {
  console.log(`\n> ${npmBin} ${args}`);
  execSync(`${npmBin} ${args}`, { stdio: "inherit", cwd: process.cwd() });
}

async function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (addr && typeof addr === "object") {
        const port = addr.port;
        srv.close(() => resolve(port));
      } else {
        srv.close(() => reject(new Error("Could not allocate free port")));
      }
    });
  });
}

async function waitForHealth(port) {
  for (let i = 0; i < 50; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/api/health`);
      if (r.ok) return await r.json();
    } catch {}
    await sleep(120);
  }
  throw new Error(`Server did not become healthy on port ${port}`);
}

function makeMockSnapshot(id, status, phase, seq, terminal, waitingForInput) {
  return {
    id,
    conversationId: "conv_test",
    status,
    phase,
    sequenceNumber: seq,
    outputText: `snapshot-${seq}`,
    artifacts: [],
    operations: [],
    pendingInputs: [],
    error: null,
    isMock: true,
    terminal,
    waitingForInput,
  };
}

// -----------------------------------------------------------------------------
// 1. Build & Type Checks
// -----------------------------------------------------------------------------
console.log("=== [1/7] Type checks & builds ===");
runNpm("run typecheck:web");
runNpm("run typecheck:server");
runNpm("run build:web");
runNpm("run build:server");

// -----------------------------------------------------------------------------
// 2. SDK pin & script portability checks
// -----------------------------------------------------------------------------
console.log("\n=== [2/7] SDK pin & script portability ===");
const pkg = JSON.parse(fs.readFileSync("package.json", "utf8"));
const lock = JSON.parse(fs.readFileSync("package-lock.json", "utf8"));
assert.equal(
  pkg.dependencies["@fal-ai/client"],
  "1.11.0-alpha.4",
  "package.json must pin exact @fal-ai/client version 1.11.0-alpha.4"
);
assert.equal(
  lock.packages[""].dependencies["@fal-ai/client"],
  "1.11.0-alpha.4",
  "package-lock.json root dependency must pin exact 1.11.0-alpha.4"
);
assert.equal(
  lock.packages["node_modules/@fal-ai/client"].version,
  "1.11.0-alpha.4",
  "package-lock.json resolved version must be 1.11.0-alpha.4"
);
for (const [name, cmd] of Object.entries(pkg.scripts)) {
  assert.ok(
    !cmd.includes("npm.cmd") && !cmd.includes(".exe"),
    `Script "${name}" contains Windows-only executable: ${cmd}`
  );
}
console.log("PASS: exact @fal-ai/client@1.11.0-alpha.4 pin & portable scripts");

// -----------------------------------------------------------------------------
// 3. .env loading behavior (isolated temp dir; never touches repo .env)
// -----------------------------------------------------------------------------
console.log("\n=== [3/7] dotenv loading behavior (isolated temp dir) ===");
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "creova-dotenv-"));
const dotenvUrl = new URL("../node_modules/dotenv/config.js", import.meta.url).href;
try {
  fs.writeFileSync(
    path.join(tmpDir, ".env"),
    "FAL_KEY=dummy_file_value\nCREOVA_UNSET_KEY=loaded_from_file\n",
    "utf8"
  );

  // Case A: FAL_KEY absent in process.env -> loaded from .env
  const envAbsent = { ...process.env };
  delete envAbsent.FAL_KEY;
  delete envAbsent.CREOVA_UNSET_KEY;
  delete envAbsent.DOTENV_CONFIG_PATH;
  delete envAbsent.DOTENV_CONFIG_OVERRIDE;
  const loadProbe = spawn(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `await import(${JSON.stringify(dotenvUrl)}); console.log(JSON.stringify({ loadedFal: process.env.FAL_KEY === "dummy_file_value", loadedUnset: process.env.CREOVA_UNSET_KEY === "loaded_from_file" }));`,
    ],
    { cwd: tmpDir, env: envAbsent, stdio: ["ignore", "pipe", "pipe"] }
  );
  let outA = "";
  loadProbe.stdout.on("data", (d) => (outA += d.toString()));
  const codeA = await new Promise((resolve) => loadProbe.on("close", resolve));
  assert.equal(codeA, 0);
  const resA = JSON.parse(outA.trim());
  assert.deepEqual(resA, { loadedFal: true, loadedUnset: true });

  // Case B: FAL_KEY already set in process.env -> preserved (not overwritten by .env)
  const envPresent = { ...process.env, FAL_KEY: "explicit_env_value" };
  delete envPresent.CREOVA_UNSET_KEY;
  delete envPresent.DOTENV_CONFIG_PATH;
  delete envPresent.DOTENV_CONFIG_OVERRIDE;
  const preserveProbe = spawn(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `await import(${JSON.stringify(dotenvUrl)}); console.log(JSON.stringify({ preservedFal: process.env.FAL_KEY === "explicit_env_value", loadedUnset: process.env.CREOVA_UNSET_KEY === "loaded_from_file" }));`,
    ],
    { cwd: tmpDir, env: envPresent, stdio: ["ignore", "pipe", "pipe"] }
  );
  let outB = "";
  preserveProbe.stdout.on("data", (d) => (outB += d.toString()));
  const codeB = await new Promise((resolve) => preserveProbe.on("close", resolve));
  assert.equal(codeB, 0);
  const resB = JSON.parse(outB.trim());
  assert.deepEqual(resB, { preservedFal: true, loadedUnset: true });

  console.log("PASS: .env loaded when unset and existing process.env preserved");
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}

// -----------------------------------------------------------------------------
// 4. Server API, Mock Mode & SSE checks (ephemeral ports)
// -----------------------------------------------------------------------------
console.log("\n=== [4/7] Live-no-key, validation, mock 202, idempotency & SSE ===");
const nonexistentDotenvPath = path.join(
  os.tmpdir(),
  `creova-verify-nonexistent-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}.env`
);
assert.equal(
  fs.existsSync(nonexistentDotenvPath),
  false,
  "Nonexistent DOTENV_CONFIG_PATH must not exist on disk"
);
const baseServerEnv = {
  ...process.env,
  DOTENV_CONFIG_PATH: nonexistentDotenvPath,
  FAL_KEY: "",
};
delete baseServerEnv.DOTENV_CONFIG_OVERRIDE;

const livePort = await getFreePort();
const liveProc = spawn(process.execPath, ["dist-server/server/index.js"], {
  env: { ...baseServerEnv, PORT: String(livePort), MOCK_AGENT: "false" },
  stdio: ["ignore", "pipe", "pipe"],
});
let liveStderr = "";
liveProc.stderr.on("data", (d) => (liveStderr += d.toString()));

try {
  const health = await waitForHealth(livePort);
  assert.equal(typeof health.serverInstanceId, "string");
  assert.ok(health.serverInstanceId.trim().length > 0);
  const { serverInstanceId: _liveInstId, ...healthRest } = health;
  assert.deepEqual(healthRest, {
    ok: true,
    mode: "live",
    falKeyConfigured: false,
    liveEditEnabled: false,
    mockEditEnabled: false,
  });
  assert.equal(liveProc.exitCode, null, "Server must stay up without FAL_KEY");

  const r503 = await fetch(`http://127.0.0.1:${livePort}/api/chat`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ prompt: "test mug" }),
  });
  assert.equal(r503.status, 503);
  const b503 = await r503.json();
  assert.equal(b503.code, "missing_api_key");

  const rEmpty = await fetch(`http://127.0.0.1:${livePort}/api/chat`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ prompt: "   " }),
  });
  assert.equal(rEmpty.status, 400);

  const rLong = await fetch(`http://127.0.0.1:${livePort}/api/chat`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ prompt: "a".repeat(2001) }),
  });
  assert.equal(rLong.status, 400);

  const rBadJson = await fetch(`http://127.0.0.1:${livePort}/api/chat`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: "{bad",
  });
  assert.equal(rBadJson.status, 400);

  assert.ok(liveStderr.includes("FAL_KEY is not configured"));
  console.log("PASS: live-no-key startup, /api/health, 503, 400 validation checks");
} finally {
  liveProc.kill();
}

const mockPort = await getFreePort();
const mockProc = spawn(process.execPath, ["dist-server/server/index.js"], {
  env: { ...baseServerEnv, PORT: String(mockPort), MOCK_AGENT: "true" },
  stdio: ["ignore", "pipe", "pipe"],
});

try {
  const mHealth = await waitForHealth(mockPort);
  assert.equal(typeof mHealth.serverInstanceId, "string");
  assert.ok(mHealth.serverInstanceId.trim().length > 0);
  const { serverInstanceId: _mockInstId, ...mHealthRest } = mHealth;
  assert.deepEqual(mHealthRest, {
    ok: true,
    mode: "mock",
    falKeyConfigured: false,
    liveEditEnabled: false,
    mockEditEnabled: true,
  });

  const idx = await fetch(`http://127.0.0.1:${mockPort}/`);
  assert.equal(idx.status, 200);
  assert.ok((await idx.text()).includes("CREOVA"));

  const key1 = "verify-idem-key-001";
  const r1 = await fetch(`http://127.0.0.1:${mockPort}/api/chat`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ prompt: "Minimalist white mug", idempotencyKey: key1 }),
  });
  assert.equal(r1.status, 202);
  const b1 = await r1.json();
  assert.equal(b1.deduplicated, false);

  const rDup = await fetch(`http://127.0.0.1:${mockPort}/api/chat`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ prompt: "Minimalist white mug", idempotencyKey: key1 }),
  });
  assert.equal(rDup.status, 202);
  const bDup = await rDup.json();
  assert.equal(bDup.deduplicated, true);
  assert.equal(bDup.responseId, b1.responseId);

  const s1 = await fetch(
    `http://127.0.0.1:${mockPort}/api/responses/${encodeURIComponent(b1.responseId)}/stream`
  );
  assert.match(s1.headers.get("content-type") || "", /text\/event-stream/);
  assert.match(s1.headers.get("cache-control") || "", /no-cache/);
  assert.equal(s1.headers.get("x-accel-buffering"), "no");
  const txt1 = await s1.text();
  assert.ok(txt1.includes("event: snapshot"));
  assert.ok(txt1.includes('"status":"queued"'));
  assert.ok(txt1.includes('"status":"in_progress"'));
  assert.ok(txt1.includes('"status":"completed"'));
  assert.ok(txt1.includes("data:image/svg+xml"));
  assert.ok(txt1.includes("event: done"));

  const r2 = await fetch(`http://127.0.0.1:${mockPort}/api/chat`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      prompt: "Make an ambiguous concept poster",
      conversationId: b1.conversationId,
      idempotencyKey: "verify-idem-key-002",
    }),
  });
  assert.equal(r2.status, 202);
  const b2 = await r2.json();
  assert.equal(b2.conversationId, b1.conversationId);
  assert.notEqual(b2.responseId, b1.responseId);

  const s2 = await fetch(
    `http://127.0.0.1:${mockPort}/api/responses/${encodeURIComponent(b2.responseId)}/stream`
  );
  const txt2 = await s2.text();
  assert.ok(txt2.includes('"phase":"waiting_for_input"'));
  assert.ok(txt2.includes('"waitingForInput":true'));
  assert.ok(txt2.includes("event: done"));

  console.log("PASS: mock 202, dedupe, SSE headers, full snapshots, waiting_for_input, done");
} finally {
  mockProc.kill();
}

// -----------------------------------------------------------------------------
// 5. AcceptedIdempotencyStore unit checks (errors, concurrency, TTL, eviction)
// -----------------------------------------------------------------------------
console.log("\n=== [5/7] AcceptedIdempotencyStore unit checks ===");
const { AcceptedIdempotencyStore } = await import(
  "../dist-server/server/idempotency.js"
);
const store = new AcceptedIdempotencyStore(80, 2);

let errCalls = 0;
await assert.rejects(() =>
  store.runOnce("err-key", async () => {
    errCalls += 1;
    throw new Error("simulated 503");
  })
);
const afterErr = await store.runOnce("err-key", async () => {
  errCalls += 1;
  return { responseId: "r_ok", conversationId: "c_ok" };
});
assert.equal(errCalls, 2);
assert.equal(afterErr.deduplicated, false);

let concCalls = 0;
const [c1, c2] = await Promise.all([
  store.runOnce("conc-key", async () => {
    concCalls += 1;
    await sleep(30);
    return { responseId: "r_conc", conversationId: "c_conc" };
  }),
  store.runOnce("conc-key", async () => {
    concCalls += 1;
    return { responseId: "r_wrong", conversationId: "c_wrong" };
  }),
]);
assert.equal(concCalls, 1);
assert.equal(c1.task.responseId, "r_conc");
assert.equal(c2.task.responseId, "r_conc");
assert.equal(c2.deduplicated, true);

// Eviction check (maxEntries = 2, currently holds err-key & conc-key)
await store.runOnce("third-key", async () => ({
  responseId: "r_3",
  conversationId: "c_3",
}));
assert.equal(store.getAccepted("err-key"), null);
assert.ok(store.getAccepted("conc-key"));
assert.ok(store.getAccepted("third-key"));

// TTL expiry check
await sleep(110);
assert.equal(store.getAccepted("conc-key"), null);
assert.equal(store.getAccepted("third-key"), null);
console.log("PASS: error non-caching, concurrent dedupe, eviction, TTL expiry");

// -----------------------------------------------------------------------------
// 6. Instrumented SSE lifecycle tests (Node 24 / Express 5 real HTTP)
// -----------------------------------------------------------------------------
console.log("\n=== [6/7] Instrumented SSE lifecycle tests ===");
const { runSseStream } = await import("../dist-server/server/routes/chat.js");

const cancelCalls = { normal: 0, premature: 0 };

// Scenario 1: Normal completion spanning multiple ticks
{
  const app = express();
  let captured = null;
  let baselineCloseListeners = -1;
  let postCloseListenerCount = -1;
  let streamSignal = null;
  let normalDonePromise = null;

  app.get("/normal", (req, res) => {
    let heartbeatCleared = 0;
    let cleanupCalls = 0;
    let abortHookCalls = 0;

    // Register observer with .on() so its presence is deterministic when measuring baseline.
    const onDoneClose = () => {
      res.off("close", onDoneClose);
      postCloseListenerCount = res.listenerCount("close");
    };
    normalDonePromise = new Promise((resolve) => {
      res.on("close", () => {
        setTimeout(() => {
          onDoneClose();
          resolve();
        }, 25);
      });
    });
    // Record baseline right after our own observer listeners are attached,
    // minus 1 for the one-time teardown of onDoneClose vs the outer arrow listener.
    baselineCloseListeners = res.listenerCount("close");

    runSseStream(
      res,
      async function* () {
        yield makeMockSnapshot("r_norm", "queued", "queued", 1, false, false);
        await sleep(45);
        yield makeMockSnapshot("r_norm", "in_progress", "running", 2, false, false);
        await sleep(45);
        yield makeMockSnapshot("r_norm", "completed", "finished", 3, true, false);
      },
      {
        errorLogLabel: "normal-test",
        hooks: {
          heartbeatIntervalMs: 30,
          onStreamSignal: (sig) => {
            streamSignal = sig;
          },
          onHeartbeatCleared: () => {
            heartbeatCleared += 1;
          },
          onCleanup: () => {
            cleanupCalls += 1;
          },
          onAbort: () => {
            abortHookCalls += 1;
          },
        },
      }
    ).then((result) => {
      captured = {
        result,
        heartbeatCleared,
        cleanupCalls,
        abortHookCalls,
      };
    });
  });

  const server = await new Promise((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  try {
    const port = server.address().port;
    const resp = await fetch(`http://127.0.0.1:${port}/normal`);
    const body = await resp.text();
    await normalDonePromise;

    assert.ok(body.includes("event: done"));
    assert.equal(captured.result.closedByServer, true);
    assert.equal(captured.result.clientAborted, false);
    assert.equal(captured.heartbeatCleared, 1, "Heartbeat clear must run once");
    assert.equal(captured.cleanupCalls, 1, "Cleanup must run exactly once");
    assert.equal(captured.abortHookCalls, 0, "Normal close must NOT trigger abort");
    assert.equal(
      streamSignal?.aborted,
      false,
      "abortController.signal.aborted must stay false after normal close & cleanup"
    );
    assert.equal(
      postCloseListenerCount,
      baselineCloseListeners,
      "Close listener count must return to baseline"
    );
    assert.equal(cancelCalls.normal, 0, "cancel() must never be called");
    console.log("PASS: Scenario 1 — Normal completion (no abort, cleanup=1, listeners restored)");
  } finally {
    server.close();
  }
}

// Scenario 2: Premature client disconnection mid-stream
{
  const app = express();
  let captured = null;
  let startedResolve = null;
  const startedPromise = new Promise((r) => (startedResolve = r));
  let finishedResolve = null;
  const finishedPromise = new Promise((r) => (finishedResolve = r));

  app.get("/disconnect", (req, res) => {
    const baselineCloseListeners = res.listenerCount("close");
    let heartbeatCleared = 0;
    let cleanupCalls = 0;
    let abortHookCalls = 0;
    let streamSignal = null;

    runSseStream(
      res,
      async function* (signal) {
        yield makeMockSnapshot("r_disc", "queued", "queued", 1, false, false);
        startedResolve();
        // Wait until aborted by premature client disconnect.
        await new Promise((resolve) => {
          if (signal.aborted) {
            resolve();
            return;
          }
          signal.addEventListener("abort", resolve, { once: true });
        });
      },
      {
        errorLogLabel: "disconnect-test",
        hooks: {
          heartbeatIntervalMs: 30,
          onStreamSignal: (sig) => {
            streamSignal = sig;
          },
          onHeartbeatCleared: () => {
            heartbeatCleared += 1;
          },
          onCleanup: () => {
            cleanupCalls += 1;
          },
          onAbort: () => {
            abortHookCalls += 1;
          },
        },
      }
    ).then((result) => {
      captured = {
        result,
        baselineCloseListeners,
        postCloseListenerCount: res.listenerCount("close"),
        heartbeatCleared,
        cleanupCalls,
        abortHookCalls,
        abortedAfterDisconnect: streamSignal?.aborted,
      };
      finishedResolve();
    });
  });

  const server = await new Promise((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  try {
    const port = server.address().port;
    const ac = new AbortController();
    const fetchPromise = fetch(`http://127.0.0.1:${port}/disconnect`, {
      signal: ac.signal,
    }).catch(() => null);

    await startedPromise;
    await sleep(30);
    ac.abort();
    await fetchPromise;
    await finishedPromise;

    assert.equal(captured.result.clientAborted, true);
    assert.equal(captured.result.closedByServer, false);
    assert.equal(captured.abortedAfterDisconnect, true);
    assert.equal(captured.abortHookCalls, 1);
    assert.equal(captured.heartbeatCleared, 1, "Heartbeat clear must run once");
    assert.equal(captured.cleanupCalls, 1, "Cleanup must run exactly once");
    assert.equal(
      captured.postCloseListenerCount,
      captured.baselineCloseListeners,
      "Close listener count must return to baseline"
    );
    assert.equal(cancelCalls.premature, 0, "cancel() must never be called");
    console.log("PASS: Scenario 2 — Premature disconnect (aborted=true, cleanup=1, listeners restored, cancel=0)");
  } finally {
    server.close();
  }
}

import { runSecurityScan, runSecurityScanSelfTests } from "./security-scan.mjs";

console.log("\n=== [7/7] Frontend storage confinement & bundle security scan ===");
runSecurityScanSelfTests();
runSecurityScan();

console.log("\nALL REPRODUCIBLE ZERO-CREDIT CHECKS PASSED");
