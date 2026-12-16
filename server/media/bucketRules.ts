/**
 * The bucket rules the media store relies on (S-257, S-262, docs/backend/MEDIA_STORAGE.md): versioning on, and old versions removed after 7 days.
 * Proven against MinIO only. A provider with its own lifecycle format (Google Cloud Storage does not take this document) needs its own commands.
 */
import type { S3ObjectStore } from "./s3Store";

export const RULE_ID = "pp-noncurrent-versions";
export const NONCURRENT_DAYS = 7;

export interface BucketReport { versioning: string | null; rules: { id: string; enabled: boolean; noncurrentDays: number | null }[]; ok: boolean; problems: string[]; changed: string[] }

/** Reads the two settings and, with `apply`, sets what is missing. Rules somebody else made are never replaced. */
export async function bucketRules(store: S3ObjectStore, apply: boolean): Promise<BucketReport> {
  const changed: string[] = [];
  let versioning = await store.versioningStatus();
  let rules = await store.lifecycleRules();
  const foreign = rules.filter((r) => r.id !== RULE_ID);
  const wanted = (): boolean => rules.some((r) => r.enabled && r.noncurrentDays === NONCURRENT_DAYS);
  if (apply) {
    if (versioning !== "Enabled") { await store.enableVersioning(); changed.push("versioning"); versioning = await store.versioningStatus(); }
    if (!wanted() && !foreign.length) { await store.putNoncurrentExpiry(RULE_ID, NONCURRENT_DAYS); changed.push("lifecycle"); rules = await store.lifecycleRules(); }
  }
  const problems: string[] = [];
  if (versioning !== "Enabled") problems.push("versioning is not on");
  if (!wanted()) problems.push(`no enabled rule removes old versions after ${NONCURRENT_DAYS} days` + (foreign.length ? "; the bucket has other lifecycle rules, so add it by hand" : ""));
  return { versioning, rules, ok: problems.length === 0, problems, changed };
}

// ---------------------------------------------------------------------------------------------------------------------------------------------
// Documents for a bucket nobody has made yet (S-257, wave 9). These FUNCTIONS ONLY BUILD TEXT: no account is used and no command is run against a
// cloud. The S3 form above is proven against MinIO. The Google Cloud Storage form below was WRITTEN FROM GENERAL KNOWLEDGE and is NOT PROVEN until
// it is run on a real bucket by the operator; the field names are the ones the documentation was remembered to use and must be checked against
// the current gcloud reference before use.
// ---------------------------------------------------------------------------------------------------------------------------------------------

export const UNPROVEN = "Written from general knowledge; not proven until run on a real bucket.";
/** Created uploads wait in quarantine/ until the scan passes; anything older than this is not an upload anybody is still waiting for. */
export const QUARANTINE_DAYS = 1;
export const QUARANTINE_PREFIX = "quarantine/";
/** The region of decision D1 (Mumbai): the Google region name is asia-south1. */
export const GCS_LOCATION = "asia-south1";

/** The lifecycle document for `gcloud storage buckets update --lifecycle-file`: old versions of any object are deleted 7 days after they stop being current. */
export function gcsLifecycle(): { rule: Record<string, unknown>[] } {
  return {
    rule: [
      { action: { type: "Delete" }, condition: { isLive: false, daysSinceNoncurrentTime: NONCURRENT_DAYS } },
      // Files that never passed the scan (quarantine area): removed after a short time, whatever happened to them.
      { action: { type: "Delete" }, condition: { age: QUARANTINE_DAYS, matchesPrefix: [QUARANTINE_PREFIX] } },
    ],
  };
}

/** The same two rules in the S3 form (the quarantine rule also drops unfinished uploads in parts). Not applied by `bucketRules`, which sets only the first rule. */
export function s3QuarantineLifecycleXml(): string {
  return `<LifecycleConfiguration><Rule><ID>${RULE_ID}</ID><Status>Enabled</Status><Filter><Prefix></Prefix></Filter><NoncurrentVersionExpiration><NoncurrentDays>${NONCURRENT_DAYS}</NoncurrentDays></NoncurrentVersionExpiration><Expiration><ExpiredObjectDeleteMarker>true</ExpiredObjectDeleteMarker></Expiration></Rule><Rule><ID>pp-quarantine-short-life</ID><Status>Enabled</Status><Filter><Prefix>${QUARANTINE_PREFIX}</Prefix></Filter><Expiration><Days>${QUARANTINE_DAYS}</Days></Expiration><AbortIncompleteMultipartUpload><DaysAfterInitiation>${QUARANTINE_DAYS}</DaysAfterInitiation></AbortIncompleteMultipartUpload></Rule></LifecycleConfiguration>`;
}

export interface QuarantineRules { prefix: string; maxAgeDays: number; encryption: string; note: string }
/** What the quarantine area needs besides the lifecycle rule: private files wait there UNENCRYPTED by the app until the scan passes (wave 6 note), so the bucket must encrypt them. */
export function quarantineRules(): QuarantineRules {
  return {
    prefix: QUARANTINE_PREFIX, maxAgeDays: QUARANTINE_DAYS,
    encryption: "bucket-side encryption on every object (Google-managed keys are on by default; a customer-managed key is the owner's choice and its resource name is left as <KMS_KEY_RESOURCE_NAME>)",
    note: `A citizen's private file sits in ${QUARANTINE_PREFIX} as the plain file until the scan passes, then is encrypted by the app and moved. ${UNPROVEN}`,
  };
}

