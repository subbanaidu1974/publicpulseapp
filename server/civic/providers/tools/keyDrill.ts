/**
 * Key drills (S-174): a key ROTATION drill and a BREAK-GLASS drill, run against the LOCAL FAKE key service (providers/mock/kmsServer.ts), never a real one.
 *
 *   npx tsx server/civic/providers/tools/keyDrill.ts rotation   [--out docs/decisions/S-64-SIMULATED-rotation-drill-record.md]
 *   npx tsx server/civic/providers/tools/keyDrill.ts breakglass [--out docs/decisions/S-64-SIMULATED-breakglass-drill-record.md]
 *
 * Every record it writes is headed SIMULATED (decision L17) and says in its first lines that no real key service was involved, so it cannot be
 * mistaken for the real drill that S-174 still needs. The command REFUSES to run when a real key service is configured in the environment
 * (CIVIC_KMS_URL, CIVIC_AWS_KMS_KEY_ID) and refuses an --out file whose name lacks "SIMULATED". All data is SYNTHETIC; no key, address or number
 * is written into the record. The audit trail of the break-glass drill is kept in memory here: the real audit path is covered by breakglass.test.ts.
 */
import fs from "node:fs";
import path from "node:path";
import { BreakGlass } from "../breakglass";
import { MemoryKeyRegistry, RemoteKmsKeyProvider } from "../keys";
import { startMockKmsServer } from "../mock/kmsServer";
import { setProviderLogger } from "../util";

export interface DrillStep { name: string; ok: boolean; detail: string }
export interface DrillRecord { kind: "rotation" | "breakglass"; startedAt: string; steps: DrillStep[]; passed: boolean; auditActions?: string[] }

const SYNTHETIC = ["synthetic-subject-1", "synthetic-subject-2", "synthetic-subject-3"];
const TTL = 60_000;

class Recorder {
  steps: DrillStep[] = [];
  async step(name: string, fn: () => Promise<string> | string): Promise<void> {
    try { this.steps.push({ name, ok: true, detail: await fn() }); }
    catch (e) { this.steps.push({ name, ok: false, detail: `FAILED: ${e instanceof Error ? e.message : "error"}` }); }
  }
  /** A step that passes only when `fn` throws. */
  async refuses(name: string, fn: () => Promise<unknown> | unknown, expect?: RegExp): Promise<void> {
    try { await fn(); this.steps.push({ name, ok: false, detail: "FAILED: it was allowed" }); }
    catch (e) { const m = e instanceof Error ? e.message : ""; this.steps.push({ name, ok: !expect || expect.test(m), detail: expect && !expect.test(m) ? `FAILED: refused for another reason: ${m}` : `refused: ${m}` }); }
  }
}
const check = (c: boolean, msg: string): void => { if (!c) throw new Error(msg); };

export function refuseIfRealKeyService(env: NodeJS.ProcessEnv = process.env): string | null {
  if (env.CIVIC_KMS_URL || env.CIVIC_AWS_KMS_KEY_ID) return "a real key service is configured in the environment (CIVIC_KMS_URL or CIVIC_AWS_KMS_KEY_ID): this drill only runs against the local fake key service";
  return null;
}

