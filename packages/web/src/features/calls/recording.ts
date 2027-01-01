import type { CallJoinGrant, CallSettings, CallsApiClient } from "./types.ts";

export type JoinedCall = Pick<CallJoinGrant, "call" | "consent" | "canRecord" | "requireConsentConfirmation"> & {
  startedManually?: boolean;
};

export function needsConfirmation({ requireConsentConfirmation, consentMode }: CallSettings) {
  return requireConsentConfirmation && consentMode !== "off";
}

export function recordingPolicyFrom(value: unknown) {
  if (!value || typeof value !== "object") return;
  const notice = "requiredNotice" in value ? value.requiredNotice : undefined;
  const requiredNotice: CallJoinGrant["consent"] | undefined =
    notice === "beep" || notice === "announcement" || notice === "off" ? notice : undefined;
  const requireConsentConfirmation = "requireConsentConfirmation" in value &&
    typeof value.requireConsentConfirmation === "boolean" ? value.requireConsentConfirmation : undefined;
  if (requiredNotice || requireConsentConfirmation !== undefined) return { requiredNotice, requireConsentConfirmation };
}

export async function requestRecording(
  active: JoinedCall,
  confirm: NonNullable<CallsApiClient["confirmConsent"]>,
  signal: AbortSignal,
) {
  for (let attempt = 0; attempt < 2 && !signal.aborted; attempt++) {
    const gated = Boolean(active.requireConsentConfirmation && active.consent !== "off");
    try {
      const call = await confirm(active.call.id, active.consent, gated);
      if (signal.aborted) return;
      return { active: { ...active, call, startedManually: true }, error: "" };
    } catch (error) {
      if (signal.aborted) return;
      const policy = recordingPolicyFrom(error);
      if (!policy) return { active, error: "Recording didn’t start. Try again." };
      const nextNotice = policy.requiredNotice ?? active.consent;
      const nextRequireConfirmation = policy.requireConsentConfirmation ?? (gated && nextNotice !== "off");
      active = { ...active, consent: nextNotice, requireConsentConfirmation: nextRequireConfirmation };
      if (!gated && !nextRequireConfirmation && attempt === 0) continue;
      if (!gated && nextRequireConfirmation) {
        return { active, error: "Recording now requires confirmation. Ask everyone, then click Confirm consent and record." };
      }
      const action = nextRequireConfirmation ? "Confirm consent and record" : "Start recording";
      return { active, error: "Your recording notice changed. Click " + action + " again." };
    }
  }
}
