// Logic test for src/conjugation.ts.
// Run: bun scripts/test-conjugation.mjs   (or: node scripts/test-conjugation.mjs)
import assert from "node:assert/strict";
import { parseVerb, conjugateVerb, adjectiveForms } from "../src/conjugation.ts";

let checks = 0;
const eq = (actual, expected, label) => {
  assert.deepEqual(actual, expected, label);
  checks++;
};

/** Conjugate and return { formLabel: [kana, kanji] }. */
function verb(headword, reading, pos) {
  const info = parseVerb(pos, headword, reading);
  assert.ok(info, `parseVerb ${headword} ${pos}`);
  const forms = conjugateVerb(headword, reading, info);
  eq(
    forms.map((f) => f.form),
    ["辞書形", "ます形", "て形", "た形", "ない形", "ば形", "意志形", "可能形", "受身形", "使役形"],
    `${headword} form order`,
  );
  return { info, by: Object.fromEntries(forms.map((f) => [f.form, [f.kana, f.kanji]])) };
}

function adj(headword, reading, pos) {
  const forms = adjectiveForms(headword, reading, pos);
  assert.ok(forms, `adjectiveForms ${headword} ${pos}`);
  eq(
    forms.map((f) => f.form),
    ["辞書形", "です形", "ない形", "た形", "て形", "ば形"],
    `${headword} adj form order`,
  );
  return Object.fromEntries(forms.map((f) => [f.form, [f.kana, f.kanji]]));
}

// --- Required samples -------------------------------------------------------

// 書く 他動1 (godan transitive, く -> いて)
{
  const { info, by } = verb("書く", "かく", "他動1");
  eq(info, { kind: "godan", transitivity: "transitive", nounSuru: false }, "書く info");
  eq(by["辞書形"], ["かく", "書く"], "書く dict");
  eq(by["ます形"], ["かきます", "書きます"], "書く masu");
  eq(by["て形"], ["かいて", "書いて"], "書く te");
  eq(by["た形"], ["かいた", "書いた"], "書く ta");
  eq(by["ない形"], ["かかない", "書かない"], "書く nai");
  eq(by["ば形"], ["かけば", "書けば"], "書く ba");
  eq(by["意志形"], ["かこう", "書こう"], "書く volitional");
  eq(by["可能形"], ["かける", "書ける"], "書く potential");
  eq(by["受身形"], ["かかれる", "書かれる"], "書く passive");
  eq(by["使役形"], ["かかせる", "書かせる"], "書く causative");
}

// 食べる 他動2 (ichidan)
{
  const { info, by } = verb("食べる", "たべる", "他動2");
  eq(info, { kind: "ichidan", transitivity: "transitive", nounSuru: false }, "食べる info");
  eq(by["ます形"], ["たべます", "食べます"], "食べる masu");
  eq(by["て形"], ["たべて", "食べて"], "食べる te");
  eq(by["た形"], ["たべた", "食べた"], "食べる ta");
  eq(by["ない形"], ["たべない", "食べない"], "食べる nai");
  eq(by["ば形"], ["たべれば", "食べれば"], "食べる ba");
  eq(by["意志形"], ["たべよう", "食べよう"], "食べる volitional");
  eq(by["可能形"], ["たべられる", "食べられる"], "食べる potential");
  eq(by["受身形"], ["たべられる", "食べられる"], "食べる passive");
  eq(by["使役形"], ["たべさせる", "食べさせる"], "食べる causative");
}

// する 自他動3 (bare suru, potential is suppletive できる)
{
  const { info, by } = verb("する", "する", "自他動3");
  eq(info, { kind: "suru", transitivity: "both", nounSuru: false }, "する info");
  eq(by["辞書形"], ["する", "する"], "する dict");
  eq(by["ます形"], ["します", "します"], "する masu");
  eq(by["て形"], ["して", "して"], "する te");
  eq(by["た形"], ["した", "した"], "する ta");
  eq(by["ない形"], ["しない", "しない"], "する nai");
  eq(by["ば形"], ["すれば", "すれば"], "する ba");
  eq(by["意志形"], ["しよう", "しよう"], "する volitional");
  eq(by["可能形"], ["できる", "できる"], "する potential");
  eq(by["受身形"], ["される", "される"], "する passive");
  eq(by["使役形"], ["させる", "させる"], "する causative");
}

