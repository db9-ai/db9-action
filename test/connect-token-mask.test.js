"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const github = require("../dist/github");
const { runMain } = require("../dist/db9-action");

const rawToken = "connect-secret+token/value!";
const encodedToken = "connect-secret%2Btoken%2Fvalue%21";

const invalidConnectResponses = [
  { payload: { token: rawToken, host: "pg.db9.ai", port: 5433 }, expected: /missing user/ },
  { payload: { user: "db_123.admin", token: rawToken, port: 5433 }, expected: /missing host/ },
  {
    payload: {
      user: "db_123.admin",
      token: rawToken,
      host: "pg.db9.ai?sslmode=disable",
      port: 5433,
    },
    expected: /invalid host/,
  },
  {
    payload: {
      user: "db_123.admin",
      token: rawToken,
      host: "pg.db9.ai",
      port: 70000,
    },
    expected: /missing or invalid port/,
  },
];

async function withEnvironment(callback) {
  const previous = { ...process.env };
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "db9-token-mask-"));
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
    process.env["INPUT_DATABASE-NAME"] = "mask-check";
    return await callback(directory);
  } finally {
    process.env = previous;
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

test("connect token and its URI-encoded form are masked before DSN assembly throws", async (context) => {
  const masked = [];
  context.mock.method(github, "setSecret", (value) => masked.push(value));
  context.mock.method(console, "log", () => {});

  for (const { payload, expected } of invalidConnectResponses) {
    await withEnvironment(async () => {
      masked.length = 0;
      const fetchImpl = async (url, options = {}) => {
        const key = `${options.method || "GET"} ${new URL(url).pathname}`;
        if (key === "POST /customer/databases") {
          return new Response(JSON.stringify({ id: "db_123", name: "mask-check", state: "ACTIVE" }), { status: 201 });
        }
        if (key === "POST /customer/databases/db_123/connect-token") {
          return new Response(JSON.stringify(payload), { status: 201 });
        }
        throw new Error(`Unexpected request: ${key}`);
      };

      await assert.rejects(() => runMain({ fetchImpl }), expected);
      assert.ok(masked.includes(rawToken), "raw connect token must be masked before throwing");
      assert.ok(masked.includes(encodedToken), "encoded connect token must be masked before throwing");
      assert.equal(fs.existsSync(process.env.GITHUB_OUTPUT), false);
      assert.equal(fs.existsSync(process.env.GITHUB_ENV), false);
    });
  }
});

test("index entry point emits ::add-mask:: for connect token before error annotation on malformed DSN fields", async () => {
  await withEnvironment(async () => {
    const result = spawnSync(process.execPath, ["-e", `
      global.fetch = async (url) => {
        const pathname = new URL(url).pathname;
        if (pathname === "/customer/databases") {
          return new Response(JSON.stringify({ id: "db_123", name: "mask-check", state: "ACTIVE" }), { status: 201 });
        }
        if (pathname === "/customer/databases/db_123/connect-token") {
          return new Response(JSON.stringify({
            user: "db_123.admin",
            token: ${JSON.stringify(rawToken)},
            host: "pg.db9.ai/invalid",
            port: 5433,
          }), { status: 201 });
        }
        throw new Error("Unexpected API request");
      };
      require("./dist/index.js");
    `], {
      cwd: path.resolve(__dirname, ".."),
      env: process.env,
      encoding: "utf8",
      timeout: 10000,
    });

    assert.ifError(result.error);
    assert.equal(result.status, 1, result.stdout + result.stderr);
    const lines = result.stdout.trim().split(/\r?\n/);
    const rawMaskIndex = lines.indexOf(`::add-mask::${rawToken}`);
    const encodedMaskIndex = lines.indexOf(`::add-mask::${encodedToken.replace(/%/g, "%25")}`);
    const errorIndex = lines.indexOf("::error::Invalid DB9 connect-token response: invalid host");
    assert.ok(rawMaskIndex >= 0, "stdout must register raw token mask");
    assert.ok(encodedMaskIndex >= 0, "stdout must register encoded token mask");
    assert.ok(errorIndex > rawMaskIndex && errorIndex > encodedMaskIndex, "masks must precede ::error::");
  });
});
