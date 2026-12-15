// An episode whose chapters are in a Podcast Index chapters file
// (podcast:chapters), read through the server (PROTOCOL §13): the player
// shows the Chapters button, the list has the file's chapters, and the
// position bar is split at each chapter's start (ChapterSeekBar); dragging it
// raises the chapter under the thumb and shows its title and time above.
import { expect, test, type Locator, type Page } from "@playwright/test";
import { startServer, type RunningServer } from "./support/server.ts";
import { notNow } from "./support/offer.ts";
import { startPublisher, type Publisher } from "./support/player.ts";

const plain = "Episode without chapters";
const title = "Chapter file episode";
const closing = "Closing thoughts on restoring the old railway station and what the next generation of volunteers can learn from the people who built it";
const file = {
  version: "1.2.0",
  chapters: [
    { startTime: 0, title: "Opening" },
    { startTime: 60, title: "Middle part", url: "https://example.com/middle" },
    { startTime: 180, title: closing },
  ],
};

let server: RunningServer;
let publisher: Publisher;
let page: Page;

test.beforeAll(async ({ browser }) => {
  server = await startServer();
  publisher = await startPublisher("Chapters Show", [{ title: plain, seconds: 120 }, { title, seconds: 300, chapterFile: file }]);
  page = await (await browser.newContext({ ignoreHTTPSErrors: true })).newPage();
  await page.goto(server.base + "/");
  await page.getByLabel("Setup code").fill(server.setupCode);
  await page.getByLabel("Username").fill("chapters");
  await page.getByLabel("Password").fill("chapters account password");
  await page.getByRole("button", { name: "Create account" }).click();
  await expect(page.locator("nav.drawer")).toBeVisible();
  await notNow(page);
  await page.goto(server.base + "/add");
  await page.getByLabel("Add podcast by RSS address").fill(publisher.feedURL);
  await page.getByRole("button", { name: "Episodes preview" }).click();
  await page.getByRole("button", { name: "Subscribe", exact: true }).click();
  await pauseEpisode(title);
});

test.afterAll(async () => {
  await page?.context().close();
  await publisher?.stop();
  await server?.stop();
});

const bar = () => page.locator(".player-bar");
const audioTime = () => page.evaluate(() => Math.round(document.querySelector("audio")!.currentTime * 1000));

async function pauseEpisode(name: string) {
  let id = "";
  await expect
    .poll(async () => {
      id = await page.evaluate(async (name) => {
        const { items } = await (await fetch("/v1/read/episodes?limit=5")).json();
        return items?.find((e: { title: string }) => e.title === name)?.episode_id ?? "";
      }, name);
      return id;
    }, { timeout: 70_000 })
    .not.toBe("");
  await page.evaluate((u) => {
    history.pushState(null, "", u);
    dispatchEvent(new PopStateEvent("popstate"));
  }, `/episode/${encodeURIComponent(id)}`);
  await expect(page.getByRole("heading", { name })).toBeVisible();
  await page.locator(".episode-buttons").getByRole("button", { name: "Stream" }).click();
  await bar().getByRole("button", { name: "Pause" }).click();
  await expect(bar().getByRole("button", { name: "Play", exact: true })).toBeVisible();
}

test("a chapters file gives the Chapters button, the list and the position bar's chapter marks", async () => {
  await bar().locator(".player-bar-open").click();
  const d = page.getByRole("dialog", { name: title });

  // The list is the file's chapters.
  await d.getByRole("button", { name: "Chapters" }).click();
  const list = page.getByRole("dialog", { name: "Chapters" });
  await expect(list.locator(".chapter-title")).toHaveText(["Opening", "Middle part", closing]);
  await expect(list.getByRole("link", { name: "https://example.com/middle" })).toBeVisible();
  await expect(list.getByRole("button", { name: "Refresh" })).toBeVisible(); // ChaptersFragment's, for a chapters file
  await list.getByRole("button", { name: "Close" }).click();

  // Check the wide window's bar, then drag in a phone-width player.
  await expect(bar().locator(".seek-bar .seek-layer").first().locator("span")).toHaveCount(4);
  const original = page.viewportSize()!;
  await page.setViewportSize({ width: 360, height: 740 });
  // The position bar: a segment before the first chapter (empty here), then one per chapter, split at 20 % and 60 %.
  const seek = d.locator(".seek-bar");
  const segments = seek.locator(".seek-layer").first().locator("span");
  await expect(segments).toHaveCount(4);
  const track = (await seek.locator(".seek-track").boundingBox())!;
  const boxes = await segments.evaluateAll((spans) => spans.map((s) => s.getBoundingClientRect()).map((r) => ({ left: r.left, right: r.right, width: r.width })));
  expect(boxes[0]!.width).toBe(0);
  for (const [i, at] of [[2, 0.2], [3, 0.6]] as const) {
    expect(Math.abs(boxes[i]!.left - (track.x + at * track.width))).toBeLessThan(1);
    expect(boxes[i]!.left - boxes[i - 1]!.right, "a visible divider before each chapter").toBeGreaterThanOrEqual(1.5);
  }

  // Dragging to 70 %: the last chapter is raised, its title and the time show above, and the drop seeks there.
  const slider = d.getByRole("slider", { name: "Position" });
  const box = (await slider.boundingBox())!;
  const y = box.y + box.height / 2;
  // Pressed on the track away from the thumb (a press on the thumb drags it with the press's offset).
  await page.mouse.move(track.x + 0.5 * track.width, y);
  await page.mouse.down();
  await page.mouse.move(track.x + 0.7 * track.width, y, { steps: 5 });
  await expect(seek).toHaveClass(/raised/);
  await expect(segments.nth(3)).toHaveClass("current");
  const card = seek.locator(".seek-card");
  const chapter = card.getByText(closing, { exact: true });
  await expect(chapter).toBeVisible();
  expect(await chapter.evaluate((el) => el.scrollHeight <= el.clientHeight + 1), "the entire chapter title fits").toBe(true);
  await expect(card).toContainText(/00:03:(29|30|31)$/);
  await expect(slider).toHaveAttribute("aria-valuetext", new RegExp(`, ${closing}$`));
  await page.mouse.up();
  await expect(seek.locator(".seek-card")).toHaveCount(0);
  await expect(seek).not.toHaveClass(/raised/);
  await expect.poll(audioTime).toBeGreaterThan(208_000);
  expect(await audioTime()).toBeLessThan(212_000);
  await expect(d.locator(".player-elapsed")).toHaveText(/^00:03:(29|30|31)$/);
  await page.keyboard.press("Escape");
  await page.setViewportSize(original);
});

