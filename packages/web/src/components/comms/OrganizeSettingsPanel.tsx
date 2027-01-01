import { useEffect, useState } from "react";
import type {
  CommsContact, CommsHubClient, OrganizeRequest, OrganizeSettings, RoutingRule, UpsertClientRequest, UpsertContactRequest,
} from "@comms-hub/contracts";
import { ChevronRightIcon, PlusIcon, TrashIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";

export interface OrganizeSettingsPanelProps {
  client: Pick<CommsHubClient, "getOrganizeSettings" | "listContacts" | "organize">;
  onSaved?: () => void;
  demo?: boolean;
}

const matchers = {
  handle: "Exact handle", domain: "Email domain", externalThreadId: "Thread ID",
  handlePattern: "Handle pattern", titlePattern: "Title pattern",
};
const fields = { channel: "Channel", accountId: "Account ID", ...matchers };
type RuleField = keyof typeof fields;
type Data = OrganizeSettings & { contacts: readonly CommsContact[] };

function ClientEditor({ value, change }: { value: UpsertClientRequest; change: (c: UpsertClientRequest) => void }) {
  function update(i: number, patch: RoutingRule) {
    change({ ...value, rules: value.rules.map((rule, n) => n === i ? { ...rule, ...patch } : rule) });
  }
  return (
    <>
      <label>Client name<Input required value={value.name} onChange={e => change({ ...value, name: e.target.value })} /></label>
      <div>
        <h4 className="font-semibold">Routing rules</h4>
        <p className="text-muted-foreground">Lower priority numbers run first. Channel and account narrow a rule. Any other field can match. Patterns use regular expressions.</p>
      </div>
      {value.rules.map((rule, i) => (
        <fieldset key={i} className="grid min-w-0 gap-3 rounded-lg border p-3 sm:grid-cols-2">
          <legend className="px-1 font-medium">Rule {i + 1}</legend>
          {(Object.keys(fields) as RuleField[]).map(key => (
            <label key={key}>{fields[key]}
              <Input value={rule[key] ?? ""} placeholder={key === "channel" ? "Any channel" : undefined}
                onChange={e => update(i, { [key]: e.target.value || undefined })} />
            </label>
          ))}
          <label>Priority<Input type="number" step={1} placeholder="100" value={rule.priority ?? ""}
            onChange={e => update(i, { priority: e.target.value ? Number(e.target.value) : undefined })} /></label>
          <div>
            <Button type="button" variant="outline" onClick={() => change({ ...value, rules: value.rules.filter((_, n) => i !== n) })}>
              <TrashIcon />Remove rule
            </Button>
          </div>
        </fieldset>
      ))}
      <div>
        <Button type="button" variant="outline" onClick={() => change({ ...value, rules: [...value.rules, {}] })}>
          <PlusIcon />Add rule
        </Button>
      </div>
    </>
  );
}

function ContactEditor({ value, change, clients }: {
  value: UpsertContactRequest; change: (c: UpsertContactRequest) => void; clients: OrganizeSettings["clients"];
}) {
  const items = [{ value: "", label: "Unassigned" }, ...clients.map(c => ({ value: c.id, label: c.name }))];
  return (
    <>
      <label>Name<Input required value={value.displayName} onChange={e => change({ ...value, displayName: e.target.value })} /></label>
      <div className="grid gap-1">
        Primary client
        <Select items={items} value={value.clientId ?? ""} onValueChange={id => change({
          ...value, clientId: id || null, clientIds: value.clientIds?.filter(old => old !== value.clientId),
        })}>
          <SelectTrigger aria-label="Primary client"><SelectValue /></SelectTrigger>
          <SelectContent>{items.map(item => <SelectItem key={item.value} value={item.value}>{item.label}</SelectItem>)}</SelectContent>
        </Select>
      </div>
      {value.identities.map((identity, i) => (
        <div key={i} className="grid gap-2 sm:grid-cols-2">
          {(["channel", "handle"] as const).map(key => (
            <label key={key}>{key === "channel" ? "Channel ID" : "Handle"}
              <Input required placeholder={key === "channel" ? "gmail" : "name@example.com"} value={identity[key]}
                onChange={e => change({ ...value, identities: value.identities.map((v, n) => i === n ? { ...v, [key]: e.target.value } : v) })} />
            </label>
          ))}
        </div>
      ))}
      {value.id && <p className="text-muted-foreground">Existing addresses and contact holds are preserved.</p>}
    </>
  );
}

export function OrganizeSettingsPanel({ client, onSaved, demo }: OrganizeSettingsPanelProps) {
  const [data, setData] = useState<Data>();
  const [reload, setReload] = useState(0);
  const [tab, setTab] = useState("clients");
  const [query, setQuery] = useState("");
  const [route, setRoute] = useState<UpsertClientRequest>();
  const [contact, setContact] = useState<UpsertContactRequest>();
  const [muted, setMuted] = useState("");
  const [error, setError] = useState("");
  const [status, setStatus] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    setError("");
    void Promise.all([client.getOrganizeSettings(signal), client.listContacts(signal)]).then(([settings, people]) => {
      if (signal.aborted) return;
      setData({ ...settings, contacts: people.contacts });
      setMuted(settings.mutedHandles.join("\n"));
    }).catch(e => { if (!signal.aborted) setError(String(e)); });
    return () => controller.abort();
  }, [client, reload]);

  function reset() {
    setRoute(undefined);
    setContact(undefined);
    setError("");
    setStatus("");
  }

  async function save() {
    if (!data || busy) return;
    setError("");
    setBusy(true);
    try {
      let request: OrganizeRequest;
      if (route) {
        if (!route.name.trim()) throw new Error("Enter a client name.");
        const rules = route.rules.map((rule, i) => {
          const cleaned: RoutingRule = Object.fromEntries(Object.entries(rule).flatMap(([k, v]) => {
            const value = typeof v === "string" && !k.endsWith("Pattern") ? v.trim() : v;
            return value || value === 0 ? [[k, value]] : [];
          }));
          if (!cleaned.accountId && !(Object.keys(matchers) as (keyof typeof matchers)[]).some(k => cleaned[k])) {
            throw new Error(`Rule ${i + 1} needs an account, handle, domain, thread ID or pattern.`);
          }
          for (const pattern of [cleaned.handlePattern, cleaned.titlePattern]) {
            if (pattern) new RegExp(pattern, "i");
          }
          return cleaned;
        });
        request = { clients: [{ ...route, name: route.name.trim(), rules }] };
      } else if (contact) {
        if (!contact.displayName.trim()) throw new Error("Enter a contact name.");
        const identities = contact.identities.map(i => ({ channel: i.channel.trim(), handle: i.handle.trim() }));
        for (const identity of identities) {
          if (!identity.handle || !identity.channel) throw new Error("Enter a channel ID and handle.");
        }
        request = { contacts: [{ ...contact, expectedUpdatedAt: existing?.updatedAt ?? null, displayName: contact.displayName.trim(), identities }] };
      } else {
        request = { mutedHandles: [...new Set(muted.split("\n").map(v => v.trim()).filter(Boolean))] };
      }
      const result = await client.organize(request);
      reset();
      setStatus(demo ? "Saved for this demo session. Routing is simulated." : `Saved. Processed ${result.threadsProcessed} threads.`);
      setData(undefined);
      setReload(n => n + 1);
      onSaved?.();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  if (!data) return error ? (
    <div role="alert">{error} <Button variant="outline" onClick={() => setReload(n => n + 1)}>Retry</Button></div>
  ) : <p role="status">Loading rules and contacts…</p>;

  const clients = data.clients.filter(c => c.id !== "unsorted");
  const clientTab = tab === "clients";
  const needle = query.trim().toLowerCase();
  const matches = (clientTab ? clients : data.contacts).filter(c => "name" in c ?
    c.name.toLowerCase().includes(needle) : c.displayName.toLowerCase().includes(needle) ||
      c.identities.some(i => i.handle.toLowerCase().includes(needle)));
  const existing = contact?.id ? data.contacts.find(c => c.id === contact.id) : undefined;
  return (
    <section className="flex max-w-2xl flex-col gap-4">
      <div>
        <h3 className="text-base font-semibold">Organize &amp; rules</h3>
        <p className="text-muted-foreground">Saving applies the changes to stored threads. Manual assignments stay in place.</p>
      </div>
      <Tabs value={tab} onValueChange={value => { reset(); setQuery(""); setTab(value); }}>
        <TabsList>
          <TabsTrigger value="clients" disabled={busy}>Clients</TabsTrigger>
          <TabsTrigger value="contacts" disabled={busy}>Contacts</TabsTrigger>
          <TabsTrigger value="muted" disabled={busy}>Muted handles</TabsTrigger>
        </TabsList>
      </Tabs>
      {status && <p role="status">{status}</p>}
      {route || contact || tab === "muted" ? (
        <form onSubmit={e => { e.preventDefault(); void save(); }}>
          <fieldset disabled={busy} className="flex min-w-0 flex-col gap-4">
            {route ? <ClientEditor value={route} change={setRoute} /> : contact ? (
              <>
                <ContactEditor value={contact} change={setContact} clients={clients} />
                {existing && (
                  <div className="flex flex-col items-start gap-2">
                    {existing.identities.map((i, n) => <p key={n} className="[overflow-wrap:anywhere]">{i.channel} · {i.handle}</p>)}
                    <Button type="button" variant="outline" onClick={() => setContact({
                      ...contact, identities: [...contact.identities, { channel: "", handle: "" }],
                    })}><PlusIcon />Add handle</Button>
                  </div>
                )}
              </>
            ) : (
              <>
                <label>Muted handles, one per line<Textarea rows={8} value={muted} onChange={e => setMuted(e.target.value)} /></label>
                <p className="text-muted-foreground">This replaces the configured list until the hub restarts. Individual sender mutes stay in effect.</p>
              </>
            )}
            {error && <p role="alert" className="text-destructive [overflow-wrap:anywhere]">{error}</p>}
            <div className="flex flex-wrap gap-2">
              <Button type="submit">{busy ? "Applying…" : "Save and organize"}</Button>
              <Button type="button" variant="outline" onClick={() => { reset(); setMuted(data.mutedHandles.join("\n")); }}>Cancel</Button>
            </div>
          </fieldset>
        </form>
      ) : (
        <>
          <div className="flex gap-2">
            <Input aria-label="Filter by name" placeholder="Filter by name…" value={query} onChange={e => setQuery(e.target.value)} />
            <Button onClick={() => {
              reset();
              if (clientTab) setRoute({ id: crypto.randomUUID(), name: "", rules: [] });
              else setContact({ displayName: "", identities: [{ channel: "", handle: "" }] });
            }}><PlusIcon />{clientTab ? "New client" : "New contact"}</Button>
          </div>
          <ul className="divide-y">
            {matches.slice(0, 100).map(row => (
              <li key={row.id}>
                <button type="button" className="flex w-full items-center gap-2 rounded-md p-2 text-left hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring"
                  onClick={() => {
                    reset();
                    if ("rules" in row) setRoute(row);
                    else setContact({
                      id: row.id, displayName: row.displayName, clientId: row.clientId, clientIds: row.clientIds,
                      doNotContact: row.doNotContact, vipHold: row.vipHold, identities: [],
                    });
                  }}>
                  <span className="min-w-0 flex-1 truncate font-medium">{"name" in row ? row.name : row.displayName}</span>
                  <span className="max-w-1/2 truncate text-muted-foreground">
                    {"rules" in row ? `${row.rules.length} rules` : row.identities[0]?.handle}
                  </span>
                  <ChevronRightIcon className="size-4" aria-hidden />
                </button>
              </li>
            ))}
          </ul>
          {!matches.length && <p>No matches. Try another name or add a new entry.</p>}
          {matches.length > 100 && <p>Showing 100 of {matches.length}. Filter to narrow the list.</p>}
        </>
      )}
    </section>
  );
}
