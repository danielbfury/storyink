import { describe, expect, test } from "bun:test"
import fs from "node:fs"
import path from "node:path"
import { animatedSvg, formatInspect, INSPECT_VERSION, inspectStory, prepareScene, steppedSchedule, toScene, validate } from "../src/core/index.ts"
import { compileStoryAuthored } from "../src/core/story/compile.ts"
import type { Spec } from "../src/core/spec.ts"

const base = {
  type: "dataflow",
  title: "t",
  direction: "LR",
  nodes: [
    { id: "a", kind: "client", label: "browser" },
    { id: "b", kind: "service", label: "api", detail: "idle" },
    { id: "c", kind: "database", label: "db" },
  ],
  edges: [{ from: "a", to: "b" }, { from: "b", to: "c" }],
}
const spec = (steps: unknown[], story: Record<string, unknown> = {}) => ({ ...base, story: { ...story, steps } })
const tl = (steps: unknown[], story?: Record<string, unknown>) => toScene(spec(steps, story)).timeline!
const errors = (steps: unknown[], story?: Record<string, unknown>) => validate(spec(steps, story)).diagnostics.filter((d) => d.severity === "error")
const arrive = (t: ReturnType<typeof tl>, i: number) => Math.max(...t.pulses.filter((p) => p.id.startsWith(`pulse-${i}-`)).map((p) => p.tf1))
const r3 = (x: number) => Math.round(x * 1000) / 1000

const send = (label = "POST /orders") => ({ id: "send", caption: "the browser sends the order", pulse: { edge: "a->b", label } })

