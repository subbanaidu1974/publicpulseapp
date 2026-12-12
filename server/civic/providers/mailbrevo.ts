/**
 * Brevo transactional e-mail adapter (S-179), sized for Brevo's FREE plan: 300 e-mails a day. Upgrade later by raising CIVIC_BREVO_DAILY_LIMIT.
 *
 * One authenticated POST per message to Brevo's "send a transactional email" endpoint (https://api.brevo.com/v3/smtp/email, credential in
 * the `api-key` header, body { sender, to: [{ email }], subject, textContent }). Brevo's body is nested JSON, which the generic adapter
 * (mailgeneric.ts) cannot express, so this is its own MailProvider.
 *
 * NOT YET RUN AGAINST REAL BREVO. Tested only against a stubbed fetch. The sender address must be verified in the Brevo dashboard
 * (Senders, domains and dedicated IPs); SPF, DKIM and DMARC for the sending domain are a human step in DNS. Nothing here can verify them.
 *
 * Daily cap: the adapter counts the messages it accepts per UTC day and refuses new ones past CIVIC_BREVO_DAILY_LIMIT (default 300) with a
 * ProviderError (http 429), so the app degrades by itself instead of sending into Brevo's own refusal. The counter lives in this process: a
 * restart resets it and several servers each count alone, so keep one server on the free plan. Brevo enforces the real limit; if it
 * answers 429 the send fails like any other failure. `capacityRemaining()` lets callers check before storing a code.
 *
 * Rules kept (see mail.ts): one bounded attempt, no retries; at most one send per idempotencyKey in this process; the recipient and the
 * body (a one-time code) are NEVER logged and never placed in an error message.
 *
 * Environment (see .env.example):
 *   CIVIC_BREVO_API_KEY       Brevo API key (secret). Installs this adapter when set.
 *   CIVIC_BREVO_SENDER_EMAIL  verified sender address (required)
 *   CIVIC_BREVO_SENDER_NAME   sender display name (default "People Pulse")
 *   CIVIC_BREVO_DAILY_LIMIT   messages per UTC day (default 300, the free plan)
 *   CIVIC_BREVO_TIMEOUT_MS    deadline for the single attempt (default 5000)
 *   CIVIC_BREVO_URL           endpoint override (tests only; https required in production)
 */
import type { MailMessage, MailProvider } from "./mail";
import { ProviderError, assertSecureUrl, providerLog, type FetchLike } from "./util";

export const BREVO_SEND_URL = "https://api.brevo.com/v3/smtp/email";
export const BREVO_FREE_DAILY_LIMIT = 300;

export interface BrevoMailConfig {
  apiKey: string; senderEmail: string; senderName?: string;
  url?: string; dailyLimit?: number; timeoutMs?: number;
  fetchImpl?: FetchLike; now?: () => number;
}

const dayOf = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

export class BrevoMailProvider implements MailProvider {
  readonly name = "brevo";
  private sent = new Set<string>();
  private inflight = new Map<string, Promise<void>>();
  private day = "";
  private used = 0;
  private readonly url: string;
  private readonly limit: number;
  constructor(private c: BrevoMailConfig) {
    if (!c.apiKey) throw new ProviderError("CIVIC_BREVO_API_KEY is required", "config");
    if (!c.senderEmail) throw new ProviderError("CIVIC_BREVO_SENDER_EMAIL is required", "config");
    this.url = c.url || BREVO_SEND_URL;
    assertSecureUrl(this.url, "CIVIC_BREVO_URL");
    this.limit = c.dailyLimit !== undefined && Number.isFinite(c.dailyLimit) && c.dailyLimit >= 0 ? Math.floor(c.dailyLimit) : BREVO_FREE_DAILY_LIMIT;
  }

  private roll(): void {
    const d = dayOf((this.c.now ?? Date.now)());
    if (d !== this.day) { this.day = d; this.used = 0; }
  }

  /** Messages that can still be sent today under the configured limit. */
  capacityRemaining(): number { this.roll(); return Math.max(0, this.limit - this.used); }

  /** The exact request body, exposed for tests and for checking against Brevo's documentation. */
  buildBody(m: MailMessage): Record<string, unknown> {
    return { sender: { name: this.c.senderName || "People Pulse", email: this.c.senderEmail }, to: [{ email: m.to }], subject: m.subject, textContent: m.text };
  }

  send(m: MailMessage): Promise<void> {
    const k = m.idempotencyKey;
    if (!k) return this.attempt(m);
    if (this.sent.has(k)) return Promise.resolve();
    const running = this.inflight.get(k);
    if (running) return running;
    const p = this.attempt(m).then(() => { this.sent.add(k); }).finally(() => { this.inflight.delete(k); });
    this.inflight.set(k, p);
    return p;
  }

  private async attempt(m: MailMessage): Promise<void> {
    if (this.capacityRemaining() <= 0) {
      providerLog("mail", "daily_limit_reached", { limit: this.limit });
      throw new ProviderError("mail daily limit reached", "http", 429);
    }
    this.used++; // reserved before the call so concurrent sends cannot overshoot; given back if Brevo did not accept the message
    const timeoutMs = this.c.timeoutMs ?? 5000;
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), timeoutMs);
    const doFetch: FetchLike = this.c.fetchImpl ?? ((u, i) => fetch(u, i) as never);
    try {
      const res = await doFetch(this.url, {
        method: "POST", signal: ac.signal, body: JSON.stringify(this.buildBody(m)),
        headers: { "content-type": "application/json", accept: "application/json", "api-key": this.c.apiKey },
      });
      await res.text().catch(() => ""); // drain; the answer is never used or logged
      if (res.status < 200 || res.status >= 300) throw new ProviderError(`mail provider answered HTTP ${res.status}`, "http", res.status);
    } catch (e) {
      this.used = Math.max(0, this.used - 1);
      const err = e instanceof ProviderError ? e
        : ac.signal.aborted ? new ProviderError(`mail provider timed out after ${timeoutMs} ms`, "timeout")
        : new ProviderError("mail provider unreachable", "network"); // the underlying message may carry the URL, host or request
      providerLog("mail", "send_failed", { kind: err.kind, status: err.status });
      throw err;
    } finally { clearTimeout(timer); }
  }
}

const num = (v: string | undefined): number | undefined => (v === undefined || v === "" || !Number.isFinite(Number(v)) ? undefined : Number(v));

/** Build the adapter config from the environment. */
export function brevoMailConfigFromEnv(env: NodeJS.ProcessEnv = process.env): BrevoMailConfig {
  const t = num(env.CIVIC_BREVO_TIMEOUT_MS);
  return {
    apiKey: env.CIVIC_BREVO_API_KEY ?? "", senderEmail: env.CIVIC_BREVO_SENDER_EMAIL ?? "", senderName: env.CIVIC_BREVO_SENDER_NAME || undefined,
    url: env.CIVIC_BREVO_URL || undefined, dailyLimit: num(env.CIVIC_BREVO_DAILY_LIMIT), timeoutMs: t !== undefined && t > 0 ? t : undefined,
  };
}
