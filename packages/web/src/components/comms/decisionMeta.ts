import type { CommsThread, DecisionAction, ThreadDecision } from "@comms-hub/contracts";

export interface DecisionBadgeMeta {
  readonly label: string;
  readonly shortLabel: string;
  readonly variant: "danger" | "default" | "secondary" | "outline" | "warning";
}

export function getDecisionBadgeMeta(decision: ThreadDecision | null | undefined): DecisionBadgeMeta | null {
  if (!decision) return null;
  switch (decision.action) {
    case "needs_bryce_now":
      return { label: "P0 Urgent", shortLabel: "P0", variant: "danger" };
    case "needs_bryce_today":
      return { label: "P1 Needs you", shortLabel: "P1", variant: "default" };
    case "delegate_or_agent":
      return { label: "P2 Delegate", shortLabel: "P2", variant: "secondary" };
    case "waiting_on_other":
      return { label: "Waiting", shortLabel: "Wait", variant: "outline" };
    case "defer_snooze":
      return { label: "Snoozed", shortLabel: "Snooze", variant: "outline" };
    case "fyi_keep":
      return { label: "FYI", shortLabel: "FYI", variant: "outline" };
    case "archive_noise":
      return { label: "Noise", shortLabel: "Noise", variant: "outline" };
  }
}

export function shouldShowListDecisionBadge(decision: ThreadDecision | null | undefined): boolean {
  if (!decision) return false;
  return (
    decision.action === "needs_bryce_now" ||
    decision.action === "needs_bryce_today" ||
    decision.action === "delegate_or_agent" ||
    decision.action === "waiting_on_other"
  );
}

export function compareThreadsByDecisionPriority(a: CommsThread, b: CommsThread): number {
  const pa = a.decision?.priority ?? 2;
  const pb = b.decision?.priority ?? 2;
  if (pa !== pb) return pa - pb;
  return b.lastMessageAt - a.lastMessageAt || b.id.localeCompare(a.id);
}

export interface FeedbackChoice {
  readonly action: DecisionAction;
  readonly label: string;
}

export const DECISION_FEEDBACK_CHOICES: readonly FeedbackChoice[] = [
  { action: "needs_bryce_now", label: "Urgent" },
  { action: "needs_bryce_today", label: "Needs me" },
  { action: "fyi_keep", label: "FYI / Done" },
  { action: "defer_snooze", label: "Snooze" },
  { action: "archive_noise", label: "Noise" },
];
