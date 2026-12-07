"use strict";

const fs = require("fs");
const path = require("path");

const INPUT_PROPERTY_MAP = {
  mode: "mode",
  "database-name": "databaseName",
  "database-name-prefix": "databaseNamePrefix",
  "worker-id": "workerId",
  region: "region",
  "project-id": "projectId",
  "database-user": "databaseUser",
  "source-database-id": "sourceDatabaseId",
  "source-database-name": "sourceDatabaseName",
  "snapshot-at": "snapshotAt",
  wait: "wait",
  "wait-timeout-seconds": "waitTimeoutSeconds",
  "wait-interval-seconds": "waitIntervalSeconds",
  "db9-api-key": "apiKey",
  "db9-api-url": "apiUrl",
  cleanup: "cleanup",
  "export-env": "exportEnv",
};

function stripYamlComment(line) {
  let quote = null;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (quote) {
      if (quote === '"' && ch === "\\") {
        i += 1;
        continue;
      }
      if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === "#" && (i === 0 || /\s/.test(line[i - 1]))) {
      return line.slice(0, i);
    }
  }
  if (quote) {
    throw new Error(`Unclosed quote in action.yml: ${line.trim()}`);
  }
  return line;
}

function parseYamlScalar(raw, lineNumber) {
  if (
    (raw.startsWith('"') && raw.endsWith('"') && raw.length >= 2) ||
    (raw.startsWith("'") && raw.endsWith("'") && raw.length >= 2)
  ) {
    const quote = raw[0];
    const inner = raw.slice(1, -1);
    if (quote === '"') {
      return inner.replace(/\\(["\\nrt])/g, (_m, esc) => {
        if (esc === "n") return "\n";
        if (esc === "r") return "\r";
        if (esc === "t") return "\t";
        return esc;
      });
    }
    return inner.replace(/''/g, "'");
  }
  if (raw.startsWith('"') || raw.startsWith("'")) {
    throw new Error(`Malformed quoted scalar on line ${lineNumber}`);
  }
  return raw;
}

function parseActionYml(text) {
  const root = Object.create(null);
  const stack = [{ indent: -2, target: root }];
  const lines = String(text).split(/\r?\n/);

  for (let idx = 0; idx < lines.length; idx += 1) {
    const lineNumber = idx + 1;
    const rawLine = lines[idx];
    if (rawLine.includes("\t")) {
      throw new Error(`Tab indentation is not allowed in action.yml (line ${lineNumber})`);
    }
    const withoutComment = stripYamlComment(rawLine).replace(/\s+$/, "");
    if (!withoutComment.trim()) {
      continue;
    }
    const indent = withoutComment.match(/^ */)[0].length;
    if (indent % 2 !== 0) {
      throw new Error(`Expected 2-space indentation in action.yml (line ${lineNumber})`);
    }
    const trimmed = withoutComment.slice(indent);
    const match = trimmed.match(/^([A-Za-z0-9_-]+):(?:\s+(.*))?$/);
    if (!match) {
      throw new Error(`Unsupported YAML syntax in action.yml (line ${lineNumber}): ${trimmed}`);
    }
    const [, key, rawValue] = match;

    while (stack.length > 1 && indent <= stack[stack.length - 1].indent) {
      stack.pop();
    }
    const parentFrame = stack[stack.length - 1];
    if (indent !== parentFrame.indent + 2) {
      throw new Error(`Unexpected indentation jump in action.yml (line ${lineNumber})`);
    }
    if (Object.prototype.hasOwnProperty.call(parentFrame.target, key)) {
      throw new Error(`Duplicate key "${key}" in action.yml (line ${lineNumber})`);
    }

    if (rawValue === undefined || rawValue === "") {
      const child = Object.create(null);
      parentFrame.target[key] = child;
      stack.push({ indent, target: child });
    } else {
      parentFrame.target[key] = parseYamlScalar(rawValue, lineNumber);
    }
  }

  return root;
}

function stripJsComments(source) {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^\s*\/\/.*$/gm, "");
}

function extractStringCalls(source, pattern) {
  const clean = stripJsComments(source);
  const found = new Set();
  let match;
  while ((match = pattern.exec(clean)) !== null) {
    found.add(match[1]);
  }
  return found;
}

