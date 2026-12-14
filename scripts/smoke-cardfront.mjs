// Smoke test card-front display checkboxes against built dist/:
// only the current book direction's section renders (JLPT -> JA,
// HSK -> ZH) -> uncheck romaji + pronunciation (JA) -> persisted in
// store (both directions kept) -> deck front has no romaji line / no
// speaker -> back still complete. Also guard: last text disabled.
// Usage: bun run build && node scripts/smoke-cardfront.mjs
import { chromium } from "playwright-core";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "dist");
const server = createServer(async (req, res) => {
  const path = req.url === "/" ? "/index.html" : req.url.split("?")[0];
  try {
    const data = await readFile(join(root, path));
    const type = path.endsWith(".js")
      ? "text/javascript"
      : path.endsWith(".css")
        ? "text/css"
        : path.endsWith(".webp")
          ? "image/webp"
          : "text/html";
    res.writeHead(200, { "content-type": type });
    res.end(data);
  } catch {
    res.writeHead(404);
    res.end("nf");
  }
});
await new Promise((r) => server.listen(0, r));
const base = `http://localhost:${server.address().port}/`;
let failures = 0;
const check = (name, cond) => {
  console.log(cond ? "OK  " : "FAIL", name);
  if (!cond) failures++;
};

const browser = await chromium.launch({
  executablePath: process.env.CHROME_PATH || "/opt/meta-chromium/chrome",
  args: ["--no-sandbox"],
});
const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
const errors = [];
page.on("pageerror", (e) => errors.push(String(e)));

await page.goto(base, { waitUntil: "networkidle" });
await page.getByText("开始背词").waitFor({ timeout: 15000 });

// Gear opens the Me page with settings sections.
await page.getByRole("button", { name: "打开设置" }).click();
await page.getByText("日语卡片正面").waitFor({ timeout: 5000 });
check("JA section", await page.getByText("日语卡片正面").isVisible());
check("ZH section hidden on JLPT book", (await page.getByText("中文卡片正面").count()) === 0);

const boxes = page.locator('input[type="checkbox"]');
check("3 checkboxes", (await boxes.count()) === 3);
check("all default checked", await boxes.evaluateAll((els) => els.every((e) => e.checked)));

// Order: JA kana, pronunciation, romaji.
await boxes.nth(2).click(); // romaji off
await page.waitForTimeout(400);
await boxes.nth(1).click(); // JA pronunciation off
await page.waitForTimeout(400);
check("kana disabled as last text", await boxes.nth(0).isDisabled());
const stored = JSON.parse(await page.evaluate(() => localStorage.getItem("tango-standalone-v1")));
check(
  "persisted cardFront",
  stored.settings.cardFront.ja.romaji === false &&
    stored.settings.cardFront.ja.pronunciation === false &&
    stored.settings.cardFront.ja.kana === true &&
    stored.settings.cardFront.zh.hanzi === true,
);

// Close settings, start deck.
await page.getByRole("button", { name: "关闭设置" }).click();
await page.waitForTimeout(300);
await page.getByRole("button", { name: /开始背词/ }).click();
await page.waitForTimeout(800);
const sheet = page.getByText("今日学习计划");
if (await sheet.isVisible().catch(() => false)) {
  await page.getByRole("button", { name: "开始", exact: true }).click();
  await page.waitForTimeout(800);
}
const front = page.locator(".card-face-front");
check("front visible", await front.isVisible());
check("front speaker hidden, no shuffle", (await front.locator("button").count()) === 0);
const frontText = await front.innerText();
console.log("FRONT:", frontText.replace(/\s+/g, " ").slice(0, 160));

// Flip: back must still show speaker + romaji-bearing pronunciation line.
await page.mouse.click(195, 380);
await page.waitForTimeout(1000);
const back = page.locator(".card-face-back");
check("back speaker present", (await back.locator("button").count()) >= 2);
console.log("BACK:", (await back.innerText()).replace(/\s+/g, " ").slice(0, 200));

// Switch current book to HSK: only ZH section shows, JA choices kept.
await page.evaluate(() => {
  const s = JSON.parse(localStorage.getItem("tango-standalone-v1"));
  s.settings.currentBook = "HSK1";
  localStorage.setItem("tango-standalone-v1", JSON.stringify(s));
});
await page.goto(base, { waitUntil: "networkidle" });
await page.getByText("开始背词").waitFor({ timeout: 15000 });
await page.getByRole("button", { name: "打开设置" }).click();
await page.getByText("中文卡片正面").waitFor({ timeout: 5000 });
check("ZH section on HSK book", await page.getByText("中文卡片正面").isVisible());
check("JA section hidden on HSK book", (await page.getByText("日语卡片正面").count()) === 0);
check("3 ZH checkboxes", (await page.locator('input[type="checkbox"]').count()) === 3);
const stored2 = JSON.parse(await page.evaluate(() => localStorage.getItem("tango-standalone-v1")));
check("JA choices retained", stored2.settings.cardFront.ja.romaji === false);

check("no page errors", errors.length === 0);
if (errors.length) console.log(errors);
await browser.close();
server.close();
process.exit(failures ? 1 : 0);
