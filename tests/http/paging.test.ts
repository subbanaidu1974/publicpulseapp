import express from "express";
import type { AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";
import { sendError } from "../../server/http/errors";
import { PAGE_DEFAULT, PAGE_MAX, PageError, encodeCursor, pageOf, parsePage } from "../../server/http/paging";

const SHAPE = ["number", "string"] as const;
const parse = (q: Record<string, unknown>) => parsePage(q, "list-a", [...SHAPE]);
const code = (q: Record<string, unknown>) => { try { parse(q); return null; } catch (e) { expect(e).toBeInstanceOf(PageError); return (e as PageError).code; } };

describe("cursor paging helpers (S-265) @E2E-372", () => {
  it("a request that asks for nothing is not paged; the default is 50 and the most is 200", () => {
    expect(parse({})).toBeNull();
    expect(parse({ other: "1" })).toBeNull();
    expect(PAGE_DEFAULT).toBe(50);
    expect(PAGE_MAX).toBe(200);
    expect(parse({ limit: "1" })).toEqual({ limit: 1, after: null });
    expect(parse({ limit: "200" })).toEqual({ limit: 200, after: null });
    expect(parse({ cursor: encodeCursor("list-a", [1, "x"]) })).toEqual({ limit: 50, after: [1, "x"] });
  });

  it("limits outside 1 to 200, and limits that are not plain whole numbers, are refused", () => {
    for (const limit of ["0", "201", "-1", "1.5", "1e2", " 5", "ten", "", ["5", "6"]]) expect(code({ limit }), String(limit)).toBe("bad_limit");
  });

  it("a cursor is accepted only by the list that gave it, with the shape of that list's sort key", () => {
    const ok = encodeCursor("list-a", [3, "2026-11-28T10:00:00.000Z"]);
    expect(ok).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(parse({ cursor: ok })!.after).toEqual([3, "2026-11-28T10:00:00.000Z"]);
    const wrong = [
      "", "not a cursor", "%%%", "A".repeat(601), Buffer.from("{oops").toString("base64url"), Buffer.from('{"a":1}').toString("base64url"),
      encodeCursor("list-b", [3, "x"]), encodeCursor("list-a", [3]), encodeCursor("list-a", [3, "x", "y"]), encodeCursor("list-a", ["3", "x"]), encodeCursor("list-a", [1.5, "x"]), [ok, ok],
    ];
    for (const cursor of wrong) expect(code({ cursor }), String(cursor)).toBe("bad_cursor");
  });

  it("pageOf shows `limit` rows and gives a cursor only when a further row exists", () => {
    const page = { limit: 2, after: null };
    const key = (n: number) => [n, "r" + n];
    expect(pageOf([], page, "list-a", key)).toEqual({ rows: [], next_cursor: null });
    expect(pageOf([5, 4], page, "list-a", key)).toEqual({ rows: [5, 4], next_cursor: null });
    const more = pageOf([5, 4, 3], page, "list-a", key);
    expect(more.rows).toEqual([5, 4]);
    expect(parse({ cursor: more.next_cursor })!.after).toEqual([4, "r4"]);
  });
});

describe("the error body (S-265) @E2E-372", () => {
  const ask = async (setId: boolean, extra?: Record<string, unknown>) => {
    const app = express();
    app.get("/x", (_q, res) => { if (setId) res.setHeader("X-Request-Id", "req-from-context"); sendError(res, 409, "taken", "already taken", extra); });
    const server = app.listen(0, "127.0.0.1");
    await new Promise((r) => server.once("listening", r));
    try { const r = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/x`); return { status: r.status, header: r.headers.get("x-request-id"), body: await r.json() }; } finally { server.close(); }
  };

  it("carries error, code, message and the request id of the response", async () => {
    expect(await ask(true)).toEqual({ status: 409, header: "req-from-context", body: { error: "taken", code: "taken", message: "already taken", request_id: "req-from-context" } });
  });

  it("makes an id when no request context ran, the same in the header, and keeps the fields a route already sent", async () => {
    const r = await ask(false, { error: "the old text", retry_after: 5, request_id: "not-this" });
    expect(r.header).toMatch(/^[0-9a-f-]{36}$/);
    expect(r.body).toEqual({ error: "the old text", code: "taken", message: "already taken", retry_after: 5, request_id: r.header });
  });
});