function assertSameKeys(actualSet, expectedSet, label) {
  const missing = [...expectedSet].filter((item) => !actualSet.has(item));
  const extra = [...actualSet].filter((item) => !expectedSet.has(item));
  if (missing.length > 0 || extra.length > 0) {
    const details = [
      missing.length > 0 ? `missing: ${missing.join(", ")}` : "",
      extra.length > 0 ? `unexpected: ${extra.join(", ")}` : "",
    ].filter(Boolean).join("; ");
    throw new Error(`${label} mismatch (${details})`);
  }
}

function resolveInsideDist(rootDir, relativeTarget) {
  const distDir = path.resolve(rootDir, "dist");
  const resolved = path.resolve(rootDir, relativeTarget);
  const relative = path.relative(distDir, resolved);
  if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) {
    throw new Error(`Entry point "${relativeTarget}" must resolve inside dist/`);
  }
  let stat;
  try {
    stat = fs.statSync(resolved);
  } catch (_error) {
    throw new Error(`Referenced dist file does not exist: ${relativeTarget}`);
  }
  if (!stat.isFile() || stat.size === 0) {
    throw new Error(`Referenced dist file is empty or not a regular file: ${relativeTarget}`);
  }
  return resolved;
}

function readCleanDefaultInputs(actionModule) {
  const previous = { ...process.env };
  try {
    for (const key of Object.keys(process.env)) {
      if (key.startsWith("INPUT_")) {
        delete process.env[key];
      }
    }
    return actionModule.readInputs();
  } finally {
    process.env = previous;
  }
}

