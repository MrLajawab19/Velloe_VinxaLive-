import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const WEB_SRC = path.resolve(__dirname, "../..");
const WEB_APP = path.join(WEB_SRC, "app");

function walkFiles(dir: string): string[] {
  const results: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...walkFiles(full));
    } else if (/\.(ts|tsx)$/.test(entry.name)) {
      results.push(full);
    }
  }
  return results;
}

describe("Web Phase 9a link guard and landing page integrity", () => {
  it("link guard: internal landing hrefs resolve to real routes/sections and no non-landing file treats / as app home", () => {
    const landingSource = fs.readFileSync(path.join(WEB_APP, "page.tsx"), "utf8");
    const navSource = fs.readFileSync(path.join(WEB_SRC, "components", "LandingNav.tsx"), "utf8");
    const combinedLanding = `${landingSource}\n${navSource}`;

    // Collect every href="..." inside landing page and nav.
    const hrefMatches = Array.from(combinedLanding.matchAll(/href\s*[:=]\s*["']([^"']+)["']/g)).map(
      (m) => m[1]!,
    );
    expect(hrefMatches.length).toBeGreaterThan(0);

    // Collect defined section IDs in landing page.
    const sectionIds = new Set(
      Array.from(landingSource.matchAll(/id="([^"]+)"/g)).map((m) => m[1]!),
    );

    const existingAppRoutes = new Set(["/", "/dashboard", "/record"]);

    for (const target of hrefMatches) {
      expect(target).not.toMatch(/^https?:\/\//i);
      if (target.startsWith("#")) {
        expect(sectionIds.has(target.slice(1))).toBe(true);
      } else {
        expect(existingAppRoutes.has(target)).toBe(true);
      }
    }

    // Verify route directories physically exist under apps/web/src/app
    expect(fs.existsSync(path.join(WEB_APP, "dashboard", "page.tsx"))).toBe(true);
    expect(fs.existsSync(path.join(WEB_APP, "record", "page.tsx"))).toBe(true);
    expect(fs.existsSync(path.join(WEB_APP, "icon.svg"))).toBe(true);

    // Every non-landing file must use /dashboard for app home (only LandingPage, LandingNav, DashboardClient brand logo, and shared 404 link to /).
    const allowedRootFiles = new Set([
      path.join(WEB_APP, "page.tsx"),
      path.join(WEB_SRC, "components", "LandingNav.tsx"),
      path.join(WEB_SRC, "components", "DashboardClient.tsx"),
      path.join(WEB_APP, "shared", "[token]", "not-found.tsx"),
    ]);

    for (const filePath of walkFiles(WEB_SRC)) {
      if (filePath.includes(`${path.sep}__tests__${path.sep}`)) {
        continue;
      }
      const content = fs.readFileSync(filePath, "utf8");
      const hasRootNavigation =
        /href=["']\/["']/.test(content) || /router\.(?:push|replace)\(["']\/["']\)/.test(content);

      if (hasRootNavigation) {
        expect(allowedRootFiles.has(filePath)).toBe(true);
      }
    }
  });

  it("landing page makes zero API calls or data fetching", () => {
    const landingFiles = [
      path.join(WEB_APP, "page.tsx"),
      path.join(WEB_SRC, "components", "LandingNav.tsx"),
      path.join(WEB_SRC, "components", "Logo.tsx"),
    ];

    for (const filePath of landingFiles) {
      const content = fs.readFileSync(filePath, "utf8");
      expect(content).not.toMatch(/\bfetch\s*\(/);
      expect(content).not.toContain("getApiBaseUrl");
      expect(content).not.toContain("/api/");
      expect(content).not.toContain("useEffect");
    }
  });

  it("landing page content makes zero fake claims and marks every roadmap item as Not available yet", () => {
    const landingSource = fs.readFileSync(path.join(WEB_APP, "page.tsx"), "utf8");
    const lower = landingSource.toLowerCase();

    expect(landingSource).not.toContain("100%");
    expect(lower).not.toContain("enterprise");
    expect(lower).not.toContain("secure by design");
    expect(lower).not.toContain("google meet");
    expect(lower).not.toContain("testimonial");
    expect(lower).not.toContain("active users");
    expect(lower).not.toContain("trusted by");
    expect(lower).not.toContain("accuracy");
    expect(landingSource).not.toMatch(/<\s*1\s*s|sub-second|ms latency/i);

    // Roadmap section and card template carry explicit "Not available yet" markers.
    expect(landingSource).toContain("Coming next");
    const notAvailableCount = (landingSource.match(/Not available yet/g) ?? []).length;
    expect(notAvailableCount).toBeGreaterThanOrEqual(2);
    expect(landingSource).toMatch(/ROADMAP_ITEMS\.map\([\s\S]*Not available yet/);
  });
});
