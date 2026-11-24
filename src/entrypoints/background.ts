import { defineBackground } from "wxt/utils/define-background";
import {
  WORKER_ONLY_COMMANDS,
  isCommand,
  type Command,
  type CommandMessage,
  type CommandResult,
  type Message,
  type OverlayShowMessage,
  type SeekToMessage,
} from "@/lib/messages";
import { hasOverlayPermission, loadSettings, type Settings } from "@/lib/settings";
import {
  OVERLAY_TAB_KEY,
  loadState,
  rememberWaveform,
  saveState,
  type NowPlaying,
  type StoredState,
  type Waveform,
} from "@/lib/state";
import { SOUNDCLOUD_URL_PATTERN, pickTargetTab } from "@/lib/tab-picker";
import { isTabStatus, planWake, type TabStatus } from "@/lib/tab-wake";

const SOUNDCLOUD_HOME = "https://soundcloud.com/";
const CONTENT_SCRIPT = "content-scripts/soundcloud.js";
const OVERLAY_SCRIPT = "content-scripts/overlay.js";

export default defineBackground(() => {
  chrome.commands.onCommand.addListener((command) => {
    if (!isCommand(command)) return;
    void handleCommand(command).catch((error) => {
      console.error("[sc-shortcuts] command failed", command, error);
    });
  });

  chrome.runtime.onMessage.addListener((message: Message, sender, sendResponse) => {
    switch (message.type) {
      case "sc-shortcuts/state":
        if (sender.tab?.id !== undefined) void onStateReport(sender.tab.id, message.state);
        return;
      case "sc-shortcuts/waveform":
        if (sender.tab?.id !== undefined) void onWaveform(sender.tab.id, message.waveform);
        return;
      case "sc-shortcuts/invoke":
        void ("command" in message ? handleCommand(message.command) : seekTo(message.seekTo))
          .then(() => sendResponse({ ok: true }))
          .catch((error) => sendResponse({ ok: false, detail: String(error) }));
        return true; // async response
    }
  });

  chrome.tabs.onRemoved.addListener((tabId) => {
    void (async () => {
      const overlay = await chrome.storage.session.get(OVERLAY_TAB_KEY);
      if (overlay[OVERLAY_TAB_KEY] === tabId) await chrome.storage.session.remove(OVERLAY_TAB_KEY);
      const state = await loadState();
      if (state.tabId === tabId) {
        await saveState({ ...state, nowPlaying: null, tabId: null });
        await setStateBadge(null);
      }
    })();
  });

  chrome.runtime.onInstalled.addListener((details) => {
    if (details.reason === "install") void chrome.runtime.openOptionsPage();
    // Existing users get the one-time prompt for the in-page card too.
    if (details.reason === "update") void promptForOverlayOnce();
    // Tabs that were already open keep an orphaned copy of the old content
    // script, so inject the new one to resume now-playing reports. Not on a
    // browser update: restored tabs load their own copy then.
    if (details.reason === "install" || details.reason === "update") void injectIntoOpenTabs();
  });
});

async function promptForOverlayOnce(): Promise<void> {
  const settings = await loadSettings();
  if (settings.overlayPrompted) return;
  await chrome.runtime.openOptionsPage();
}

/* ---------------- commands ---------------- */

async function handleCommand(command: Command): Promise<void> {
  const settings = await loadSettings();
  const tab = await findTargetTab(settings);

  if (!tab?.id) {
    if (settings.openTabIfNone) await chrome.tabs.create({ url: SOUNDCLOUD_HOME });
    return;
  }

  if (WORKER_ONLY_COMMANDS.has(command)) {
    await chrome.tabs.update(tab.id, { active: true });
    if (tab.windowId !== undefined) await chrome.windows.update(tab.windowId, { focused: true });
    return;
  }

  const tabId = tab.id;
  if (tab.discarded || tab.status === "unloaded") await reloadAndWait(tabId);

  const run = async () => {
    const result = await sendToTab(tabId, {
      type: "sc-shortcuts/command",
      command,
      seekStep: settings.seekStep,
    });
    if (!result?.ok) console.warn("[sc-shortcuts]", command, result?.detail);
  };

  const plan = planWake(command, await readTabStatus(tabId));
  if (plan === "none") return run();
  await wakeTab(tab, plan === "wake" ? run : async () => {});
}

/* ---------------- waking a never-shown tab ---------------- */

/** How long the tab stays in front after it reports visible, so the deferred media can start loading. */
const WAKE_SETTLE_MS = 200;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Ask the content script whether its page has been shown, injecting it if needed. */
async function readTabStatus(tabId: number): Promise<TabStatus | undefined> {
  const ask = async () => {
    const reply: unknown = await chrome.tabs.sendMessage(tabId, { type: "sc-shortcuts/tab-status" });
    return isTabStatus(reply) ? reply : undefined;
  };
  try {
    return await ask();
  } catch {
    try {
      await chrome.scripting.executeScript({ target: { tabId }, files: [CONTENT_SCRIPT] });
      return await ask();
    } catch {
      return undefined;
    }
  }
}

