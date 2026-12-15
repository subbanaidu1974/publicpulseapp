import { execFileSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { GCS_LOCATION, gcsChecklist, gcsLifecycle, gcsProvisioningDocument, NONCURRENT_DAYS, QUARANTINE_DAYS, QUARANTINE_PREFIX, quarantineRules, RULE_ID, s3QuarantineLifecycleXml, UNPROVEN } from "../../server/media/bucketRules";

/** The bucket documents in Google Cloud Storage form (S-257). They are TEXT built by functions: nothing is run against a cloud, and the Google form is not proven. */
describe("the lifecycle file in Google Cloud Storage form (S-257) @E2E-532", () => {
  it("deletes old versions 7 days after they stop being current (wave 8 D5), and nothing else for the live objects", () => {
    const { rule } = gcsLifecycle();
    const old = rule.find((r) => (r.condition as Record<string, unknown>).isLive === false)!;
    expect(old).toEqual({ action: { type: "Delete" }, condition: { isLive: false, daysSinceNoncurrentTime: 7 } });
    expect(NONCURRENT_DAYS).toBe(7);
    for (const r of rule) expect((r.condition as Record<string, unknown>).isLive).not.toBe(true); // no rule removes a live object by age alone outside quarantine
    expect(JSON.parse(JSON.stringify(gcsLifecycle()))).toEqual(gcsLifecycle()); // plain JSON, ready for --lifecycle-file
  });
});

describe("the quarantine area rules (S-257) @E2E-533", () => {
  it("removes anything in quarantine/ after a day, and asks for bucket-side encryption", () => {
    const q = gcsLifecycle().rule.find((r) => ((r.condition as Record<string, unknown>).matchesPrefix as string[] | undefined)?.includes(QUARANTINE_PREFIX))!;
    expect(q).toEqual({ action: { type: "Delete" }, condition: { age: QUARANTINE_DAYS, matchesPrefix: ["quarantine/"] } });
    expect(quarantineRules()).toMatchObject({ prefix: "quarantine/", maxAgeDays: 1 });
    expect(quarantineRules().encryption).toMatch(/bucket-side encryption/);
    expect(quarantineRules().note).toContain(UNPROVEN);
  });
  it("the S3 form carries the same two rules and also drops unfinished uploads in parts", () => {
    const xml = s3QuarantineLifecycleXml();
    expect(xml).toContain(`<ID>${RULE_ID}</ID>`);
    expect(xml).toContain("<NoncurrentDays>7</NoncurrentDays>");
    expect(xml).toContain("<Prefix>quarantine/</Prefix><"); // the prefix of the second rule
    expect(xml).toContain("<Days>1</Days>");
    expect(xml).toContain("<AbortIncompleteMultipartUpload><DaysAfterInitiation>1</DaysAfterInitiation>");
  });
});

describe("the provisioning checklist (S-257) @E2E-534", () => {
  it("lists the commands in an order that works, says what each changes and how to undo it, and invents no name, key or account", () => {
    const steps = gcsChecklist();
    expect(steps.map((s) => s.n)).toEqual(steps.map((_, i) => i + 1));
    const at = (needle: string) => steps.findIndex((s) => s.command.includes(needle));
    expect(at("buckets create")).toBeLessThan(at("--versioning"));
    expect(at("--versioning")).toBeLessThan(at("--lifecycle-file"));
    expect(at("--lifecycle-file")).toBeLessThan(at("hmac create"));
    expect(at("buckets create")).toBeLessThan(at("add-iam-policy-binding"));
    expect(steps[at("buckets create")].command).toContain(`--location=${GCS_LOCATION}`);
    expect(steps[at("buckets create")].changes).toMatch(/approval/);
    for (const s of steps) { expect(s.changes.length, "step " + s.n).toBeGreaterThan(10); expect(s.undo.length, "step " + s.n).toBeGreaterThan(3); }
    const all = steps.map((s) => s.command).join("\n");
    expect(all).not.toMatch(/AKIA|AIza|ya29|@[a-z0-9-]+\.iam\.gserviceaccount\.com/); // no real key, token or account address
    expect(all).toContain("<BUCKET_NAME>");
    expect(all).toContain("<PROJECT_ID>");
  });
});

describe("the documents say what they are, and printing them touches nothing (S-257) @E2E-535", () => {
  it("every document carries the not-proven label", () => {
    const doc = gcsProvisioningDocument();
    expect(doc).toContain("Written from general knowledge; not proven until run on a real bucket.");
    expect(doc.split("\n")[0]).toMatch(/^# Google Cloud Storage provisioning checklist/);
    expect(doc).toContain("Nothing here has been run");
  });
  it("the script prints the rules and the checklist without any media setting, account or network", () => {
    const env = { PATH: process.env.PATH ?? "", SystemRoot: process.env.SystemRoot ?? "" }; // no MEDIA_S3_* at all
    const rules = execFileSync(process.execPath, ["--import", "tsx", "scripts/media-bucket.ts", "--gcs-rules"], { env, encoding: "utf8", timeout: 60_000 });
    expect(rules).toContain("not proven until run on a real bucket");
    expect(rules).toContain("daysSinceNoncurrentTime");
    const list = execFileSync(process.execPath, ["--import", "tsx", "scripts/media-bucket.ts", "--gcs-checklist"], { env, encoding: "utf8", timeout: 60_000 });
    expect(list).toContain("## Step 10.");
  }, 120_000);
});
