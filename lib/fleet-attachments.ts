import { randomBytes } from "node:crypto";
import { accessSync, constants, copyFileSync, mkdirSync, rmSync, statSync } from "node:fs";
import { basename, isAbsolute, join, resolve } from "node:path";
import { errorCode, errorMessage } from "./util.ts";

// specs/fleet-tool.md#attachments

export type FleetAttachmentShare = { ok: true; body: string } | { ok: false; error: string };

/** specs/fleet-tool.md#attachments: copies the entries into a new `fleet-attachments/<id>/` folder and returns the body the recipients get; without entries the body is unchanged. */
export function shareFleetAttachments(input: {
  entries: readonly string[] | undefined;
  body: string;
  cwd: string;
  env: Readonly<Record<string, string>> | undefined;
}): FleetAttachmentShare {
  const entries = input.entries;
  if (entries === undefined) return { ok: true, body: input.body };
  const sessionDir = input.env?.PI_DENT_SESSION_DIR ?? process.env.PI_DENT_SESSION_DIR;
  if (sessionDir === undefined || sessionDir === "") {
    return {
      ok: false,
      error: "attachments need a session folder: PI_DENT_SESSION_DIR is not set",
    };
  }
  const sources: Array<{ entry: string; path: string }> = [];
  for (const entry of entries) {
    const trimmed = entry.trim();
    const path = isAbsolute(trimmed) ? trimmed : resolve(input.cwd, trimmed);
    try {
      if (!statSync(path).isFile()) throw new Error("not a regular file");
      accessSync(path, constants.R_OK);
    } catch (error) {
      return {
        ok: false,
        error: `attachment "${entry}" is not a readable file: ${errorMessage(error)}`,
      };
    }
    sources.push({ entry, path });
  }

  let folder: string;
  try {
    folder = createAttachmentFolder(join(sessionDir, "fleet-attachments"));
  } catch (error) {
    return { ok: false, error: `attachments need a session folder: ${errorMessage(error)}` };
  }
  const copies: string[] = [];
  for (const [index, source] of sources.entries()) {
    const copy = join(folder, `${index + 1}-${basename(source.path)}`);
    try {
      copyFileSync(source.path, copy);
    } catch (error) {
      const failure = `attachment "${source.entry}" could not be copied: ${errorMessage(error)}`;
      return { ok: false, error: withFolderRemoved(folder, failure) };
    }
    copies.push(copy);
  }
  return {
    ok: true,
    body: [input.body, "", "Attachments:", ...copies.map((copy) => `- ${copy}`)].join("\n"),
  };
}

// specs/fleet-tool.md#attachments: a new folder under `root` whose 8-hex name is free.
function createAttachmentFolder(root: string): string {
  mkdirSync(root, { recursive: true });
  // Why: 8 hex digits collide rarely; a bounded retry keeps a stuck name from looping forever.
  for (let attempt = 0; attempt < 16; attempt += 1) {
    const folder = join(root, randomBytes(4).toString("hex"));
    try {
      mkdirSync(folder);
      return folder;
    } catch (error) {
      if (errorCode(error) !== "EEXIST") throw error;
    }
  }
  throw new Error(`no free folder name under ${root}`);
}

// specs/fleet-tool.md#attachments: a failed copy removes its folder; a removal that fails is reported with the failure.
function withFolderRemoved(folder: string, failure: string): string {
  try {
    rmSync(folder, { recursive: true, force: true });
    return failure;
  } catch (error) {
    return `${failure}; removing ${folder} failed: ${errorMessage(error)}`;
  }
}
