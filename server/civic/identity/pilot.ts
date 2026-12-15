import fs from "node:fs";
import { hashCandidates } from "../providers/rehash";

/**
 * Pilot limits (S-308, decision L9). ONE switch, off by default:
 *   PILOT_LIMITS_ENABLED=1   sign-up only with an invitation, and only in the named mandals
 *   PILOT_MANDALS            comma-separated mandal names or codes; at most 3 (more is refused at start)
 *   PILOT_INVITES_FILE       path to a file OUTSIDE git, one line per invited person: "<keyed hash> <mandal>"
 *
 * Why a file and not the household invitation: a household invitation adds a person to an EXISTING household (it needs the head's account
 * and an account on the invited phone), so it cannot invite someone who has no account yet. The file holds keyed hashes only (the same
 * HMAC the accounts use, under every active key version), never a phone number or an address.
 *   keyed hash of a phone:  hmac("phone", "+91XXXXXXXXXX")        keyed hash of an e-mail: hmac("phone", "email:<lower-case address>")
 * Blank lines and lines starting with # are ignored. While the switch is off nothing here runs and sign-up is unchanged.
 */
export const PILOT_MAX_MANDALS = 3;

export interface PilotConfig { enabled: boolean; mandals: string[]; file: string }

export class PilotLimitsRefused extends Error {
  constructor(message: string) { super(`pilot limits refused: ${message}. The server does not start; unset PILOT_LIMITS_ENABLED to run without pilot limits.`); this.name = "PilotLimitsRefused"; }
}

export const PILOT_NOTICE = {
  notice_en: "This is a closed pilot. You can sign up only if you were invited, and only in the pilot mandals. Please ask the people who invited you, or try again when sign-up opens to everyone.",
  notice_te: "ఇది పరిమిత పైలట్. ఆహ్వానం ఉన్నవారు మాత్రమే, పైలట్ మండలాల్లో మాత్రమే సైన్ అప్ చేయగలరు. మిమ్మల్ని ఆహ్వానించిన వారిని అడగండి, లేదా అందరికీ సైన్ అప్ తెరిచినప్పుడు మళ్లీ ప్రయత్నించండి.",
};

export function pilotConfig(env: NodeJS.ProcessEnv = process.env): PilotConfig {
  const mandals = (env.PILOT_MANDALS ?? "").split(",").map((m) => m.trim()).filter(Boolean);
  return { enabled: (env.PILOT_LIMITS_ENABLED ?? "").trim() === "1", mandals, file: (env.PILOT_INVITES_FILE ?? "").trim() };
}

/** Throws PilotLimitsRefused when the switch is on and the settings are not usable. Does nothing while the switch is off. */
export function assertPilotLimits(env: NodeJS.ProcessEnv = process.env): void {
  const c = pilotConfig(env);
  if (!c.enabled) return;
  const uniq = new Set(c.mandals.map((m) => m.toLowerCase()));
  if (uniq.size === 0) throw new PilotLimitsRefused("PILOT_MANDALS names no mandal");
  if (uniq.size > PILOT_MAX_MANDALS) throw new PilotLimitsRefused(`PILOT_MANDALS names ${uniq.size} mandals; a pilot is at most ${PILOT_MAX_MANDALS}`);
  if (!c.file) throw new PilotLimitsRefused("PILOT_INVITES_FILE is not set (the file of keyed invitation hashes, kept outside git)");
  if (!fs.existsSync(c.file)) throw new PilotLimitsRefused("PILOT_INVITES_FILE does not exist");
}

let cache: { file: string; mtime: number; map: Map<string, string> } | null = null;
function invites(file: string): Map<string, string> {
  const st = fs.statSync(file);
  if (cache && cache.file === file && cache.mtime === st.mtimeMs) return cache.map;
  const map = new Map<string, string>();
  for (const raw of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const [hash, ...rest] = line.split(/\s+/);
    if (hash) map.set(hash.toLowerCase(), rest.join(" ").trim().toLowerCase());
  }
  cache = { file, mtime: st.mtimeMs, map };
  return map;
}

export type PilotVerdict = { allowed: true } | { allowed: false; reason: "no_invitation" | "other_mandal" };

/** Is the person with this phone (+91 form) or e-mail (canonical) allowed to sign up under the pilot limits? Always allowed while the switch is off. */
export function pilotVerdict(who: { phone: string } | { email: string }, env: NodeJS.ProcessEnv = process.env): PilotVerdict {
  const c = pilotConfig(env);
  if (!c.enabled) return { allowed: true };
  let map: Map<string, string>;
  try { map = invites(c.file); } catch { return { allowed: false, reason: "no_invitation" }; } // fail closed
  const value = "phone" in who ? who.phone : "email:" + who.email;
  const mandal = hashCandidates("phone", value).map((h) => map.get(h.toLowerCase())).find((m) => m !== undefined);
  if (mandal === undefined) return { allowed: false, reason: "no_invitation" };
  const ok = c.mandals.some((m) => m.toLowerCase() === mandal);
  return ok ? { allowed: true } : { allowed: false, reason: "other_mandal" };
}