export interface ChecklistStep { n: number; title: string; command: string; changes: string; undo: string }
/** Every command, in order, with what each one changes. Placeholders in <angle brackets> are for the operator; none is filled in here. */
export function gcsChecklist(): ChecklistStep[] {
  const L = JSON.stringify(gcsLifecycle(), null, 2);
  return [
    { n: 1, title: "Choose the project and sign in (the operator, by hand)", command: "gcloud auth login && gcloud config set project <PROJECT_ID>", changes: "Nothing in the cloud: sets which project later commands act on.", undo: "gcloud config unset project" },
    { n: 2, title: "Create the private bucket in Mumbai", command: `gcloud storage buckets create gs://<BUCKET_NAME> --location=${GCS_LOCATION} --uniform-bucket-level-access --public-access-prevention`, changes: "Creates one bucket (a recurring cost starts: needs the owner's approval first). Uniform access and public-access prevention keep it private.", undo: "gcloud storage buckets delete gs://<BUCKET_NAME> (only while empty)" },
    { n: 3, title: "Turn versioning on", command: "gcloud storage buckets update gs://<BUCKET_NAME> --versioning", changes: "Overwritten and deleted objects are kept as old versions (decision D5).", undo: "gcloud storage buckets update gs://<BUCKET_NAME> --no-versioning (old versions already kept stay)" },
    { n: 4, title: "Write the lifecycle file", command: `# save as lifecycle.json:\n${L}`, changes: "A file on the operator's machine only.", undo: "delete the file" },
    { n: 5, title: "Apply the lifecycle rules", command: "gcloud storage buckets update gs://<BUCKET_NAME> --lifecycle-file=lifecycle.json", changes: "REPLACES the bucket's whole lifecycle configuration: old versions go after 7 days, and anything under quarantine/ goes after 1 day.", undo: "gcloud storage buckets update gs://<BUCKET_NAME> --clear-lifecycle (objects already removed are not recovered)" },
    { n: 6, title: "Bucket-side encryption (only if a customer-managed key is wanted)", command: "gcloud storage buckets update gs://<BUCKET_NAME> --default-encryption-key=<KMS_KEY_RESOURCE_NAME>", changes: "New objects are encrypted with that key; needs the storage service account allowed to use it. Skip to keep Google-managed keys (still encrypted).", undo: "gcloud storage buckets update gs://<BUCKET_NAME> --clear-default-encryption-key" },
    { n: 7, title: "Make a service account for the app with access to this bucket only", command: "gcloud iam service-accounts create <SERVICE_ACCOUNT_NAME> && gcloud storage buckets add-iam-policy-binding gs://<BUCKET_NAME> --member=serviceAccount:<SERVICE_ACCOUNT_EMAIL> --role=roles/storage.objectAdmin", changes: "Creates an identity and lets it read, write and delete objects in this bucket, and nothing else.", undo: "remove the binding and delete the service account" },
    { n: 8, title: "Create the access key the app reads (HMAC key for the S3-compatible interface)", command: "gcloud storage hmac create <SERVICE_ACCOUNT_EMAIL>", changes: "Creates a key id and secret, shown once. They go in MEDIA_S3_ACCESS_KEY_ID and MEDIA_S3_SECRET_ACCESS_KEY on the server, never in the repository. The endpoint is the provider's S3-compatible address: confirm it from the provider's documentation before use.", undo: "gcloud storage hmac delete <ACCESS_ID> after deactivating it" },
    { n: 9, title: "Check what was set", command: "gcloud storage buckets describe gs://<BUCKET_NAME> --format=\"default(versioning,lifecycle_config,location)\"", changes: "Nothing: read only. Compare with this document.", undo: "none needed" },
    { n: 10, title: "Point the app at it and try with one invented file", command: "MEDIA_OBJECT_STORE=s3 MEDIA_S3_ENDPOINT=<S3_COMPATIBLE_ENDPOINT> MEDIA_S3_BUCKET=<BUCKET_NAME> (keys from step 8); then npm run media:bucket", changes: "The app's own report of versioning and the 7-day rule (it reads the S3 form; the S3-compatible interface may not expose the Google lifecycle document, so step 9 is the check that counts).", undo: "unset the variables" },
  ];
}

/** The whole provisioning document as text, headed with what it is NOT. */
export function gcsProvisioningDocument(): string {
  const q = quarantineRules();
  return [
    "# Google Cloud Storage provisioning checklist for the media bucket (S-257)",
    "",
    `**${UNPROVEN}** Nothing here has been run. No bucket, project or account exists. Every <PLACEHOLDER> is for the operator; none was invented.`,
    "",
    ...gcsChecklist().flatMap((s) => [`## Step ${s.n}. ${s.title}`, "", "```", s.command, "```", `- Changes: ${s.changes}`, `- Undo: ${s.undo}`, ""]),
    "## Quarantine area",
    `- Prefix \`${q.prefix}\`, removed after ${q.maxAgeDays} day(s).`,
    `- ${q.encryption}.`,
    `- ${q.note}`,
    "",
  ].join("\n");
}
