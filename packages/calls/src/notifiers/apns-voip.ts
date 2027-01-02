import { createPrivateKey, sign, type KeyObject } from "node:crypto";
import { connect } from "node:http2";
import type { Call, CallNotifier } from "../contracts.ts";
import type { CallsStore } from "../store.ts";

export interface ApnsRequest {
  origin: string;
  headers: Record<string, string>;
  body: string;
}
export interface ApnsOptions {
  teamId: string;
  keyId: string;
  privateKey: string;
  bundleId: string;
  sandbox?: boolean;
  devices: Pick<CallsStore, "listDevices" | "deactivateDevice">;
  transport?: (request: ApnsRequest) => Promise<{ status: number; reason?: string }>;
  now?: () => number;
}

const push: NonNullable<ApnsOptions["transport"]> = ({ origin, headers, body }) =>
  new Promise((resolve, reject) => {
    const client = connect(origin);
    const fail = (error: Error) => {
      client.destroy();
      reject(error);
    };
    client.on("error", fail);
    client.setTimeout(15000, () => fail(new Error("APNs timeout")));
    const request = client.request(headers);
    let status = 0;
    let data = "";
    request.setEncoding("utf8");
    request.on("response", headers => { status = Number(headers[":status"]); });
    request.on("data", chunk => { data += chunk; });
    request.on("error", fail);
    request.on("aborted", () => fail(new Error("APNs aborted")));
    request.on("end", () => {
      client.close();
      try {
        resolve({ status, reason: data ? JSON.parse(data).reason : undefined });
      } catch {
        reject(new Error("Invalid APNs response"));
      }
    });
    request.end(body);
  });

export class ApnsVoipNotifier implements CallNotifier {
  readonly kind = "apns-voip";
  private readonly options: ApnsOptions;
  private readonly key: KeyObject;
  private cached?: { token: string; issued: number };

  constructor(options: ApnsOptions) {
    this.options = options;
    this.key = createPrivateKey(options.privateKey);
    if (this.key.asymmetricKeyDetails?.namedCurve !== "prime256v1") throw new Error("Expected P-256 key");
  }

  private providerToken() {
    const { teamId, keyId, now = Date.now } = this.options;
    const issued = Math.floor(now() / 1000);
    if (this.cached && issued >= this.cached.issued && issued - this.cached.issued < 3000) {
      return this.cached.token;
    }
    const input = [{ alg: "ES256", kid: keyId }, { iss: teamId, iat: issued }]
      .map(value => Buffer.from(JSON.stringify(value)).toString("base64url")).join(".");
    const signature = sign("sha256", Buffer.from(input), { key: this.key, dsaEncoding: "ieee-p1363" });
    const token = input + "." + signature.toString("base64url");
    this.cached = { token, issued };
    return token;
  }

  private async send(call: Call, event: "incoming" | "ended") {
    const { bundleId, devices, sandbox, transport = push } = this.options;
    const results = await Promise.allSettled(devices.listDevices(this.kind).map(async ({ id, token }) => {
      if (!/^[a-f0-9]+$/i.test(token)) throw new Error("Invalid device token");
      const response = await transport({
        origin: sandbox ? "https://api.sandbox.push.apple.com" : "https://api.push.apple.com",
        headers: {
          ":method": "POST", ":path": "/3/device/" + token,
          authorization: "bearer " + this.providerToken(),
          "apns-push-type": "voip", "apns-topic": bundleId + ".voip",
          "apns-priority": "10", "apns-expiration": "0",
        },
        body: JSON.stringify({ aps: {}, event, callId: call.id, contact: call.contactName ?? call.contact }),
      });
      if (response.status === 410 && response.reason === "Unregistered") {
        devices.deactivateDevice(id, token);
      } else if (response.status !== 200) {
        throw new Error("APNs failed: " + response.status);
      }
    }));
    const failed = results.find(result => result.status === "rejected");
    if (failed) throw failed.reason;
  }

  notifyIncomingCall(call: Call) { return this.send(call, "incoming"); }
  /** iOS shows every VoIP push as an incoming call, so this is only for a phone that can still be ringing. */
  async notifyCallEnded(call: Call) {
    if (call.direction === "outgoing" || call.state === "completed" || call.state === "declined") return;
    await this.send(call, "ended");
  }
}
