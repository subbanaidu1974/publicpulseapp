import { describe, expect, it } from "vitest";
import { isDark, NEXT_THEME, THEMES, THEME_LABEL, themeBase, themeClasses } from "../../src/lib/themes";
import { asOfLabel, sourceLabel } from "../../src/lib/source";

describe("themes (S-283)", () => {
  it("@E2E-283 the next-theme cycle visits every theme once and returns to the start", () => {
    const seen = new Set<string>();
    let t = THEMES[0];
    for (let i = 0; i < THEMES.length; i++) { seen.add(t); t = NEXT_THEME[t]; }
    expect(seen.size).toBe(THEMES.length);
    expect(t).toBe(THEMES[0]);
  });
  it("@E2E-283 dark themes, page classes and base colours follow each theme", () => {
    expect(THEMES.filter(isDark).sort()).toEqual(["dark", "dark-beige", "midnight"]);
    expect(themeClasses("beige")).toBe("beige");
    expect(themeClasses("sunrise")).toBe("themed sunrise");
    expect(themeClasses("ocean")).toBe("themed ocean");
    expect(themeClasses("midnight")).toBe("dark themed midnight");
    for (const t of THEMES) expect(themeBase(t), t).toMatch(/^bg-\[#[0-9A-Fa-f]{6}\] text-\[#[0-9A-Fa-f]{6}\]$/);
    expect(THEME_LABEL.sunrise).toBe("Sunrise");
  });
});

describe("source labels", () => {
  it("uses a plain string source, the TCPD name, a provenance or a dataset, else the fallback", () => {
    expect(sourceLabel("Own survey")).toBe("Own survey");
    expect(sourceLabel("   ")).toBe("ECI / TCPD Lok Dhaba");
    expect(sourceLabel({ provenance: "TCPD" })).toBe("ECI / TCPD Lok Dhaba");
    expect(sourceLabel({ provenance: "ECI" })).toBe("ECI");
    expect(sourceLabel({ dataset: "ls-2024" })).toBe("ls-2024");
    expect(sourceLabel({ provenance: 3, dataset: "" })).toBe("ECI / TCPD Lok Dhaba");
    expect(sourceLabel(null, "none")).toBe("none");
    expect(sourceLabel(undefined)).toBe("ECI / TCPD Lok Dhaba");
  });
  it("reads the as-of text from the envelope or from the source object", () => {
    expect(asOfLabel({ asOf: "2024-06-04" }, "n/a")).toBe("2024-06-04");
    expect(asOfLabel({ asOf: "", source: { asOf: "2023-12-01" } }, "n/a")).toBe("2023-12-01");
    expect(asOfLabel({ source: { asOf: "" } }, "n/a")).toBe("n/a");
    expect(asOfLabel(null, "n/a")).toBe("n/a");
    expect(asOfLabel(undefined, "x")).toBe("x");
  });
});
