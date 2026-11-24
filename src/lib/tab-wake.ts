/**
 * Waking a SoundCloud tab that has never been shown.
 *
 * Chrome defers loading media in a background tab until that tab has been
 * visible at least once. After a browser restart the restored SoundCloud tab
 * is in exactly that state: a play command makes SoundCloud's player bar run,
 * but its audio element never loads, so nothing is heard until the user opens
 * the tab. Showing the tab once, even for a moment, lifts the deferral for
 * the rest of the page's life, so the worker flashes the tab and switches
 * straight back.
 */
import type { Command } from "./messages";

/** Commands after which the user expects to hear something. */
export const AUDIO_COMMANDS: ReadonlySet<Command> = new Set<Command>(["play-pause", "next", "previous"]);

/** What the content script reports about its page. */
export interface TabStatus {
  ok: true;
  /** The page has been hidden since it loaded, so its media is still deferred. */
  neverShown: boolean;
  /** SoundCloud's player bar shows a track playing. */
  playing: boolean;
}

/**
 * True when the page has never been visible since it loaded. `entries` are the
 * page's `visibility-state` performance entries, which start with the state at
 * navigation and add one per change. With no entries (an older browser) the
 * answer is false, so the tab is never flashed on a guess.
 */
export function hasNeverBeenShown(
  entries: readonly { name: string }[],
  visibilityState: DocumentVisibilityState,
): boolean {
  if (visibilityState === "visible") return false;
  if (entries.length === 0) return false;
  return !entries.some((e) => e.name === "visible");
}

/**
 * - "none": run the command as usual.
 * - "wake": show the tab briefly, then run the command.
 * - "wake-only": show the tab and skip the command. The player bar already
 *   says "playing" with no sound; the press means "make it play", and
 *   toggling would pause it instead.
 */
export type WakePlan = "none" | "wake" | "wake-only";

export function planWake(command: Command, status: TabStatus | undefined): WakePlan {
  if (!status?.neverShown || !AUDIO_COMMANDS.has(command)) return "none";
  return command === "play-pause" && status.playing ? "wake-only" : "wake";
}

/** Narrow an unknown reply to a TabStatus; older content scripts do not send one. */
export function isTabStatus(value: unknown): value is TabStatus {
  const v = value as Partial<TabStatus> | null | undefined;
  return !!v && v.ok === true && typeof v.neverShown === "boolean" && typeof v.playing === "boolean";
}
