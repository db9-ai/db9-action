"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const {
  cleanupDatabase,
  connectDatabase,
  getDatabase,
  runMain,
} = require("../dist/db9-action");

async function withEnvironment(anonymous, callback) {
  const previous = { ...process.env };
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "db9-poll-id-test-"));
  try {
    for (const name of Object.keys(process.env)) {
      if (/^(INPUT_|STATE_|GITHUB_)/.test(name) || name === "DATABASE_URL" || name === "DB9_DATABASE_URL") {
        delete process.env[name];
      }
    }
    process.env.GITHUB_OUTPUT = path.join(directory, "output");
    process.env.GITHUB_ENV = path.join(directory, "env");
    process.env.GITHUB_STATE = path.join(directory, "state");
    if (!anonymous) {
      process.env["INPUT_DB9-API-KEY"] = "api-key-fixture";
    }
    return await callback(directory);
  } finally {
    process.env = previous;
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

function loadSavedState(stateFile) {
  const state = fs.readFileSync(stateFile, "utf8");
  for (const line of state.trimEnd().split(/\r?\n/)) {
    const separator = line.indexOf("=");
    process.env[`STATE_${line.slice(0, separator)}`] = line.slice(separator + 1);
  }
}

test("status polling preserves validated database ID when poll omits or blanks id", async (context) => {
  context.mock.method(console, "log", () => {});
  for (const anonymous of [false, true]) {
    for (const mode of ["database", "branch"]) {
      for (const polledId of ["", "   ", undefined, null]) {
        await withEnvironment(anonymous, async () => {
          process.env.INPUT_MODE = mode;
          process.env["INPUT_PROJECT-ID"] = "project-1";
          process.env["INPUT_SOURCE-DATABASE-ID"] = "db_source";
          process.env["INPUT_DATABASE-NAME"] = "shared-name";
          const calls = [];
          const fetchImpl = async (url, options = {}) => {
            const parsed = new URL(url);
            const key = `${options.method || "GET"} ${parsed.pathname}`;
            calls.push(key);
            if (key === "POST /customer/anonymous-register") {
              return new Response(JSON.stringify({
                token: "anon-token",
                anonymous_id: "anon-id",
                anonymous_secret: "anon-secret",
              }), { status: 200 });
            }
            if (key === "GET /customer/databases") {
              return new Response(JSON.stringify([{ id: "db_source", project_id: "project-1" }]), { status: 200 });
            }
            if (key === "POST /customer/databases" || key === "POST /customer/databases/db_source/branch") {
              return new Response(JSON.stringify({
                id: "db_created",
                name: "shared-name",
                state: "CREATING",
              }), { status: 201 });
            }
            if (key === "GET /customer/databases/db_created") {
              const payload = { name: "shared-name", state: "ACTIVE" };
              if (polledId !== undefined) {
                payload.id = polledId;
              }
              return new Response(JSON.stringify(payload), { status: 200 });
            }
            if (key === "POST /customer/databases/db_created/connect-token") {
              return new Response(JSON.stringify({
                user: "db_created.admin",
                token: "connect-token",
                host: "pg.db9.ai",
                port: 5433,
                database: "postgres",
              }), { status: 201 });
            }
            if (key === "DELETE /customer/databases/db_created") {
              return new Response("{}", { status: 200 });
            }
            throw new Error(`Unexpected request: ${key}`);
          };

          await runMain({ fetchImpl, pollIntervalMs: 1 });

          assert.ok(!calls.includes("POST /customer/databases/shared-name/connect-token"));
          assert.ok(calls.includes("POST /customer/databases/db_created/connect-token"));
          const output = fs.readFileSync(process.env.GITHUB_OUTPUT, "utf8");
          assert.match(output, /^database-id=db_created$/m);

          loadSavedState(process.env.GITHUB_STATE);
          const beforeCleanup = calls.length;
          await cleanupDatabase({ fetchImpl });
          assert.deepEqual(calls.slice(beforeCleanup), ["DELETE /customer/databases/db_created"]);
        });
      }
    }
  }
});

test("status polling rejects mismatched or non-string database IDs while keeping pre-wait cleanup record", async (context) => {
  context.mock.method(console, "log", () => {});
  for (const badId of ["db_other_tenant", 123, {}, []]) {
    await withEnvironment(false, async () => {
      process.env["INPUT_DATABASE-NAME"] = "shared-name";
      const calls = [];
      const fetchImpl = async (url, options = {}) => {
        const parsed = new URL(url);
        const key = `${options.method || "GET"} ${parsed.pathname}`;
        calls.push(key);
        if (key === "POST /customer/databases") {
          return new Response(JSON.stringify({ id: "db_created", name: "shared-name", state: "CREATING" }), { status: 201 });
        }
        if (key === "GET /customer/databases/db_created") {
          return new Response(JSON.stringify({ id: badId, name: "shared-name", state: "ACTIVE" }), { status: 200 });
        }
        if (key === "DELETE /customer/databases/db_created") {
          return new Response("{}", { status: 200 });
        }
        throw new Error(`Unexpected request: ${key}`);
      };

      await assert.rejects(
        () => runMain({ fetchImpl, pollIntervalMs: 1 }),
        typeof badId === "string" ? /mismatched database ID/ : /invalid database ID/,
      );
      assert.deepEqual(calls, ["POST /customer/databases", "GET /customer/databases/db_created"]);
      assert.equal(fs.existsSync(process.env.GITHUB_OUTPUT), false);

      loadSavedState(process.env.GITHUB_STATE);
      await cleanupDatabase({ fetchImpl });
      assert.equal(calls.at(-1), "DELETE /customer/databases/db_created");
    });
  }
});

test("getDatabase and connectDatabase refuse to fall back to database name when ID is missing", async () => {
  const inputs = { apiUrl: "https://api.db9.ai", databaseUser: "admin" };
  const access = { token: "token-fixture" };
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(url);
    throw new Error("Unexpected API request");
  };
  for (const invalidId of [undefined, null, "", "   ", 42]) {
    const database = { id: invalidId, name: "shared-name" };
    await assert.rejects(() => getDatabase(inputs, access, database, { fetchImpl }), /valid DB9 database ID/);
    await assert.rejects(() => connectDatabase(inputs, access, database, { fetchImpl }), /valid DB9 database ID/);
  }
  assert.deepEqual(calls, []);
});
