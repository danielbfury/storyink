import { describe, expect, test } from "bun:test"
import { CAMERA } from "../src/core/story/camera.ts"
import { spring } from "../src/core/story/ease.ts"
import { CameraSpring, omegaOf, springState } from "../src/core/story/spring.ts"
import { parseHash } from "../src/core/render/App.tsx"
import { cameraAt, toScene, validate } from "../src/core/index.ts"
import { recompilePace } from "../src/core/story/compile.ts"

const vd = CAMERA.spring.visualDuration
const w = omegaOf(vd)

describe("springState (critically damped, closed form)", () => {
  test("from rest it is exactly ease.spring", () => {
    for (const t of [0, 0.05, 0.2, 0.5, 0.9]) {
      const r = springState(0, 0, 100, t, w)
      const p = spring(t, vd)
      if (p < 1) expect(r.x).toBeCloseTo(100 * p, 9)
    }
  })
  test("honours initial position and velocity", () => {
    const r = springState(10, 250, 10, 0, w)
    expect(r).toEqual({ x: 10, v: 250 })
    // Numerical derivative matches the analytic velocity.
    const h = 1e-6
    for (const t of [0.01, 0.1, 0.4]) {
      const a = springState(3, -40, 90, t - h, w).x
      const b = springState(3, -40, 90, t + h, w).x
      expect((b - a) / (2 * h)).toBeCloseTo(springState(3, -40, 90, t, w).v, 4)
    }
  })
  test("satisfies x'' = −ω²(x − g) − 2ωx'", () => {
    const h = 1e-4
    const t = 0.3
    const f = (s: number) => springState(-5, 300, 40, s, w)
    const acc = (f(t + h).v - f(t - h).v) / (2 * h)
    const r = f(t)
    expect(acc).toBeCloseTo(-w * w * (r.x - 40) - 2 * w * r.v, 2)
  })
  test("converges; overshoots at most once", () => {
    let crossings = 0
    let prev = springState(0, 2000, 50, 0, w).x - 50
    for (let t = 0.01; t < 5; t += 0.01) {
      const d = springState(0, 2000, 50, t, w).x - 50
      if (Math.sign(d) !== Math.sign(prev) && d !== 0) crossings++
      prev = d
    }
    expect(crossings).toBeLessThanOrEqual(1)
    expect(Math.abs(springState(0, 2000, 50, 10, w).x - 50)).toBeLessThan(1e-6)
  })
  test("invalid values: non-finite state settles, negative / NaN dt reads the start, bad target throws", () => {
    expect(springState(NaN, 0, 7, 0.1, w)).toEqual({ x: 7, v: 0 })
    expect(springState(0, Infinity, 7, 0.1, w)).toEqual({ x: 7, v: 0 })
    expect(springState(0, 0, 7, 0.1, 0)).toEqual({ x: 7, v: 0 })
    expect(springState(2, 5, 7, -1, w)).toEqual({ x: 2, v: 5 })
    expect(springState(2, 5, 7, NaN, w)).toEqual({ x: 2, v: 5 })
    expect(() => springState(0, 0, NaN, 0.1, w)).toThrow()
  })
})