async function waitUntilShown(tabId: number, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const status = await readTabStatus(tabId);
    if (status && !status.neverShown) return true;
    if (Date.now() >= deadline) return false;
    await sleep(50);
  }
}

/**
 * Chrome defers media in a tab that has never been visible (a tab restored at
 * browser startup, say), so SoundCloud's player bar runs but nothing plays.
 * Show the tab for a moment, run the command, and switch straight back. One
 * showing is enough for the rest of the page's life. The window is raised
 * only if showing the tab inside it was not enough (it is minimized or
 * covered), and focus goes back to where it was.
 */
async function wakeTab(tab: chrome.tabs.Tab, run: () => Promise<void>): Promise<void> {
  const tabId = tab.id as number;
  const windowId = tab.windowId;
  const [previous] = await chrome.tabs.query({ active: true, windowId });
  let focusedWindowId: number | undefined;
  try {
    const focused = await chrome.windows.getLastFocused();
    if (focused.focused) focusedWindowId = focused.id;
  } catch {
    focusedWindowId = undefined;
  }
  const wasMinimized = (await chrome.windows.get(windowId)).state === "minimized";
  let raisedWindow = false;

  try {
    await chrome.tabs.update(tabId, { active: true });
    let shown = await waitUntilShown(tabId, 800);
    if (!shown && focusedWindowId !== windowId) {
      raisedWindow = true;
      await chrome.windows.update(windowId, { focused: true });
      shown = await waitUntilShown(tabId, 1500);
    }
    if (shown) await sleep(WAKE_SETTLE_MS);
    else console.warn("[sc-shortcuts] the SoundCloud tab did not become visible; audio may stay silent");
    await run();
  } finally {
    if (previous?.id !== undefined && previous.id !== tabId) {
      await chrome.tabs.update(previous.id, { active: true }).catch(() => {});
    }
    if (raisedWindow) {
      if (wasMinimized) await chrome.windows.update(windowId, { state: "minimized" }).catch(() => {});
      if (focusedWindowId !== undefined) {
        await chrome.windows.update(focusedWindowId, { focused: true }).catch(() => {});
      }
    }
  }
}

/** A discarded tab has no page to script; load it and wait for the content script. */
async function reloadAndWait(tabId: number): Promise<void> {
  const complete = new Promise<void>((resolve) => {
    const timeout = setTimeout(done, 15000);
    function done() {
      clearTimeout(timeout);
      chrome.tabs.onUpdated.removeListener(onUpdated);
      resolve();
    }
    function onUpdated(id: number, info: chrome.tabs.OnUpdatedInfo) {
      if (id === tabId && info.status === "complete") done();
    }
    chrome.tabs.onUpdated.addListener(onUpdated);
  });
  await chrome.tabs.reload(tabId);
  await complete;
  // The content script runs at document_idle and SoundCloud draws its player
  // bar after that; give both a moment.
  for (let i = 0; i < 20 && !(await readTabStatus(tabId)); i++) await sleep(250);
  await sleep(500);
}

async function injectIntoOpenTabs(): Promise<void> {
  const tabs = await chrome.tabs.query({ url: SOUNDCLOUD_URL_PATTERN });
  await Promise.all(
    tabs.map(async (tab) => {
      if (tab.id === undefined) return;
      try {
        await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: [CONTENT_SCRIPT] });
      } catch (error) {
        console.warn("[sc-shortcuts] could not inject into tab", tab.id, error);
      }
    }),
  );
}

async function seekTo(fraction: number): Promise<void> {
  const state = await loadState();
  const tabId = state.tabId ?? (await findTargetTab(await loadSettings()))?.id;
  if (tabId === undefined) return;
  await sendToTab(tabId, { type: "sc-shortcuts/seek-to", fraction });
}

async function findTargetTab(settings: Settings): Promise<chrome.tabs.Tab | undefined> {
  const tabs = await chrome.tabs.query({ url: SOUNDCLOUD_URL_PATTERN });
  // Prefer the tab we know is showing a track.
  const known = (await loadState()).tabId;
  const knownTab = tabs.find((t) => t.id === known);
  if (knownTab && (knownTab.audible || settings.tabTargeting !== "active-first")) return knownTab;

  let focusedWindowId: number | undefined;
  try {
    focusedWindowId = (await chrome.windows.getLastFocused()).id;
  } catch {
    focusedWindowId = undefined;
  }
  return pickTargetTab(tabs, settings.tabTargeting, focusedWindowId);
}

/**
 * Deliver a message to the content script. A tab that was open before the
 * extension was installed or updated has no content script yet, so inject it
 * on demand and retry once.
 */
async function sendToTab(
  tabId: number,
  message: CommandMessage | SeekToMessage,
): Promise<CommandResult> {
  try {
    return (await chrome.tabs.sendMessage(tabId, message)) as CommandResult;
  } catch {
    await chrome.scripting.executeScript({ target: { tabId }, files: [CONTENT_SCRIPT] });
    return (await chrome.tabs.sendMessage(tabId, message)) as CommandResult;
  }
}

