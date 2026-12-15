// Why: the scan sees only git-tracked files of index.ts, lib/**, scripts/**, specs/**, docs/**,
// README.md and AGENTS.md with .ts .mts .mjs .js .md extensions; files outside, other file types,
// and glyph sequences whose parts are not \p{Extended_Pictographic} themselves (ZWJ, variation
// selectors, skin-tone modifiers) are not found, and a NUL-bearing file is skipped as binary; a
// sequence is checked part by part, so each of its pictographic parts needs its own ALLOWED entry.
import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

export interface AllowedGlyph {
  char: string;
  reason: string;
}

export type AllowedMap = Readonly<Record<string, ReadonlyArray<AllowedGlyph>>>;

export interface Finding {
  file: string;
  line: number;
  column: number;
  char: string;
}

// Why: an ALLOWED entry exists only with the spec or doc that requires the glyph, and goes when
// the occurrence does.
export const ALLOWED: AllowedMap = {};

export const GUIDANCE =
  "Remove the emoji, or add it to ALLOWED in scripts/check-decoration.ts with the spec that requires it.";

const SCOPED_DIRS = ["lib/", "scripts/", "specs/", "docs/"];
const EXACT_FILES = new Set(["index.ts", "README.md", "AGENTS.md"]);
const EXTENSIONS = new Set([".ts", ".mts", ".mjs", ".js", ".md"]);

export function inScope(path: string): boolean {
  if (!EXTENSIONS.has(extname(path))) return false;
  return EXACT_FILES.has(path) || SCOPED_DIRS.some((dir) => path.startsWith(dir));
}

export function scanDecoration(
  text: string,
  file: string,
  allowed: AllowedMap,
): { findings: Finding[]; used: Set<string> } {
  const findings: Finding[] = [];
  const used = new Set<string>();
  const allowedChars = new Set((allowed[file] ?? []).map((entry) => entry.char));
  const lines = text.split("\n");
  for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
    let column = 0;
    for (const char of lines[lineIndex] ?? "") {
      column += 1;
      if (!/\p{Extended_Pictographic}/u.test(char)) continue;
      if (allowedChars.has(char)) {
        used.add(`${file}\u0000${char}`);
        continue;
      }
      findings.push({ file, line: lineIndex + 1, column, char });
    }
  }
  return { findings, used };
}

export function staleAllowances(allowed: AllowedMap, used: Set<string>): string[] {
  const stale: string[] = [];
  for (const [path, entries] of Object.entries(allowed)) {
    for (const entry of entries) {
      if (used.has(`${path}\u0000${entry.char}`)) continue;
      stale.push(
        `scripts/check-decoration.ts: stale ALLOWED entry for ${path}: ` +
          `${JSON.stringify(entry.char)} no longer appears in any scanned file ` +
          `(reason: ${JSON.stringify(entry.reason)}); remove the entry.`,
      );
    }
  }
  return stale;
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export interface Sink {
  out(text: string): void;
  err(text: string): void;
}

export async function checkDecoration(root: string, sink: Sink): Promise<number> {
  let listed: string;
  try {
    listed = (
      await promisify(execFile)("git", ["ls-files", "-z"], {
        cwd: root,
        maxBuffer: 64 * 1024 * 1024,
      })
    ).stdout;
  } catch (error) {
    sink.err(`check-decoration: git ls-files failed: ${message(error)}\n`);
    return 1;
  }
  let failed = false;
  const findings: Finding[] = [];
  const used = new Set<string>();
  for (const path of listed.split("\0").filter(inScope)) {
    let text: string;
    try {
      text = readFileSync(join(root, path), "utf8");
    } catch (error) {
      sink.err(`check-decoration: cannot read ${path}: ${message(error)}\n`);
      failed = true;
      continue;
    }
    if (text.includes("\0")) {
      sink.err(`skipped (binary): ${path}\n`);
      continue;
    }
    const scanned = scanDecoration(text, path, ALLOWED);
    findings.push(...scanned.findings);
    for (const key of scanned.used) used.add(key);
  }
  const stale = staleAllowances(ALLOWED, used);
  if (findings.length === 0 && stale.length === 0 && !failed) return 0;
  for (const finding of findings) {
    sink.out(`${finding.file}:${finding.line}:${finding.column}: ${finding.char}\n`);
  }
  for (const line of stale) {
    sink.out(`${line}\n`);
  }
  if (findings.length > 0 || stale.length > 0) sink.out(`${GUIDANCE}\n`);
  return 1;
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  checkDecoration(resolve(import.meta.dirname, ".."), {
    out: (text) => process.stdout.write(text),
    err: (text) => process.stderr.write(text),
  })
    .then((code) => {
      process.exitCode = code;
    })
    .catch((error: unknown) => {
      process.stderr.write(`check-decoration: ${message(error)}\n`);
      process.exitCode = 1;
    });
}
