/**
 * Short-lived role credentials for the AWS KMS adapter (S-174 / S-64). NOT yet run against real AWS: tested only against an
 * injected fake STS (tests/civic/providers/stsCredentials.test.ts). No AWS SDK; SigV4 comes from ./awskms (node:crypto).
 *
 * Two ways to obtain credentials, both over the STS query API with JSON answers:
 *   - AssumeRole: signed with long-lived `sourceCredentials` (an IAM user or the instance's own credentials).
 *   - AssumeRoleWithWebIdentity: unsigned; the caller supplies the identity token (e.g. a projected service-account token file)
 *     through `webIdentityToken`, read again on every refresh because such tokens rotate.
 *
 * Behaviour: credentials are cached until `refreshSkewMs` (default 5 min) before expiry. Concurrent callers that find the cache
 * stale share ONE in-flight STS request. A failed refresh is never cached and never served stale: the caller gets a ProviderError
 * (fail closed) and the next call tries again. Secret values (secret key, session token, web identity token, STS answer bodies)
 * never appear in logs or error messages; only the STS error code does.
 */
import { signV4, type AwsCredentials } from "./awskms";
import { ProviderError, assertSecureUrl, providerLog, type FetchLike } from "./util";

export interface AssumeRoleOpts {
  region: string;
  roleArn: string;
  /** Shows up in CloudTrail. Default "civic-kms". */
  sessionName?: string;
  /** Session length requested from STS. Default 900 (the STS minimum). */
  durationSeconds?: number;
  /** Refresh this long before expiry. Default 300000. */
  refreshSkewMs?: number;
  /** Long-lived credentials that sign AssumeRole. Ignored when `webIdentityToken` is set. */
  sourceCredentials?: AwsCredentials | (() => AwsCredentials | Promise<AwsCredentials>);
  /** Web-identity variant: returns the OIDC token. Read on every refresh. */
  webIdentityToken?: () => string | Promise<string>;
  /** Default https://sts.{region}.amazonaws.com */
  endpoint?: string;
  timeoutMs?: number;
  fetchImpl?: FetchLike;
  now?: () => number;
}

interface Cached { creds: AwsCredentials; expiresAt: number }
type RawCreds = { AccessKeyId?: unknown; SecretAccessKey?: unknown; SessionToken?: unknown; Expiration?: unknown };

export class AssumeRoleCredentials {
  private cached: Cached | null = null;
  private inflight: Promise<Cached> | null = null;
  private readonly endpoint: URL;
  private readonly skew: number;
  /** Number of STS requests started (observability and tests). */
  refreshes = 0;

  constructor(private readonly o: AssumeRoleOpts) {
    if (!o.region) throw new ProviderError("STS region is required", "config");
    if (!o.roleArn) throw new ProviderError("STS role ARN is required (CIVIC_AWS_ROLE_ARN)", "config");
    if (!o.webIdentityToken && !o.sourceCredentials) throw new ProviderError("AssumeRole needs sourceCredentials or a webIdentityToken", "config");
    const ep = o.endpoint || `https://sts.${o.region}.amazonaws.com`;
    assertSecureUrl(ep, "CIVIC_AWS_STS_ENDPOINT");
    this.endpoint = new URL(ep);
    this.skew = o.refreshSkewMs ?? 300_000;
  }

  private now(): number { return this.o.now ? this.o.now() : Date.now(); }

  /** Current credentials; refreshes when within the skew of expiry. Safe to call concurrently. */
  async get(): Promise<AwsCredentials> {
    const c = this.cached;
    if (c && this.now() < c.expiresAt - this.skew) return c.creds;
    if (!this.inflight) {
      this.inflight = this.refresh().then((r) => { this.cached = r; return r; }).finally(() => { this.inflight = null; });
    }
    return (await this.inflight).creds;
  }

  /** Forget cached credentials (e.g. after KMS answered ExpiredToken). */
  invalidate(): void { this.cached = null; }

