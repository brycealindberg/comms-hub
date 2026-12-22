import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { MatrixAdapter, type MatrixEvent, type MatrixOptions } from "@comms-hub/adapter-sdk";

const DAY = 86_400_000;
const restriction = /restrict|feedback_required|try again later|1357031|spam|checkpoint|challenge|suspend|disabled|scraping|automated|unusual activity|rate.?limit|too many|action blocked|we limit how often|community guidelines|login_required|consent/i;
const login = /^\*\s+`([^`]+)`\s+\(.*?\)\s+-\s+`([A-Z_]+)`/m;

interface GuardState {
  sends: number[];
  holdUntil: number;
}

export class InstagramAdapter extends MatrixAdapter {
  private readonly path?: string;
  private guard: GuardState;
  private guardFailed = false;

  constructor(options: MatrixOptions & { guardPath?: string }) {
    super("instagram", options);
    this.path = options.guardPath;
    this.guard = { sends: [], holdUntil: 0 };
    if (this.path) {
      try {
        const state = JSON.parse(readFileSync(this.path, "utf8")) as GuardState;
        if (!Array.isArray(state.sends) || !state.sends.every(Number.isFinite) || !Number.isFinite(state.holdUntil)) {
          throw new Error("Invalid Instagram guard data");
        }
        this.guard = state;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "ENOENT") this.guardFailed = true;
      }
    }
  }

  private persist(): void {
    if (!this.path || this.guardFailed) throw new Error("Instagram safety state unavailable");
    try {
      mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
      const tmp = this.path + "." + randomUUID();
      writeFileSync(tmp, JSON.stringify(this.guard), { mode: 0o600, flag: "wx" });
      renameSync(tmp, this.path);
    } catch {
      this.guardFailed = true;
      throw new Error("Cannot save Instagram safety state");
    }
  }

  protected override checkRestriction(reason: string, status?: number): void {
    if (status === 429 || restriction.test(reason)) {
      this.guard.holdUntil = this.now() + DAY;
      this.persist();
    }
  }

  protected override observe(e: MatrixEvent): void {
    if (e.type === "com.beeper.message_send_status" && e.content.status?.startsWith("FAIL") &&
        e.origin_server_ts + DAY > this.now() && restriction.test(JSON.stringify(e.content))) {
      this.guard.holdUntil = Math.max(this.guard.holdUntil, e.origin_server_ts + DAY);
      if (this.path) this.persist();
    }
    const match = e.content.body?.match(login);
    if (match) this.rememberLogin(match[1]!);
  }

  private rememberLogin(id: string) {
    this.self.add("@instagram_" + id + ":" + this.options.bot?.split(":").slice(1).join(":"));
  }

  private checkPacing(): void {
    const now = this.now();
    this.guard.sends = this.guard.sends.filter(t => t >= now - DAY);
    if (!this.path || this.guardFailed || this.guard.holdUntil > now ||
        this.guard.sends.length >= 40 || this.guard.sends.some(t => now - t < 20_000)) {
      throw new Error("Instagram send hold or pacing limit");
    }
  }

  protected override async beforeSend(): Promise<void> {
    this.checkPacing();
    const { managementRoom: room, bot } = this.options;
    if (!bot || !room) throw new Error("Missing Instagram management room");
    const id = await this.putMessage(room, randomUUID(), { body: "list-logins", msgtype: "m.text" });
    for (let poll = 0; poll < 10; poll++) {
      const { chunk } = await this.messages(room, 20);
      const idx = chunk.findIndex(e => e.event_id === id);
      const reply = idx > 0 && chunk.slice(0, idx).find(e => e.sender === bot && e.type === "m.room.message");
      if (reply) {
        const text = reply.content.body ?? "";
        const match = text.match(login);
        if (!match || !["CONNECTED", "BACKFILLING"].includes(match[2]!)) {
          this.checkRestriction(text);
          throw new Error("Instagram login unavailable");
        }
        this.rememberLogin(match[1]!);
        this.checkPacing();
        this.guard.sends.push(this.now());
        this.persist();
        return;
      }
      await new Promise(resolve => setTimeout(resolve, 1000));
    }
    throw new Error("Instagram login check timed out");
  }
}
