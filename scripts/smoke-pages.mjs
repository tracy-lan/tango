// Smoke test pages + responsive layout against built dist/:
// mobile bottom nav 首页/统计/我的 -> stats greeting/streak/ring/
// heatmap/word-of-day -> me profile+settings (cards goal, sounds,
// tone colours on HSK) -> desktop top nav + single-column home.
// Usage: bun run build && node scripts/smoke-pages.mjs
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
check("mobile bottom nav", await page.getByRole("button", { name: /统计/ }).isVisible());

await page.getByRole("button", { name: /统计/ }).click();
await page.getByText("学习统计").first().waitFor({ timeout: 5000 });
check("stats greeting", await page.getByText(/早上好|下午好|晚上好/).isVisible());
check("heatmap", await page.getByText("学习记录").isVisible());
check("word of day", await page.getByText("每日一词").isVisible());
check("words known", await page.getByText("已学单词").isVisible());

await page.getByRole("button", { name: /我的/ }).click();
await page.getByText("个人与设置").waitFor({ timeout: 5000 });
check("me settings cards goal", await page.getByText("每日目标 · 卡片数").isVisible());
check("sounds toggle", await page.getByRole("switch", { name: "音效" }).isVisible());
check("tone toggle hidden on JLPT", (await page.getByText("汉字声调颜色").count()) === 0);

// Desktop width: top nav + single centred home column (no right aside).
await page.setViewportSize({ width: 1280, height: 900 });
await page.getByRole("button", { name: /首页/ }).first().click();
await page.getByText("开始背词").waitFor({ timeout: 5000 });
check("desktop top nav stats", await page.getByRole("button", { name: /统计/ }).first().isVisible());
check("desktop home has no word of day aside", (await page.getByText("每日一词").count()) === 0);
const mainWidth = await page.evaluate(() => document.querySelector("main")?.clientWidth ?? 0);
check("desktop centred column", mainWidth > 700 && mainWidth <= 880);

check("no page errors", errors.length === 0);
if (errors.length) console.log(errors);
await browser.close();
server.close();
process.exit(failures ? 1 : 0);