  private async refresh(): Promise<Cached> {
    this.refreshes++;
    const timeoutMs = this.o.timeoutMs ?? 3000;
    const web = !!this.o.webIdentityToken;
    const action = web ? "AssumeRoleWithWebIdentity" : "AssumeRole";
    const params = new URLSearchParams({ Action: action, Version: "2011-06-15", RoleArn: this.o.roleArn, RoleSessionName: this.o.sessionName || "civic-kms", DurationSeconds: String(this.o.durationSeconds ?? 900) });
    let headers: Record<string, string> = { "content-type": "application/x-www-form-urlencoded", accept: "application/json" };
    try {
      if (web) params.set("WebIdentityToken", await this.o.webIdentityToken!());
      const body = params.toString();
      if (!web) {
        const src = this.o.sourceCredentials!;
        const sc = typeof src === "function" ? await src() : src;
        if (!sc?.accessKeyId || !sc?.secretAccessKey) throw new ProviderError("STS source credentials are missing", "config");
        headers = signV4({ method: "POST", url: this.endpoint, body, region: this.o.region, service: "sts", creds: sc, now: new Date(this.now()), headers });
      }
      return await this.send(action, body, headers, timeoutMs);
    } catch (e) {
      const pe = e instanceof ProviderError ? e : new ProviderError(`STS ${action} failed: could not prepare request`, "config");
      providerLog("sts", "refresh_failed", { action, kind: pe.kind, status: pe.status });
      throw pe;
    }
  }

  private async send(action: string, body: string, headers: Record<string, string>, timeoutMs: number): Promise<Cached> {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), timeoutMs);
    const f: FetchLike = this.o.fetchImpl ?? ((u, i) => fetch(u, i) as never);
    let status: number, text: string;
    try {
      const res = await f(this.endpoint.toString(), { method: "POST", headers, body, signal: ac.signal });
      status = res.status; text = await res.text();
    } catch {
      throw ac.signal.aborted ? new ProviderError(`STS ${action} timed out after ${timeoutMs} ms`, "timeout") : new ProviderError(`STS ${action} unreachable`, "network");
    } finally { clearTimeout(timer); }
    if (status < 200 || status >= 300) {
      const code = /"Code"\s*:\s*"([A-Za-z0-9.]{1,64})"/.exec(text)?.[1] ?? /<Code>([A-Za-z0-9.]{1,64})<\/Code>/.exec(text)?.[1] ?? "";
      throw new ProviderError(`STS ${action} failed: ${code || "HTTP " + status}`, "http", status);
    }
    let creds: RawCreds | undefined;
    try { creds = findCredentials(JSON.parse(text)); } catch { /* handled below */ }
    const exp = typeof creds?.Expiration === "number" ? creds.Expiration * 1000 : typeof creds?.Expiration === "string" ? Date.parse(creds.Expiration) : NaN;
    if (!creds || typeof creds.AccessKeyId !== "string" || typeof creds.SecretAccessKey !== "string" || typeof creds.SessionToken !== "string" || !creds.AccessKeyId || !creds.SecretAccessKey || !creds.SessionToken || !Number.isFinite(exp)) {
      throw new ProviderError(`STS ${action} answer has no usable credentials`, "bad_response");
    }
    if (exp <= this.now()) throw new ProviderError(`STS ${action} returned already-expired credentials`, "bad_response");
    return { creds: { accessKeyId: creds.AccessKeyId, secretAccessKey: creds.SecretAccessKey, sessionToken: creds.SessionToken }, expiresAt: exp };
  }
}

/** STS JSON nests as {XResponse:{XResult:{Credentials:{...}}}}; accept any such wrapping. */
function findCredentials(v: unknown, depth = 0): RawCreds | undefined {
  if (!v || typeof v !== "object" || depth > 3) return undefined;
  const o = v as Record<string, unknown>;
  if (o.Credentials && typeof o.Credentials === "object") return o.Credentials as RawCreds;
  for (const k of Object.keys(o)) { const r = findCredentials(o[k], depth + 1); if (r) return r; }
  return undefined;
}
