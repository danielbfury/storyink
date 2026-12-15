import { describe, expect, test } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { layout } from "../src/core/layout/index.ts"
import { layoutStats, resetLayoutStats } from "../src/core/layout/stats.ts"
import { isPreparedScene, prepareScene, renderHtml, renderSvg, toScene } from "../src/core/render/index.tsx"
import { animatedSvg } from "../src/core/render/smil.tsx"
import { actEndTime } from "../src/core/story/state.ts"
import { validate } from "../src/core/validate.ts"
import { loadSpec, writeAnimatedSvg, writeDiagram } from "../src/node/index.ts"
import { largeSpec } from "./fixtures/large.ts"

const root = path.join(import.meta.dir, "..")
const clone = <T,>(x: T): T => JSON.parse(JSON.stringify(x))

const files = ["examples", "examples/stories", "examples/changes", "examples/mermaid"].flatMap((d) =>
  fs
    .readdirSync(path.join(root, d))
    .filter((f) => /\.(json|mmd)$/.test(f))
    .map((f) => path.join(d, f)),
)
const specs = files
  .map((f) => [f, loadSpec(path.join(root, f))] as const)
  .filter(([, l]) => l.ok && l.spec && (l.spec as { type?: string }).type !== "page")
  .map(([f, l]) => [f, l.spec!] as const)

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "storyink-prepare-"))
const actsSpec = loadSpec(path.join(root, "examples/stories/payment-retry.acts.architecture.json")).spec!

describe("prepareScene parity", () => {
  test("covers stories, acts, changes and no-story specs", () => {
    expect(specs.length).toBeGreaterThan(15)
    expect(specs.some(([, s]) => s.story === undefined)).toBe(true)
    expect(specs.some(([, s]) => typeof s.story === "object" && !!(s.story as { acts?: unknown }).acts)).toBe(true)
  })

  for (const [f, spec] of specs)
    test(`${f}: same diagnostics as validate, same scene as layout`, () => {
      const v = validate(clone(spec))
      const p = prepareScene(clone(spec))
      expect(p.ok).toBe(v.ok)
      expect(p.diagnostics).toEqual(v.diagnostics)
      expect(p.spec).toEqual(v.spec!)
      expect(JSON.stringify(p.scene)).toBe(JSON.stringify(layout(v.spec!)))
    })

  test("invalid input: no scene, diagnostics as validate, toScene throws them", () => {
    const bad = { type: "architecture", title: "x", nodes: [{ id: "a" }], edges: [{ from: "a", to: "nope" }] }
    const p = prepareScene(bad)
    expect(p.ok).toBe(false)
    expect(p.scene).toBeUndefined()
    expect(p.diagnostics).toEqual(validate(bad).diagnostics)
    expect(() => toScene(p)).toThrow(/invalid spec/)
  })

  test("renders from the prepared scene equal renders from the spec (incl. act end)", () => {
    const p = prepareScene(clone(actsSpec))
    expect(renderSvg(p.scene, { theme: "light" })).toBe(renderSvg(clone(actsSpec), { theme: "light" }))
    expect(renderHtml(p)).toBe(renderHtml(clone(actsSpec)))
    expect(animatedSvg(p).svg).toBe(animatedSvg(clone(actsSpec)).svg)
    const act = p.scene!.timeline!.acts![0].id
    const t = actEndTime(p.scene!.timeline!, act)!
    expect(renderSvg(p.scene, { t })).toBe(renderSvg(clone(actsSpec), { t }))
  })
})

