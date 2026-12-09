import { expect, test, type Page } from "@playwright/test";

const open = async (page: Page, hash = "#/map/TG", state = "TG") => {
  await page.goto(`/?state=${state}${hash}`);
  await expect(page.getByTestId("map-page")).toBeVisible();
  await expect(page.locator("[data-testid=geo-map] path.leaflet-interactive").first()).toBeVisible();
};
const polygons = (page: Page) => page.locator("[data-testid=geo-map] path.leaflet-interactive");

test.describe("maps: choropleth (S-96)", () => {
  test("@E2E-111 district polygons, legend, table and description for TG", async ({ page }) => {
    await open(page);
    await expect(polygons(page)).toHaveCount(33);
    await expect(page.getByTestId("map-table").getByTestId("map-row")).toHaveCount(33);
    await expect(page.getByTestId("map-legend")).toContainText(/INC|BRS|BJP/);
    await expect(page.getByTestId("map-desc")).toContainText(/33/);
    await expect(page.getByTestId("geo-map")).toHaveAttribute("aria-describedby", "map-desc");
  });

  test("@E2E-111 AP constituency level draws 175 polygons coloured by the party registry", async ({ page }) => {
    await open(page, "#/map/AP/ac", "AP");
    await expect(polygons(page)).toHaveCount(175);
    const fills = await polygons(page).evaluateAll((els) => [...new Set(els.map((e) => e.getAttribute("fill")))]);
    expect(fills.length).toBeGreaterThan(1);
    await expect(page.getByTestId("map-legend")).toContainText(/TDP/);
    expect(fills).toContain("#9a7400"); // TDP colour from data/reference/parties.json
  });

  test("@E2E-111 metric switch recolours and the table sorts, missing values last", async ({ page }) => {
    await open(page, "#/map/TG/ac");
    await page.getByTestId("map-metric").selectOption("margin");
    await expect(page.getByTestId("map-legend")).toContainText("%");
    await page.getByTestId("map-sort-value").click();
    await page.getByTestId("map-sort-value").click(); // descending
    const first = await page.getByTestId("map-row").first().innerText();
    expect(first).toMatch(/\d+\.\d%/);
    await page.getByTestId("map-metric").selectOption("reservation");
    await expect(page.getByTestId("map-legend")).toContainText(/SC/);
    await expect(page.getByTestId("map-legend")).toContainText(/ST/);
  });

  test("@E2E-111 keyboard: a table row button selects the area and the tooltip opens on focus", async ({ page }) => {
    await open(page, "#/map/TG/ac");
    const btn = page.getByTestId("map-row").first().getByRole("button");
    await btn.focus();
    await expect(page.locator(".leaflet-tooltip.pp-map-tip")).toBeVisible();
    await page.keyboard.press("Enter");
    await expect(page).toHaveURL(/#\/map\/TG\/ac\/\d+$/);
    await expect(page.getByTestId("map-panel-ac")).toBeVisible();
  });

  test("@E2E-111 the background map comes from this site only: no third-party request, no consent control, no CDN assets (S-191)", async ({ page }) => {
    const urls: string[] = [];
    page.on("request", (r) => urls.push(r.url()));
    await page.goto("/?state=TG#/map/TG");
    await expect(polygons(page).first()).toBeVisible();
    await page.waitForTimeout(1500);
    const foreign = urls.filter((u) => /^https?:/.test(u) && new URL(u).origin !== new URL(page.url()).origin);
    expect(foreign).toEqual([]);
    expect(urls.filter((u) => /arcgisonline|tile\.openstreetmap|unpkg|cdnjs|jsdelivr/.test(u))).toEqual([]);
    // When the tile file is installed on the server the background is drawn (canvas tiles) and credited; otherwise plain shapes.
    const installed = (await page.request.head("/basemap/ap-tg.pmtiles")).ok();
    if (installed) {
      await expect(page.locator("[data-testid=geo-map] .leaflet-tile").first()).toBeAttached();
      await expect(page.locator("[data-testid=geo-map] .leaflet-control-attribution")).toContainText("OpenStreetMap");
    } else {
      await expect(page.locator("[data-testid=geo-map] .leaflet-tile")).toHaveCount(0);
    }
    await expect(page.getByTestId("map-tiles-off")).toHaveCount(0);
    await expect(page.getByTestId("consent-banner")).toHaveCount(0);
  });

  test("@E2E-111 if the background tile file is missing the map still works as plain boundary shapes (S-191)", async ({ page }) => {
    await page.route("**/basemap/**", (route) => route.fulfill({ status: 404, contentType: "application/json", body: '{"error":"basemap_not_installed"}' }));
    const errors: string[] = [];
    page.on("pageerror", (e) => { if (!/WebSocket/.test(e.message)) errors.push(e.message); }); // the dev server hot-reload socket is not ours
    await page.goto("/?state=TG#/map/TG");
    await expect(polygons(page).first()).toBeVisible();
    await page.waitForTimeout(800);
    await expect(page.locator("[data-testid=geo-map] .leaflet-tile")).toHaveCount(0);
    await expect(page.locator("[data-testid=geo-map] .leaflet-control-attribution")).not.toContainText("OpenStreetMap");
    expect(errors).toEqual([]);
  });

  test("@E2E-111 usable at the current viewport: no horizontal overflow", async ({ page }) => {
    await open(page, "#/map/TG/ac");
    const over = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    expect(over).toBeLessThanOrEqual(1);
    const box = await page.getByTestId("geo-map").boundingBox();
    expect(box!.width).toBeGreaterThan(300);
  });

  test("@E2E-111 Telugu labels", async ({ page }) => {
    await page.addInitScript(() => { try { localStorage.setItem("pp-lang", "te"); } catch { /* ignore */ } });
    await open(page);
    await expect(page.getByTestId("map-page").getByRole("heading", { level: 2 })).toContainText("పటం");
    await expect(page.getByTestId("map-row").first()).toContainText(/[ఀ-౿]/);
  });

  test("@E2E-111 Telugu town names on the background map come from this site and are not drawn in English (S-192)", async ({ page, request }) => {
    const installed = (await request.head("/basemap/ap-tg.pmtiles")).ok();
    const urls: string[] = [];
    page.on("request", (r) => urls.push(r.url()));
    const api = await request.get("/api/v1/geo/TG/places.json");
    expect(api.status()).toBe(200);
    expect((await api.json()).places[0][1]).toBe("హైదరాబాద్");
    expect((await request.get("/api/v1/geo/XX/places.json")).status()).toBe(404);
    await page.addInitScript(() => { try { localStorage.setItem("pp-lang", "te"); } catch { /* ignore */ } });
    await open(page);
    const labels = page.locator("[data-testid=geo-map] .pp-place-label span");
    if (installed) {
      await expect(labels.first()).toBeAttached();
      const texts = await labels.allTextContents();
      expect(texts.length).toBeGreaterThan(2);
      for (const t of texts) expect(t).toMatch(/[ఀ-౿]/); // every label is Telugu script
      expect(texts).toContain("హైదరాబాద్");
      await expect(labels.first()).toHaveCSS("pointer-events", "none"); // labels never block clicks on the shapes
    }
    expect(urls.filter((u) => /^https?:/.test(u) && new URL(u).origin !== new URL(page.url()).origin)).toEqual([]);
  });

  test("@E2E-111 zoomed in, Telugu village names appear (Telangana) and none are shown in English or zoomed out (S-193)", async ({ page, request }) => {
    const installed = (await request.head("/basemap/ap-tg.pmtiles")).ok();
    const api = await request.get("/api/v1/geo/TG/village-labels.json");
    expect(api.status()).toBe(200);
    expect((await api.json()).villages.length).toBeGreaterThan(3000);
    expect((await request.get("/api/v1/geo/XX/village-labels.json")).status()).toBe(404);
    test.skip(!installed, "needs the background tile file");
    await page.addInitScript(() => { try { localStorage.setItem("pp-lang", "te"); } catch { /* ignore */ } });
    await open(page);
    const villages = page.locator("[data-testid=geo-map] .pp-village-label span");
    await page.waitForTimeout(1200);
    await expect(villages).toHaveCount(0); // zoomed out: towns only
    const zoomIn = page.locator("[data-testid=geo-map] .leaflet-control-zoom-in");
    for (let i = 0; i < 4; i++) { await zoomIn.click(); await page.waitForTimeout(500); }
    await expect(villages.first()).toBeAttached({ timeout: 10_000 });
    for (const t of await villages.allTextContents()) expect(t).toMatch(/[ఀ-౿]/);
    expect(await villages.count()).toBeLessThanOrEqual(400);
  });

  test("@E2E-111 Andhra Pradesh village names are served and shown when zoomed in over Andhra Pradesh, loading only that state's file (S-196)", async ({ page, request }) => {
    const installed = (await request.head("/basemap/ap-tg.pmtiles")).ok();
    expect((await (await request.get("/api/v1/geo/AP/village-labels.json")).json()).villages.length).toBeGreaterThan(10000);
    test.skip(!installed, "needs the background tile file");
    const files: string[] = [];
    page.on("request", (r) => { if (/village-labels/.test(r.url())) files.push(new URL(r.url()).pathname); });
    await page.addInitScript(() => { try { localStorage.setItem("pp-lang", "te"); } catch { /* ignore */ } });
    await open(page, "#/map/AP", "AP");
    await page.waitForTimeout(1200);
    expect(files).toEqual([]); // zoomed out: nothing is fetched
    const zoomIn = page.locator("[data-testid=geo-map] .leaflet-control-zoom-in");
    for (let i = 0; i < 4; i++) { await zoomIn.click(); await page.waitForTimeout(500); }
    const villages = page.locator("[data-testid=geo-map] .pp-village-label span");
    await expect(villages.first()).toBeAttached({ timeout: 15_000 });
    for (const t of await villages.allTextContents()) expect(t).toMatch(/[ఀ-౿]/);
    expect(files).toContain("/api/v1/geo/AP/village-labels.json");
  });

  test("@E2E-111 in English no Telugu town labels are added (the tiles' own English names are used) (S-192)", async ({ page }) => {
    await page.addInitScript(() => { try { localStorage.setItem("pp-lang", "en"); } catch { /* ignore */ } });
    await open(page);
    await page.waitForTimeout(1200);
    for (let i = 0; i < 4; i++) { await page.locator("[data-testid=geo-map] .leaflet-control-zoom-in").click(); await page.waitForTimeout(400); } // even zoomed in: no village labels in English
    await expect(page.locator("[data-testid=geo-map] .pp-place-label")).toHaveCount(0);
  });

  test("@E2E-111 home map shows real district polygons and opens the full map", async ({ page }) => {
      await page.goto("/?state=TG&home=1");
    await expect(page.locator("[data-testid=home-map] path.leaflet-interactive").first()).toBeVisible();
    expect(await page.locator("[data-testid=home-map] path.leaflet-interactive").count()).toBe(33);
    await page.getByTestId("home-map-open").click();
    await expect(page.getByTestId("map-page")).toBeVisible();
    await expect(page).toHaveURL(/#\/map\/TG$/);
  });

  test("@E2E-111 home map that had no size when the outlines arrived shows the whole state once it is laid out", async ({ page }) => {
    // A hidden pane or tab can lay the page out with no size; hold the map hidden until the outlines are on it.
    await page.addInitScript(() => {
      const s = document.createElement("style"); s.id = "pp-hold"; s.textContent = "[data-testid=home-map]{display:none !important}";
      new MutationObserver((_, o) => { if (document.head) { document.head.appendChild(s); o.disconnect(); } }).observe(document, { childList: true, subtree: true });
    });
    await page.goto("/?state=TG&home=1");
    const paths = page.locator("[data-testid=home-map] path.leaflet-interactive");
    await expect(paths).toHaveCount(33);
    await page.evaluate(() => document.getElementById("pp-hold")?.remove());
    // every district outline lies inside the map box: not zoomed into a corner of one of them
    await expect.poll(() => page.evaluate(() => {
      const map = document.querySelector("[data-testid=home-map]")!.getBoundingClientRect();
      const r = [...document.querySelectorAll("[data-testid=home-map] path.leaflet-interactive")].map((p) => p.getBoundingClientRect());
      const w = Math.max(...r.map((b) => b.right)) - Math.min(...r.map((b) => b.left));
      return r.every((b) => b.left >= map.left - 1 && b.right <= map.right + 1 && b.top >= map.top - 1 && b.bottom <= map.bottom + 1) && w > map.width / 3;
    })).toBe(true);
  });
});

test.describe("maps: drill-down and overlays (S-97)", () => {
  test("@E2E-112 state to district to constituency with breadcrumb, units and back", async ({ page }) => {
    await open(page);
    await page.getByTestId("map-row").filter({ hasText: "Adilabad" }).getByRole("button").click();
    await expect(page).toHaveURL(/#\/map\/TG\/district\/501$/);
    await expect(page.getByTestId("crumb-district")).toBeVisible();
    await expect(polygons(page).first()).toBeVisible();
    const n = await polygons(page).count();
    expect(n).toBeGreaterThan(0);
    expect(n).toBeLessThan(33);
    await page.getByTestId("map-row").first().getByRole("button").click();
    await expect(page).toHaveURL(/#\/map\/TG\/district\/501\/ac\/\d+$/);
    await expect(page.getByTestId("crumb-ac")).toBeVisible();
    await expect(page.getByTestId("map-units")).toBeVisible();
    await expect(page.getByTestId("map-mandals")).toContainText(/[ఀ-౿]/); // Telugu mandal names
    await page.getByTestId("map-mandals").getByRole("button").first().click();
    await expect(page.getByTestId("map-villages")).toBeVisible();
    await page.getByTestId("map-back").click();
    await expect(page).toHaveURL(/#\/map\/TG\/district\/501$/);
    await page.getByTestId("crumb-state").click();
    await expect(page).toHaveURL(/#\/map\/TG$/);
    await expect(polygons(page)).toHaveCount(33);
  });

  test("@E2E-112 clicking a polygon on the map drills in", async ({ page }) => {
    await open(page, "#/map/TG/district/501");
    await polygons(page).first().dispatchEvent("click");
    await expect(page).toHaveURL(/#\/map\/TG\/district\/501\/ac\/\d+$/);
  });

  test("@E2E-112 deep link restores the constituency panel and browser back returns to the district", async ({ page }) => {
    await open(page, "#/map/TG/district/501/ac/8");
    await expect(page.getByTestId("map-panel-ac")).toContainText("Boath");
    await page.evaluate(() => { window.location.hash = "#/map/TG/district/501"; });
    await expect(page.getByTestId("map-panel-district")).toBeVisible();
    await page.goBack();
    await expect(page.getByTestId("map-panel-ac")).toContainText("Boath");
  });

  test("@E2E-112 population overlay: honest unavailable state when the census endpoint has no rows", async ({ page }) => {
    await page.route("**/api/v1/census/TG/districts", (r) => r.fulfill({ status: 404, contentType: "application/json", body: JSON.stringify({ error: "none", code: "no_data" }) }));
    await open(page);
    await page.getByTestId("map-metric").selectOption("population");
    await expect(page.getByTestId("map-unavailable")).toContainText(/not available/i);
  });

  test("@E2E-112 population overlay with rows colours matched districts and reports partial coverage", async ({ page }) => {
    await page.route("**/api/v1/census/TG/districts", (r) => r.fulfill({ contentType: "application/json", body: JSON.stringify({ districts: [{ district: "Adilabad", population: 2737738 }, { district: "Hyderabad", population: 3943323 }] }) }));
    await open(page);
    await page.getByTestId("map-metric").selectOption("population");
    await expect(page.getByTestId("map-partial")).toContainText(/2 \/ 33/);
    await expect(page.getByTestId("map-row").filter({ hasText: "Hyderabad" })).toContainText("39,43,323");
  });

  test("@E2E-112 issue overlay suppresses cells under 30 and says so when nothing qualifies", async ({ page }) => {
    await page.route("**/api/v1/civic/issues/metrics*", (r) => r.fulfill({ contentType: "application/json", body: JSON.stringify({ level: "department", min_cell: 30, cells: [], masked: [] }) }));
    await open(page);
    await page.getByTestId("map-metric").selectOption("issues");
    await expect(page.getByTestId("map-unavailable")).toContainText(/30/);
  });

  test("@E2E-112 issue overlay shows only cells of at least 30", async ({ page }) => {
    await page.route("**/api/v1/civic/issues/metrics*", (r) => r.fulfill({ contentType: "application/json", body: JSON.stringify({ cells: [{ unit_level: "district", unit_lgd: "501", total: 45 }, { unit_level: "district", unit_lgd: "507", total: 12 }] }) }));
    await open(page);
    await page.getByTestId("map-metric").selectOption("issues");
    await expect(page.getByTestId("map-row").filter({ hasText: "Adilabad" })).toContainText("45");
    await expect(page.getByTestId("map-row").filter({ hasText: "Hyderabad" })).toContainText(/no data/i);
  });

  test("@E2E-112 panel shows an honest empty state when the constituency service has no detail", async ({ page }) => {
    await page.route("**/api/v1/constituencies/TG/8", (r) => r.fulfill({ status: 404, contentType: "application/json", body: JSON.stringify({ error: "x", code: "unknown_constituency" }) }));
    await open(page, "#/map/TG/district/501/ac/8");
    await expect(page.getByTestId("map-units-unavailable")).toBeVisible();
  });
});
