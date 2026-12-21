import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { describe, expect, it } from "vitest"

const cssPath = resolve(process.cwd(), "app/assets/stylesheets/redesign.css")
const css = readFileSync(cssPath, "utf8")

describe("redesign.css mobile minimized player controls", () => {
  it("does not rely on brittle nth-child() selectors for .listen-player__controls buttons", () => {
    expect(css).not.toMatch(/\.listen-player__controls\s*>\s*button:nth-child\(/)
  })

  it("hides secondary controls by default on mobile and places prev/jump-back, play, and next/jump-forward semantically while respecting [hidden]", () => {
    expect(css).toMatch(/\.redesign\s+\.listen-player__controls\s*>\s*button\s*\{\s*display:\s*none\s*!important;\s*\}/)
    expect(css).toMatch(/\.listen-player__controls\s*>\s*\.listen-player__play:not\(\[hidden\]\)\s*\{[^}]*display:\s*grid\s*!important;[^}]*grid-column:\s*6/)
    expect(css).toMatch(/\.listen-player__controls\s*>\s*button\[data-action="player#previous"\]:not\(\[hidden\]\)[^}]*grid-column:\s*5/)
    expect(css).toMatch(/\.listen-player__controls\s*>\s*button\[data-action="player#next"\]:not\(\[hidden\]\)[^}]*grid-column:\s*7/)
    expect(css).toMatch(/\.listen-player__controls\s*>\s*\.listen-player__jump--back:not\(\[hidden\]\)\s*\{[^}]*grid-column:\s*5/)
    expect(css).toMatch(/\.listen-player__controls\s*>\s*\.listen-player__jump--forward:not\(\[hidden\]\)\s*\{[^}]*grid-column:\s*7/)
  })
})
