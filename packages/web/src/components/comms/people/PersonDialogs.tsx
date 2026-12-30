import type { ContractorGrant, ContractorPerson } from "@comms-hub/contracts";
import { useId, useState, type FormEvent } from "react";

import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Field, FieldDescription, FieldGroup, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";

import { errorText, startToTime, toDateInput, type StartValue } from "./peopleMeta";
import { StartDateField, WholeConversationNotice } from "./StartDateField";

function useBusy() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const run = async (work: () => Promise<void>) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await work();
    } catch (err) {
      setError(errorText(err));
      setBusy(false);
    }
  };
  return { busy, error, run };
}

function SaveError({ error }: { error: string | null }) {
  return error && (
    <Alert variant="destructive">
      <AlertDescription>{error}</AlertDescription>
    </Alert>
  );
}

/** Adds a person, or edits `person`. */
export function PersonDialog({
  person,
  onSave,
  onClose,
}: {
  person?: ContractorPerson;
  onSave: (req: { name: string; email: string }) => Promise<void>;
  onClose: () => void;
}) {
  const [name, setName] = useState(person?.name ?? "");
  const [email, setEmail] = useState(person?.email ?? "");
  const { busy, error, run } = useBusy();
  const nameId = useId();
  const emailId = useId();
  const hintId = useId();
  const next = { name: name.trim(), email: email.trim() };

  const submit = (event: FormEvent) => {
    event.preventDefault();
    void run(() => onSave(next));
  };

  return (
    <Dialog open onOpenChange={(open) => !open && !busy && onClose()}>
      <DialogContent>
        <form className="flex min-w-0 flex-col gap-4" onSubmit={submit}>
          <DialogHeader>
            <DialogTitle>{person ? "Edit name and email" : "Add person"}</DialogTitle>
            <DialogDescription>
              {person ? "The conversations they can see stay the same." : "They see nothing until you add conversations."}
            </DialogDescription>
          </DialogHeader>
          <FieldGroup>
            <Field>
              <FieldLabel htmlFor={nameId}>Name</FieldLabel>
              <Input id={nameId} required autoComplete="off" value={name} onChange={(e) => setName(e.target.value)} />
            </Field>
            <Field>
              <FieldLabel htmlFor={emailId}>Email</FieldLabel>
              <Input
                id={emailId}
                type="email"
                required
                autoComplete="off"
                spellCheck={false}
                value={email}
                aria-describedby={hintId}
                onChange={(e) => setEmail(e.target.value)}
              />
              <FieldDescription id={hintId}>
                {person
                  ? "A new email must also be allowed in the Cloudflare Access policy."
                  : "The email they sign in with."}
              </FieldDescription>
            </Field>
          </FieldGroup>
          <SaveError error={error} />
          <DialogFooter>
            <Button type="button" variant="outline" disabled={busy} onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" disabled={busy || !next.name || !next.email}>
              {busy ? "Saving…" : person ? "Save" : "Add person"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

export function RemovePersonDialog({
  person,
  onRemove,
  onClose,
}: {
  person: ContractorPerson;
  onRemove: () => Promise<void>;
  onClose: () => void;
}) {
  const { busy, error, run } = useBusy();
  return (
    <Dialog open onOpenChange={(open) => !open && !busy && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Remove {person.name}?</DialogTitle>
          <DialogDescription>
            They lose access at once, and the list of what they can see is deleted. Drafts that wait for you stay
            under “Drafts to approve”. To only pause access, turn it off instead.
          </DialogDescription>
        </DialogHeader>
        <p className="text-sm text-muted-foreground">
          Also take {person.email} out of the Cloudflare Access policy.
        </p>
        <SaveError error={error} />
        <DialogFooter>
          <Button variant="outline" disabled={busy} onClick={onClose}>
            Cancel
          </Button>
          <Button variant="destructive" disabled={busy} onClick={() => void run(onRemove)}>
            {busy ? "Removing…" : "Remove person"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export function ShareWholeDialog({
  title,
  personName,
  onSave,
  onClose,
}: {
  title: string;
  personName: string;
  onSave: () => void;
  onClose: () => void;
}) {
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Share this email with {personName}?</DialogTitle>
          <DialogDescription>{title}</DialogDescription>
        </DialogHeader>
        <WholeConversationNotice>Email has no start date.</WholeConversationNotice>
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            Cancel
          </Button>
          <Button onClick={onSave}>Share whole conversation</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export function StartDateDialog({
  title,
  grant,
  onSave,
  onClose,
}: {
  title: string;
  grant: ContractorGrant;
  onSave: (visibleFrom: number) => void;
  onClose: () => void;
}) {
  const [start, setStart] = useState<StartValue>(
    grant.visibleFrom === 0
      ? { choice: "all", date: "" }
      : { choice: "date", date: toDateInput(grant.visibleFrom) },
  );
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Change start date</DialogTitle>
          <DialogDescription>{title}</DialogDescription>
        </DialogHeader>
        <StartDateField value={start} onChange={setStart} />
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            Cancel
          </Button>
          <Button
            disabled={startToTime(start) === null}
            onClick={() => {
              const time = startToTime(start);
              if (time !== null) onSave(time);
            }}
          >
            Save
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
