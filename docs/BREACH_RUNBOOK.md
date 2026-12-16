# Personal data breach notification runbook (DRAFT - needs counsel sign-off)

Status: **DRAFT.** The timelines and recipients below are placeholders from memory. Counsel must confirm duties under the DPDP Act 2023 and Rules (notice to the Data Protection Board and to affected Data Principals), CERT-In directions (reporting of incidents, currently understood as within 6 hours [VERIFY]), and any contractual duties. Nothing here is legal advice.

## Roles

Rehearsal status: not rehearsed (a role list or a people process; nothing to run)
- Incident commander (IC): the on-call engineer lead (name and contact: `docs/ONCALL.json`, still a placeholder). Compliance officer / Grievance Officer: decides on notification with counsel. Communications lead: drafts user and public notices. Scribe: keeps a timestamped log.
- Contacts are filled in by the operator: IC ____, Compliance ____, Counsel ____, CERT-In reporting address ____, DPB contact ____.

## 1. Detect and triage (target: first 30 minutes)

Rehearsal status: not rehearsed
1. Open an incident channel and a private log. Record who found it, when, and how.
2. Classify: confidentiality (data read by someone unauthorised), integrity (data altered), availability. Note which store: identity, households, issues, responses, audit log.
3. Severity: SEV1 = identity data or any response contents exposed, or keys suspected compromised; SEV2 = limited exposure of pseudonymous data; SEV3 = no personal data.

## 2. Contain

Rehearsal status: not rehearsed
- Revoke affected sessions and credentials; rotate keys per purpose (hmac, encrypt, signing) via the KMS/HSM; disable the affected provider adapter.
- Preserve evidence: snapshot logs and the audit-log head hash before changes. Do not delete anything.
- A leaked MySQL password (stores on MySQL): in the `deploy` folder, `bash mysql/rotate-password.sh leaked <identity|issues|survey|audit|audit_redact|audit_verify|migrate>` changes it, ends that user's sessions and restarts the app (rehearsed locally: `docs/RUNBOOK.md` section 11; never on a server). Keep the MySQL container's log first (`docker compose ... logs mysql > mysql.log`). The root password, and a leaked `backup.key` or `staging.env`, are in `docs/RUNBOOK.md` section 12.
- If the audit log chain is suspect, compare against the externally anchored head.
- A leaked mail provider key: delete it in the provider's account, make a new one, put it in the server settings and restart; read the provider's sending log for messages the app did not send.
- A lost, stolen or compromised computer holding backup copies (the owner's computer is one today): open an incident. The sets are encrypted, so record whether the backup key or the server's master key was on the same computer.

## 3. Assess

Rehearsal status: not rehearsed
- What data, how many people, which fields (phone hash, encrypted phone, village, household links, dependent year of birth, consent records). Households and dependents: note that adult members' answers are never visible to heads and that dependents hold no name.
- Can the data be re-identified? A leaked phone hash plus a leaked key is brute-forceable (DESIGN_2028 3.1).
- Decide notifiable status with counsel.

## 4. Notify (timelines to be confirmed [VERIFY])

Rehearsal status: not rehearsed
| Who | When | Content | Owner |
|---|---|---|---|
| CERT-In | Within the period counsel confirms (placeholder: 6 hours of becoming aware) | Incident type, systems, indicators | IC |
| Data Protection Board of India | Per the DPDP Rules (placeholder: without delay, then detailed report within 72 hours) | Nature, extent, timing, likely impact, mitigation | Compliance |
| Affected Data Principals | Without delay when notifiable | Plain-language Telugu and English: what happened, what data, what we did, what you can do, grievance contact | Comms |
| Processors / vendors (SMS, cloud) | Immediately | Request logs, containment | IC |
| Public disclosure | After counsel review | Same as users, no personal data | Comms |

Never ask users for OTPs, PINs or links to log in in a breach message; use the in-app notice and the pre-registered SMS sender with the user's anti-phish word.

## 5. Recover and review

Rehearsal status: not rehearsed
- Restore from clean state, re-verify audit log integrity, monitor for reuse of leaked data.
- Data changed or deleted by an attacker (stores on MySQL): restore into a new server or volume to the moment just before the first bad change, keeping the damaged one as evidence (`bash mysql/pitr.sh`, `docs/RUNBOOK.md` section 13; rehearsed locally, never on a server). It also drops every later good change, so the IC decides. Ship the logs first (`bash mysql/binlog-ship.sh`). An attacker with control of the server could have altered logs that had not yet left it.
- Blameless post-mortem within 7 days: root cause, timeline, what detection missed, actions with owners. Publish a redacted version per the disclosure policy.
- Update the threat model and retention table if the cause was over-retention.

## 6. Drills

Rehearsal status: not rehearsed
Table-top exercise before pilot launch and every 6 months; at least one drill covers a key-compromise scenario and a household-data scenario.
