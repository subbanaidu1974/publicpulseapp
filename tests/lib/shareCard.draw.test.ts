import { describe, expect, it, vi } from "vitest";
import { buildCard, drawCard } from "../../src/lib/shareCard";

describe("share card drawing (S-122)", () => {
  it("draws every rectangle and text item on a canvas context, right-aligned where asked", () => {
    const card = buildCard({ title: "T", lines: [{ label: "B", value: "2" }, { label: "A", value: "1" }], source: "S", asOf: "2024", labels: { source: "Source", asOf: "As of", projection: "p", demo: "d", footer: "f" } });
    const ctx = { fillRect: vi.fn(), fillText: vi.fn(), fillStyle: "", font: "", textAlign: "" } as unknown as CanvasRenderingContext2D;
    drawCard(ctx, card);
    const rects = card.prims.filter((p) => p.kind === "rect").length;
    const texts = card.prims.filter((p) => p.kind === "text").length;
    expect(ctx.fillRect).toHaveBeenCalledTimes(rects);
    expect(ctx.fillText).toHaveBeenCalledTimes(texts);
    const aligns = new Set<string>();
    const rec = { fillRect: vi.fn(), fillText: vi.fn(() => aligns.add(String((rec as unknown as { textAlign: string }).textAlign))), fillStyle: "", font: "", textAlign: "" };
    drawCard(rec as unknown as CanvasRenderingContext2D, card);
    expect([...aligns].sort()).toEqual(["left", "right"]);
    const bare = { kind: "rect" as const, x: 0, y: 0, fill: "#000" };
    drawCard(ctx, { width: 1, height: 1, prims: [bare, { kind: "text", x: 0, y: 0, fill: "#000", size: 1, weight: 400 }], text: [] });
  });
});
