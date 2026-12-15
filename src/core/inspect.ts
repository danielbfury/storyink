/**
 * `inspectStory`: the compiled schedule of a spec's story as small, deterministic JSON (no
 * browser, no rendering). For authors and agents: step / beat / pulse / act times and the
 * event times that `at: { after, on }` anchors resolve to. Browser-safe.
 */
import { isPreparedScene, prepareScene, type PreparedScene } from "./render/index.tsx"
import type { Scene } from "./scene.ts"
import type { StepEvent } from "./spec.ts"
import { recompilePace } from "./story/compile.ts"
import { beatGroups, steppedSchedule } from "./story/state.ts"
import type { Timeline } from "./story/types.ts"
import type { Diagnostic } from "./validate.ts"

/** Bumped when a field changes meaning or goes away (new optional fields keep the version). */
export const INSPECT_VERSION = 1

export interface InspectStep {
  index: number
  id: string
  label: string
  /** Start (the act entry step: when its rewind / cut begins) and settled end, seconds. */
  t0: number
  t1: number
  /** Last pulse arrival (`on: "arrive"`), when the step has pulses. */
  arrive?: number
  /** On a beat's last step: the reading hold after it. */
  hold?: number
  caption?: string
  stop?: string
  act?: string
  /** `at: { after, on, offset }` as authored and the time it resolved to (= `t0` unless a hold / act moved the step). */
  anchor?: { after: string; on: StepEvent; offset: number; t: number }
}

export interface InspectPulse {
  id: string
  step: string
  edges: string[]
  from: string
  to: string
  label?: string
  tone?: string
  /** Gather start, departure (flight start) and arrival, seconds. */
  t0: number
  depart: number
  arrive: number
}

export interface InspectBeat {
  /** Step ids and the [first, last] step indices. */
  steps: string[]
  range: [number, number]
  t0: number
  /** Settled stop (the reduced-motion / stepped stop time). */
  t1: number
  hold: number
  stop?: string
}

export interface InspectAct {
  id: string
  label: string
  enter?: "rewind" | "cut" | "continue"
  t0: number
  t1: number
  body: number
  rewind?: { t0: number; t1: number }
  cut?: { t0: number; t1: number }
  morph?: { t0: number; t1: number }
}

export interface InspectResult {
  version: number
  ok: boolean
  diagnostics: Diagnostic[]
  type?: string
  title?: string
  /** Absent when the spec has no story. */
  story?: {
    duration: number
    lastEvent: number
    pace: number
    loop: boolean
    steps: InspectStep[]
    beats: InspectBeat[]
    /** Chapter boundaries (beats with a `stop`, then the end). */
    chapters: { t: number; label: string }[]
    pulses: InspectPulse[]
    acts?: InspectAct[]
  }
}

export interface InspectOptions {
  /** Recompile the reading holds for this pace (no relayout). */
  pace?: number
}

const r3 = (x: number) => Math.round(x * 1000) / 1000

/** Inspect a spec (validated and laid out once) or a `prepareScene` result. Never throws. */
export function inspectStory(input: PreparedScene | unknown, opts: InspectOptions = {}): InspectResult {
  const p = isPreparedScene(input) ? input : prepareScene(input)
  const base = { version: INSPECT_VERSION, ok: p.ok, diagnostics: p.diagnostics }
  if (!p.ok || !p.scene) return base
  const scene = p.scene
  const head = { ...base, type: scene.type, title: scene.title }
  const tl = typeof opts.pace === "number" && scene.timeline ? recompilePace(scene, opts.pace) : scene.timeline
  if (!tl) return head
  return { ...head, story: summarise(scene, tl) }
}

