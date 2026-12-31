import { MAX_MESSAGE_FILE_BYTES, MAX_MESSAGE_FILES } from "@comms-hub/contracts";

const megabytes = (bytes: number) => Math.round(bytes / 1024 / 1024 * 10) / 10;

/** Why these files cannot be added to the ones that are there, or null when they can. */
export function tooManyFiles(
  present: readonly { readonly size?: number | null }[], added: readonly { readonly size: number }[],
): string | null {
  if (present.length + added.length > MAX_MESSAGE_FILES) return `One message can carry ${MAX_MESSAGE_FILES} files at most.`;
  const total = [...present, ...added].reduce((sum, { size }) => sum + (size ?? 0), 0);
  return total > MAX_MESSAGE_FILE_BYTES
    ? `These files are ${megabytes(total)} MB together. One message can carry ${megabytes(MAX_MESSAGE_FILE_BYTES)} MB at most.`
    : null;
}
