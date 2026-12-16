/**
 * Versioning and the 7-day expiry of old versions on the media bucket (S-257, S-262). Reads only, unless --apply. The bucket, its keys and its
 * access policy are made by the operator; this creates none of them. Settings come from the MEDIA_S3_* variables.
 *
 *   npx tsx scripts/media-bucket.ts           report, exit 1 when a rule is missing
 *   npx tsx scripts/media-bucket.ts --apply   set what is missing (never replaces lifecycle rules it did not make)
 *   npx tsx scripts/media-bucket.ts --gcs-rules       print the Google Cloud Storage lifecycle file (JSON) and the quarantine rules; touches nothing
 *   npx tsx scripts/media-bucket.ts --gcs-checklist   print the provisioning checklist: every command in order and what each changes; runs none
 * The two --gcs options only print text (no account, no network). That text was written from general knowledge and is not proven until run on a real bucket.
 */
import { bucketRules, gcsLifecycle, gcsProvisioningDocument, quarantineRules, UNPROVEN } from "../server/media/bucketRules";
import { S3ObjectStore, s3ConfigFromEnv } from "../server/media/s3Store";

async function main(): Promise<number> {
  if (process.argv.includes("--gcs-rules")) { console.log(`// ${UNPROVEN}\n${JSON.stringify(gcsLifecycle(), null, 2)}\n${JSON.stringify(quarantineRules(), null, 2)}`); return 0; }
  if (process.argv.includes("--gcs-checklist")) { console.log(gcsProvisioningDocument()); return 0; }
  const { config, problems } = s3ConfigFromEnv();
  if (!config) { console.error("refused: " + problems.join("; ")); return 2; }
  const r = await bucketRules(new S3ObjectStore(config), process.argv.includes("--apply"));
  console.log(`bucket ${config.bucket}: versioning ${r.versioning ?? "never turned on"}; ${r.rules.length} lifecycle rule(s)${r.changed.length ? `; set ${r.changed.join(" and ")}` : ""}`);
  for (const p of r.problems) console.log("missing: " + p);
  return r.ok ? 0 : 1;
}

main().then((code) => { process.exitCode = code; }).catch((e) => { console.error((e as Error).message); process.exitCode = 1; });
