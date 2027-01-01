import type { ClaimThreadRequest, ReleaseThreadClaimRequest } from "@comms-hub/contracts";
import { HubError } from "../errors.ts";
import type { QueueService } from "../queue/service.ts";

function flag(params: URLSearchParams, name: string): boolean | undefined {
  const value = params.get(name);
  if (value === null) return undefined;
  if (value === "true" || value === "1") return true;
  if (value === "false" || value === "0") return false;
  throw new HubError(400, "invalid_request", `Invalid ${name} flag`);
}

export async function queueRoute(
  queue: QueueService, method: string, url: URL, decode: (segment: string) => string, readJson: () => Promise<unknown>,
) {
  const { pathname, searchParams } = url;
  if (method === "GET" && pathname === "/api/claims") {
    return { claims: queue.listClaims({
      activeOnly: flag(searchParams, "activeOnly"),
      assignee: searchParams.get("assignee") ?? undefined,
      threadId: searchParams.get("threadId") ?? undefined,
    }) };
  }
  const match = pathname.match(/^\/api\/threads\/([^/]+)\/claim$/);
  if (!match || (method !== "POST" && method !== "DELETE")) return null;
  const threadId = decode(match[1]!);
  const body = await readJson();
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new HubError(400, "invalid_request", "Expected a JSON object");
  }
  if (method === "POST") return { claim: queue.claimThread({ ...body as ClaimThreadRequest, threadId }) };
  return { released: queue.releaseClaim({
    assignee: searchParams.get("assignee") ?? undefined,
    force: flag(searchParams, "force"),
    ...body as ReleaseThreadClaimRequest,
    threadId,
  }) };
}
