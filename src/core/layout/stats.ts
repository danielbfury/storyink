/**
 * Preparation counters (internal; not exported from `storyink/core`). Tests and
 * `scripts/bench.ts` read them to check that one render path lays a spec out once.
 */
export const layoutStats = { layouts: 0, compiles: 0 }

/** A full graph / sequence layout ran (the expensive geometry + routing pass). */
export const countLayout = () => void layoutStats.layouts++
/** A story was compiled into a render timeline. */
export const countCompile = () => void layoutStats.compiles++

export function resetLayoutStats() {
  layoutStats.layouts = 0
  layoutStats.compiles = 0
}