// 来る 自動3・補動 (kuru stem-vowel changes)
{
  const { info, by } = verb("来る", "くる", "自動3・補動");
  eq(info, { kind: "kuru", transitivity: "intransitive", nounSuru: false }, "来る info");
  eq(by["辞書形"], ["くる", "来る"], "来る dict");
  eq(by["ます形"], ["きます", "来ます"], "来る masu");
  eq(by["て形"], ["きて", "来て"], "来る te");
  eq(by["た形"], ["きた", "来た"], "来る ta");
  eq(by["ない形"], ["こない", "来ない"], "来る nai");
  eq(by["ば形"], ["くれば", "来れば"], "来る ba");
  eq(by["意志形"], ["こよう", "来よう"], "来る volitional");
  eq(by["可能形"], ["こられる", "来られる"], "来る potential");
  eq(by["受身形"], ["こられる", "来られる"], "来る passive");
  eq(by["使役形"], ["こさせる", "来させる"], "来る causative");
}

// 勉強 名・他動3 (noun + suru)
{
  const { info, by } = verb("勉強", "べんきょう", "名・他動3");
  eq(info, { kind: "suru", transitivity: "transitive", nounSuru: true }, "勉強 info");
  eq(by["辞書形"], ["べんきょうする", "勉強する"], "勉強 dict");
  eq(by["ます形"], ["べんきょうします", "勉強します"], "勉強 masu");
  eq(by["て形"], ["べんきょうして", "勉強して"], "勉強 te");
  eq(by["ない形"], ["べんきょうしない", "勉強しない"], "勉強 nai");
  eq(by["可能形"], ["べんきょうできる", "勉強できる"], "勉強 potential");
  eq(by["受身形"], ["べんきょうされる", "勉強される"], "勉強 passive");
  eq(by["使役形"], ["べんきょうさせる", "勉強させる"], "勉強 causative");
}

// 行く 自動1 (て/た exception いって/いった)
{
  const { info, by } = verb("行く", "いく", "自動1");
  eq(info, { kind: "godan", transitivity: "intransitive", nounSuru: false }, "行く info");
  eq(by["ます形"], ["いきます", "行きます"], "行く masu");
  eq(by["て形"], ["いって", "行って"], "行く te");
  eq(by["た形"], ["いった", "行った"], "行く ta");
  eq(by["ない形"], ["いかない", "行かない"], "行く nai");
}

// 高い イ形
{
  const by = adj("高い", "たかい", "イ形");
  eq(by["辞書形"], ["たかい", "高い"], "高い dict");
  eq(by["です形"], ["たかいです", "高いです"], "高い desu");
  eq(by["ない形"], ["たかくない", "高くない"], "高い nai");
  eq(by["た形"], ["たかかった", "高かった"], "高い ta");
  eq(by["て形"], ["たかくて", "高くて"], "高い te");
  eq(by["ば形"], ["たかければ", "高ければ"], "高い ba");
}

// 静か ナ形
{
  const by = adj("静か", "しずか", "ナ形");
  eq(by["辞書形"], ["しずか", "静か"], "静か dict");
  eq(by["です形"], ["しずかです", "静かです"], "静か desu");
  eq(by["ない形"], ["しずかじゃない", "静かじゃない"], "静か nai");
  eq(by["た形"], ["しずかだった", "静かだった"], "静か ta");
  eq(by["て形"], ["しずかで", "静かで"], "静か te");
  eq(by["ば形"], ["しずかなら", "静かなら"], "静か ba");
}

// Non-verb 名 returns null everywhere
eq(parseVerb("名", "本", "ほん"), null, "名 parseVerb null");
eq(adjectiveForms("本", "ほん", "名"), null, "名 adjectiveForms null");

// --- Edge cases from the real data ------------------------------------------