describe("at: { after, on, offset }", () => {
  test("start / arrive / end of an earlier step, plus offset", () => {
    for (const [on, off] of [["start", 0.25], ["arrive", 0], ["arrive", 0.2], ["end", 0.1]] as const) {
      const t = tl([send(), { at: { after: "send", on, offset: off }, status: { id: "b", to: "running" } }])
      const s = t.steps[0]
      const ev = on === "start" ? s.t0 : on === "end" ? s.t1 : arrive(t, 0)
      expect(t.steps[1].t0).toBeCloseTo(ev + off, 3)
      expect(t.steps[1].after).toBe("send")
    }
  })
  test('"on" defaults to "end" (same as "+0" after the anchor)', () => {
    const t = tl([send(), { at: { after: "send" }, highlight: "b" }])
    const u = tl([send(), { at: "+0", highlight: "b" }])
    expect(t.steps[1].t0).toBe(u.steps[1].t0)
  })
  test("arrive is the caption-independent landing: earlier than the step end when the caption reads longer", () => {
    const t = tl([{ id: "send", pulse: "a->b", caption: "a long caption that keeps the step on screen for a good while longer" }, { at: { after: "send", on: "arrive" }, highlight: "b" }])
    expect(t.steps[1].t0).toBeCloseTo(arrive(t, 0), 3)
    expect(t.steps[1].t0).toBeLessThan(t.steps[0].t1)
  })
  test("parallel pulses: arrive = the last landing (delays included)", () => {
    const t = tl([{ id: "fan", pulse: [{ edge: "a->b" }, { edge: "b->c", delay: 0.8, label: "write" }] }, { at: { after: "fan", on: "arrive" }, highlight: "c" }])
    const lands = t.pulses.map((p) => p.tf1)
    expect(lands.length).toBe(2)
    expect(t.steps[1].t0).toBeCloseTo(Math.max(...lands), 3)
  })
  test("adaptive label flights: a longer label lands later and the anchored steps follow", () => {
    const steps = (label: string) => [send(label), { id: "work", at: { after: "send", on: "arrive" }, status: { id: "b", to: "running" }, pulse: { edge: "b->c", label: "INSERT" } }, { at: { after: "work", on: "arrive", offset: 0.1 }, status: { id: "b", to: "done" }, pulse: { edge: "a->b", reverse: true, label: "201" } }]
    const short = tl(steps("GET"))
    const long = tl(steps("POST /orders {sku: 42, qty: 1}"))
    expect(arrive(long, 0)).toBeGreaterThan(arrive(short, 0) + 0.3)
    for (const t of [short, long]) {
      expect(t.steps[1].t0).toBeCloseTo(arrive(t, 0), 3)
      expect(t.steps[2].t0).toBeCloseTo(arrive(t, 1) + 0.1, 3)
    }
    expect(long.steps[2].t0 - short.steps[2].t0).toBeCloseTo(arrive(long, 0) - arrive(short, 0), 2)
  })
  test("anchored steps without a caption join the anchor's beat (no reading hold between them), at any pace", () => {
    for (const pace of [0, 0.6, 2]) {
      const t = tl([send(), { at: { after: "send", on: "arrive" }, status: { id: "b", to: "running" } }, { at: { after: "send", on: "arrive", offset: 0.3 }, toast: { near: "b", text: "queued", for: 1 } }], { pace })
      expect(t.steps[1].t0).toBeCloseTo(arrive(t, 0), 3)
      expect(t.steps[2].t0).toBeCloseTo(arrive(t, 0) + 0.3, 3)
      // One stepped stop for the beat, once all three have settled.
      const stop = steppedSchedule(t)[0]
      expect(stop.step).toBe(2)
      expect(stop.t).toBeGreaterThanOrEqual(Math.max(...t.steps.map((s) => s.t1)) - 1e-3)
    }
  })
  test("holds shift anchor and anchored step together (never twice)", () => {
    const steps = [{ caption: "first beat" , highlight: "a" }, send(), { at: { after: "send", on: "arrive", offset: 0.2 }, highlight: "b" }]
    const auth = compileStoryAuthored(toScene(spec(steps)), spec(steps) as Spec).timeline!
    const held = tl(steps)
    expect(held.steps[1].t0).toBeGreaterThan(auth.steps[1].t0 + 0.5)
    expect(held.steps[2].t0 - arrive(held, 1)).toBeCloseTo(0.2, 3)
    expect(auth.steps[2].t0 - arrive(auth, 1)).toBeCloseTo(0.2, 3)
  })
  test("a captioned anchored step starts a beat: the reading hold is a minimum", () => {
    const t = tl([send(), { at: { after: "send", on: "arrive" }, caption: "processing", highlight: "b" }])
    expect(t.steps[1].t0).toBeGreaterThan(arrive(t, 0) + 0.5)
    expect(tl([send(), { at: { after: "send", on: "arrive" }, caption: "processing", highlight: "b" }], { pace: 0 }).steps[1].t0).toBeCloseTo(arrive(t, 0), 3)
  })
  test("a hold that moves a step between anchor and anchored step: kept in order, with a warning", () => {
    const steps = [send(), { caption: "a new beat in between", highlight: "c" }, { at: { after: "send", on: "end" }, highlight: "b" }]
    const v = validate(spec(steps))
    expect(v.ok).toBe(true)
    const w = v.diagnostics.find((d) => d.path === "story.steps[2].at")
    expect(w?.severity).toBe("warning")
    expect(w?.message).toContain("reading hold")
    const t = tl(steps)
    expect(t.steps[2].t0).toBeGreaterThanOrEqual(t.steps[1].t0)
  })
  test("errors: missing, generated, ambiguous, self, forward, no pulse, backwards, shape", () => {
    const hl = { highlight: "b" }
    const one = (steps: unknown[]) => errors(steps).map((d) => `${d.path}: ${d.message} | ${d.hint ?? ""}`)
    expect(one([send(), { at: { after: "sned", on: "arrive" }, ...hl }])[0]).toContain('did you mean "send"')
    expect(one([{ ...hl }, { at: { after: "step-1" }, ...hl }])[0]).toContain('give story.steps[0] an "id"')
    expect(one([{ id: "x", ...hl }, { id: "x", ...hl }, { at: { after: "x" }, ...hl }])[0]).toContain("ambiguous")
    expect(one([{ id: "me", at: { after: "me" }, ...hl }])[0]).toContain("after itself")
    expect(one([{ at: { after: "later" }, ...hl }, { id: "later", ...hl }])[0]).toContain("forward reference")
    expect(one([{ id: "h", ...hl }, { at: { after: "h", on: "arrive" }, ...hl }])[0]).toContain("no pulse")
    expect(one([send(), { id: "late", at: "+1", ...hl }, { at: { after: "send", on: "start" }, ...hl }])[0]).toContain("before the previous step")
    expect(one([send(), { at: { after: "send", on: "land" }, ...hl }])[0]).toContain("unknown event")
    expect(one([send(), { at: { after: "send", offset: "1" }, ...hl }])[0]).toContain("offset")
    expect(validate(spec([send(), { at: { after: "send", when: 1 }, ...hl }])).diagnostics.some((d) => d.path === "story.steps[1].at.when")).toBe(true)
    expect(one([send(), { at: {}, ...hl }])[0]).toContain("after")
  })
  test("acts: anchors stay inside one act; within an act they follow the act body", () => {
    const acts = [{ id: "one", label: "one" }, { id: "two", label: "two" }]
    const st = (j: unknown) => ({ acts, steps: [{ id: "p", caption: "one", pulse: "a->b" }, { act: "two", id: "q", caption: "two", pulse: { edge: "b->c", label: "x" } }, j] })
    const bad = validate({ ...base, story: st({ at: { after: "p", on: "arrive" }, highlight: "b" }) }).diagnostics.filter((d) => d.severity === "error")
    expect(bad[0]?.message).toContain('in act "one"')
    const t = toScene({ ...base, story: st({ at: { after: "q", on: "arrive" }, highlight: "c" }) }).timeline!
    expect(t.steps[2].t0).toBeCloseTo(arrive(t, 1), 3)
    const s = toScene({ ...base, story: st({ at: { after: "q", on: "start" }, highlight: "c" }) }).timeline!
    expect(s.steps[2].t0).toBeCloseTo(s.acts![1].body, 3)
    // The rewound act's state is unchanged by anchors (no double shift of anchored steps).
    const ins = inspectStory({ ...base, story: st({ at: { after: "q", on: "arrive" }, highlight: "c" }) })
    expect(ins.story!.acts![1].rewind).toBeDefined()
    expect(ins.story!.steps[2].act).toBe("two")
    expect(JSON.stringify(ins)).not.toContain('"state"')
  })
  test("deterministic, and plain stories carry no anchor fields", () => {
    const steps = [send(), { at: { after: "send", on: "arrive" }, highlight: "b" }]
    expect(JSON.stringify(tl(steps))).toBe(JSON.stringify(tl(steps)))
    expect(JSON.stringify(tl([send(), { highlight: "b" }]))).not.toContain('"after"')
  })
  test("SMIL and HTML render anchored stories", () => {
    const sc = toScene(spec([send(), { at: { after: "send", on: "arrive" }, status: { id: "b", to: "running" } }, { at: { after: "send", on: "arrive", offset: 0.5 }, status: { id: "b", to: "done" } }]))
    const svg = animatedSvg(sc)
    expect(svg.svg).toContain("<animate")
    expect(svg.duration).toBeGreaterThanOrEqual(sc.timeline!.steps[2].t1)
    expect(JSON.stringify(animatedSvg(sc))).toBe(JSON.stringify(svg))
  })
})

