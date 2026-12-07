"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { readInputs, runMain, waitForDatabaseActive } = require("../dist/db9-action");

async function withEnvironment(callback) {
  const previous = { ...process.env };
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "db9-wait-bounds-"));
  try {
    for (const name of Object.keys(process.env)) {
      if (/^(INPUT_|STATE_|GITHUB_)/.test(name)) {
        delete process.env[name];
      }
    }
    process.env.GITHUB_OUTPUT = path.join(directory, "output");
    process.env.GITHUB_ENV = path.join(directory, "env");
    process.env.GITHUB_STATE = path.join(directory, "state");
    process.env["INPUT_DB9-API-KEY"] = "api-key-fixture";
    return await callback(directory);
  } finally {
    process.env = previous;
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

test("readInputs accepts wait bounds up to 86400 seconds and defaults empty values", async (context) => {
  context.mock.method(console, "log", () => {});
  await withEnvironment(() => {
    const defaults = readInputs();
    assert.equal(defaults.waitIntervalSeconds, 2);
    assert.equal(defaults.waitTimeoutSeconds, 120);

    process.env["INPUT_WAIT-INTERVAL-SECONDS"] = "1";
    process.env["INPUT_WAIT-TIMEOUT-SECONDS"] = "86400";
    const bounded = readInputs();
    assert.equal(bounded.waitIntervalSeconds, 1);
    assert.equal(bounded.waitTimeoutSeconds, 86400);
  });
});

test("readInputs and runMain reject overflow or non-integer wait inputs before making API requests", async (context) => {
  context.mock.method(console, "log", () => {});
  const invalidValues = [
    "0",
    "-1",
    "1.5",
    "1e5",
    "0x10",
    "86401",
    "2147484",
    "9999999999999999",
    "Infinity",
    "not-a-number",
  ];
  for (const inputEnv of ["INPUT_WAIT-INTERVAL-SECONDS", "INPUT_WAIT-TIMEOUT-SECONDS"]) {
    const inputName = inputEnv === "INPUT_WAIT-INTERVAL-SECONDS"
      ? "wait-interval-seconds"
      : "wait-timeout-seconds";
    for (const value of invalidValues) {
      await withEnvironment(async (directory) => {
        process.env[inputEnv] = value;
        const calls = [];
        await assert.rejects(
          () => runMain({
            fetchImpl: async (url) => {
              calls.push(url);
              throw new Error("Unexpected API request");
            },
          }),
          { message: `Input ${inputName} must be an integer between 1 and 86400` },
        );
        assert.deepEqual(calls, []);
        for (const file of ["output", "env", "state"]) {
          assert.equal(fs.existsSync(path.join(directory, file)), false);
        }
      });
    }
  }
});

test("waitForDatabaseActive bounds sleep duration to remaining deadline and 32-bit timer limit", async (context) => {
  context.mock.method(console, "log", () => {});
  const delays = [];
  context.mock.method(global, "setTimeout", (fn, ms) => {
    delays.push(ms);
    assert.ok(Number.isInteger(ms) && ms >= 0 && ms <= 2147483647, `Unsafe timer delay: ${ms}`);
    queueMicrotask(fn);
    return 0;
  });

  let now = 10000;
  context.mock.method(Date, "now", () => {
    const current = now;
    now += 400;
    return current;
  });

  let polls = 0;
  const result = await waitForDatabaseActive(
    {
      apiUrl: "https://api.db9.ai",
      wait: true,
      waitTimeoutSeconds: 1,
      waitIntervalSeconds: 10,
    },
    { token: "api-key-fixture" },
    { id: "db_123", name: "ci-db", state: "CREATING" },
    {
      pollIntervalMs: 5000000000,
      fetchImpl: async () => {
        polls += 1;
        return new Response(JSON.stringify({ id: "db_123", name: "ci-db", state: "ACTIVE" }), { status: 200 });
      },
    },
  );

  assert.equal(result.state, "ACTIVE");
  assert.equal(polls, 1);
  assert.deepEqual(delays, [600]);

  await assert.rejects(
    () => waitForDatabaseActive(
      { apiUrl: "https://api.db9.ai", wait: true, waitTimeoutSeconds: 2147484, waitIntervalSeconds: 2 },
      { token: "api-key-fixture" },
      { id: "db_123", name: "ci-db", state: "CREATING" },
    ),
    /wait-timeout-seconds must be an integer between 1 and 86400/,
  );
});
