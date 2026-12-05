import { expect, it } from "vitest";
import { IssueMedia, type MediaRow } from "../../server/data/repos/issueMedia";
import { onBothEngines } from "./issuesRepoHarness";

/** Attaching uploads and profile-photo rows on the data layer (S-251). */
const T = "2026-11-29T10:00:00.000Z", T2 = "2026-11-29T11:00:00.000Z";
const row = (id: string, o: Partial<MediaRow> = {}): Omit<MediaRow, "issue_id"> => ({ id, owner_id: "o-" + id, kind: "photo", mime: "image/jpeg", bytes: 10, file: id + ".jpg", created_at: T, retain_until: T2, ...o });

onBothEngines("upload attaching and profile photo rows", "@E2E-328", (on) => {
  it("one upload goes to exactly one of the reports that claim it at the same moment", () => on(async (db) => {
    const m = new IssueMedia(db);
    await m.insert(row("a"));
    const won = await Promise.all(["i1", "i2", "i3", "i4"].map((i) => db.tx((tx) => new IssueMedia(tx).attachIfFree("a", i))));
    expect(won.filter(Boolean)).toHaveLength(1);
    expect((await m.get("a"))!.issue_id).toBe(["i1", "i2", "i3", "i4"][won.indexOf(true)]);
    expect(await m.attachIfFree("missing", "i1")).toBe(false);
  }));

  it("marked rows are found newest first and kept for as long as asked", () => on(async (db) => {
    const m = new IssueMedia(db);
    await m.insert(row("a")); await m.insert(row("b", { created_at: T2 }));
    await m.keepAs("a", "profile:k", "9999-12-31T00:00:00.000Z"); await m.keepAs("b", "profile:k", "9999-12-31T00:00:00.000Z");
    expect((await m.markedBy("profile:k")).map((r) => r.id)).toEqual(["b", "a"]);
    expect(await m.markedBy("profile:other")).toEqual([]);
    expect(await m.expired("2030-01-01T00:00:00.000Z", "2030-01-01T00:00:00.000Z")).toEqual([]);
  }));
});
