// Smoke test pages + responsive layout against built dist/:
// mobile bottom nav 首页/复习/拼写/词典/我的 (no stats page, 已学词汇 is a
// home entry card) -> me
// profile + accordion settings rows -> desktop sidebar with bottom
// profile card + aligned hero home boxes.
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
await page.getByText("开始学习").waitFor({ timeout: 15000 });
check("mobile bottom nav", await page.getByRole("button", { name: /我的/ }).isVisible());
check("no stats nav/page", (await page.getByRole("button", { name: /统计/ }).count()) === 0);
check("spelling is a bottom tab", await page.getByRole("button", { name: /拼写练习/ }).isVisible());
check("dictionary is a bottom tab", await page.getByRole("button", { name: "词典", exact: true }).isVisible());
check("learned words home entry", await page.getByRole("button", { name: /已学词，查看已学的所有单词/ }).isVisible());

await page.getByRole("button", { name: /我的/ }).click();
await page.getByText("个人资料与设置").first().waitFor({ timeout: 5000 });
check("no profile eyebrow/subtitle",
  (await page.getByText("账户", { exact: true }).count()) === 0 &&
  (await page.getByText("管理你的学习偏好和账户信息。").count()) === 0);
check("settings row cards goal", await page.getByRole("button", { name: /每日目标 · 卡片数/ }).isVisible());
check("settings options collapsed", !(await page.getByRole("switch", { name: "音效" }).isVisible().catch(() => false)));
await page.getByRole("button", { name: /音效/ }).first().click();
await page.waitForTimeout(400);
check("sounds toggle slides out", await page.getByRole("switch", { name: "音效" }).isVisible());
await page.getByRole("button", { name: /每日目标 · 卡片数/ }).click();
await page.waitForTimeout(400);
check("accordion one open at a time", !(await page.getByRole("switch", { name: "音效" }).isVisible().catch(() => false)));
check("tone toggle hidden on JLPT", (await page.getByText("汉字声调颜色").count()) === 0);
check("no countdown setting", (await page.getByText("倒计时").count()) === 0);
check("no appearance setting row", (await page.getByText("外观", { exact: true }).count()) === 0);

// Desktop width: left sidebar + wide home column.
await page.setViewportSize({ width: 1280, height: 900 });
await page.getByRole("button", { name: /首页/ }).first().click();
await page.getByText("开始学习").waitFor({ timeout: 5000 });
check("desktop sidebar no stats", (await page.getByRole("button", { name: /统计/ }).count()) === 0);
check("sidebar spelling tab", await page.getByRole("button", { name: "拼写练习", exact: true }).isVisible());
// Spelling tab opens the setup sheet (pool/count/pick), then start
// shows card + input with a non-zero card box, then exit back home.
await page.getByRole("button", { name: "拼写练习", exact: true }).click();
await page.getByText("选择拼写内容").waitFor({ timeout: 10000 });
check("spelling setup pools", await page.getByRole("button", { name: /已学词/ }).isVisible());
check("spelling setup counts", await page.getByRole("button", { name: "全部", exact: true }).isVisible());
await page.getByRole("button", { name: /开始拼写/ }).click();
await page.locator("#spelling-input").waitFor({ timeout: 10000 });
check("spelling card shows", await page.getByText(/根据中文，写出日语/).isVisible());
const spellCard = await page.evaluate(() => {
  const r = document.querySelector(".study-card")?.getBoundingClientRect();
  return r ? { w: r.width, h: r.height } : null;
});
check("spelling card has size", !!spellCard && spellCard.w > 200 && spellCard.h > 200);
await page.getByRole("button", { name: /结束拼写练习|返回/ }).first().click();
await page.getByText("开始学习").waitFor({ timeout: 5000 });
check("sidebar dictionary tab", await page.getByRole("button", { name: "词典", exact: true }).isVisible());
// Dictionary: search within books, expand a result.
await page.getByRole("button", { name: "词典", exact: true }).click();
await page.getByPlaceholder(/搜索假名/).fill("おもいで");
await page.getByText("思い出").first().waitFor({ timeout: 10000 });
check("dictionary finds 思い出 by kana", await page.getByText("回忆").first().isVisible());
await page.getByRole("button", { name: /查看 思い出 的词典详情/ }).click();
check("dictionary detail page opens", await page.getByText(/この写真は/).isVisible());
check("dictionary detail back button", await page.getByRole("button", { name: /返回词典/ }).isVisible());
// Favourite star: toggles pressed + gold fill in dictionary rows.
const favStar = page.getByRole("button", { name: /收藏 思い出/ }).first();
await favStar.click();
check("dictionary star favourites", (await favStar.getAttribute("aria-pressed")) === "true");
check("star fills gold", await favStar.evaluate((el) => el.querySelector("svg")?.getAttribute("fill") === "#f5c518"));
await page.getByRole("button", { name: /返回词典/ }).click();
check("dictionary back preserves search", await page.getByPlaceholder(/搜索假名/).inputValue() === "おもいで");
await page.getByRole("button", { name: /首页/ }).filter({ visible: true }).first().click();
await page.getByText("开始学习").filter({ visible: true }).first().waitFor({ timeout: 5000 });
check("sidebar bottom profile card", await page.getByText("查看个人资料").isVisible());
check("no daily quote in sidebar", (await page.getByText("每日一言").count()) === 0);
// Home boxes aligned: weekly progress card vs right quick-entry column.
const align = await page.evaluate(() => {
  const left = document.querySelector('section[aria-label="本周学习进度"]')?.getBoundingClientRect();
  const right = document.querySelector('section[aria-label="开始学习"]')?.getBoundingClientRect();
  if (!left || !right) return null;
  return { top: Math.abs(left.top - right.top), bottom: Math.abs(left.bottom - right.bottom), height: Math.abs(left.height - right.height) };
});
check("home boxes aligned", !!align && align.top <= 1 && align.bottom <= 1 && align.height <= 1);
// Dark mode: page background covers below short content (no white band).
await page.getByRole("button", { name: /复习/ }).first().click();
await page.getByText("复习词汇").first().waitFor({ timeout: 5000 });
check("no review eyebrow/subtitle",
  (await page.getByText("记忆练习").count()) === 0 &&
  (await page.getByText(/把容易忘记的词再过一遍/).count()) === 0);
