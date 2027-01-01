import { useState } from "react";
import { BookmarkIcon, PencilIcon, PlusIcon, TrashIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Popover, PopoverContent, PopoverDescription, PopoverTitle, PopoverTrigger } from "@/components/ui/popover";
import { Textarea } from "@/components/ui/textarea";
import { filterSnippets, readSnippets, type Snippet } from "./snippets";

export interface SnippetsPopoverProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onInsert: (body: string) => void;
  scope: string;
  disabled?: boolean;
}

export function SnippetsPopover({ open, onOpenChange, onInsert, scope, disabled }: SnippetsPopoverProps) {
  return (
    <Popover open={open && !disabled} onOpenChange={onOpenChange}>
      <PopoverTrigger render={<Button variant="ghost" size="icon" aria-label="Quick replies" title="Quick replies (/)" disabled={disabled} />}>
        <BookmarkIcon />
      </PopoverTrigger>
      <PopoverContent side="top" align="start" className="max-h-[min(70dvh,var(--available-height))] max-w-[calc(100vw-2rem)] overflow-y-auto">
        {open && <Picker storageKey={`comms:snippets:${scope}`} insert={body => {
          onOpenChange(false);
          onInsert(body);
        }} />}
      </PopoverContent>
    </Popover>
  );
}

function Picker({ storageKey, insert }: { storageKey: string; insert: (body: string) => void }) {
  const [items, setItems] = useState(() => {
    try { return readSnippets(localStorage.getItem(storageKey)); }
    catch { return readSnippets(null); }
  });
  const [query, setQuery] = useState("");
  const [edit, setEdit] = useState<Snippet>();
  const [index, setIndex] = useState(-1);
  const [error, setError] = useState("");
  const matches = filterSnippets(items, query);

  function save(next: Snippet[]) {
    try {
      localStorage.setItem(storageKey, JSON.stringify(next));
      setItems(next);
      setEdit(undefined);
      setQuery("");
      setError("");
    } catch {
      setError("Couldn’t save. Check browser storage and try again.");
    }
  }

  return (
    <>
      <PopoverTitle>{!edit ? "Quick replies" : index < 0 ? "New reply" : "Edit reply"}</PopoverTitle>
      <PopoverDescription>Saved in this browser. Type / to open.</PopoverDescription>
      {edit ? (
        <form className="flex flex-col gap-2" onSubmit={e => {
          e.preventDefault();
          if (!edit.title.trim() || !edit.body.trim()) return;
          const next = [...items];
          next[index < 0 ? items.length : index] = { ...edit, title: edit.title.trim() };
          save(next);
        }}>
          <label>Title<Input required value={edit.title} onChange={e => setEdit({ ...edit, title: e.target.value })} /></label>
          <label>Reply<Textarea required rows={4} value={edit.body} onChange={e => setEdit({ ...edit, body: e.target.value })} /></label>
          <div className="flex justify-end gap-1">
            {index >= 0 && <Button type="button" variant="ghost" aria-label="Delete reply" onClick={() => {
              if (window.confirm("Delete this quick reply?")) save(items.filter((_, i) => i !== index));
            }}><TrashIcon /> Delete</Button>}
            <Button type="button" variant="outline" onClick={() => { setEdit(undefined); setError(""); }}>Cancel</Button>
            <Button type="submit" disabled={!edit.title.trim() || !edit.body.trim()}>Save</Button>
          </div>
          {error && <p role="alert">{error}</p>}
        </form>
      ) : (
        <>
          <Input aria-label="Filter quick replies" placeholder="Search replies…" value={query} onChange={e => setQuery(e.target.value)}
            onKeyDown={e => {
              if (e.key === "Enter" && !e.nativeEvent.isComposing && matches[0]) {
                e.preventDefault();
                insert(matches[0].body);
              }
            }} />
          {matches.map(item => (
            <div key={items.indexOf(item)} className="flex min-w-0 items-center gap-1">
              <button type="button" className="min-w-0 flex-1 rounded-md p-1 text-left hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring"
                onClick={() => insert(item.body)}>
                <span className="block truncate font-medium">{item.title}</span>
                <span className="block truncate text-xs text-muted-foreground">{item.body}</span>
              </button>
              <Button variant="ghost" size="icon" aria-label={`Edit ${item.title}`} onClick={() => {
                setIndex(items.indexOf(item));
                setEdit(item);
              }}><PencilIcon /></Button>
            </div>
          ))}
          {!matches.length && <p>{items.length ? "No matching replies." : "Create your first reply."}</p>}
          <Button variant="outline" onClick={() => { setIndex(-1); setEdit({ title: "", body: "" }); }}>
            <PlusIcon /> New reply
          </Button>
        </>
      )}
    </>
  );
}