function validateActionRepository(options = {}) {
  const rootDir = path.resolve(options.rootDir || path.join(__dirname, ".."));
  const manifestText = options.actionYmlText !== undefined
    ? options.actionYmlText
    : fs.readFileSync(path.join(rootDir, "action.yml"), "utf8");

  const manifest = parseActionYml(manifestText);
  const allowedTopKeys = new Set(["name", "description", "author", "branding", "inputs", "outputs", "runs"]);
  assertSameKeys(new Set(Object.keys(manifest)), allowedTopKeys, "action.yml top-level keys");

  if (manifest.name !== "DB9 Action") {
    throw new Error(`Unexpected action.yml name: ${manifest.name}`);
  }
  if (manifest.description !== "Create temporary DB9 databases for GitHub Actions.") {
    throw new Error(`Unexpected action.yml description: ${manifest.description}`);
  }
  if (!manifest.runs || typeof manifest.runs !== "object") {
    throw new Error("action.yml runs section must be a mapping");
  }

  assertSameKeys(
    new Set(Object.keys(manifest.runs)),
    new Set(["using", "main", "post", "post-if"]),
    "action.yml runs keys",
  );
  if (manifest.runs.using !== "node24") {
    throw new Error(`action.yml runs.using must be "node24", got "${manifest.runs.using}"`);
  }
  if (manifest.runs.main !== "dist/index.js") {
    throw new Error(`action.yml runs.main must be "dist/index.js", got "${manifest.runs.main}"`);
  }
  if (manifest.runs.post !== "dist/cleanup.js") {
    throw new Error(`action.yml runs.post must be "dist/cleanup.js", got "${manifest.runs.post}"`);
  }
  if (manifest.runs["post-if"] !== "always()") {
    throw new Error(`action.yml runs.post-if must be "always()", got "${manifest.runs["post-if"]}"`);
  }

  const mainFile = resolveInsideDist(rootDir, manifest.runs.main);
  const postFile = resolveInsideDist(rootDir, manifest.runs.post);
  const actionImplFile = resolveInsideDist(rootDir, "dist/db9-action.js");
  const githubImplFile = resolveInsideDist(rootDir, "dist/github.js");

  const distDir = path.resolve(rootDir, "dist");
  const distFiles = fs.readdirSync(distDir).filter((name) => name.endsWith(".js"));
  for (const file of distFiles) {
    const fullPath = path.join(distDir, file);
    const cleanSource = stripJsComments(fs.readFileSync(fullPath, "utf8"));
    let reqMatch;
    const reqRegex = /require\(\s*["'](\.[^"']+)["']\s*\)/g;
    while ((reqMatch = reqRegex.exec(cleanSource)) !== null) {
      const target = reqMatch[1].endsWith(".js") ? reqMatch[1] : `${reqMatch[1]}.js`;
      const resolvedReq = path.resolve(distDir, target);
      if (path.dirname(resolvedReq) !== distDir || !fs.existsSync(resolvedReq)) {
        throw new Error(`Unresolved or out-of-tree relative require "${reqMatch[1]}" in dist/${file}`);
      }
    }
  }

  const mainSource = stripJsComments(fs.readFileSync(mainFile, "utf8"));
  if (!/\brunMain\s*\(\s*\)/.test(mainSource) || !/\bsetFailed\b/.test(mainSource)) {
    throw new Error("dist/index.js must invoke runMain() and report failures via github.setFailed");
  }
  const postSource = stripJsComments(fs.readFileSync(postFile, "utf8"));
  if (!/\bcleanupDatabase\s*\(\s*\)/.test(postSource)) {
    throw new Error("dist/cleanup.js must invoke cleanupDatabase()");
  }

  const actionSource = fs.readFileSync(actionImplFile, "utf8");
  const runtimeInputs = extractStringCalls(
    actionSource,
    /\bgithub\.(?:getInput|getBooleanInput)\(\s*["']([a-z0-9-]+)["']/g,
  );
  const runtimeOutputs = extractStringCalls(
    actionSource,
    /\bgithub\.setOutput\(\s*["']([a-z0-9-]+)["']/g,
  );

  if (!manifest.inputs || typeof manifest.inputs !== "object") {
    throw new Error("action.yml inputs section must be a mapping");
  }
  if (!manifest.outputs || typeof manifest.outputs !== "object") {
    throw new Error("action.yml outputs section must be a mapping");
  }

  const manifestInputs = new Set(Object.keys(manifest.inputs));
  const manifestOutputs = new Set(Object.keys(manifest.outputs));
  assertSameKeys(manifestInputs, runtimeInputs, "action.yml inputs vs dist/db9-action.js");
  assertSameKeys(manifestOutputs, runtimeOutputs, "action.yml outputs vs dist/db9-action.js");
  assertSameKeys(manifestInputs, new Set(Object.keys(INPUT_PROPERTY_MAP)), "action.yml inputs vs default contract map");

  for (const [inputName, spec] of Object.entries(manifest.inputs)) {
    if (!spec || typeof spec !== "object" || !spec.description) {
      throw new Error(`Input "${inputName}" in action.yml must define a description`);
    }
  }
  for (const [outputName, spec] of Object.entries(manifest.outputs)) {
    if (!spec || typeof spec !== "object" || !spec.description) {
      throw new Error(`Output "${outputName}" in action.yml must define a description`);
    }
  }

  const actionModule = require(actionImplFile);
  const githubModule = require(githubImplFile);
  for (const fnName of ["runMain", "cleanupDatabase", "readInputs"]) {
    if (typeof actionModule[fnName] !== "function") {
      throw new Error(`dist/db9-action.js must export function ${fnName}`);
    }
  }
  for (const fnName of ["getInput", "getBooleanInput", "setOutput", "setFailed", "setSecret"]) {
    if (typeof githubModule[fnName] !== "function") {
      throw new Error(`dist/github.js must export function ${fnName}`);
    }
  }

  const runtimeDefaults = readCleanDefaultInputs(actionModule);
  for (const [inputName, propName] of Object.entries(INPUT_PROPERTY_MAP)) {
    const declaredDefault = manifest.inputs[inputName].default;
    const actualDefault = String(runtimeDefaults[propName]);
    const expectedDefault = declaredDefault === undefined ? "" : String(declaredDefault);
    if (actualDefault !== expectedDefault) {
      throw new Error(
        `Default mismatch for input "${inputName}": action.yml has "${expectedDefault}", dist/db9-action.js has "${actualDefault}"`,
      );
    }
  }

  return manifest;
}

if (require.main === module) {
  try {
    validateActionRepository();
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }
}

module.exports = {
  parseActionYml,
  validateActionRepository,
};