test("arrows jump ten seconds once per press on the page and both position sliders, including in RTL", async () => {
  const slider = bar().getByRole("slider", { name: "Position" });
  await slider.fill("50000");
  await expect.poll(audioTime).toBe(50_000);
  await bar().locator(".player-bar-open").focus();
  await page.keyboard.press("ArrowRight");
  await expect.poll(audioTime).toBe(60_000);
  await slider.focus();
  await page.keyboard.down("ArrowLeft");
  await page.keyboard.down("ArrowLeft"); // auto-repeat
  await page.keyboard.up("ArrowLeft");
  await expect.poll(audioTime).toBe(50_000);

  await page.evaluate(() => (document.documentElement.dir = "rtl"));
  await bar().locator(".player-bar-open").click();
  const d = page.getByRole("dialog", { name: title });
  const full = d.getByRole("slider", { name: "Position" });
  await full.press("ArrowRight");
  await expect.poll(audioTime).toBe(60_000);
  await expect(full).toHaveAttribute("aria-valuetext", /, Middle part$/);
  await d.getByRole("button", { name: "Playback speed" }).click();
  const speed = page.locator(".speed-dialog").getByRole("slider");
  const rate = Number(await speed.inputValue());
  await speed.press("ArrowRight");
  expect(Number(await speed.inputValue())).toBeGreaterThan(rate);
  await page.keyboard.press("Escape");
  await expect(speed).not.toBeVisible();
  await full.press("ArrowLeft");
  await expect.poll(audioTime).toBe(50_000);
  await page.keyboard.press("Escape");
  await page.evaluate(() => (document.documentElement.dir = "ltr"));
});

async function preview(container: Locator, fraction: number, text: RegExp) {
  const before = await audioTime();
  const box = (await container.locator(".seek-track").boundingBox())!;
  const x = box.x + fraction * box.width;
  await page.mouse.move(x, box.y + box.height / 2);
  const card = container.locator(".seek-card");
  await expect(card).toHaveText(text);
  const r = (await card.boundingBox())!;
  expect(r.x).toBeGreaterThanOrEqual(0);
  expect(r.x + r.width).toBeLessThanOrEqual(page.viewportSize()!.width);
  expect(x).toBeGreaterThanOrEqual(r.x - 10);
  expect(x).toBeLessThanOrEqual(r.x + r.width + 10);
  expect(r.y + r.height).toBeLessThanOrEqual(box.y);
  await page.mouse.move(0, 0);
  await expect(card).not.toBeVisible();
  expect(await audioTime()).toBe(before);
}

test("hover previews the chapter at the pointer on both bars without seeking", async () => {
  await page.setViewportSize({ width: 1600, height: 800 });
  await bar().getByRole("slider", { name: "Position" }).fill("20000");
  await expect.poll(audioTime).toBe(20_000);
  await preview(bar(), 0.5, /^Middle part\s*00:02:(29|30|31)$/);
  await bar().locator(".player-bar-open").click();
  const d = page.getByRole("dialog", { name: title });
  await page.setViewportSize({ width: 360, height: 740 });
  await page.evaluate(() => (document.documentElement.dir = "rtl"));
  await preview(d, 0.99, /^Closing thoughts.*00:04:5[5-8]$/);
  await preview(d, 0.01, /^Opening\s*00:00:0[1-4]$/);
  await expect(d.getByRole("slider", { name: "Position" })).toHaveAttribute("aria-valuetext", /, Opening$/);
  await page.keyboard.press("Escape");
});

test("hover without chapters shows just the time", async () => {
  await page.setViewportSize({ width: 1600, height: 800 });
  await pauseEpisode(plain);
  await preview(bar(), 0.5, /^00:0(0:59|1:0[01])$/);
});
