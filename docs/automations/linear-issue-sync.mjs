import { listen, post } from "./receiver.mjs";

export async function openIssue(event, env = process.env, send = fetch) {
  if (event.type !== "message.received") return;
  const text = event.data.message?.text;
  if (typeof text !== "string") throw new Error("Full message payload required");
  if (!/(?:^|\s)#linear\b/i.test(text)) return;
  if (!env.LINEAR_TEAM_ID || !env.LINEAR_API_KEY) throw new Error("Missing Linear configuration");
  const response = await post(env.LINEAR_GRAPHQL_URL, {
    query: "mutation Create($input: IssueCreateInput!) { issueCreate(input: $input) { success } }",
    variables: { input: {
      teamId: env.LINEAR_TEAM_ID,
      title: text.replace(/#linear\b/i, "").trim().split("\n")[0].slice(0, 180) || "Inbox follow-up",
      description: "Comms Hub receipt " + event.id + "\n\n" + text.slice(0, 8000),
    } },
  }, { authorization: env.LINEAR_API_KEY, "idempotency-key": event.id }, send);
  const result = await response.json();
  if (result.errors?.length || !result.data?.issueCreate?.success) throw new Error("Issue creation failed");
}

if (import.meta.main) listen(openIssue);