export async function runRotationDrill(now: () => number = Date.now): Promise<DrillRecord> {
  const startedAt = new Date(now()).toISOString();
  const kms = await startMockKmsServer(), registry = new MemoryKeyRegistry();
  let t = now();
  const build = () => new RemoteKmsKeyProvider({ url: kms.url, secret: kms.secret, kekId: "drill-kek", registry, cacheTtlMs: TTL, now: () => t, timeoutMs: 1000 });
  const live: RemoteKmsKeyProvider[] = [];
  const mk = () => { const p = build(); live.push(p); return p; };
  setProviderLogger(() => undefined);
  const r = new Recorder();
  try {
    let p = mk();
    const rows = SYNTHETIC.map((v) => ({ v, hash: "", ct: "" }));
    let oldCt = "";
    await r.step("provision the keys and write synthetic rows under version 1", async () => {
      await p.warm();
      for (const x of rows) { x.hash = p.hmac("phone", x.v); x.ct = p.encrypt("phone", x.v); }
      oldCt = rows[0].ct;
      check(p.keyInfo("phone").version === 1, "current version is not 1");
      check(rows.every((x) => x.ct.startsWith("v2.1.")), "ciphertext is not tagged version 1");
      return `${rows.length} synthetic rows written, current version 1`;
    });
    await r.step("rotate: a new version becomes the write version, the old one stays readable (dual read)", async () => {
      const info = await p.rotate("phone");
      check(info.version === 2, "new version is not 2");
      check(p.activeVersions("phone").join() === "2,1", `active versions are ${p.activeVersions("phone").join()}`);
      const cands = p.hmacCandidates("phone", rows[0].v);
      check(cands.length === 2 && cands[0] !== cands[1] && cands[1] === rows[0].hash, "dual-read candidates are wrong (new first, old second)");
      for (const x of rows) check(p.decrypt("phone", x.ct) === x.v, "an old row stopped decrypting after the rotation");
      check(p.encrypt("phone", "synthetic-new").startsWith("v2.2."), "a new write does not use version 2");
      return "version 2 is current; versions 2,1 readable; every old row still decrypts; new writes use version 2";
    });
    await r.step("migrate: re-hash and re-encrypt the synthetic rows under version 2; nothing is left stale", async () => {
      for (const x of rows) { x.hash = p.hmac("phone", x.v); x.ct = p.encrypt("phone", x.v); }
      const stale = rows.filter((x) => !x.ct.startsWith("v2.2.") || x.hash !== p.hmacCandidates("phone", x.v)[0]).length;
      check(stale === 0, `${stale} rows still stale`);
      return "0 stale rows";
    });
    await r.refuses("the key service is down during a second rotation: the rotation fails whole, nothing is half-written", async () => {
      kms.mode = "error500";
      try { await p.rotate("phone"); } finally { kms.mode = "ok"; }
    });
    await r.step("after that failure the provider still serves the same current version", () => {
      check(p.keyInfo("phone").version === 2 && p.activeVersions("phone").join() === "2,1", "state changed by the failed rotation");
      return "current version still 2";
    });
    await r.step("retire version 1: old ciphertext is no longer readable, the current version cannot be retired", async () => {
      await p.retire("phone", 1);
      let unreadable = false;
      try { p.decrypt("phone", oldCt); } catch { unreadable = true; }
      check(unreadable, "a version 1 ciphertext still decrypts after the retire");
      check(p.activeVersions("phone").join() === "2", "version 1 is still active");
      let refused = false;
      try { await p.retire("phone", 2); } catch { refused = true; }
      check(refused, "the current version could be retired");
      return "version 1 retired; retiring the current version refused";
    });
    await r.step("restart: a cold provider on the same key service and registry reproduces the hashes and reads the new rows", async () => {
      const keep = rows.map((x) => ({ ...x }));
      p.destroy();
      p = mk();
      await p.warm();
      for (const x of keep) { check(p.hmac("phone", x.v) === x.hash, "a hash differs after the restart"); check(p.decrypt("phone", x.ct) === x.v, "a row does not decrypt after the restart"); }
      check(p.keyInfo("phone").version === 2, "the version after the restart is not 2");
      return "hashes and rows identical after a cold restart";
    });
    await r.step("the key service never saw anything but wrap and unwrap of keys (no synthetic subject text reached it)", () => {
      const text = kms.bodies.join("\n");
      for (const v of SYNTHETIC) check(!text.includes(v), "synthetic data reached the key service");
      return `${kms.calls.wrap} wraps, ${kms.calls.unwrap} unwraps, 0 data values sent`;
    });
  } finally { for (const p of live) p.destroy(); await kms.close(); setProviderLogger(null); }
  return { kind: "rotation", startedAt, steps: r.steps, passed: r.steps.every((s) => s.ok) };
}