describe("preparation counts", () => {
  test("writeDiagram (html + svg + act) lays out once; animated both themes once", () => {
    const dir = tmp()
    resetLayoutStats()
    const act = (actsSpec.story as { acts: { id: string }[] }).acts[0].id
    expect(writeDiagram(clone(actsSpec), { html: path.join(dir, "a.html"), svg: path.join(dir, "a.svg"), act }).ok).toBe(true)
    expect(layoutStats).toEqual({ layouts: 1, compiles: 1 })
    resetLayoutStats()
    expect(writeAnimatedSvg(clone(actsSpec), path.join(dir, "a.svg"), { theme: "both" }).ok).toBe(true)
    expect(layoutStats).toEqual({ layouts: 1, compiles: 1 })
  })

  test("a prepared spec is reused as is by every writer", () => {
    const dir = tmp()
    const p = prepareScene(largeSpec())
    resetLayoutStats()
    writeDiagram(p, { html: path.join(dir, "l.html"), svg: path.join(dir, "l.svg") })
    writeAnimatedSvg(p, path.join(dir, "l.anim.svg"), { theme: "both" })
    renderHtml(p)
    expect(layoutStats).toEqual({ layouts: 0, compiles: 0 })
  })

  test("no story: one layout for static outputs, one more for the animated auto story", () => {
    const dir = tmp()
    const spec = loadSpec(path.join(root, "examples/release.workflow.json")).spec!
    expect(spec.story).toBeUndefined()
    resetLayoutStats()
    writeDiagram(clone(spec), { html: path.join(dir, "c.html"), svg: path.join(dir, "c.svg") })
    expect(layoutStats.layouts).toBe(1)
    resetLayoutStats()
    const r = writeAnimatedSvg(clone(spec), path.join(dir, "c.svg"), { theme: "both" })
    expect(r.autoStory).toBe(true)
    expect(layoutStats.layouts).toBe(2)
    // Same bytes as the per-theme path that re-lays out.
    expect(fs.readFileSync(path.join(dir, "c.light.svg"), "utf8")).toBe(animatedSvg(clone(spec), { theme: "light" }).svg)
    expect(fs.readFileSync(path.join(dir, "c.dark.svg"), "utf8")).toBe(animatedSvg(clone(spec), { theme: "dark" }).svg)
  })
})

describe("no stale preparation", () => {
  test("a prepared result is a frozen snapshot; changed specs prepare afresh", () => {
    const spec = clone(actsSpec) as unknown as { story: Record<string, unknown> }
    const a = prepareScene(spec)
    expect(Object.isFrozen(a)).toBe(true)
    expect(isPreparedScene(a)).toBe(true)
    expect(isPreparedScene({ ...a })).toBe(false)
    spec.story = { ...spec.story, pace: 2 }
    const b = prepareScene(spec)
    expect(b.scene).not.toBe(a.scene)
    expect(b.scene!.timeline!.pace).toBe(2)
    expect(b.scene!.timeline!.duration).not.toBe(a.scene!.timeline!.duration)
    // The same spec object prepared twice gives equal, independent scenes.
    const c = prepareScene(spec)
    expect(c.scene).not.toBe(b.scene)
    expect(JSON.stringify(c.scene)).toBe(JSON.stringify(b.scene))
  })

  test("writers given a plain spec never reuse an earlier preparation", () => {
    const dir = tmp()
    const spec = clone(actsSpec) as unknown as { story: Record<string, unknown> }
    writeDiagram(spec, { svg: path.join(dir, "1.svg") })
    spec.story = { ...spec.story, pace: 0 }
    writeDiagram(spec, { svg: path.join(dir, "2.svg"), html: path.join(dir, "2.html") })
    expect(fs.readFileSync(path.join(dir, "2.html"), "utf8")).toBe(renderHtml(clone(spec)))
    expect(fs.readFileSync(path.join(dir, "2.svg"), "utf8")).toBe(renderSvg(clone(spec)))
  })

  test("theme and act options apply per call to one prepared scene", () => {
    const dir = tmp()
    const p = prepareScene(clone(actsSpec))
    const acts = p.scene!.timeline!.acts!.map((x) => x.id)
    expect(acts.length).toBeGreaterThan(1)
    for (const act of acts) {
      writeDiagram(p, { svg: path.join(dir, `${act}.svg`), act, theme: "dark" })
      expect(fs.readFileSync(path.join(dir, `${act}.svg`), "utf8")).toBe(renderSvg(clone(actsSpec), { theme: "dark", t: actEndTime(p.scene!.timeline!, act)! }))
    }
    const bad = writeDiagram(p, { svg: path.join(dir, "x.svg"), act: "nope" })
    expect(bad.ok).toBe(false)
  })
})