// Godan sound changes: う/つ/る->って, む/ぶ/ぬ->んで, ぐ->いで, す->して
eq(verb("買う", "かう", "他動1").by["て形"], ["かって", "買って"], "買う te");
eq(verb("買う", "かう", "他動1").by["ない形"], ["かわない", "買わない"], "買う nai (わ)");
eq(verb("買う", "かう", "他動1").by["受身形"], ["かわれる", "買われる"], "買う passive (わ)");
eq(verb("待つ", "まつ", "他動1").by["て形"], ["まって", "待って"], "待つ te");
eq(verb("帰る", "かえる", "自動1").by["て形"], ["かえって", "帰って"], "帰る te");
eq(verb("飲む", "のむ", "他動1").by["て形"], ["のんで", "飲んで"], "飲む te");
eq(verb("遊ぶ", "あそぶ", "自動1").by["た形"], ["あそんだ", "遊んだ"], "遊ぶ ta");
eq(verb("死ぬ", "しぬ", "自動1").by["て形"], ["しんで", "死んで"], "死ぬ te");
eq(verb("泳ぐ", "およぐ", "自動1").by["て形"], ["およいで", "泳いで"], "泳ぐ te");
eq(verb("話す", "はなす", "他動1").by["て形"], ["はなして", "話して"], "話す te");
eq(verb("話す", "はなす", "他動1").by["可能形"], ["はなせる", "話せる"], "話す potential");

// ある negative is suppletive ない; くださる ます stem is ください
eq(verb("ある", "ある", "自動1・補動").by["ない形"], ["ない", "ない"], "ある nai");
eq(verb("頂く", "いただく", "他動1・補動").by["て形"], ["いただいて", "頂いて"], "頂く te (not exception)");
eq(verb("くださる", "くださる", "他動1・補動").by["ます形"], ["くださいます", "くださいます"], "くださる masu");

// 〜する headword (愛する 他動3): stem keeps kanji, nounSuru false
{
  const { info, by } = verb("愛する", "あいする", "他動3");
  eq(info, { kind: "suru", transitivity: "transitive", nounSuru: false }, "愛する info");
  eq(by["ます形"], ["あいします", "愛します"], "愛する masu");
  eq(by["可能形"], ["あいできる", "愛できる"], "愛する potential");
}

// Katakana / adverb suru stems: 他動3・名, 副・自動3
eq(verb("コピー", "コピー", "他動3・名").by["ます形"], ["コピーします", "コピーします"], "コピー masu");
eq(parseVerb("副・自動3", "びっくり", "びっくり"),
  { kind: "suru", transitivity: "intransitive", nounSuru: true }, "びっくり info");
eq(verb("びっくり", "びっくり", "副・自動3").by["て形"], ["びっくりして", "びっくりして"], "びっくり te");

// やってくる 自動3: kana-spelled kuru
eq(verb("やってくる", "やってくる", "自動3").by["ます形"],
  ["やってきます", "やってきます"], "やってくる masu");
eq(verb("やってくる", "やってくる", "自動3").by["ない形"],
  ["やってこない", "やってこない"], "やってくる nai");

// 動1 with no transitivity; pitch-accent digits glued to POS tokens
eq(parseVerb("動1", "込む", "こむ"),
  { kind: "godan", transitivity: null, nounSuru: false }, "動1 info");
eq(parseVerb("副①・自動3①・ナ形⓪", "堂々", "どうどう")?.kind, "suru", "circled digits stripped");

// 名・ナ形・自動3 is both: verb via parseVerb, adjective via adjectiveForms
eq(parseVerb("名・ナ形・自動3", "安心", "あんしん")?.kind, "suru", "安心 verb");
eq(adj("安心", "あんしん", "名・ナ形・自動3")["です形"], ["あんしんです", "安心です"], "安心 adj");

// いい イ形・補形 conjugates from よい; 良い is regular
{
  const by = adj("いい", "いい", "イ形・補形");
  eq(by["辞書形"], ["いい", "いい"], "いい dict");
  eq(by["です形"], ["いいです", "いいです"], "いい desu");
  eq(by["ない形"], ["よくない", "よくない"], "いい nai");
  eq(by["た形"], ["よかった", "よかった"], "いい ta");
  eq(by["ば形"], ["よければ", "よければ"], "いい ba");
}
eq(adj("良い", "よい", "イ形")["ない形"], ["よくない", "良くない"], "良い nai");

// 連体 demonstratives don't conjugate as na-adjectives
eq(adjectiveForms("こんな", "こんな", "連体・ナ形"), null, "こんな null");
// Verb POS is not an adjective and vice versa
eq(adjectiveForms("書く", "かく", "他動1"), null, "書く adj null");
eq(parseVerb("イ形", "高い", "たかい"), null, "高い verb null");
eq(parseVerb("ナ形・名", "茶色", "ちゃいろ"), null, "茶色 verb null");

console.log(`test-conjugation: all ${checks} checks passed`);
