import type { ContractorMe } from "@comms-hub/contracts";
import { CheckIcon, CopyIcon, PlugIcon } from "lucide-react";
import { useEffect, useId, useState, type ReactNode } from "react";

import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty";
import { Field, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";

function CopyButton({ text, label }: { text: string; label: string }) {
  const [result, setResult] = useState<"copied" | "failed" | null>(null);
  useEffect(() => {
    if (!result) return;
    const timer = window.setTimeout(() => setResult(null), 2000);
    return () => window.clearTimeout(timer);
  }, [result]);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setResult("copied");
    } catch {
      setResult("failed");
    }
  };
  return (
    <Button variant="outline" size="sm" className="shrink-0" aria-label={label} onClick={() => void copy()}>
      {result === "copied" ? <CheckIcon /> : <CopyIcon />}
      <span aria-live="polite">{result === "copied" ? "Copied" : result === "failed" ? "Select and copy it" : "Copy"}</span>
    </Button>
  );
}

function Code({ children, label }: { children: string; label: string }) {
  return (
    <div className="flex min-w-0 items-start gap-2 rounded-lg bg-muted p-2">
      <pre className="min-w-0 flex-1 font-mono text-xs leading-relaxed break-all whitespace-pre-wrap">{children}</pre>
      <CopyButton text={children} label={label} />
    </div>
  );
}

const Name = ({ children }: { children: ReactNode }) => <strong className="font-semibold">{children}</strong>;

function Steps({ children }: { children: ReactNode }) {
  return <ol className="flex min-w-0 list-decimal flex-col gap-3 pl-5 marker:text-muted-foreground">{children}</ol>;
}

function toolGuides(url: string): readonly { id: string; name: string; steps: ReactNode }[] {
  return [
    {
      id: "claude",
      name: "Claude",
      steps: (
        <Steps>
          <li>
            In Claude on the web or the desktop app, open <Name>Customize</Name>, then <Name>Connectors</Name>.
          </li>
          <li>
            Choose <Name>Add</Name>, then <Name>Custom</Name>, then <Name>Web</Name>.
          </li>
          <li>Enter “Comms Hub” as the name, paste the address above and continue.</li>
          <li>
            Choose <Name>Add</Name> and sign in with the email you use here.
          </li>
        </Steps>
      ),
    },
    {
      id: "claude-code",
      name: "Claude Code",
      steps: (
        <Steps>
          <li>
            <div className="flex min-w-0 flex-col gap-2">
              <span>Run this in a terminal:</span>
              <Code label="Copy the Claude Code command">{`claude mcp add --transport http comms-hub ${url}`}</Code>
            </div>
          </li>
          <li>
            Start Claude Code, type <Name>/mcp</Name>, choose <Name>comms-hub</Name> and sign in with the email you use
            here.
          </li>
        </Steps>
      ),
    },
    {
      id: "chatgpt",
      name: "ChatGPT",
      steps: (
        <Steps>
          <li>
            In ChatGPT on the web, open <Name>Plugins</Name>, choose the plus and then <Name>Add custom MCP server</Name>.
            A work account may need an admin to allow this.
          </li>
          <li>Enter “Comms Hub” as the name and paste the address above as the connection.</li>
          <li>Create it and sign in with the email you use here.</li>
          <li>
            In a new chat, type <Name>@</Name> and pick Comms Hub.
          </li>
        </Steps>
      ),
    },
    {
      id: "codex",
      name: "Codex",
      steps: (
        <Steps>
          <li>
            <div className="flex min-w-0 flex-col gap-2">
              <span>Run this in a terminal:</span>
              <Code label="Copy the first Codex command">{`codex mcp add comms-hub --url ${url}`}</Code>
            </div>
          </li>
          <li>
            <div className="flex min-w-0 flex-col gap-2">
              <span>Then sign in with the email you use here:</span>
              <Code label="Copy the Codex sign-in command">codex mcp login comms-hub</Code>
            </div>
          </li>
        </Steps>
      ),
    },
    {
      id: "cursor",
      name: "Cursor",
      steps: (
        <Steps>
          <li>
            <div className="flex min-w-0 flex-col gap-2">
              <span>
                Add this to <Name>~/.cursor/mcp.json</Name>:
              </span>
              <Code label="Copy the Cursor settings">
                {JSON.stringify({ mcpServers: { "comms-hub": { url } } }, null, 2)}
              </Code>
            </div>
          </li>
          <li>Open the MCP servers in Cursor’s settings and sign in to comms-hub with the email you use here.</li>
        </Steps>
      ),
    },
  ];
}

function Connected({ url, me: { ownerName, canSend, aiCanSend } }: { url: string; me: ContractorMe }) {
  const addressId = useId();
  const guides = toolGuides(url);
  return (
    <>
      <Card>
        <CardHeader>
          <CardTitle>Your address</CardTitle>
          <CardDescription>
            Your AI tool can read and search the conversations you see here, and save drafts.{" "}
            {aiCanSend
              ? `It can also send a reply as ${ownerName} when you tell it to. If a reply needs a check, such as a price, it waits under Drafts for you.`
              : `It cannot send anything: ${canSend ? "each draft waits under Drafts until you send it." : `${ownerName} still approves every draft.`}`}
          </CardDescription>
        </CardHeader>
        <CardContent>
          <Field>
            <FieldLabel htmlFor={addressId}>MCP address</FieldLabel>
            <div className="flex min-w-0 items-center gap-2">
              <Input id={addressId} readOnly value={url} onFocus={(event) => event.target.select()} />
              <CopyButton text={url} label="Copy the MCP address" />
            </div>
          </Field>
        </CardContent>
      </Card>
      <Card>
        <CardHeader>
          <CardTitle>Set it up</CardTitle>
          <CardDescription>You sign in with your own login. There is no key to copy.</CardDescription>
        </CardHeader>
        <CardContent>
          <Tabs defaultValue="claude">
            <div className="min-w-0 overflow-x-auto pb-2">
              <TabsList>
                {guides.map((guide) => (
                  <TabsTrigger key={guide.id} value={guide.id}>
                    {guide.name}
                  </TabsTrigger>
                ))}
              </TabsList>
            </div>
            {guides.map((guide) => (
              <TabsContent key={guide.id} value={guide.id}>
                {guide.steps}
              </TabsContent>
            ))}
          </Tabs>
        </CardContent>
      </Card>
    </>
  );
}

export function ConnectView({ me }: { me: ContractorMe | null }) {
  return (
    <section className="flex h-full min-h-0 w-full min-w-0 flex-col bg-background">
      <header className="flex flex-wrap items-center gap-2 border-b border-border px-4 py-3">
        <h2 className="min-w-0 truncate text-base font-semibold tracking-tight">Connect AI tools</h2>
      </header>
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto flex w-full max-w-3xl min-w-0 flex-col gap-4 p-4">
          {!me ? (
            <Skeleton className="h-64" />
          ) : me.mcpUrl ? (
            <Connected url={me.mcpUrl} me={me} />
          ) : (
            <Empty>
              <EmptyHeader>
                <EmptyMedia variant="icon">
                  <PlugIcon />
                </EmptyMedia>
                <EmptyTitle>Not turned on</EmptyTitle>
                <EmptyDescription>
                  {me.ownerName} has not turned this on for you. Ask them if you want to use your own AI tools here.
                </EmptyDescription>
              </EmptyHeader>
            </Empty>
          )}
        </div>
      </div>
    </section>
  );
}