function summarise(scene: Scene, tl: Timeline): NonNullable<InspectResult["story"]> {
  const src = (tl.source?.story.steps ?? []) as { at?: unknown }[]
  const actOf = (t: number) => (tl.acts && tl.acts.length > 1 ? [...tl.acts].reverse().find((a) => t >= a.t0 - 1e-9)?.id : undefined)
  const arrive = new Map<number, number>()
  for (const q of tl.pulses) {
    const i = Number(/^pulse-(\d+)-/.exec(q.id)?.[1])
    arrive.set(i, Math.max(arrive.get(i) ?? -Infinity, q.tf1))
  }
  const steps = tl.steps.map((s, i): InspectStep => {
    const at = src[i]?.at as { after?: unknown; on?: StepEvent; offset?: number } | undefined
    const a = arrive.get(i)
    const act = actOf(s.t0)
    let anchor: InspectStep["anchor"]
    if (at && typeof at === "object" && typeof at.after === "string") {
      const j = tl.steps.findIndex((x, k) => k < i && x.id === at.after)
      const on = at.on ?? "end"
      const ref = tl.steps[j]
      const ev = !ref ? undefined : on === "start" ? stepBody(tl, j) : on === "end" ? ref.t1 : arrive.get(j)
      if (ev !== undefined) anchor = { after: at.after, on, offset: at.offset ?? 0, t: r3(ev + (at.offset ?? 0)) }
    }
    return {
      index: i,
      id: s.id,
      label: s.label,
      t0: s.t0,
      t1: s.t1,
      ...(a !== undefined ? { arrive: r3(a) } : {}),
      ...(s.hold !== undefined ? { hold: s.hold } : {}),
      ...(s.caption ? { caption: s.caption } : {}),
      ...(s.stop ? { stop: s.stop } : {}),
      ...(act ? { act } : {}),
      ...(anchor ? { anchor } : {}),
    }
  })
  const groups = beatGroups(tl)
  const sched = steppedSchedule(tl)
  const beats = groups.map((g, k): InspectBeat => {
    const stop = g.map((i) => tl.steps[i].stop).find((x) => x)
    return { steps: g.map((i) => tl.steps[i].id), range: [g[0], g[g.length - 1]], t0: tl.steps[g[0]].t0, t1: r3(sched[k]?.t ?? Math.max(...g.map((i) => tl.steps[i].t1))), hold: tl.steps[g[g.length - 1]].hold ?? 0, ...(stop ? { stop } : {}) }
  })
  const chapters = [...beats.filter((b) => b.stop).map((b) => ({ t: b.t1, label: b.stop! })), { t: tl.duration, label: "end" }]
  const edge = new Map(scene.edges.map((e) => [e.id, e]))
  const pulses = tl.pulses.map((q): InspectPulse => {
    const i = Number(/^pulse-(\d+)-/.exec(q.id)?.[1])
    const first = edge.get(q.edges[0])
    const last = edge.get(q.edges[q.edges.length - 1])
    return {
      id: q.id,
      step: tl.steps[i]?.id ?? "",
      edges: q.edges,
      from: (q.reverse ? first?.to : first?.from) ?? "",
      to: (q.reverse ? last?.from : last?.to) ?? "",
      ...(q.label ? { label: q.label } : {}),
      ...(q.tone ? { tone: q.tone } : {}),
      t0: r3(q.t0),
      depart: r3(q.tf0),
      arrive: r3(q.tf1),
    }
  })
  const acts = tl.acts?.map((a): InspectAct => {
    const w = (x?: { t0: number; t1: number }) => (x ? { t0: x.t0, t1: x.t1 } : undefined)
    const rw = w(a.rewind)
    const cut = w(a.cut)
    return { id: a.id, label: a.label, ...(a.enter ? { enter: a.enter } : {}), t0: a.t0, t1: a.t1, body: a.body, ...(rw ? { rewind: rw } : {}), ...(cut ? { cut } : {}), ...(a.morph ? { morph: w(a.morph) } : {}) }
  })
  return { duration: tl.duration, lastEvent: tl.lastEvent, pace: tl.pace ?? 0, loop: tl.loop, steps, beats, chapters, pulses, ...(acts ? { acts } : {}) }
}

/** When a step's own events begin: its start, or the act body for an act's entry step. */
function stepBody(tl: Timeline, j: number): number {
  const t0 = tl.steps[j].t0
  const a = tl.acts?.find((x) => x.enter && Math.abs(x.t0 - t0) < 1e-6)
  return a ? a.body : t0
}

/** A short human summary of `inspectStory` (the CLI's default output). */
export function formatInspect(r: InspectResult): string {
  const s = (x: number) => `${x.toFixed(2)}s`
  const out: string[] = []
  if (!r.ok) return "invalid spec (see diagnostics)"
  out.push(`${r.type} "${r.title ?? ""}"`)
  const st = r.story
  if (!st) return [...out, "no story (add \"story\": \"auto\" or steps)"].join("\n")
  out.push(`duration ${s(st.duration)} · last event ${s(st.lastEvent)} · pace ${st.pace} · ${st.steps.length} steps · ${st.beats.length} beats${st.loop ? " · loops" : ""}`)
  for (const a of st.acts ?? []) out.push(`act ${a.id} "${a.label}" ${s(a.t0)}–${s(a.t1)}${a.enter && !a.rewind && !a.cut ? ` ${a.enter}` : ""}${a.rewind ? ` rewind ${s(a.rewind.t0)}–${s(a.rewind.t1)}` : ""}${a.cut ? ` cut ${s(a.cut.t0)}–${s(a.cut.t1)}` : ""}${a.morph ? ` morph ${s(a.morph.t0)}–${s(a.morph.t1)}` : ""}`)
  const byStep = new Map<string, InspectPulse[]>()
  for (const q of st.pulses) {
    const i = /^pulse-(\d+)-/.exec(q.id)?.[1] ?? ""
    byStep.set(i, [...(byStep.get(i) ?? []), q])
  }
  st.beats.forEach((b, k) => {
    out.push(`beat ${k + 1} ${s(b.t0)}–${s(b.t1)}${b.hold ? ` hold ${s(b.hold)}` : ""}${b.stop ? ` [${b.stop}]` : ""}`)
    for (const x of st.steps.slice(b.range[0], b.range[1] + 1)) {
      const an = x.anchor ? ` ← ${x.anchor.after}.${x.anchor.on}${x.anchor.offset ? `${x.anchor.offset > 0 ? "+" : ""}${x.anchor.offset}` : ""}${Math.abs(x.anchor.t - x.t0) > 1e-3 ? ` (anchor ${s(x.anchor.t)}, moved)` : ""}` : ""
      out.push(`  ${x.id.padEnd(14)} ${s(x.t0)}–${s(x.t1)}${x.arrive !== undefined ? ` arrive ${s(x.arrive)}` : ""}${an}  ${x.label}`)
      for (const q of byStep.get(String(x.index)) ?? []) out.push(`    ${q.from} → ${q.to}${q.label ? ` "${q.label}"` : ""} depart ${s(q.depart)} arrive ${s(q.arrive)}`)
    }
  })
  return out.join("\n")
}
