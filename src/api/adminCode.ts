/** The admin's one-time authenticator code, typed on a console and sent once with the next admin change (S-277); the server lets it cover content changes for 15 minutes. Held in memory only. */
let code = "";
const watchers = new Set<() => void>();
export const adminCode = {
  get: (): string => code,
  set(v: string): void { code = v; for (const w of watchers) w(); },
  subscribe(w: () => void): () => void { watchers.add(w); return () => { watchers.delete(w); }; },
  /** The header for one request. The field is emptied: a code is never sent twice. */
  headers(): Record<string, string> {
    const c = code.trim();
    if (!c) return {};
    adminCode.set("");
    return { "x-totp-code": c };
  },
};
