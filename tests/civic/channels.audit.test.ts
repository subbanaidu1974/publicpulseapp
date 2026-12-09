import type { AddressInfo } from "node:net";
import express from "express";
import { afterEach, describe, expect, it } from "vitest";
import { useAuditWriter } from "../../server/civic/core";
import { createChannelsRouter } from "../../server/civic/channels/routes";
import { SqliteDb, migrate } from "../../server/data";
import { auditMigrations } from "../../server/data/schema/audit";

/** S-252: the channels write their audit entries through auditAsync, so they reach the data-layer log, and a log that fails never breaks a call. */
afterEach(() => useAuditWriter(null));

async function app() {
  const a = express();
  a.use(createChannelsRouter({ now: () => 9_000_000, sendSms: async () => undefined, createIssue: async () => ({ id: "ISS-1" }) }));
  const s = a.listen(0, "127.0.0.1");
  await new Promise((r) => s.once("listening", r));
  const post = async (path: string, body: unknown) => {
    const r = await fetch(`http://127.0.0.1:${(s.address() as AddressInfo).port}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    return { status: r.status, body: (await r.json()) as { callId: string; state?: string; referenceId?: string } };
  };
  return { post, close: () => new Promise((r) => s.close(r)) };
}

describe("channel audit entries @E2E-437", () => {
  it("are written to the data-layer audit log before the reply, and a failing log does not stop a call", async () => {
    const log = SqliteDb.open(":memory:");
    await migrate(log, auditMigrations());
    useAuditWriter(log);
    const s = await app();
    const actions = async () => (await log.all<{ action: string }>("SELECT action FROM audit_log ORDER BY seq")).map((r) => r.action);
    try {
      const call = await s.post("/missed-call", { from: "9876543210" });
      expect(call.status).toBe(202);
      expect(await actions()).toEqual(["missed_call"]);
      const { callId } = call.body;
      for (const digits of ["1", "1"]) expect((await s.post("/ivr", { callId, digits })).status).toBe(200);
      expect((await s.post("/ivr", { callId, recording: "voice/a.wav" })).body.referenceId).toBe("ISS-1");
      expect(await actions()).toEqual(["missed_call", "ivr_issue"]);

      await log.exec("DROP TABLE audit_log");
      const again = await s.post("/missed-call", { from: "9876543211" });
      expect(again.status).toBe(202);
      for (const digits of ["1", "1"]) expect((await s.post("/ivr", { callId: again.body.callId, digits })).status).toBe(200);
      expect((await s.post("/ivr", { callId: again.body.callId, recording: "voice/b.wav" })).body.state).toBe("done");
    } finally { await s.close(); await log.close(); }
  });
});