/* ---------------- now-playing state ---------------- */

async function onStateReport(tabId: number, incoming: NowPlaying | null): Promise<void> {
  const current = await loadState();

  // Several SoundCloud tabs may report. Keep following the tab we have unless
  // another one starts playing, and ignore "nothing loaded" from bystanders.
  if (current.tabId !== null && current.tabId !== tabId) {
    const currentIsPlaying = current.nowPlaying?.playing ?? false;
    if (!incoming || (currentIsPlaying && !incoming.playing)) return;
  }

  const next: StoredState = {
    nowPlaying: incoming,
    tabId: incoming ? tabId : null,
    waveforms: current.waveforms ?? {},
    announcedKey: current.announcedKey ?? null,
  };

  const settings = await loadSettings();
  // A new track is announced once it is actually playing. SoundCloud often
  // reports the new track in a paused/loading state first, so compare against
  // the last announced track rather than the previous report.
  const isNewTrack = !!incoming && incoming.playing && incoming.trackKey !== next.announcedKey;
  if (isNewTrack) next.announcedKey = incoming.trackKey;
  await saveState(next);

  if (settings.showStateBadge) await setStateBadge(incoming);
  if (!settings.openPanelOnTrackChange) return;
  if (isNewTrack && incoming) {
    await showOverlay(settings, incoming, next.waveforms[incoming.trackKey]);
  } else {
    await updateOverlay(incoming);
  }
}

/**
 * Draw the now-playing card into the page the user is looking at. A window of
 * its own would either steal focus or sit behind the active window, so the
 * card goes into the page instead, which needs the optional all-sites access.
 */
async function showOverlay(
  settings: Settings,
  state: NowPlaying,
  waveform: Waveform | undefined,
): Promise<void> {
  try {
    if (!(await hasOverlayPermission())) return;
    const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    if (tab?.id === undefined || !tab.url || !overlayAllowedOn(tab.url)) return;
    await chrome.storage.session.set({ [OVERLAY_TAB_KEY]: tab.id });
    await sendToOverlay(tab.id, {
      type: "sc-shortcuts/overlay-show",
      state,
      waveform,
      closeAfter: settings.panelAutoCloseSeconds,
    });
  } catch (error) {
    console.warn("[sc-shortcuts] could not show the now-playing card:", error);
  }
}

/** Ordinary web pages only: browser pages cannot be scripted, and SoundCloud shows the track itself. */
function overlayAllowedOn(url: string): boolean {
  return /^(https?|file):/.test(url) && !/^https:\/\/(www\.)?soundcloud\.com\//.test(url);
}

/** Keep a visible card in step with play/pause, seeks, likes and late waveforms. */
async function updateOverlay(state: NowPlaying | null, waveform?: Waveform): Promise<void> {
  const stored = await chrome.storage.session.get(OVERLAY_TAB_KEY);
  const tabId = stored[OVERLAY_TAB_KEY] as number | undefined;
  if (tabId === undefined) return;
  try {
    await chrome.tabs.sendMessage(tabId, { type: "sc-shortcuts/overlay-state", state, waveform });
  } catch {
    // Tab navigated or closed; stop sending to it.
    await chrome.storage.session.remove(OVERLAY_TAB_KEY);
  }
}

/** Deliver to the overlay script, injecting it first when the page has none yet. */
async function sendToOverlay(tabId: number, message: OverlayShowMessage): Promise<void> {
  const delivered = async () => {
    try {
      const result = (await chrome.tabs.sendMessage(tabId, message)) as CommandResult | undefined;
      return result?.ok === true;
    } catch {
      return false;
    }
  };
  if (await delivered()) return;
  await chrome.scripting.executeScript({ target: { tabId }, files: [OVERLAY_SCRIPT] });
  if (!(await delivered())) throw new Error("overlay script did not answer");
}

async function onWaveform(_tabId: number, waveform: Waveform): Promise<void> {
  // Keyed by track, so ordering against state reports does not matter.
  const current = await loadState();
  await saveState({ ...current, waveforms: rememberWaveform(current.waveforms ?? {}, waveform) });
  if (current.nowPlaying?.trackKey === waveform.trackKey) {
    await updateOverlay(current.nowPlaying, waveform);
  }
}

/** Swap the toolbar icon for a variant with a small play/pause mark in the corner. */
async function setStateBadge(state: NowPlaying | null): Promise<void> {
  const variant = state ? (state.playing ? "playing" : "paused") : "";
  const suffix = variant ? `-${variant}` : "";
  await chrome.action.setIcon({
    path: { 16: `icon/16${suffix}.png`, 32: `icon/32${suffix}.png`, 48: `icon/48${suffix}.png` },
  });
  await chrome.action.setBadgeText({ text: "" });
  await chrome.action.setTitle({
    title: state ? `${state.title} — ${state.artist}` : "Shortcuts for SoundCloud",
  });
}
