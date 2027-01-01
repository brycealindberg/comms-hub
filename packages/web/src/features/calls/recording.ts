import type { CallJoinGrant, CallSettings, CallsApiClient } from "./types.ts";

export type JoinedCall = Pick<CallJoinGrant, "call" | "consent" | "canRecord" | "requireConsentConfirmation"> & {
  startedManually?: boolean;
};

export function needsConfirmation({ requireConsentConfirmation, consentMode }: CallSettings) {
  return requireConsentConfirmation && consentMode !== "off";
}

export function requiredNoticeFrom(value: unknown) {
  if (!value || typeof value !== "object" || !("requiredNotice" in value)) return;
  const notice = value.requiredNotice;
  if (notice === "beep" || notice === "announcement" || notice === "off") return notice;
}

export async function requestRecording(
  active: JoinedCall,
  confirm: NonNullable<CallsApiClient["confirmConsent"]>,
  signal: AbortSignal,
) {
  for (let attempt = 0; attempt < 2 && !signal.aborted; attempt++) {
    try {
      const call = await confirm(active.call.id, active.consent);
      if (signal.aborted) return;
      return { active: { ...active, call, startedManually: true }, error: "" };
    } catch (error) {
      if (signal.aborted) return;
      const notice = requiredNoticeFrom(error);
      if (!notice) return { active, error: "Recording didn’t start. Try again." };
      const gated = active.requireConsentConfirmation && active.consent !== "off";
      active = { ...active, consent: notice, requireConsentConfirmation: !!gated && notice !== "off" };
      if (!gated && attempt === 0) continue;
      const action = active.requireConsentConfirmation ? "Confirm consent and record" : "Start recording";
      return { active, error: "Your recording notice changed. Click " + action + " again." };
    }
  }
}
