import { useEffect, useSyncExternalStore } from "react";
import { adminCode } from "../../../api/adminCode";
import { useCivicT, type CivicKey } from "../civicText";
import { Field, TextInput } from "../ui";
import { errCode } from "./shared";

/** One code field per admin console. The code goes with the next change and the box is cleared; the server then accepts further content changes for 15 minutes. */
export function AdminCodeField({ id }: { id: string }) {
  const c = useCivicT();
  const value = useSyncExternalStore(adminCode.subscribe, adminCode.get);
  useEffect(() => () => adminCode.set(""), []);
  return (
    <Field id={id} label={c("c.adm.totpWindow")}>
      <TextInput id={id} data-testid={id} inputMode="numeric" autoComplete="one-time-code" maxLength={6} value={value} onChange={(e) => adminCode.set(e.target.value.replace(/\D/g, ""))} />
    </Field>
  );
}

/** The translated reason when an admin change was refused for its code; null for any other error. */
export function codeError(e: unknown, c: (k: CivicKey) => string): string | null {
  const map: Record<string, CivicKey> = { mfa_required: "c.adm.errTotp", mfa_invalid: "c.adm.errTotpBad", mfa_enrol_required: "c.adm.errEnrol" };
  const k = map[errCode(e)];
  return k ? c(k) : null;
}
