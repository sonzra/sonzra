import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { describe, expect, it } from "vitest"

const cssPath = resolve(process.cwd(), "app/assets/stylesheets/redesign.css")
const css = readFileSync(cssPath, "utf8")

describe("redesign.css iOS touch & text selection controls (#47)", () => {
  it("disables user-select and touch callouts on interactive controls, cards, and nav links", () => {
    const match = css.match(/\/\* iOS touch & text selection hygiene \*\/([\s\S]*?)\}/)
    expect(match).not.toBeNull()

    const rule = match[0]
    for (const selector of [
      "button",
      '[role="button"]',
      "[data-action]",
      'input[type="submit"]',
      'input[type="button"]',
      ".listen-card",
      ".redesign-topbar a",
      ".redesign-profile__menu a",
      ".redesign-mobile-menu a",
      ".listen-player button",
      ".primary-button",
      ".secondary-button",
      ".ghost-button",
      ".listen-outline-button",
      ".back-link"
    ]) {
      expect(rule).toContain(selector)
    }

    expect(rule).toContain("-webkit-user-select: none")
    expect(rule).toContain("user-select: none")
    expect(rule).toContain("-webkit-touch-callout: none")
    expect(rule).toContain("-webkit-tap-highlight-color: transparent")
    expect(rule).toContain("touch-action: manipulation")
  })

  it("prevents iOS image drag/callout on .listen-card img", () => {
    expect(css).toMatch(/\.redesign\s+\.listen-card\s+img\s*\{[^}]*-webkit-user-drag:\s*none/)
    expect(css).toMatch(/\.redesign\s+\.listen-card\s+img\s*\{[^}]*-webkit-touch-callout:\s*none/)
  })

  it("keeps progress sliders configured with touch-action: none", () => {
    expect(css).toMatch(/\.redesign\s+\.listen-player__progress\s*\{[^}]*touch-action:\s*none/)
    expect(css).toMatch(/\.redesign\s+#player-queue\s+\.listen-queue__progress\s+input\[type="range"\]\s*\{[^}]*touch-action:\s*none/)
  })

  it("does not disable text selection globally on body or form inputs", () => {
    expect(css).not.toMatch(/body\.redesign\s*\{[^}]*user-select:\s*none/)
    expect(css).not.toMatch(/\.redesign\s*\{[^}]*user-select:\s*none/)
  })
})
