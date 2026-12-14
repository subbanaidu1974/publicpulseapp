/** Two requests that both read the old status must not both act on it. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as svc from "../../../server/civic/notify/service";
import { NotifyStore, type Row } from "../../../server/data/repos/notify";
import { ON_MYSQL } from "../mysqlapp/tables";
import { MSG, assertFor, freshWorld, mkAdmin, mkOrg, mkPerson, mkSender, sendFull } from "./helpers";

beforeEach(freshWorld);
afterEach(() => { vi.restoreAllMocks(); });

/** Hold the first two reads until both have happened, so both callers see the same old row. */
function bothRead(method: "org" | "sender" | "message" | "kill"): void {
  const real = NotifyStore.prototype[method] as (this: NotifyStore, id: string) => Promise<Row | undefined>;
  const waiting: (() => void)[] = [];
  let seen = 0;
  vi.spyOn(NotifyStore.prototype, method).mockImplementation(async function (this: NotifyStore, id: string) {
    const nth = ++seen; // counted when asked, so "first" is the first call even when the database answers the second one sooner
    const row = await real.call(this, id);
    // Both have the old row; the first then goes on a moment before the second (on MySQL their writes would otherwise arrive in either order).
    if (nth <= 2) await new Promise<void>((r) => { waiting[nth - 1] = r; if (waiting.filter(Boolean).length === 2) { waiting[0](); setTimeout(waiting[1], ON_MYSQL ? 500 : 0); } });
    return row;
  });
}
/** "ok", or the error code of the refusal. */
const code = async (p: Promise<unknown>): Promise<string> => { try { await p; return "ok"; } catch (e) { return (e as { code?: string }).code ?? String(e); } };
const race = async (a: Promise<unknown>, b: Promise<unknown>): Promise<string[]> => { const r = await Promise.all([code(a), code(b)]); vi.restoreAllMocks(); return r; };

async function pendingSender() {
  const org = await mkOrg(), c = await mkAdmin(), p = await mkPerson({ unit: null });
  const { id } = await svc.requestSender(org.a.id, { org_id: org.id, person_id: p.id, role: "department_sender" });
  return { org, c, id, status: async () => (await svc.listSenders()).find((s) => s.id === id)!.status };
}

describe("notification decisions happen once @E2E-46", () => {
  it("organisation: verify and reject together, only the first takes effect", async () => {
    const a = await mkAdmin(), b = await mkAdmin(), c = await mkAdmin();
    const { id } = await svc.requestOrg(a.id, { name: "Dept", kind: "department", letter_ref: "GO/9", email_domain: "d.gov.in", contact: "c@d.gov.in" });
    bothRead("org");
    expect(await race(svc.decideOrg(b.id, id, true), svc.decideOrg(c.id, id, false))).toEqual(["ok", "already_decided"]);
    expect((await svc.listOrgs()).find((o) => o.id === id)!.status).toBe("verified");
  });
  it("sender: approve and reject together, only the first takes effect", async () => {
    const s = await pendingSender();
    bothRead("sender");
    expect(await race(svc.decideSender(s.org.b.id, s.id, true), svc.decideSender(s.c.id, s.id, false))).toEqual(["ok", "already_decided"]);
    expect(await s.status()).toBe("active");
  });
  it("sender: an approval that read before a revoke does not undo it", async () => {
    const s = await pendingSender();
    bothRead("sender");
    expect(await race(svc.revokeSender(s.c.id, s.id), svc.decideSender(s.org.b.id, s.id, true))).toEqual(["ok", "already_decided"]);
    expect(await s.status()).toBe("revoked");
  });
  it("message: an approval does not bring back a cancelled message", async () => {
    const org = await mkOrg(), a = await mkSender(org), b = await mkSender(org);
    const id = (await svc.createMessage(a.id, MSG)).id as string;
    const assertion = await assertFor(b, id, "approve");
    bothRead("message");
    expect(await race(svc.cancelMessage(a.id, id), svc.approveMessage(b.id, id, assertion))).toEqual(["ok", "bad_state"]);
    expect((await svc.getMessage(a.id, id)).status).toBe("cancelled");
  });
  it("message: a cancel that read before the send does not mark a sent message cancelled", async () => {
    const org = await mkOrg(), a = await mkSender(org), b = await mkSender(org);
    const sent = await sendFull(a, b);
    const id = sent.id as string;
    // What a cancel arriving just before the send would have read.
    const real = NotifyStore.prototype.message;
    vi.spyOn(NotifyStore.prototype, "message").mockImplementationOnce(async function (this: NotifyStore, mid: string) {
      return { ...(await real.call(this, mid))!, status: "approved" };
    });
    expect(await code(svc.cancelMessage(a.id, id))).toBe("bad_state");
    expect((await svc.getMessage(a.id, id)).status).toBe("sent");
  });
  it("kill switch: two release approvals, only one counts", async () => {
    const a = await mkAdmin(), b = await mkAdmin(), c = await mkAdmin();
    const { id } = await svc.engageKill(a.id, { scope: "all", reason: "test stop" });
    await svc.requestRelease(a.id, id as string);
    bothRead("kill");
    expect(await race(svc.approveRelease(b.id, id as string), svc.approveRelease(c.id, id as string))).toEqual(["ok", "already_released"]);
    expect((await svc.listKills()).find((k) => k.id === id)!.released_by).toBe(b.id);
  });
});
