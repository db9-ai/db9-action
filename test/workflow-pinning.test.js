"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

function extractWorkflowUses(workflowText) {
  const references = [];
  for (const rawLine of workflowText.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#")) {
      continue;
    }
    const match = rawLine.match(/^\s*(?:-\s*)?uses:\s*([^\s#]+)/);
    if (match) {
      references.push(match[1].replace(/^['"]|['"]$/g, ""));
    }
  }
  return references;
}

function isImmutableUsesReference(reference) {
  if (reference === "./" || reference.startsWith("./")) {
    return true;
  }
  return /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*@[0-9a-f]{40}$/.test(reference);
}

test("all GitHub workflow action references are pinned to local paths or 40-char commit SHAs", () => {
  const workflowsDir = path.resolve(__dirname, "../.github/workflows");
  const files = fs.readdirSync(workflowsDir).filter((name) => /\.ya?ml$/.test(name)).sort();
  assert.ok(files.length > 0, "expected workflow files under .github/workflows");

  for (const file of files) {
    const content = fs.readFileSync(path.join(workflowsDir, file), "utf8");
    const references = extractWorkflowUses(content);
    assert.ok(references.length > 0, `expected at least one uses reference in ${file}`);
    for (const ref of references) {
      assert.ok(
        isImmutableUsesReference(ref),
        `${file} must pin action reference to a 40-char commit SHA or local path, got: ${ref}`,
      );
    }
  }
});

test("workflow pinning helper rejects mutable tags and short SHAs", () => {
  for (const mutable of [
    "actions/checkout@v6",
    "actions/setup-node@v6.0.0",
    "db9-ai/db9-action@main",
    "db9-ai/db9-action@30980c9",
    "actions/checkout@D23441A48E516B6C34AEA4FA41551A30E30AF803",
  ]) {
    assert.equal(isImmutableUsesReference(mutable), false, mutable);
  }
  assert.equal(isImmutableUsesReference("./"), true);
  assert.equal(
    isImmutableUsesReference("actions/checkout@d23441a48e516b6c34aea4fa41551a30e30af803"),
    true,
  );
});
