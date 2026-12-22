import { useId, useState, type ReactNode } from "react";
import type {
  BlockNode,
  CommsMessage,
  FormattedMessage,
  InlineNode,
  LinkInline,
  MentionInline,
} from "@comms-hub/contracts";
import { getUrlHost } from "@comms-hub/contracts";
import { ChevronDown, Ellipsis } from "lucide-react";
import { cn } from "@/lib/utils";

export interface FormattedMessageBodyProps {
  formatted: FormattedMessage;
  defaultShowQuoted?: boolean;
  className?: string;
}

function normalizeHost(host: string) {
  const lower = host.toLowerCase();
  return lower.startsWith("www.") ? lower.slice(4) : lower;
}

export function linkLabelHostMismatch(node: LinkInline): boolean {
  if (!node.displayHost) return false;
  const label = node.label.trim();
  const looksLikeUrl = /^https?:\/\//i.test(label) || /^www\./i.test(label);
  if (!looksLikeUrl) return false;
  const labelHost = getUrlHost(/^www\./i.test(label) ? "https://" + label : label);
  if (!labelHost) return false;
  return normalizeHost(labelHost) !== normalizeHost(node.displayHost);
}

export function collectMentionNames(
  messages: readonly CommsMessage[],
): Readonly<Record<string, string>> {
  const names: Record<string, string> = {};
  for (const message of messages) {
    const id = message.senderId?.trim();
    const sender = message.sender?.trim();
    if (id && sender && sender !== id) names[id] = sender;
  }
  return names;
}

export function readMentionNames(
  extra: Readonly<Record<string, unknown>> | undefined,
): Readonly<Record<string, string>> | undefined {
  const raw = extra?.mentionNames;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const names: Record<string, string> = {};
  for (const [id, name] of Object.entries(raw as Record<string, unknown>))
    if (typeof name === "string" && name.trim()) names[id] = name;
  return names;
}

const RICH_INLINE = new Set<InlineNode["kind"]>(["link", "mention", "emoji"]);

function inlinesHaveRich(nodes: readonly InlineNode[]): boolean {
  return nodes.some(
    (node) =>
      RICH_INLINE.has(node.kind) ||
      ((node.kind === "bold" || node.kind === "italic" || node.kind === "strike") &&
        inlinesHaveRich(node.children)),
  );
}

function blocksHaveRich(blocks: readonly BlockNode[]): boolean {
  return blocks.some((block) => {
    switch (block.kind) {
      case "paragraph":
      case "heading":
        return inlinesHaveRich(block.children);
      case "list":
        return block.items.some(inlinesHaveRich);
      case "blockquote":
        return blocksHaveRich(block.children);
      default:
        return false;
    }
  });
}

export function hasRichFormatting(formatted: FormattedMessage): boolean {
  return formatted.quoted !== null || !!formatted.signature || blocksHaveRich(formatted.blocks);
}

function inlineToCopyText(nodes: readonly InlineNode[]): string {
  let out = "";
  for (const node of nodes) {
    switch (node.kind) {
      case "text":
      case "code":
        out += node.text;
        break;
      case "bold":
      case "italic":
      case "strike":
        out += inlineToCopyText(node.children);
        break;
      case "link":
        if (
          node.truncatedUrl ||
          node.href === `https://${node.label}` ||
          node.href === `http://${node.label}` ||
          node.href === node.label
        ) {
          out += node.href;
        } else if (node.href === `mailto:${node.label}`) {
          out += node.label;
        } else {
          out += `${node.label} (${node.href})`;
        }
        break;
      case "mention":
        out += node.label;
        break;
      case "emoji":
        out += node.unicode;
        break;
      case "linebreak":
        out += "\n";
        break;
    }
  }
  return out;
}

function prefixLines(text: string, prefix: string): string {
  return text
    .split("\n")
    .map((line) => (line.length > 0 ? prefix + line : prefix.trimEnd()))
    .join("\n");
}