describe("inspectStory", () => {
  const file = path.join(import.meta.dir, "..", "examples", "stories", "anchored-reply.architecture.json")
  const ex = JSON.parse(fs.readFileSync(file, "utf8"))
  test("versioned, concise, deterministic; anchors resolve to the step starts", () => {
    const r = inspectStory(ex)
    expect(r.version).toBe(INSPECT_VERSION)
    expect(r.ok).toBe(true)
    const s = r.story!
    expect(JSON.stringify(r)).toBe(JSON.stringify(inspectStory(ex)))
    const json = JSON.stringify(r)
    for (const k of ['"points"', '"spans"', '"state"', '"source"', '"hunks"']) expect(json).not.toContain(k)
    expect(json.length).toBeLessThan(6000)
    const work = s.steps.find((x) => x.id === "work")!
    const sendS = s.steps.find((x) => x.id === "send")!
    expect(work.anchor).toEqual({ after: "send", on: "arrive", offset: 0, t: work.t0 })
    expect(work.t0).toBe(sendS.arrive!)
    const reply = s.steps.find((x) => x.id === "reply")!
    expect(reply.anchor!.t).toBeCloseTo(work.arrive! + 0.1, 3)
    const p = s.pulses.find((x) => x.step === "send")!
    expect(p.from).toBe("client")
    expect(p.to).toBe("api")
    expect(p.arrive).toBe(sendS.arrive!)
    expect(s.beats[0].steps).toEqual(["send", "work", "step-3", "reply"])
    expect(s.chapters.at(-1)).toEqual({ t: s.duration, label: "end" })
    expect(formatInspect(r)).toContain("← send.arrive")
  })
  test("changing the request label moves everything anchored on it", () => {
    const longer = structuredClone(ex)
    longer.story.steps[0].pulse.label = "GET"
    const a = inspectStory(ex).story!
    const b = inspectStory(longer).story!
    expect(a.steps[0].arrive!).not.toBe(b.steps[0].arrive!)
    for (const s of [a, b]) {
      expect(s.steps[1].t0).toBe(s.steps[0].arrive!)
      expect(s.steps[3].t0).toBeCloseTo(s.steps[1].arrive! + 0.1, 3)
    }
  })
  test("pace recompiles the holds without relayout; prepared scenes are reused", () => {
    const p = prepareScene(ex)
    const slow = inspectStory(p, { pace: 2 }).story!
    const fast = inspectStory(p, { pace: 0 }).story!
    expect(slow.duration).toBeGreaterThan(fast.duration)
    expect(fast.pace).toBe(0)
    expect(fast.steps[1].t0).toBe(fast.steps[0].arrive!)
  })
  test("no story / invalid spec", () => {
    expect(inspectStory(base).story).toBeUndefined()
    const bad = inspectStory({ type: "nope" })
    expect(bad.ok).toBe(false)
    expect(bad.diagnostics.length).toBeGreaterThan(0)
  })
})
