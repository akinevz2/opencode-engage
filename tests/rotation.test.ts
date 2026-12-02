import { describe, expect, test } from "bun:test"
import { emptyStat, nextModel, record, shouldRotate } from "../src/engine/rotation"

const ROTATION = ["laguna", "reap", "lfm"]

describe("error-rate rotation", () => {
  test("two consecutive failures rotate", () => {
    const stat = emptyStat()
    record(stat, false)
    expect(shouldRotate(stat)).toBe(false)
    record(stat, false)
    expect(shouldRotate(stat)).toBe(true)
  })
  test("a streak of successes resets both triggers", () => {
    const stat = emptyStat()
    record(stat, false)
    record(stat, false)
    record(stat, true)
    record(stat, true)
    record(stat, true)
    expect(shouldRotate(stat)).toBe(false)
  })
  test("over 50 percent recent failure rate rotates once enough samples exist", () => {
    const stat = emptyStat()
    record(stat, false)
    record(stat, false)
    expect(shouldRotate(stat)).toBe(true)
    stat.recent = [0, 1, 0, 0]
    expect(shouldRotate(stat)).toBe(true)
    stat.recent = [0, 1, 1, 1]
    expect(shouldRotate(stat)).toBe(false)
    stat.recent = [0, 1]
    expect(shouldRotate(stat)).toBe(false)
  })
  test("unknown models are not rotated on missing data", () => {
    expect(shouldRotate(undefined)).toBe(false)
  })
  test("rotation walks the ring", () => {
    expect(nextModel(ROTATION, "laguna")).toBe("reap")
    expect(nextModel(ROTATION, "reap")).toBe("lfm")
    expect(nextModel(ROTATION, "lfm")).toBe("laguna")
  })
  test("single-model rotation stays put", () => {
    expect(nextModel(["only"], "only")).toBe("only")
  })
})