export async function runBreakGlassDrill(now: () => number = Date.now): Promise<DrillRecord> {
  const startedAt = new Date(now()).toISOString();
  const kms = await startMockKmsServer();
  let t = now();
  const kp = new RemoteKmsKeyProvider({ url: kms.url, secret: kms.secret, kekId: "drill-kek", registry: new MemoryKeyRegistry(), cacheTtlMs: 0, now: () => t, timeoutMs: 1000 });
  setProviderLogger(() => undefined);
  const audit: string[] = [], auditText: string[] = [];
  const ADMINS = new Set(["drill-admin-a", "drill-admin-b", "drill-admin-c"]);
  const r = new Recorder();
  try {
    await kp.warm(["phone"]);
    const bg = new BreakGlass({
      access: kp.breakGlassAccess(), isAdmin: (p) => ADMINS.has(p), recoveryKekId: "drill-recovery-kek", now: () => t, ttlMs: 15 * 60_000,
      auditFn: (actor, action, object, meta) => { audit.push(action); auditText.push(JSON.stringify({ actor, action, object, meta })); },
    });
    let id = "";
    await r.refuses("a non-admin cannot request", () => bg.request("drill-stranger", { purpose: "phone", version: 1, reason: "synthetic drill reason" }), /admin/);
    await r.refuses("a request without a written reason is refused", () => bg.request("drill-admin-a", { purpose: "phone", version: 1, reason: "short" }), /reason/);
    await r.step("an admin requests with a written reason", async () => { id = (await bg.request("drill-admin-a", { purpose: "phone", version: 1, reason: "synthetic drill reason" })).id; check(bg.status(id) === "pending", "not pending"); return "request pending"; });
    await r.refuses("the requester cannot approve their own request", () => bg.approve(id, "drill-admin-a"), /own/);
    await r.step("one approval is not enough", async () => { const a = await bg.approve(id, "drill-admin-b"); check(!a.ready && a.approvals === 1, "ready after one approval"); return "1 of 2, not ready"; });
    await r.refuses("the same admin cannot approve twice", () => bg.approve(id, "drill-admin-b"), /already/);
    await r.refuses("using it before the second approval is refused", () => bg.exportRecoveryBundle(id, "drill-admin-b"), /not usable/);
    await r.step("a second, different admin approves: now usable", async () => { const a = await bg.approve(id, "drill-admin-c"); check(a.ready && a.approvals === 2, "not ready after two"); return "2 of 2, ready"; });
    let bundle = "";
    await r.step("export: the data key comes out wrapped under the RECOVERY key and can be unwrapped only through it", async () => {
      bundle = await bg.exportRecoveryBundle(id, "drill-admin-b");
      check(typeof bundle === "string" && bundle.length > 20, "no bundle");
      const clear = await kp.remote.unwrap(bundle, "civic-key:phone:1:recovery");
      check(clear.length === 32, "the recovered key is not 32 bytes");
      clear.fill(0);
      let wrong = false;
      try { await kp.remote.unwrap(bundle, "civic-key:phone:1"); } catch { wrong = true; }
      check(wrong, "the bundle opened under the wrong binding");
      return "bundle recovered a 32-byte key (zeroized at once); wrong binding refused";
    });
    await r.refuses("the grant is single use: a second export is refused", () => bg.exportRecoveryBundle(id, "drill-admin-c"), /used/);
    await r.step("a fresh grant used in place hands a transient key to the callback and zeroizes it afterwards", async () => {
      const g = await bg.request("drill-admin-a", { purpose: "phone", version: 1, reason: "synthetic drill reason two" });
      await bg.approve(g.id, "drill-admin-b"); await bg.approve(g.id, "drill-admin-c");
      let held: Buffer | undefined;
      await bg.useKey(g.id, "drill-admin-b", (k) => { held = k; check(k.length === 32, "key is not 32 bytes"); });
      check(!!held && held.every((b) => b === 0), "the key copy was not zeroized");
      return "key copy zeroized after use";
    });
    await r.refuses("an approved grant that is not used within its window expires", async () => {
      const g = await bg.request("drill-admin-a", { purpose: "phone", version: 1, reason: "synthetic drill reason three" });
      await bg.approve(g.id, "drill-admin-b"); await bg.approve(g.id, "drill-admin-c");
      t += 16 * 60_000;
      return bg.exportRecoveryBundle(g.id, "drill-admin-b");
    }, /expired/);
    await r.step("every step was audited, and no key material is in the audit trail", () => {
      for (const a of ["keys.breakglass.request", "keys.breakglass.approve", "keys.breakglass.export", "keys.breakglass.use"]) check(audit.includes(a), `no audit entry ${a}`);
      const blob = auditText.join("\n");
      check(!/[A-Za-z0-9+/]{40,}/.test(blob), "something key-sized is in the audit trail");
      return `${audit.length} audit entries (${[...new Set(audit)].join(", ")})`;
    });
  } finally { kp.destroy(); await kms.close(); setProviderLogger(null); }
  return { kind: "breakglass", startedAt, steps: r.steps, passed: r.steps.every((s) => s.ok), auditActions: audit };
}

