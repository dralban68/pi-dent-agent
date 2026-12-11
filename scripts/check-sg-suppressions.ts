// Fails on an ast-grep suppression comment that states no reason. Whether a suppression still
// covers a hit is ast-grep's own report: the `sg` script runs it with `--error=unused-suppression`.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

const ROOTS = ["index.ts", "lib", "scripts"];
const SKIP_DIRS = new Set(["node_modules", "test", "perf", ".pi"]);
const SOURCE = /\.[cm]?[jt]sx?$/;
// A suppression comment, then its form: `: <id>[, <id>…] -- <reason>`.
const SUPPRESSION = /\/\/\s*ast-grep-ignore\b(.*)$/;
const FORM = /^:\s*([\w-]+(?:\s*,\s*[\w-]+)*)\s+--\s+\S/;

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

function main(): void {
  const problems: string[] = [];
  for (const file of ROOTS.flatMap(sourceFiles)) {
    readFileSync(file, "utf8")
      .split("\n")
      .forEach((text, index) => {
        const match = SUPPRESSION.exec(text);
        if (match === null || FORM.test(match[1] ?? "")) return;
        problems.push(
          `${file}:${index + 1}: ast-grep-ignore needs the form "<rule-id> -- <reason>": state why the failure needs no report`,
        );
      });
  }
  for (const problem of problems) process.stderr.write(`${problem}\n`);
  if (problems.length > 0) process.exitCode = 1;
}

main();
