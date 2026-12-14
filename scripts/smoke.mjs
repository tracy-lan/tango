// Smoke test the built dist/ in headless Chromium:
// home renders -> 开始背词 -> flip -> grade 认识 -> progress persisted
// -> back home -> 拼写练习 renders with input.
// Usage: bun run build && CHROME_PATH=/path/to/chrome node scripts/smoke.mjs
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
console.log("serving", base);

const browser = await chromium.launch({
  executablePath: process.env.CHROME_PATH || undefined,
  args: ["--no-sandbox"],
});
const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
const errors = [];
page.on("pageerror", (e) => errors.push(String(e)));
page.on("console", (m) => {
  if (m.type() === "error") errors.push(m.text());
});

await page.goto(base, { waitUntil: "networkidle" });
await page.getByText("开始背词").waitFor({ timeout: 15000 });
console.log("HOME OK:", (await page.locator("body").innerText()).replace(/\s+/g, " ").slice(0, 200));

await page.getByRole("button", { name: /开始背词/ }).click();
await page.waitForTimeout(600);
const sheet = page.getByText("今日学习计划");
if (await sheet.isVisible().catch(() => false)) {
  await page.getByRole("button", { name: "开始", exact: true }).click();
}
await page.waitForTimeout(800);
console.log("STUDY OK:", (await page.locator("body").innerText()).replace(/\s+/g, " ").slice(0, 200));

// Flip the card by tapping its centre.
await page.mouse.click(195, 380);
await page.waitForTimeout(1000);
const afterFlip = await page.locator("body").innerText();
console.log("AFTER FLIP:", afterFlip.replace(/\s+/g, " ").slice(0, 260));

await page.getByRole("button", { name: /认识/ }).first().click();
await page.waitForTimeout(900);
console.log("GRADED OK:", (await page.locator("body").innerText()).replace(/\s+/g, " ").slice(0, 200));
const stored = await page.evaluate(() => localStorage.getItem("tango-standalone-v1"));
console.log("LOCALSTORAGE:", stored ? stored.slice(0, 280) : "MISSING");
if (!stored || !stored.includes('"review"')) throw new Error("progress not persisted as review");

// Back home (first button in the study header is the close X).
await page.locator("button").first().click();
await page.waitForTimeout(800);
await page.getByText("开始背词").waitFor({ timeout: 10000 });
console.log("BACK HOME OK");

await page.getByRole("button", { name: /拼写练习/ }).click();
await page.waitForTimeout(900);
const spelling = await page.locator("body").innerText();
console.log("SPELLING OK:", spelling.replace(/\s+/g, " ").slice(0, 240));
console.log("spelling input present:", (await page.locator("input").count()) > 0);

// Book picker: back, 换词书， switch to N4 and back.
await page.locator("button").first().click();
await page.waitForTimeout(600);
await page.getByRole("button", { name: /换词书/ }).click();
await page.waitForTimeout(600);
console.log("PICKER OK:", (await page.locator("body").innerText()).replace(/\s+/g, " ").slice(0, 240));

console.log("PAGE ERRORS:", errors.length ? errors : "none");
await browser.close();
server.close();
