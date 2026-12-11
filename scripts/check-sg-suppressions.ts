// Fails on an ast-grep suppression comment that no longer suppresses a hit, or that states no
// reason. ast-grep cannot report stale suppressions itself: this scans a copy of the sources with
// every suppression comment disarmed and expects each comment's rule to hit the line it covers.
import { execFile } from "node:child_process";
import {
  cpSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";

const ROOTS = ["index.ts", "lib", "scripts"];
const SKIP_DIRS = new Set(["node_modules", "test", "perf", ".pi"]);
const SOURCE = /\.[cm]?[jt]sx?$/;
// A suppression comment, then its form: `: <id>[, <id>…] -- <reason>`.
const SUPPRESSION = /\/\/\s*ast-grep-ignore\b(.*)$/;
const FORM = /^:\s*([\w-]+(?:\s*,\s*[\w-]+)*)\s+--\s+\S/;

interface Suppression {
  file: string;
  /** 1-based line of the comment. */
  line: number;
  ids: string[];
  /** 1-based line whose hits the comment suppresses. */
  covers: number;
}

function sourceFiles(path: string): string[] {
  if (statSync(path).isFile()) return [path];
  const entries = readdirSync(path, { withFileTypes: true, recursive: true });
  const files: string[] = [];
  for (const entry of entries) {
    if (!entry.isFile() || !SOURCE.test(entry.name)) continue;
    const file = relative(".", join(entry.parentPath, entry.name));
    if (file.split("/").some((part) => SKIP_DIRS.has(part))) continue;
    files.push(file);
  }
  return files;
}

function scanComments(files: string[], problems: string[]): Map<string, Suppression[]> {
  const byFile = new Map<string, Suppression[]>();
  for (const file of files) {
    const lines = readFileSync(file, "utf8").split("\n");
    const found: Suppression[] = [];
    lines.forEach((text, index) => {
      const match = SUPPRESSION.exec(text);
      if (match === null) return;
      const line = index + 1;
      const form = FORM.exec(match[1] ?? "");
      if (form === null) {
        problems.push(
          `${file}:${line}: ast-grep-ignore needs the form "<rule-id> -- <reason>": state why the failure needs no report`,
        );
        return;
      }
      const ids = (form[1] ?? "").split(",").map((id) => id.trim());
      // A comment alone on its line covers the next line; after code, its own line.
      const covers = text.slice(0, match.index).trim() === "" ? line + 1 : line;
      found.push({ file, line, ids, covers });
    });
    if (found.length > 0) byFile.set(file, found);
  }
  return byFile;
}

function hitKeys(output: string): Set<string> {
  const keys = new Set<string>();
  for (const text of output.split("\n")) {
    if (text.trim() === "") continue;
    const hit: unknown = JSON.parse(text);
    if (typeof hit !== "object" || hit === null)
      throw new Error(`unexpected ast-grep output: ${text}`);
    const file = Reflect.get(hit, "file");
    const ruleId = Reflect.get(hit, "ruleId");
    const range = Reflect.get(hit, "range");
    const start =
      typeof range === "object" && range !== null ? Reflect.get(range, "start") : undefined;
    const line =
      typeof start === "object" && start !== null ? Reflect.get(start, "line") : undefined;
    if (typeof file !== "string" || typeof ruleId !== "string" || typeof line !== "number") {
      throw new Error(`unexpected ast-grep hit: ${text}`);
    }
    keys.add(`${file}:${line + 1}:${ruleId}`);
  }
  return keys;
}

/** The JSON stream of an ast-grep scan; exit code 1 only means it found error-level hits. */
function scan(cwd: string): Promise<string> {
  const args = ["scan", "--config", join(process.cwd(), "sgconfig.yml"), "--json=stream"];
  for (const dir of SKIP_DIRS) args.push("--globs", `!${dir}/**`);
  const bin = join(process.cwd(), "node_modules/.bin/ast-grep");
  return new Promise((resolve, reject) => {
    execFile(
      bin,
      [...args, ...ROOTS],
      { cwd, maxBuffer: 64 * 1024 * 1024 },
      (error, stdout, stderr) => {
        if (error !== null && error.code !== 1)
          reject(new Error(`ast-grep failed: ${stderr}`, { cause: error }));
        else resolve(stdout);
      },
    );
  });
}

async function main(): Promise<void> {
  const problems: string[] = [];
  const byFile = scanComments(ROOTS.flatMap(sourceFiles), problems);
  const copy = mkdtempSync(join(tmpdir(), "sg-suppressions-"));
  try {
    for (const root of ROOTS) cpSync(root, join(copy, root), { recursive: true });
    for (const file of byFile.keys()) {
      const text = readFileSync(file, "utf8");
      writeFileSync(join(copy, file), text.replaceAll(/(\/\/\s*)ast-grep-ignore\b/g, "$1disarmed"));
    }
    const hits = hitKeys(await scan(copy));
    for (const found of byFile.values()) {
      for (const { file, line, ids, covers } of found) {
        for (const id of ids) {
          if (hits.has(`${file}:${covers}:${id}`)) continue;
          problems.push(
            `${file}:${line}: ${id} has no hit on line ${covers}. Remove the stale ast-grep-ignore`,
          );
        }
      }
    }
  } finally {
    rmSync(copy, { recursive: true, force: true });
  }
  for (const problem of problems) process.stderr.write(`${problem}\n`);
  if (problems.length > 0) process.exitCode = 1;
}

await main();
