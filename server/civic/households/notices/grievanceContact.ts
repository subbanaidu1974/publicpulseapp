import grievanceOfficerSource from "./grievance_officer.json";

/**
 * The grievance contact (S-305, decision L8). ONE setting feeds every screen, notice and document that shows it:
 *   GRIEVANCE_OFFICER_NAME, GRIEVANCE_OFFICER_EMAIL, GRIEVANCE_OFFICER_ADDRESS (name + mailbox required; address optional).
 * While they are unset, or still the placeholder in grievance_officer.json, the contact is "not yet appointed": no name, no mailbox,
 * no address is served or shown. GRIEVANCE_CONTACT_STRICT=1 makes a production start refuse to run in that state (see guards.ts).
 */
export interface GrievanceContact {
  appointed: boolean;
  status: string;
  name: string | null;
  email: string | null;
  postalAddress: string | null;
  acknowledgeWithinDays: number;
  resolveWithinDays: number;
  languages: string[];
}

const clean = (v: string | undefined): string => (v ?? "").trim().slice(0, 300);

/** True when the value is empty or the placeholder text/address of the checked-in source file. */
export function isPlaceholderEmail(e: string): boolean {
  return !e || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(e) || /\.invalid$/i.test(e) || e.toLowerCase() === String(grievanceOfficerSource.email).toLowerCase();
}

export function grievanceContact(env: NodeJS.ProcessEnv = process.env): GrievanceContact {
  const name = clean(env.GRIEVANCE_OFFICER_NAME), email = clean(env.GRIEVANCE_OFFICER_EMAIL), addr = clean(env.GRIEVANCE_OFFICER_ADDRESS);
  const appointed = !!name && name !== grievanceOfficerSource.name && !isPlaceholderEmail(email);
  const base = { acknowledgeWithinDays: grievanceOfficerSource.acknowledgeWithinDays, resolveWithinDays: grievanceOfficerSource.resolveWithinDays, languages: grievanceOfficerSource.languages };
  if (!appointed) return { appointed: false, status: grievanceOfficerSource.status, name: null, email: null, postalAddress: null, ...base };
  return { appointed: true, status: "DRAFT - contact supplied by the operator setting; counsel has not confirmed the appointment [VERIFY]", name, email, postalAddress: addr || null, ...base };
}

/** The one-line contact text in both languages, used inside notices. */
export function grievanceLine(c: GrievanceContact): { en: string; te: string } {
  if (!c.appointed) return { en: "Grievance officer: not yet appointed.", te: "ఫిర్యాదుల అధికారి: ఇంకా నియమించలేదు." };
  const parts = [c.name, c.email, c.postalAddress].filter(Boolean).join(", ");
  return { en: `Grievance officer: ${parts}.`, te: `ఫిర్యాదుల అధికారి: ${parts}.` };
}

interface NoticeLike { text: { en: string; te: string } }
/** A notice as served: the wording is the versioned source text plus the current contact line. The stored version is unchanged. */
export function withGrievanceContact<T extends NoticeLike>(n: T, env: NodeJS.ProcessEnv = process.env): T & { grievance: { appointed: boolean } } {
  const c = grievanceContact(env), l = grievanceLine(c);
  return { ...n, text: { en: `${n.text.en} ${l.en}`, te: `${n.text.te} ${l.te}` }, grievance: { appointed: c.appointed } };
}

/** Problem text for the production guard when the strict switch is on and the contact is still the placeholder, else null. */
export function strictContactProblem(env: NodeJS.ProcessEnv = process.env): string | null {
  if (env.GRIEVANCE_CONTACT_STRICT !== "1") return null;
  return grievanceContact(env).appointed ? null : "GRIEVANCE_CONTACT_STRICT=1 but the grievance contact is still the placeholder (set GRIEVANCE_OFFICER_NAME and GRIEVANCE_OFFICER_EMAIL to a real officer and a watched mailbox)";
}
