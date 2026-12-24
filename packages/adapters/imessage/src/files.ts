import { execFile } from "node:child_process";
import { mkdtemp, readFile, readdir, realpath, rm, stat } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, extname, join, sep } from "node:path";
import { promisify } from "node:util";
import type { AttachmentDownloadResult, AttachmentFailure } from "@comms-hub/contracts";
import type { ImsgAttachment } from "./runner.ts";

export const MESSAGES_FILES_DIR = join(homedir(), "Library", "Messages", "Attachments");

export type ConvertFile = (command: string, args: readonly string[]) => Promise<void>;

export interface MessagesFileOptions {
  readonly filesDir?: string;
  readonly convert?: ConvertFile;
}

export class MessagesFileError extends Error {
  readonly code: AttachmentFailure;

  constructor(code: AttachmentFailure) {
    super(`Messages file unavailable: ${code}`);
    this.code = code;
  }
}

const runFile = promisify(execFile);
const convertWithMac: ConvertFile = async (command, args) => {
  await runFile(command, [...args], { timeout: 60_000 });
};

interface Conversion {
  readonly ext: string;
  readonly mime: string;
  readonly command: string;
  readonly args: (from: string, to: string) => readonly string[];
}

const JPEG: Conversion = {
  ext: ".jpg", mime: "image/jpeg", command: "/usr/bin/sips",
  args: (from, to) => ["-s", "format", "jpeg", "-s", "formatOptions", "85", from, "--out", to],
};
const M4A: Conversion = {
  ext: ".m4a", mime: "audio/mp4", command: "/usr/bin/afconvert",
  args: (from, to) => ["-f", "m4af", "-d", "aac", from, to],
};
const MP4: Conversion = {
  ext: ".mp4", mime: "video/mp4", command: "/usr/bin/avconvert",
  args: (from, to) => ["--preset", "PresetPassthrough", "--source", from, "--output", to],
};

/** Formats that only Apple's own apps open. */
const CONVERSIONS: Readonly<Record<string, Conversion>> = {
  ".heic": JPEG, ".heif": JPEG, ".tif": JPEG, ".tiff": JPEG, ".caf": M4A, ".amr": M4A, ".mov": MP4,
};

async function isFile(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile();
  } catch (err) {
    const code = (err as { code?: unknown }).code;
    // Without Full Disk Access the file looks blocked, not gone.
    if (code === "EPERM" || code === "EACCES") throw new MessagesFileError("unreadable");
    return false;
  }
}

/** Messages sometimes keeps the file under another name in its own folder. Only one file of the same size counts. */
async function sameSizeSibling(path: string, size: number | null | undefined): Promise<string | null> {
  if (!size) return null;
  const folder = dirname(path);
  const names = await readdir(folder).catch(() => []);
  const matches: string[] = [];
  for (const name of names) {
    const info = await stat(join(folder, name)).catch(() => null);
    if (info?.isFile() && info.size === size) matches.push(join(folder, name));
  }
  return matches.length === 1 ? matches[0]! : null;
}

function isComplete(bytes: Uint8Array, mime: string): boolean {
  if (bytes.byteLength < 512) return false;
  return mime !== "image/jpeg" || (bytes.at(-2) === 0xff && bytes.at(-1) === 0xd9);
}

async function converted(path: string, conversion: Conversion, convert: ConvertFile): Promise<Uint8Array | null> {
  const folder = await mkdtemp(join(tmpdir(), "comms-hub-convert-"));
  try {
    const target = join(folder, `file${conversion.ext}`);
    await convert(conversion.command, conversion.args(path, target));
    const bytes = new Uint8Array(await readFile(target));
    // sips can write a cut-off picture and still report success.
    return isComplete(bytes, conversion.mime) ? bytes : null;
  } catch {
    return null;
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
}

export async function readMessagesFile(
  attachment: ImsgAttachment,
  listed: { readonly name?: string | null; readonly mime?: string | null },
  maxBytes: number,
  opts: MessagesFileOptions = {},
): Promise<AttachmentDownloadResult> {
  const listedPath = (attachment.original_path ?? attachment.filename ?? "").replace(/^~(?=\/)/, homedir());
  if (!listedPath) throw new MessagesFileError("not_on_device");
  const found = await isFile(listedPath) ? listedPath : await sameSizeSibling(listedPath, attachment.total_bytes);
  if (!found) throw new MessagesFileError("not_on_device");

  const [path, root] = await Promise.all([realpath(found), realpath(opts.filesDir ?? MESSAGES_FILES_DIR)]);
  if (!path.startsWith(root + sep)) throw new MessagesFileError("unreadable");
  if ((await stat(path)).size > maxBytes) throw new MessagesFileError("too_large");

  const name = listed.name?.trim() || basename(path);
  const conversion = CONVERSIONS[extname(path).toLowerCase()];
  const bytes = conversion && await converted(path, conversion, opts.convert ?? convertWithMac);
  if (conversion && bytes && bytes.byteLength <= maxBytes) {
    return { bytes, mime: conversion.mime, name: name.slice(0, name.length - extname(name).length) + conversion.ext };
  }
  return { bytes: new Uint8Array(await readFile(path)), mime: listed.mime ?? "application/octet-stream", name };
}
