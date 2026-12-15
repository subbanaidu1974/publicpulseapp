/**
 * The switch for running the key contract suite against a REAL key service (S-174). Agents never set it.
 * The suite (tests/civic/providers/awskms.real.contract.test.ts) runs only when CIVIC_KMS_CONTRACT_REAL=1 AND every role setting is present;
 * otherwise it is reported "skipped" with the list of what is missing, never "passed".
 */
export const REAL_KMS_REQUIRED = ["CIVIC_AWS_KMS_KEY_ID", "CIVIC_AWS_KMS_REGION", "CIVIC_AWS_ROLE_ARN", "CIVIC_AWS_WEB_IDENTITY_TOKEN_FILE"] as const;

export interface RealKmsSwitch { enabled: boolean; missing: string[]; reason: string }

export function realKmsSwitch(env: NodeJS.ProcessEnv = process.env): RealKmsSwitch {
  if (env.CIVIC_KMS_CONTRACT_REAL !== "1") return { enabled: false, missing: [], reason: "CIVIC_KMS_CONTRACT_REAL=1 is not set" };
  const missing: string[] = REAL_KMS_REQUIRED.filter((k) => !env[k]);
  // short-lived role credentials only: a static access key must not be used for the real contract run
  if (env.AWS_ACCESS_KEY_ID || env.AWS_SECRET_ACCESS_KEY) missing.push("(static AWS_ACCESS_KEY_ID / AWS_SECRET_ACCESS_KEY must be unset: the run uses the role)");
  if (missing.length) return { enabled: false, missing, reason: `role settings missing: ${missing.join(", ")}` };
  return { enabled: true, missing: [], reason: "enabled" };
}
