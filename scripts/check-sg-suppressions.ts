// Fails on an ast-grep suppression comment that states no reason. Whether a suppression still
// covers a hit is ast-grep's own report: the `sg` script runs it with `--error=unused-suppression`.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOTS = ["index.ts", "lib", "scripts"];
const SKIP_DIRS = new Set(["node_modules", "test", "perf", ".pi"]);
const SOURCE = /\.[cm]?[jt]sx?$/;
// A suppression comment, then its form: `: <id>[, <id>…] -- <reason>`. Like ast-grep's
// `is_suppression_comment`, any comment counts when the marker is its first alphabetic text:
// after a `//` or `/*` opener, non-letters only may precede it, so `///`, `/*` and `/**` count.
const SUPPRESSION = /(?:\/\/|\/\*)[^A-Za-z]*ast-grep-ignore\b(.*)$/;
const FORM = /^:\s*([\w-]+(?:\s*,\s*[\w-]+)*)\s+--\s+\S/;
// A comment that names the marker with a misspelling: `ast-grep-<word>:` other than `ast-grep-ignore`.
const MISSPELLED = /(?:\/\/|\/\*)[^A-Za-z]*ast-grep-(?!ignore\b)[\w-]*\s*:/;

/** The problems in one file's text: one `file:line: message` per offending comment. */
export function suppressionProblems(file: string, text: string): string[] {
  const problems: string[] = [];
  text.split("\n").forEach((line, index) => {
    const match = SUPPRESSION.exec(line);
    if (match === null) {
      if (MISSPELLED.test(line)) {
        problems.push(
          `${file}:${index + 1}: misspelled ast-grep-ignore marker: write "ast-grep-ignore: <rule-id> -- <reason>"`,
        );
      }
      return;
    }
    // A one-line block comment closes with `*/`; strip it, or its `*` counts as the reason.
    if (FORM.test((match[1] ?? "").replace(/\s*\*\/$/, ""))) return;
    problems.push(
      `${file}:${index + 1}: ast-grep-ignore needs the form "<rule-id> -- <reason>": state why the failure needs no report`,
    );
  });
  return problems;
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

function main(): void {
  const problems: string[] = [];
  for (const file of ROOTS.flatMap(sourceFiles)) {
    problems.push(...suppressionProblems(file, readFileSync(file, "utf8")));
  }
  for (const problem of problems) process.stderr.write(`${problem}\n`);
  if (problems.length > 0) process.exitCode = 1;
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
