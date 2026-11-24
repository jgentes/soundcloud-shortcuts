import { describe, expect, it } from "vitest";
import { hasNeverBeenShown, isTabStatus, planWake, type TabStatus } from "../src/lib/tab-wake";

const entries = (...names: string[]) => names.map((name) => ({ name }));

describe("hasNeverBeenShown", () => {
  it("is true for a page loaded hidden that was never shown", () => {
    expect(hasNeverBeenShown(entries("hidden"), "hidden")).toBe(true);
  });

  it("is false once the page has been visible, even if hidden again", () => {
    expect(hasNeverBeenShown(entries("hidden", "visible", "hidden"), "hidden")).toBe(false);
    expect(hasNeverBeenShown(entries("visible", "hidden"), "hidden")).toBe(false);
  });

  it("is false while the page is visible", () => {
    expect(hasNeverBeenShown(entries("hidden"), "visible")).toBe(false);
  });

  it("does not guess when the browser records no entries", () => {
    expect(hasNeverBeenShown([], "hidden")).toBe(false);
  });
});

describe("planWake", () => {
  const status = (neverShown: boolean, playing: boolean): TabStatus => ({ ok: true, neverShown, playing });

  it("leaves tabs that have been shown alone", () => {
    expect(planWake("play-pause", status(false, false))).toBe("none");
    expect(planWake("next", status(false, true))).toBe("none");
  });

  it("does nothing without a status (old content script, unreachable tab)", () => {
    expect(planWake("play-pause", undefined)).toBe("none");
  });

  it("wakes a never-shown tab before starting playback", () => {
    expect(planWake("play-pause", status(true, false))).toBe("wake");
    expect(planWake("next", status(true, false))).toBe("wake");
    expect(planWake("previous", status(true, true))).toBe("wake");
  });

  it("only wakes when the player already shows playing with no sound", () => {
    expect(planWake("play-pause", status(true, true))).toBe("wake-only");
  });

  it("does not flash the tab for commands that need no audio", () => {
    for (const command of ["like", "repost", "mute", "volume-up", "seek-forward", "shuffle"] as const) {
      expect(planWake(command, status(true, false))).toBe("none");
    }
  });
});

describe("isTabStatus", () => {
  it("accepts a full status and rejects other replies", () => {
    expect(isTabStatus({ ok: true, neverShown: false, playing: true })).toBe(true);
    expect(isTabStatus({ ok: true })).toBe(false);
    expect(isTabStatus({ ok: false, neverShown: true, playing: false })).toBe(false);
    expect(isTabStatus(undefined)).toBe(false);
  });
});
