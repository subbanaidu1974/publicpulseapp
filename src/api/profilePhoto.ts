import { CivicApiError, call, tokenStore } from "./civic";

/** Client for the optional profile photo (GET, PUT, DELETE /api/v1/civic/identity/photo, server/civic/identity/profilePhoto.ts). Owner only. Kept out of civic.ts so the lite build does not carry it. */
const URL_ = "/api/v1/civic/identity/photo";
export const profilePhotoApi = {
  /** An object URL for an <img>, or null when there is no photo (or no session). The caller revokes it. */
  url: async (): Promise<string | null> => {
    const tok = tokenStore.get(); if (!tok) return null;
    try { const r = await fetch(URL_, { headers: { authorization: `Bearer ${tok}` }, cache: "no-store" }); if (!r.ok) { await r.body?.cancel().catch(() => {}); return null; } return URL.createObjectURL(await r.blob()); } catch { return null; }
  },
  set: async (blob: Blob): Promise<void> => {
    const tok = tokenStore.get();
    const r = await fetch(URL_, { method: "PUT", headers: { "content-type": blob.type || "image/jpeg", ...(tok ? { authorization: `Bearer ${tok}` } : {}) }, body: blob });
    if (!r.ok) { const d = (await r.json().catch(() => ({}))) as { error?: unknown; code?: unknown }; throw new CivicApiError(typeof d.error === "string" ? d.error : "error", r.status, typeof d.code === "string" ? d.code : "error"); }
    window.dispatchEvent(new Event("pp-profile"));
  },
  remove: async (): Promise<void> => { await call<unknown>("/identity/photo", { method: "DELETE" }); window.dispatchEvent(new Event("pp-profile")); },
};
