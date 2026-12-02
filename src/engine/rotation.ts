export interface ModelStat {
  /** outcome history, most recent last: 1 = ok, 0 = fail */
  recent: number[]
  fails: number
  oks: number
}

export function emptyStat(): ModelStat {
  return { recent: [], fails: 0, oks: 0 }
}

export function record(stat: ModelStat, ok: boolean): void {
  if (ok) stat.oks++
  else stat.fails++
  stat.recent.push(ok ? 1 : 0)
  if (stat.recent.length > 6) stat.recent = stat.recent.slice(-6)
}

const CONSECUTIVE_FAILS = 2
const MIN_SAMPLES_FOR_RATIO = 4
const RATIO_THRESHOLD = 0.5

export function shouldRotate(stat: ModelStat | undefined): boolean {
  if (!stat) return false
  const tail = stat.recent.slice(-CONSECUTIVE_FAILS)
  if (tail.length === CONSECUTIVE_FAILS && tail.every((x) => x === 0)) return true
  if (stat.recent.length >= MIN_SAMPLES_FOR_RATIO) {
    const fails = stat.recent.filter((x) => x === 0).length
    if (fails / stat.recent.length > RATIO_THRESHOLD) return true
  }
  return false
}

export function nextModel(rotation: string[], current: string): string {
  const index = rotation.indexOf(current)
  const next = rotation[(index + 1) % rotation.length]
  return next === current ? current : next
}
