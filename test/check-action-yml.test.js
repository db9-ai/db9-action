"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { parseActionYml, validateActionRepository } = require("../scripts/check-action-yml");

const repoRoot = path.resolve(__dirname, "..");
const baselineActionYml = fs.readFileSync(path.join(repoRoot, "action.yml"), "utf8");

test("current repository passes structured action.yml and dist runtime verification", () => {
  const manifest = validateActionRepository({ rootDir: repoRoot });
  assert.equal(manifest.runs.using, "node24");
  assert.equal(manifest.runs.main, "dist/index.js");
  assert.equal(manifest.runs.post, "dist/cleanup.js");
  assert.equal(manifest.runs["post-if"], "always()");
});

test("commented-out expected entry points cannot bypass action.yml verification", () => {
  const commentBypassMain = baselineActionYml.replace(
    '  main: "dist/index.js"',
    '  # main: "dist/index.js"\n  main: "dist/cleanup.js"',
  );
  assert.throws(
    () => validateActionRepository({ rootDir: repoRoot, actionYmlText: commentBypassMain }),
    /runs\.main must be "dist\/index\.js"/,
  );

  const commentBypassPost = baselineActionYml.replace(
    '  post: "dist/cleanup.js"',
    '  # post: "dist/cleanup.js"\n  post: "dist/index.js"',
  );
  assert.throws(
    () => validateActionRepository({ rootDir: repoRoot, actionYmlText: commentBypassPost }),
    /runs\.post must be "dist\/cleanup\.js"/,
  );

  const commentBypassRuntime = baselineActionYml.replace(
    '  using: "node24"',
    '  # using: "node24"\n  using: "node20"',
  );
  assert.throws(
    () => validateActionRepository({ rootDir: repoRoot, actionYmlText: commentBypassRuntime }),
    /runs\.using must be "node24"/,
  );
});

test("duplicate keys, altered defaults, or input/output drift between action.yml and dist are rejected", () => {
  const duplicateMain = `${baselineActionYml}\nruns:\n  using: "node24"\n  main: "dist/cleanup.js"\n  post: "dist/cleanup.js"\n  post-if: "always()"\n`;
  assert.throws(
    () => parseActionYml(duplicateMain),
    /Duplicate key "runs"/,
  );

  const duplicateNested = baselineActionYml.replace(
    '  main: "dist/index.js"',
    '  main: "dist/index.js"\n  main: "dist/cleanup.js"',
  );
  assert.throws(
    () => parseActionYml(duplicateNested),
    /Duplicate key "main"/,
  );

  const driftedInput = `${baselineActionYml.replace(/runs:[\s\S]*$/, "")}  undeclared-input:\n    description: Extra input\n    required: false\n\n${baselineActionYml.match(/runs:[\s\S]*$/)[0]}`;
  assert.throws(
    () => validateActionRepository({ rootDir: repoRoot, actionYmlText: driftedInput }),
    /mismatch/,
  );

  const driftedDefault = baselineActionYml.replace(
    '    default: "120"',
    '    default: "90"',
  );
  assert.throws(
    () => validateActionRepository({ rootDir: repoRoot, actionYmlText: driftedDefault }),
    /Default mismatch for input "wait-timeout-seconds"/,
  );
});

test("missing or tampered dist entry-point wiring is rejected", () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "db9-manifest-check-"));
  try {
    fs.cpSync(path.join(repoRoot, "action.yml"), path.join(tempRoot, "action.yml"));
    fs.cpSync(path.join(repoRoot, "dist"), path.join(tempRoot, "dist"), { recursive: true });
    validateActionRepository({ rootDir: tempRoot });

    fs.writeFileSync(path.join(tempRoot, "dist/index.js"), '"use strict";\n// runMain() setFailed\nconsole.log("noop");\n');
    assert.throws(
      () => validateActionRepository({ rootDir: tempRoot }),
      /dist\/index\.js must invoke runMain\(\)/,
    );

    fs.rmSync(path.join(tempRoot, "dist/cleanup.js"));
    fs.cpSync(path.join(repoRoot, "dist/index.js"), path.join(tempRoot, "dist/index.js"));
    assert.throws(
      () => validateActionRepository({ rootDir: tempRoot }),
      /Referenced dist file does not exist: dist\/cleanup\.js/,
    );
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});
