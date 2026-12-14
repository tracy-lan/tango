// Smoke test both UI languages and both learning directions in
// headless Chromium against the built dist/:
//   zh UI + JLPT home -> switch to 日本語 in settings -> book picker
//   JLPT/HSK sections -> select HSK1 -> HSK deck (hanzi+pinyin front,
//   Japanese meaning back, grade persists) -> spelling by pinyin.
// Usage: bun run build && node scripts/smoke-i18n.mjs
// CHROME_PATH overrides the Chromium binary.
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

async function newPage(seedStore) {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  if (seedStore) {
    await page.addInitScript((store) => {
      localStorage.setItem("tango-standalone-v1", JSON.stringify(store));
    }, seedStore);
  }
  await page.goto(base, { waitUntil: "networkidle" });
  await page.waitForTimeout(700);
  return { context, page, errors };
}
const bodyText = async (page) =>
  (await page.locator("body").innerText()).replace(/\s+/g, " ");

// 1) Default Chinese UI + JLPT, switch to Japanese, pick HSK1.
{
  const { context, page, errors } = await newPage(null);
  let text = await bodyText(page);
  check("zh home 开始背词", text.includes("开始背词"));
  check("zh home JLPT N3 单词书", text.includes("JLPT N3 单词书"));
  check("zh tiles", ["拼写练习", "已学词", "错词本"].every((s) => text.includes(s)));
  await page.getByRole("button", { name: "打开设置" }).click();
  await page.waitForTimeout(300);
  text = await bodyText(page);
  check("settings 界面语言", text.includes("界面语言"));
  await page.getByRole("button", { name: "日本語" }).click();
  await page.waitForTimeout(500);
  text = await bodyText(page);
  check("ja settings 表示言語/外観/1日の目標",
    text.includes("表示言語") && text.includes("外観") && text.includes("1日の目標"));
  await page.getByRole("button", { name: "設定を閉じる" }).click();
  await page.waitForTimeout(300);
  text = await bodyText(page);
  check("ja home 学習スタート", text.includes("学習スタート"));
  check("ja home JLPT N3 単語帳", text.includes("JLPT N3 単語帳"));
  check("ja tiles", text.includes("スペリング練習") && text.includes("苦手単語帳"));
  await page.getByRole("button", { name: /単語帳を変更/ }).first().click();
  await page.waitForTimeout(300);
  text = await bodyText(page);
  check("picker JLPT section", text.includes("日本語を学ぶ · JLPT"));
  check("picker HSK section", text.includes("中国語を学ぶ · HSK"));
  check("picker HSK 1 300", text.includes("HSK 1 単語帳") && text.includes("300"));
  check("picker HSK 6 1809", text.includes("HSK 6 単語帳") && text.includes("1,809"));
  check("picker attribution", text.includes("hsk3-vocabulary") && text.includes("Hanbi"));
  await page.getByRole("button", { name: /HSK 1 単語帳/ }).click();
  await page.waitForTimeout(700);
  text = await bodyText(page);
  check("home HSK 1 単語帳", text.includes("HSK 1 単語帳"));
  check("spelling sub 日本語→中国語", text.includes("日本語→中国語"));
  const store = await page.evaluate(() =>
    JSON.parse(localStorage.getItem("tango-standalone-v1")),
  );
  check("persisted language ja + book HSK1",
    store.settings.language === "ja" && store.settings.currentBook === "HSK1");
  check("no page errors (switch)", errors.length === 0);
  if (errors.length) console.log(errors);
  await context.close();
}

// 2) HSK deck: front hanzi+pinyin, flip to Japanese meaning, grade.
{
  const seed = {
    settings: { dailyGoal: 5, countdownSeconds: 0, appearance: "light", currentBook: "HSK1", language: "ja" },
    progress: {},
    studyDays: {},
  };
  const { context, page, errors } = await newPage(seed);
  await page.getByRole("button", { name: /学習スタート/ }).click();
  await page.waitForTimeout(700);
  let text = await bodyText(page);
  check("deck front hanzi 爱 + pinyin ài", text.includes("爱") && text.includes("ài"));
  check("deck chip 新単語 HSK 1", text.includes("新単語") && text.includes("HSK 1"));
  await page.locator(".study-card").click({ position: { x: 150, y: 300 } });
  await page.waitForTimeout(900);
  text = await bodyText(page);
  check("deck back Japanese meaning", text.includes("愛する"));
  check("deck back example zh+ja",
    text.includes("我爱我的家人") && text.includes("家族を愛しています"));
  check("grade buttons ja",
    ["わからない", "あいまい", "わかる", "覚えた"].every((s) => text.includes(s)));
  await page.getByRole("button", { name: /^わかる/ }).click();
  await page.waitForTimeout(900);
  const store = await page.evaluate(() =>
    JSON.parse(localStorage.getItem("tango-standalone-v1")),
  );
  check("grade persisted HSK1:1 review", store.progress["HSK1:1"]?.state === "review");
  check("no page errors (HSK deck)", errors.length === 0);
  if (errors.length) console.log(errors);
  await context.close();
}

// 3) HSK spelling: Japanese prompt, answer by toneless pinyin.
{
  const today = new Date().toISOString().slice(0, 10);
  const seed = {
    settings: { dailyGoal: 20, countdownSeconds: 0, appearance: "light", currentBook: "HSK1", language: "ja" },
    progress: {
      "HSK1:1": {
        book: "HSK1", state: "learning", stage: 0,
        dueAt: new Date(Date.now() - 1000).toISOString(),
        lastReviewedAt: new Date().toISOString(),
        knownCount: 0, unknownCount: 1, fuzzyCount: 0,
        unlockedDay: today, quotaDay: today, skippedDay: null,
      },
    },
    studyDays: {},
  };
  const { context, page, errors } = await newPage(seed);
  await page.getByRole("button", { name: /スペリング練習/ }).click();
  await page.waitForTimeout(600);
  let text = await bodyText(page);
  check("spelling prompt ja", text.includes("日本語を見て中国語を書く"));
  check("spelling meaning 愛する", text.includes("愛する"));
  await page.locator("#spelling-input").fill("ai");
  await page.waitForTimeout(900);
  text = await bodyText(page);
  check("spelling pinyin accepted", text.includes("正解") && text.includes("爱") && text.includes("ài"));
  check("no page errors (HSK spelling)", errors.length === 0);
  if (errors.length) console.log(errors);
  await context.close();
}

// 4) JLPT deck still works in Chinese UI (regression).
{
  const seed = {
    settings: { dailyGoal: 5, countdownSeconds: 0, appearance: "light", currentBook: "N5", language: "zh" },
    progress: {},
    studyDays: {},
  };
  const { context, page, errors } = await newPage(seed);
  await page.getByRole("button", { name: /开始背词/ }).click();
  await page.waitForTimeout(700);
  await page.locator(".study-card").click({ position: { x: 150, y: 300 } });
  await page.waitForTimeout(900);
  const text = await bodyText(page);
  check("JLPT grade buttons zh",
    ["不认识", "模糊", "认识", "已掌握"].every((s) => text.includes(s)));
  check("no page errors (JLPT deck)", errors.length === 0);
  if (errors.length) console.log(errors);
  await context.close();
}

await browser.close();
server.close();
console.log(failures === 0 ? "ALL SMOKE OK" : `${failures} FAILURES`);
process.exit(failures ? 1 : 0);
