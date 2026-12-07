"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const github = require("../dist/github");
const { normalizeApiUrl, readInputs, sanitizeMode } = require("../dist/db9-action");

const sentinel = "sensitive-input-canary-98765";

test("validators report fixed error messages without echoing raw input values", (t) => {
  const previous = { ...process.env };
  t.after(() => {
    process.env = previous;
  });

  assert.throws(
    () => normalizeApiUrl(`not-a-url-${sentinel}`),
    { message: "DB9 API URL must be an https URL" },
  );
  assert.throws(
    () => normalizeApiUrl(`postgresql://user:${sentinel}@db.example.test:5432/postgres`),
    { message: "DB9 API URL must use https" },
  );
  assert.throws(
    () => sanitizeMode(`mode-${sentinel}`),
    { message: "Input mode must be database or branch" },
  );

  for (const boolName of ["wait", "cleanup", "export-env"]) {
    process.env[`INPUT_${boolName.toUpperCase()}`] = `bool-${sentinel}`;
    assert.throws(
      () => github.getBooleanInput(boolName, true),
      { message: `Input ${boolName} must be true or false` },
    );
    delete process.env[`INPUT_${boolName.toUpperCase()}`];
  }

  for (const waitName of ["wait-interval-seconds", "wait-timeout-seconds"]) {
    for (const name of Object.keys(process.env)) {
      if (name.startsWith("INPUT_")) {
        delete process.env[name];
      }
    }
    process.env[`INPUT_${waitName.toUpperCase()}`] = `wait-${sentinel}`;
    assert.throws(
      () => readInputs(),
      { message: `Input ${waitName} must be an integer between 1 and 86400` },
    );
  }
});

test("main and post entry points never reflect invalid input values in workflow annotations", () => {
  const cases = [
    { env: { "INPUT_DB9-API-URL": `malformed-${sentinel}` }, expected: "::error::DB9 API URL must be an https URL" },
    { env: { "INPUT_DB9-API-URL": `http://user:${sentinel}@example.test` }, expected: "::error::DB9 API URL must use https" },
    { env: { INPUT_MODE: `invalid-${sentinel}` }, expected: "::error::Input mode must be database or branch" },
    { env: { INPUT_WAIT: `invalid-${sentinel}` }, expected: "::error::Input wait must be true or false" },
    { env: { INPUT_CLEANUP: `invalid-${sentinel}` }, expected: "::error::Input cleanup must be true or false" },
    { env: { "INPUT_EXPORT-ENV": `invalid-${sentinel}` }, expected: "::error::Input export-env must be true or false" },
    {
      env: { "INPUT_WAIT-TIMEOUT-SECONDS": `invalid-${sentinel}` },
      expected: "::error::Input wait-timeout-seconds must be an integer between 1 and 86400",
    },
    {
      env: { "INPUT_WAIT-INTERVAL-SECONDS": `invalid-${sentinel}` },
      expected: "::error::Input wait-interval-seconds must be an integer between 1 and 86400",
    },
  ];

  for (const { env: extraEnv, expected } of cases) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "db9-redact-err-"));
    try {
      const childEnv = { ...process.env };
      for (const name of Object.keys(childEnv)) {
        if (/^(INPUT_|STATE_|GITHUB_)/.test(name)) {
          delete childEnv[name];
        }
      }
      Object.assign(childEnv, extraEnv);
      const result = spawnSync(process.execPath, [path.resolve(__dirname, "../dist/index.js")], {
        cwd: path.resolve(__dirname, ".."),
        env: childEnv,
        encoding: "utf8",
        timeout: 10000,
      });
      assert.ifError(result.error);
      assert.equal(result.status, 1);
      assert.equal(result.stdout.trim(), expected);
      assert.equal(result.stderr, "");
      assert.equal(result.stdout.includes(sentinel), false);
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  }

  const recordPayload = Buffer.from(JSON.stringify({
    created: "true",
    cleanup: "true",
    "database-id": "db_123",
    "api-url": `malformed-${sentinel}`,
  })).toString("base64url");
  const key = "post-key-fixture";
  const sig = crypto.createHmac("sha256", key).update(recordPayload).update("\0").update("").digest("base64url");
  const childEnv = { ...process.env };
  for (const name of Object.keys(childEnv)) {
    if (/^(INPUT_|STATE_|GITHUB_)/.test(name)) {
      delete childEnv[name];
    }
  }
  childEnv["INPUT_DB9-API-KEY"] = key;
  childEnv["STATE_cleanup-record"] = `v2.${recordPayload}.${sig}`;
  const postResult = spawnSync(process.execPath, [path.resolve(__dirname, "../dist/cleanup.js")], {
    cwd: path.resolve(__dirname, ".."),
    env: childEnv,
    encoding: "utf8",
    timeout: 10000,
  });
  assert.ifError(postResult.error);
  assert.equal(postResult.status, 0);
  assert.match(postResult.stdout, /::warning::DB9 cleanup failed: DB9 API URL must be an https URL/);
  assert.equal(postResult.stdout.includes(sentinel), false);
});