describe("CameraSpring (retargetable)", () => {
  const A = { k: 1, x: 0, y: 0 }
  const B = { k: 1.5, x: -400, y: -120 }
  const C = { k: 1.25, x: 300, y: 80 }

  test("pure in time: the same t gives the same sample whatever was sampled before", () => {
    const a = new CameraSpring(A, vd)
    a.retarget(B, 10)
    const b = new CameraSpring(A, vd)
    b.retarget(B, 10)
    for (const t of [10.3, 10.05, 10.6, 10.3]) a.sample(t)
    expect(a.sample(10.3)).toEqual(b.sample(10.3))
    // Coarse vs fine frame stepping lands on the identical state.
    const fine = new CameraSpring(A, vd)
    fine.retarget(B, 0)
    for (let t = 0; t < 0.4; t += 1 / 240) fine.sample(t)
    const coarse = new CameraSpring(A, vd)
    coarse.retarget(B, 0)
    expect(fine.sample(0.4)).toEqual(coarse.sample(0.4))
  })

  test("retarget mid-flight keeps position and velocity continuous", () => {
    const s = new CameraSpring(A, vd)
    s.retarget(B, 0)
    const before = s.sample(0.2)
    expect(Math.abs(before.vel.x)).toBeGreaterThan(100)
    s.retarget(C, 0.2)
    const after = s.sample(0.2)
    for (const a of ["k", "x", "y"] as const) {
      expect(after.pos[a]).toBeCloseTo(before.pos[a], 12)
      expect(after.vel[a]).toBeCloseTo(before.vel[a], 12)
    }
    // One frame later: no jump beyond what the velocity explains.
    const next = s.sample(0.2 + 1 / 60)
    expect(Math.abs(next.pos.x - before.pos.x - before.vel.x / 60)).toBeLessThan(Math.abs(before.vel.x / 60) * 0.5 + 1)
  })

  test("reversal (→ then ←): turns around smoothly, no restart from rest", () => {
    const s = new CameraSpring(A, vd)
    s.retarget(B, 0)
    const mid = s.sample(0.15)
    s.retarget(A, 0.15)
    // Still moving toward B at the instant of reversal, then decelerates and comes back.
    expect(Math.sign(s.sample(0.15).vel.x)).toBe(Math.sign(B.x - A.x))
    let turned = false
    let prev = mid.pos.x
    for (let t = 0.16; t < 3; t += 0.01) {
      const p = s.sample(t).pos.x
      if (p > prev) turned = true
      prev = p
    }
    expect(turned).toBe(true)
    expect(s.sample(5)).toEqual({ pos: A, vel: { k: 0, x: 0, y: 0 }, done: true })
  })

  test("many rapid retargets stay finite and settle exactly on the last goal", () => {
    const s = new CameraSpring(A, vd)
    const goals = [B, C, A, B, C]
    goals.forEach((g, i) => s.retarget(g, i * 0.05))
    const r = s.sample(20)
    expect(r.done).toBe(true)
    expect(r.pos).toEqual(C)
    expect(r.vel).toEqual({ k: 0, x: 0, y: 0 })
  })

  test("settled state is the exact goal (deterministic snap), reset drops velocity", () => {
    const s = new CameraSpring(A, vd)
    s.retarget(B, 0)
    expect(s.sample(0.3).done).toBe(false)
    s.reset(C, 0.3)
    expect(s.sample(0.3)).toEqual({ pos: C, vel: { k: 0, x: 0, y: 0 }, done: true })
  })

  test("non-finite goal axes keep the previous goal; earlier t reads the segment start", () => {
    const s = new CameraSpring(A, vd)
    s.retarget({ k: NaN, x: 100, y: Infinity }, 1)
    expect(s.goal()).toEqual({ k: 1, x: 100, y: 0 })
    expect(s.sample(0.5).pos).toEqual(A)
  })
})

describe("cameraTransition option", () => {
  test("#transition= parses; unknown values are ignored", () => {
    expect(parseHash("#transition=continuous").transition).toBe("continuous")
    expect(parseHash("#transition=spring").transition).toBe("spring")
    expect(parseHash("#transition=wobble").transition).toBeUndefined()
  })
  test("story.cameraTransition validates and reaches the timeline only when set", () => {
    const base = { title: "t", type: "architecture", nodes: [{ id: "a" }, { id: "b" }], edges: [{ from: "a", to: "b" }] }
    const on = { ...base, story: { cameraTransition: "continuous", steps: [{ reveal: ["a"] }, { pulse: "a->b" }] } }
    expect(validate(on).ok).toBe(true)
    const bad = validate({ ...base, story: { cameraTransition: "bouncy", steps: [{ reveal: ["a"] }] } })
    expect(JSON.stringify(bad)).toContain("story.cameraTransition")
    const a = toScene(on as never)
    const b = toScene({ ...on, story: { steps: on.story.steps } } as never)
    expect(a.timeline!.cameraTransition).toBe("continuous")
    expect(b.timeline!.cameraTransition).toBeUndefined()
    // Story targets are pure and independent of the transition.
    const { cameraTransition: _c, source: _s, ...ta } = a.timeline!
    const { source: _s2, ...tb } = b.timeline!
    expect(ta).toEqual(tb)
    expect(recompilePace(a, 1.5)!.cameraTransition).toBe("continuous")
    const vp = { w: 400, h: 300 }
    for (const t of [0, 0.5, 1.2]) expect(cameraAt(a, a.timeline!, t, vp)).toEqual(cameraAt(b, b.timeline!, t, vp))
  })
})
