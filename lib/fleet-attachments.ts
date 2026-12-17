import { randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { access, copyFile, mkdir, rm, stat } from "node:fs/promises";
import { basename, isAbsolute, join, resolve } from "node:path";
import { errorCode, errorMessage } from "./util.ts";

// specs/fleet-tool.md#attachments

export type FleetAttachmentShare =
  | { ok: true; body: string; folder?: string }
  | { ok: false; error: string };

// specs/fleet-tool.md#attachments
export async function shareFleetAttachments(input: {
  entries: readonly string[] | undefined;
  body: string;
  cwd: string;
  env: Readonly<Record<string, string>> | undefined;
  copy: boolean;
}): Promise<FleetAttachmentShare> {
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
      if (!(await stat(path)).isFile()) throw new Error("not a regular file");
      await access(path, constants.R_OK);
    } catch (error) {
      return {
        ok: false,
        error: `attachment "${entry}" is not a readable file: ${errorMessage(error)}`,
      };
    }
    sources.push({ entry, path });
  }
  if (!input.copy) return { ok: true, body: input.body };

  let folder: string;
  try {
    folder = await createAttachmentFolder(join(sessionDir, "fleet-attachments"));
  } catch (error) {
    return { ok: false, error: `attachments need a session folder: ${errorMessage(error)}` };
  }
  const copies: string[] = [];
  for (const [index, source] of sources.entries()) {
    const copy = join(folder, `${index + 1}-${basename(source.path)}`);
    try {
      await copyFile(source.path, copy);
    } catch (error) {
      const failure = `attachment "${source.entry}" could not be copied: ${errorMessage(error)}`;
      const removal = await removeFleetAttachments(folder);
      return { ok: false, error: removal === undefined ? failure : `${failure}; ${removal}` };
    }
    copies.push(copy);
  }
  return {
    ok: true,
    body: [input.body, "", "Attachments:", ...copies.map((copy) => `- ${copy}`)].join("\n"),
    folder,
  };
}

// specs/fleet-tool.md#attachments
export async function removeFleetAttachments(folder: string): Promise<string | undefined> {
  try {
    await rm(folder, { recursive: true, force: true });
    return undefined;
  } catch (error) {
    return `removing ${folder} failed: ${errorMessage(error)}`;
  }
}

// specs/fleet-tool.md#attachments
async function createAttachmentFolder(root: string): Promise<string> {
  await mkdir(root, { recursive: true });
  // Why: 8 hex digits collide rarely; a bounded retry keeps a stuck name from looping forever.
  for (let attempt = 0; attempt < 16; attempt += 1) {
    const folder = join(root, randomBytes(4).toString("hex"));
    try {
      await mkdir(folder);
      return folder;
    } catch (error) {
      if (errorCode(error) !== "EEXIST") throw error;
    }
  }
  throw new Error(`no free folder name under ${root}`);
}
