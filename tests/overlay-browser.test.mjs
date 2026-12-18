import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";

const overlayScript = fileURLToPath(
  new URL("../.output/chrome-mv3/content-scripts/overlay.js", import.meta.url),
);

test("the built overlay only intercepts page clicks while visible", async (t) => {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 800, height: 600 } });
  page.setDefaultTimeout(5000);
  await page.clock.install({ time: 0 });
  await page.clock.pauseAt(1000);
  await page.setContent(`
    <button id="page-action" style="position:fixed;right:0;bottom:0;width:360px;height:140px">
      Page action
    </button>
  `);
  await page.evaluate(() => {
    window.pageClicks = 0;
    window.commands = [];
    document.querySelector("#page-action").addEventListener("click", () => window.pageClicks++);
    window.chrome = {
      runtime: {
        onMessage: {
          addListener(listener) {
            window.overlayMessage = listener;
          },
        },
        async sendMessage(message) {
          window.commands.push(message);
        },
      },
    };
  });
  await page.addScriptTag({ path: overlayScript });

  const show = (closeAfter = 0) => page.evaluate((closeAfter) => {
    window.overlayMessage({
      type: "sc-shortcuts/overlay-show",
      closeAfter,
      state: {
        trackKey: "/artist/track", title: "Track", artist: "Artist", playing: false,
        trackUrl: "https://soundcloud.com/artist/track", position: 10, duration: 120,
        liked: false, updatedAt: Date.now(),
      },
    }, null, () => {});
  }, closeAfter);

  const host = page.locator("#sc-shortcuts-now-playing");
  const play = host.locator(".play");
  const clickThrough = async (x, y, expectedClicks, phase) => {
    await page.mouse.click(x, y);
    assert.equal(await page.evaluate(() => window.pageClicks), expectedClicks, phase);
    assert.equal(await page.evaluate(() => window.commands.length), 2, phase);
  };

  await show();
  await page.clock.runFor(32);
  await play.click();
  await host.locator("canvas").click();
  const commands = await page.evaluate(() => window.commands);
  assert.equal(commands[0].command, "play-pause");
  assert.ok(commands[1].seekTo > 0.45 && commands[1].seekTo < 0.55);
  assert.equal(await page.evaluate(() => window.pageClicks), 0);

  // Click the same spot where the play control sits while the card fades away.
  const { x, y, width, height } = await play.boundingBox();
  const playX = x + width / 2;
  const playY = y + height / 2;
  await host.getByRole("button", { name: "Dismiss" }).click();
  await clickThrough(playX, playY, 1, "click immediately after dismissal");
  await page.clock.runFor(250);
  await clickThrough(playX, playY, 2, "click after the fade finishes");

  // A site rule can override the browser's default display for [hidden].
  await page.addStyleTag({
    content: "#sc-shortcuts-now-playing { display: block !important; pointer-events: auto !important; }",
  });
  assert.equal(await host.evaluate((element) => getComputedStyle(element).display), "none");
  await clickThrough(playX, playY + 12, 3, "click when the page sets its own display rule");

  await show(1);
  await page.mouse.move(0, 0);
  await page.clock.runFor(32);
  assert.equal(await host.locator(".card.visible").count(), 1);
  await page.clock.runFor(1018);
  await clickThrough(playX, playY, 4, "click during the automatic fade");
});