function blocksToCopyText(blocks: readonly BlockNode[]): string {
  return blocks
    .map((block) => {
      switch (block.kind) {
        case "paragraph":
        case "heading":
          return inlineToCopyText(block.children);
        case "code_block":
          return block.code;
        case "blockquote":
          return prefixLines(blocksToCopyText(block.children), "> ");
        case "list":
          return block.items
            .map((item, idx) => {
              const marker = block.ordered ? `${idx + 1}. ` : "\u2022 ";
              return marker + inlineToCopyText(item).split("\n").join(`\n${" ".repeat(marker.length)}`);
            })
            .join("\n");
        case "divider":
          return "---";
      }
    })
    .filter((s) => s.length > 0)
    .join("\n\n");
}

export function formattedMessageToCopyText(formatted: FormattedMessage): string {
  const body = [formatted.blocks, formatted.signature?.blocks ?? []]
    .map(blocksToCopyText)
    .filter((s) => s.length > 0)
    .join("\n\n");
  if (!formatted.quoted) return body;
  const quotedBody = blocksToCopyText(formatted.quoted.blocks);
  const parts: string[] = [];
  if (formatted.quoted.attribution) parts.push(formatted.quoted.attribution);
  if (quotedBody.length > 0) parts.push(prefixLines(quotedBody, "> "));
  const quotedText = parts.join("\n");
  return quotedText.length === 0 ? body : body.length === 0 ? quotedText : `${body}\n\n${quotedText}`;
}

function Mention({ node }: { node: MentionInline }) {
  const accent = node.mentionKind === "user" || node.mentionKind === "broadcast";
  return (
    <span
      title={node.raw !== node.label ? node.raw : undefined}
      className={cn(
        "rounded px-1 py-0.5 text-[0.92em] font-medium break-words [overflow-wrap:anywhere]",
        accent ? "bg-primary/12 text-primary" : "bg-muted text-foreground",
      )}
    >
      {node.label}
    </span>
  );
}

function Link({ node }: { node: LinkInline }) {
  return (
    <>
      <a
        href={node.href}
        target="_blank"
        rel="noopener noreferrer"
        title={node.href}
        className="break-words text-primary underline decoration-primary/40 underline-offset-2 [overflow-wrap:anywhere] hover:decoration-primary"
      >
        {node.label}
      </a>
      {linkLabelHostMismatch(node) && (
        <span className="text-[0.92em] text-muted-foreground"> ({node.displayHost})</span>
      )}
    </>
  );
}

function Inlines({ nodes }: { nodes: readonly InlineNode[] }) {
  return (
    <>
      {nodes.map((node, i) => {
        switch (node.kind) {
          case "text":
            return <span key={i}>{node.text}</span>;
          case "bold":
            return (
              <strong key={i} className="font-semibold">
                <Inlines nodes={node.children} />
              </strong>
            );
          case "italic":
            return (
              <em key={i}>
                <Inlines nodes={node.children} />
              </em>
            );
          case "strike":
            return (
              <s key={i}>
                <Inlines nodes={node.children} />
              </s>
            );
          case "code":
            return (
              <code
                key={i}
                className="rounded bg-muted px-1 py-0.5 font-mono text-[0.86em] break-words [overflow-wrap:anywhere]"
              >
                {node.text}
              </code>
            );
          case "link":
            return <Link key={i} node={node} />;
          case "mention":
            return <Mention key={i} node={node} />;
          case "emoji":
            return (
              <span key={i} role="img" aria-label={node.shortcode} title={":" + node.shortcode + ":"}>
                {node.unicode}
              </span>
            );
          case "linebreak":
            return <br key={i} />;
          default:
            return null;
        }
      })}
    </>
  );
}

const HEADING_CLASS = {
  1: "text-base font-semibold text-foreground",
  2: "text-sm font-semibold text-foreground",
  3: "text-sm font-medium text-foreground",
} as const;

