import { FileIcon, LoaderCircleIcon, XIcon } from "lucide-react";

import { Button } from "@/components/ui/button";

import { fileSize } from "./MessageRow";

interface ChipFile {
  readonly id: string;
  readonly name?: string | null;
  readonly size?: number | null;
}

/** The files of a reply. `onRemove` adds a remove button, and `hrefOf` makes each one a link that opens it. */
export function FileChips({
  files,
  uploading = [],
  disabled = false,
  onRemove,
  hrefOf,
}: {
  files: readonly ChipFile[];
  /** Names of the files that are not there yet. */
  uploading?: readonly string[];
  disabled?: boolean;
  onRemove?: (id: string) => void;
  hrefOf?: (id: string) => string;
}) {
  if (files.length === 0 && uploading.length === 0) return null;
  const chip = "flex min-h-8 max-w-full min-w-0 items-center gap-1.5 rounded-lg bg-muted px-2 text-xs";
  return (
    <ul className="flex min-w-0 flex-wrap gap-1" aria-label="Files">
      {files.map(({ id, name, size }) => {
        const content = (
          <>
            <FileIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
            <span dir="auto" className="min-w-0 truncate">{name || "File"}</span>
            <span className="whitespace-nowrap text-muted-foreground tabular-nums">{fileSize(size)}</span>
          </>
        );
        return (
          <li key={id} className={onRemove ? `${chip} pr-0` : hrefOf ? "flex max-w-full min-w-0" : chip}>
            {hrefOf
              ? <a href={hrefOf(id)} target="_blank" rel="noreferrer" className={`${chip} hover:underline`}>{content}</a>
              : content}
            {onRemove && (
              <Button
                variant="ghost"
                size="icon"
                aria-label={`Remove ${name || "file"}`}
                disabled={disabled}
                onClick={() => onRemove(id)}
              >
                <XIcon />
              </Button>
            )}
          </li>
        );
      })}
      {uploading.map((name, index) => (
        <li key={`${index} ${name}`} className={`${chip} text-muted-foreground`}>
          <LoaderCircleIcon aria-hidden className="size-3.5 shrink-0 animate-spin motion-reduce:animate-none" />
          <span dir="auto" className="min-w-0 truncate">{name}</span>
          <span className="whitespace-nowrap">Uploading…</span>
        </li>
      ))}
    </ul>
  );
}
