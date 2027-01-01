import { readFileSync, writeFileSync } from "node:fs";

function required(key: string) {
  const value = process.env[key];
  if (!value?.trim() || value === "REPLACE_ME") throw new Error("Missing " + key);
  return value;
}

const hub = JSON.parse(readFileSync(required("COMMS_HUB_CONFIG"), "utf8"));
for (const key of ["COMMS_HUB_TOKEN", "LIVEKIT_API_KEY", "LIVEKIT_API_SECRET", "RECORDER_API_KEY"]) {
  required(key);
}
hub.calls = {
  ...hub.calls,
  livekitUrl: required("LIVEKIT_URL"),
  livekitPublicUrl: required("LIVEKIT_PUBLIC_URL"),
  recorderUrl: required("COMMS_CALLS_RECORDER_URL"),
  recorderCallbackBaseUrl: required("COMMS_CALLS_CALLBACK_BASE_URL"),
  whisperUrl: required("COMMS_CALLS_WHISPER_URL"),
  autoRecordDefault: (process.env.COMMS_CALLS_AUTO_RECORD ?? "true") === "true",
  consentPolicy: process.env.COMMS_CALLS_CONSENT ?? "beep",
  ...(process.env.MATRIX_SERVICE_TOKEN && {
    matrixHomeserverUrl: "http://continuwuity:8008",
    matrixAllowedHomeservers: [required("CALLS_DOMAIN")],
  }),
};
const confirmation = process.env.COMMS_CALLS_REQUIRE_CONFIRMATION;
if (confirmation === "true" || confirmation === "false") {
  hub.calls.requireNoticeConfirmation = confirmation === "true";
} else {
  delete hub.calls.requireNoticeConfirmation;
}
process.env.COMMS_HUB_CONFIG = "/tmp/calls-hub.json";
writeFileSync(process.env.COMMS_HUB_CONFIG, JSON.stringify(hub), { mode: 0o600 });