await page.getByRole("button", { name: "切换深色模式" }).click();
const darkBg = await page.evaluate(() => ({
  html: getComputedStyle(document.documentElement).backgroundColor,
  body: getComputedStyle(document.body).backgroundColor,
  theme: document.documentElement.dataset.theme,
}));
check("dark html/body bg", darkBg.theme === "dark" && darkBg.html === darkBg.body && darkBg.body !== "rgb(255, 255, 255)");
// Study card: fits one page, no internal scrollbar, flips only on tap.
await page.setViewportSize({ width: 390, height: 844 });
await page.getByRole("button", { name: /首页/ }).filter({ visible: true }).first().click();
await page.getByText("开始学习").filter({ visible: true }).first().click();
check("start sheet mode choice", await page.getByRole("button", { name: "无限模式" }).isVisible());
await page.getByRole("button", { name: "开始", exact: true }).click();
await page.waitForTimeout(6500);
const frontVisible = await page.getByText("点击查看答案").isVisible().catch(() => false);
check("card does not auto-flip (no timer)", frontVisible);
const cardFit = await page.evaluate(() => {
  const faces = [...document.querySelectorAll(".card-face")];
  return {
    faces: faces.length,
    noScroll: faces.every((f) => f.scrollHeight <= f.clientHeight + 1 && getComputedStyle(f).overflowY === "hidden"),
    pageScroll: document.documentElement.scrollHeight <= window.innerHeight + 1,
  };
});
check("card faces fit without scrollbar", cardFit.faces === 2 && cardFit.noScroll);
// Exact Figma flip: 1200px perspective, preserve-3d, 600ms
// cubic-bezier(0.2,0.75,0.25,1), backface hidden, no other card
// transform (no drag tilt/translate inline style).
const flipCss = await page.evaluate(() => {
  const card = document.querySelector(".study-card");
  const inner = document.querySelector(".card-flip");
  const face = document.querySelector(".card-face");
  const cs = getComputedStyle(inner);
  return {
    perspective: getComputedStyle(card).perspective,
    style: cs.transformStyle,
    duration: cs.transitionDuration,
    timing: cs.transitionTimingFunction,
    origin: cs.transformOrigin,
    backface: getComputedStyle(face).backfaceVisibility,
    inlineTransform: card.style.transform,
  };
});
check("exact Figma flip CSS",
  flipCss.perspective === "1200px" && flipCss.style === "preserve-3d" &&
  flipCss.duration === "0.6s" && flipCss.timing === "cubic-bezier(0.2, 0.75, 0.25, 1)" &&
  flipCss.backface === "hidden" && flipCss.inlineTransform === "");
// Card star toggles without flipping the card.
const cardStar = page.locator(".card-face-front .fav-star").first();
await cardStar.click();
check("card star toggles, no flip",
  (await cardStar.getAttribute("aria-pressed")) === "true" &&
  (await page.getByText("点击查看答案").isVisible().catch(() => false)));
check("study fits viewport", cardFit.pageScroll);
// Flip on tap, then grading buttons sit close under the card.
await page.locator(".study-card").click({ position: { x: 60, y: 200 } });
await page.waitForTimeout(700);
const gradeGap = await page.evaluate(() => {
  const card = document.querySelector(".study-card").getBoundingClientRect();
  const btn = [...document.querySelectorAll(".grade-btn")][0].getBoundingClientRect();
  return btn.top - card.bottom;
});
check("grading buttons close to card", gradeGap >= 0 && gradeGap <= 40);
// Buttons faded up staggered on reveal; hover fills own colour.
const gradeFx = await page.evaluate(() => {
  const btns = [...document.querySelectorAll(".grade-btn")];
  return {
    fadeUp: btns.every((b) => b.classList.contains("grade-fade-up")),
    delays: btns.map((b) => b.style.animationDelay),
  };
});
check("grading buttons fade up staggered",
  gradeFx.fadeUp && gradeFx.delays.join(",") === "0ms,45ms,90ms,135ms");
await page.locator(".grade-btn-unknown").hover();
await page.waitForTimeout(250);
const hoverBg = await page.evaluate(() =>
  getComputedStyle(document.querySelector(".grade-btn-unknown")).backgroundColor);
check("grading button hover colour", hoverBg === "rgb(248, 221, 210)");
// Grading flips the card on to the next card's front (edge leg first).
await page.locator(".grade-btn-known").click();
await page.waitForTimeout(120);
check("flip-to-next edge leg",
  await page.locator(".study-card.flip-to-next-edge").count() === 1);
await page.waitForTimeout(700);
check("next card front after flip",
  (await page.getByText("点击查看答案").isVisible().catch(() => false)) &&
  (await page.locator(".grade-btn-known").isDisabled()));
const mainWidth = await page.evaluate(() => document.querySelector("main")?.clientWidth ?? 0);
check("desktop wide column", mainWidth > 900 && mainWidth <= 1180);

check("no page errors", errors.length === 0);
if (errors.length) console.log(errors);
await browser.close();
server.close();
process.exit(failures ? 1 : 0);
