/**
 * Retargetable, velocity-preserving springs for the viewer's interactive camera.
 *
 * Presentation only: story frames, `cameraAt` and every snapshot stay pure functions of story
 * time. These springs smooth how the live camera travels between those pure targets when the
 * reader presses → / ← / Play faster than a move settles, so a retarget keeps the camera's sampled
 * position *and* velocity instead of restarting from rest.
 *
 * Maths: a critically damped oscillator x'' = −ω²(x − g) − 2ωx', solved in closed form for an
 * initial offset c1 = x0 − g and velocity v0:
 *
 *   x(t) = g + (c1 + c2·t)·e^(−ωt),   c2 = v0 + ω·c1
 *   v(t) = (c2 − ω·(c1 + c2·t))·e^(−ωt)
 *
 * With v0 = 0 this is exactly `ease.spring` (Motion's `{ bounce: 0, visualDuration }`,
 * ω = 2π / (1.2·vd)). Each sample is evaluated from the segment start, never integrated, so the
 * result is independent of frame timing / dt. A critically damped spring crosses its target at
 * most once (only when v0 points past it), so overshoot is bounded and settles without ringing.
 * No DOM, no wall clock: callers pass time in seconds.
 */

export interface Spring1 {
  /** Position at the segment start. */
  x0: number
  /** Velocity at the segment start (units / s). */
  v0: number
  /** Target. */
  g: number
  /** Segment start time, seconds. */
  t0: number
}

/** ω for a bounce-free spring of visual duration `vd` seconds (matches `ease.spring`). */
export const omegaOf = (vd: number): number => (2 * Math.PI) / (1.2 * Math.max(1e-3, vd))

const fin = (n: number) => Number.isFinite(n)

/** Position and velocity of a critically damped spring `dt` seconds after (x0, v0), towards g. */
export function springState(x0: number, v0: number, g: number, dt: number, w: number): { x: number; v: number } {
  if (!fin(g)) throw new Error(`spring target must be finite, got ${g}`)
  if (!fin(x0) || !fin(v0) || !fin(w) || w <= 0) return { x: g, v: 0 }
  const t = fin(dt) && dt > 0 ? dt : 0
  const c1 = x0 - g
  const c2 = v0 + w * c1
  const e = Math.exp(-w * t)
  return { x: g + (c1 + c2 * t) * e, v: (c2 - w * (c1 + c2 * t)) * e }
}

/** Tolerances under which an axis counts as settled (and snaps exactly onto its target). */
export interface SettleTol {
  /** Position tolerance, axis units. */
  x: number
  /** Velocity tolerance, axis units / s. */
  v: number
}

/** Upper bound on settle time: past this many time constants the axis snaps (guards degenerate tolerances). */
const MAX_WT = 40

export function sample1(s: Spring1, t: number, w: number, tol: SettleTol): { x: number; v: number; done: boolean } {
  const dt = t - s.t0
  if (fin(dt) && dt * w >= MAX_WT) return { x: s.g, v: 0, done: true }
  const r = springState(s.x0, s.v0, s.g, dt, w)
  if (Math.abs(r.x - s.g) <= tol.x && Math.abs(r.v) <= tol.v) return { x: s.g, v: 0, done: true }
  return { ...r, done: false }
}

export interface Cam3 {
  k: number
  x: number
  y: number
}

const AXES = ["k", "x", "y"] as const

/** Default tolerances: half a pixel / 1/2048 scale, and the matching per-second velocities. */
export const CAMERA_TOL: Record<"k" | "x" | "y", SettleTol> = {
  k: { x: 1 / 2048, v: 1 / 512 },
  x: { x: 0.25, v: 1 },
  y: { x: 0.25, v: 1 },
}

/**
 * A three-axis camera spring (scale k, translate x / y: the `.si-canvas` transform). Each axis is
 * its own critically damped oscillator in its own units (k: scale, x / y: CSS px), the same
 * per-axis decomposition the Motion transition uses, so from rest both paths are identical.
 *
 * `retarget(goal, t)` samples every axis at t and restarts its segment from that position and
 * velocity: position and velocity are continuous across any number of interruptions.
 * `reset(cam)` places the camera at rest (velocity intentionally zero): seeks, settled moves,
 * reduced motion, user pans and zooms.
 */
export class CameraSpring {
  private ax: Record<"k" | "x" | "y", Spring1>
  readonly w: number
  constructor(
    at: Cam3,
    vd: number,
    private tol = CAMERA_TOL,
  ) {
    this.w = omegaOf(vd)
    this.ax = { k: rest(valid(at.k, 1)), x: rest(valid(at.x, 0)), y: rest(valid(at.y, 0)) }
  }
  /** Place at rest at `cam` (the goal too), discarding any velocity. */
  reset(cam: Cam3, t = 0) {
    for (const a of AXES) this.ax[a] = { ...rest(valid(cam[a], this.ax[a].g)), t0: t }
  }
  /** Head to `goal` from the sampled state at t (position and velocity carry over). */
  retarget(goal: Cam3, t: number) {
    const now = this.sample(t)
    for (const a of AXES) {
      const g = valid(goal[a], this.ax[a].g)
      this.ax[a] = { x0: now.pos[a], v0: now.vel[a], g, t0: t }
    }
  }
  goal(): Cam3 {
    return { k: this.ax.k.g, x: this.ax.x.g, y: this.ax.y.g }
  }
  /** Position, velocity and whether every axis has settled (then exactly on the goal). */
  sample(t: number): { pos: Cam3; vel: Cam3; done: boolean } {
    const pos = { k: 0, x: 0, y: 0 }
    const vel = { k: 0, x: 0, y: 0 }
    let done = true
    for (const a of AXES) {
      const s = this.ax[a]
      // Time never runs backwards inside a segment: an earlier t reads the segment start.
      const r = sample1(s, Math.max(t, s.t0), this.w, this.tol[a])
      pos[a] = r.x
      vel[a] = r.v
      done &&= r.done
    }
    return { pos, vel, done }
  }
}

const rest = (x: number): Spring1 => ({ x0: x, v0: 0, g: x, t0: 0 })
const valid = (n: number, fallback: number) => (fin(n) ? n : fallback)