function Blocks({ blocks }: { blocks: readonly BlockNode[] }) {
  return (
    <>
      {blocks.map((block, i) => {
        switch (block.kind) {
          case "paragraph":
            return (
              <p key={i} dir="auto" className="whitespace-pre-wrap">
                <Inlines nodes={block.children} />
              </p>
            );
          case "heading": {
            const Tag = block.level === 1 ? "h3" : block.level === 2 ? "h4" : "h5";
            return (
              <Tag key={i} dir="auto" className={HEADING_CLASS[block.level]}>
                <Inlines nodes={block.children} />
              </Tag>
            );
          }
          case "code_block":
            return (
              <pre
                key={i}
                data-language={block.language}
                className="max-w-full overflow-x-auto rounded-lg border border-border bg-muted/70 p-2.5 font-mono text-xs leading-relaxed"
              >
                <code>{block.code}</code>
              </pre>
            );
          case "blockquote":
            return (
              <blockquote
                key={i}
                className="space-y-1.5 border-l-2 border-primary/40 pl-3 text-muted-foreground"
              >
                <Blocks blocks={block.children} />
              </blockquote>
            );
          case "list": {
            const items = block.items.map((item, j) => (
              <li key={j} dir="auto">
                <Inlines nodes={item} />
              </li>
            ));
            return block.ordered ? (
              <ol key={i} className="list-decimal space-y-1 pl-5">
                {items}
              </ol>
            ) : (
              <ul key={i} className="list-disc space-y-1 pl-5">
                {items}
              </ul>
            );
          }
          case "divider":
            return <hr key={i} className="my-2 border-border" />;
          default:
            return null;
        }
      })}
    </>
  );
}

function CollapsibleSection({
  showLabel,
  hideLabel,
  detail,
  defaultOpen = false,
  children,
}: {
  showLabel: string;
  hideLabel: string;
  detail?: string;
  defaultOpen?: boolean;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(defaultOpen);
  const contentId = useId();
  return (
    <div className={cn("max-w-full min-w-0 space-y-1.5", open && "w-full")}>
      <button
        type="button"
        aria-expanded={open}
        aria-controls={open ? contentId : undefined}
        onClick={() => setOpen((value) => !value)}
        className="inline-flex min-h-7 max-w-full min-w-0 items-center gap-1.5 rounded-full border border-border bg-muted/60 px-2.5 text-xs font-medium whitespace-nowrap text-muted-foreground transition-colors outline-none hover:bg-muted hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50"
      >
        <Ellipsis className="size-3.5 shrink-0" aria-hidden />
        <span className="shrink-0">{open ? hideLabel : showLabel}</span>
        {!open && detail && (
          <span className="min-w-0 truncate font-normal" title={detail}>
            · {detail}
          </span>
        )}
        <ChevronDown
          aria-hidden
          className={cn("size-3.5 shrink-0 transition-transform", open && "rotate-180")}
        />
      </button>
      {open && (
        <div
          id={contentId}
          className="space-y-1.5 border-l-2 border-border pl-3 text-xs leading-relaxed text-muted-foreground"
        >
          {children}
        </div>
      )}
    </div>
  );
}

export function FormattedMessageBody({
  formatted,
  defaultShowQuoted = false,
  className,
}: FormattedMessageBodyProps) {
  const email = formatted.layout === "email";
  const { quoted, signature } = formatted;
  return (
    <div
      className={cn(
        "min-w-0 break-words [overflow-wrap:anywhere]",
        email ? "space-y-2.5 leading-relaxed" : "space-y-1.5",
        formatted.emojiOnly && "text-3xl leading-snug tracking-wide",
        className,
      )}
    >
      <Blocks blocks={formatted.blocks} />
      {(signature || quoted) && (
        <div className="flex min-w-0 flex-wrap items-start gap-1.5">
          {signature && (
            <CollapsibleSection showLabel="Show signature" hideLabel="Hide signature">
              <Blocks blocks={signature.blocks} />
            </CollapsibleSection>
          )}
          {quoted && (
            <CollapsibleSection
              showLabel="Show quoted text"
              hideLabel="Hide quoted text"
              detail={quoted.attribution}
              defaultOpen={defaultShowQuoted}
            >
              {quoted.attribution && (
                <p dir="auto" className="font-medium">
                  {quoted.attribution}
                </p>
              )}
              {quoted.blocks.length > 0 ? (
                <Blocks blocks={quoted.blocks} />
              ) : (
                <p dir="auto" className="whitespace-pre-wrap">
                  {quoted.rawText}
                </p>
              )}
            </CollapsibleSection>
          )}
        </div>
      )}
    </div>
  );
}