export function formatDrillRecord(d: DrillRecord): string {
  const title = d.kind === "rotation" ? "SIMULATED key rotation drill record" : "SIMULATED break-glass drill record";
  return [
    `# ${title}`, "",
    "**SIMULATED. Not a drill of a real key service.** Run against the local fake key service (`server/civic/providers/mock/kmsServer.ts`) with SYNTHETIC data. It shows that the code paths work; it does not satisfy the real drill that S-174 still needs (a real key service, the owner's cloud account, the real role). No approval, signature or real key is recorded here.", "",
    `- Run at: ${d.startedAt}`, `- Command: \`npx tsx server/civic/providers/tools/keyDrill.ts ${d.kind === "rotation" ? "rotation" : "breakglass"}\``, `- Result: ${d.passed ? "all steps passed" : "AT LEAST ONE STEP FAILED"} (${d.steps.filter((s) => s.ok).length} of ${d.steps.length})`, "",
    "| # | Step | Result | Detail |", "|---|---|---|---|",
    ...d.steps.map((s, i) => `| ${i + 1} | ${s.name} | ${s.ok ? "pass" : "FAIL"} | ${s.detail.replace(/\|/g, "/")} |`), "",
    "Signed off by: nobody (a simulated record has no sign-off).", "",
  ].join("\n");
}

export async function runKeyDrill(argv: string[], env: NodeJS.ProcessEnv = process.env, out: (s: string) => void = (s) => console.log(s)): Promise<number> {
  const which = argv[0];
  if (which !== "rotation" && which !== "breakglass") { out("usage: keyDrill <rotation|breakglass> [--out <file with SIMULATED in its name>]"); return 2; }
  const bad = refuseIfRealKeyService(env);
  if (bad) { out(`Refused: ${bad}`); return 2; }
  let file: string | undefined;
  for (let i = 1; i < argv.length; i++) { if (argv[i] === "--out") file = argv[++i]; else { out(`unknown option ${argv[i]}`); return 2; } }
  if (file !== undefined && !/SIMULATED/.test(path.basename(file))) { out("Refused: the record file name must contain SIMULATED"); return 2; }
  const rec = which === "rotation" ? await runRotationDrill() : await runBreakGlassDrill();
  const text = formatDrillRecord(rec);
  if (file) { fs.mkdirSync(path.dirname(path.resolve(file)), { recursive: true }); fs.writeFileSync(file, text); out(`record written to ${file}`); } else out(text);
  return rec.passed ? 0 : 1;
}

if (process.argv[1] && /keyDrill\.[cm]?[jt]s$/.test(process.argv[1].replace(/\\/g, "/"))) {
  runKeyDrill(process.argv.slice(2)).then((c) => { process.exitCode = c; });
}
