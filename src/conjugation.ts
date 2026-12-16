// Pure Japanese verb / adjective conjugation from the vocab POS strings.
//
// POS encoding (egg-rolls JLPT data): 他動1 = godan transitive,
// 自動2 = ichidan intransitive, 自他動3 = irregular (する/来る) both,
// 名・他動3 = noun + する, イ形 = i-adjective, ナ形 = na-adjective.
// Variants seen in the data: 他動3・名 (katakana suru nouns), 副・自動3
// (びっくり etc.), 動1 (no transitivity), 自動3・補動 (来る),
// 他動1・補動, 名・ナ形・自動3 (both na-adjective and suru verb),
// and pitch-accent circled digits glued to tokens (副①・自動3①).
//
// Every form is returned as { form, kana, kanji }: `kana` conjugated
// from the reading, `kanji` the same suffixes on the headword's kanji
// stem (書く -> 書きます/書いて, 来る -> 来ます/来て/来ない...).
// For kana-only headwords kanji === kana.

export interface VerbInfo {
  kind: "godan" | "ichidan" | "suru" | "kuru";
  transitivity: "transitive" | "intransitive" | "both" | null;
  /** True when the dictionary form is a bare noun/adverb stem that
   *  takes する (勉強, プレゼント, びっくり), false for する itself
   *  and for 〜する headwords (愛する). Always false for non-suru. */
  nounSuru: boolean;
}

export interface ConjugatedForm {
  form: string;
  kana: string;
  kanji: string;
}

/** Strip pitch-accent circled digits and whitespace from a POS string. */
function cleanPos(pos: string): string {
  return pos.replace(/[①-⑳⓪\s]/g, "");
}

export function parseVerb(
  pos: string,
  headword: string,
  reading: string,
): VerbInfo | null {
  // 補動/補形 carry no class digit, so they never match on their own.
  const m = cleanPos(pos).match(/(自他|他|自)?動([123])/);
  if (!m) return null;
  const transitivity =
    m[1] === "自他"
      ? "both"
      : m[1] === "他"
        ? "transitive"
        : m[1] === "自"
          ? "intransitive"
          : null;
  const cls = m[2];
  if (cls === "1") return { kind: "godan", transitivity, nounSuru: false };
  if (cls === "2") return { kind: "ichidan", transitivity, nounSuru: false };
  // Class 3: 来る (incl. やってくる) vs する / noun+する.
  if (reading.endsWith("くる") || headword.endsWith("来る")) {
    return { kind: "kuru", transitivity, nounSuru: false };
  }
  return {
    kind: "suru",
    transitivity,
    nounSuru: !reading.endsWith("する") && !headword.endsWith("する"),
  };
}

const VERB_FORMS = [
  "辞書形",
  "ます形",
  "て形",
  "た形",
  "ない形",
  "ば形",
  "意志形",
  "可能形",
  "受身形",
  "使役形",
] as const;

/** Zip parallel kana/kanji suffix lists onto their stems. */
function build(
  labels: readonly string[],
  kanaStem: string,
  kanjiStem: string,
  kanaSuffixes: string[],
  kanjiSuffixes: string[] = kanaSuffixes,
): ConjugatedForm[] {
  return labels.map((form, i) => ({
    form,
    kana: kanaStem + kanaSuffixes[i],
    kanji: kanjiStem + kanjiSuffixes[i],
  }));
}

const isKana = (ch: string) => /[ぁ-んァ-ヶー]/.test(ch);

/** Headword minus its final kana (okurigana tail): 書く->書, 食べる->食べ.
 *  Kana-only headwords keep the kana stem; a headword with no kana tail
 *  is used whole. */
function kanjiStemOf(headword: string): string {
  return headword.length > 1 && isKana(headword[headword.length - 1])
    ? headword.slice(0, -1)
    : headword;
}

// Godan rows keyed by dictionary-final kana:
// [i-row (ます), a-row (ない/受身/使役), e-row (ば/可能), o-row (意志),
//  て形 suffix, た形 suffix]
const GODAN: Record<string, [string, string, string, string, string, string]> = {
  う: ["い", "わ", "え", "お", "って", "った"],
  く: ["き", "か", "け", "こ", "いて", "いた"],
  ぐ: ["ぎ", "が", "げ", "ご", "いで", "いだ"],
  す: ["し", "さ", "せ", "そ", "して", "した"],
  つ: ["ち", "た", "て", "と", "って", "った"],
  ぬ: ["に", "な", "ね", "の", "んで", "んだ"],
  ぶ: ["び", "ば", "べ", "ぼ", "んで", "んだ"],
  む: ["み", "ま", "め", "も", "んで", "んだ"],
  る: ["り", "ら", "れ", "ろ", "って", "った"],
};

// Honorific godan verbs whose ます stem ends in い, not り.
const IRREGULAR_MASU = new Set([
  "くださる",
  "なさる",
  "いらっしゃる",
  "おっしゃる",
  "ござる",
]);

export function conjugateVerb(
  headword: string,
  reading: string,
  info: VerbInfo,
): ConjugatedForm[] {
  switch (info.kind) {
    case "godan": {
      const final = reading[reading.length - 1];
      const row = GODAN[final] ?? GODAN["る"];
      const [i, a, e, o] = row;
      let [, , , , te, ta] = row;
      // 行く (and 逝く/ゆく) take って/った, not いて/いた.
      if (final === "く" && (headword.endsWith("行く") || reading.endsWith("いく") || reading.endsWith("ゆく"))) {
        te = "って";
        ta = "った";
      }
      const masuStem = IRREGULAR_MASU.has(reading) ? "い" : i;
      const suffixes = [
        final,
        masuStem + "ます",
        te,
        ta,
        // ある has no あらない; its negative is just ない.
        reading === "ある" ? "ない" : a + "ない",
        e + "ば",
        o + "う",
        e + "る",
        a + "れる",
        a + "せる",
      ];
      // ある: ない stands alone, so it replaces stem+suffix entirely.
      const forms = build(
        VERB_FORMS,
        reading.slice(0, -1),
        kanjiStemOf(headword),
        suffixes,
      );
      if (reading === "ある") {
        forms[4] = { form: "ない形", kana: "ない", kanji: "ない" };
      }
      return forms;
    }
    case "ichidan": {
      const suffixes = [
        "る",
        "ます",
        "て",
        "た",
        "ない",
        "れば",
        "よう",
        "られる", // 可能形
        "られる", // 受身形 (identical for ichidan)
        "させる",
      ];
      return build(
        VERB_FORMS,
        reading.endsWith("る") ? reading.slice(0, -1) : reading,
        kanjiStemOf(headword),
        suffixes,
      );
    }
    case "suru": {
      // Stem is the noun (勉強/べんきょう), empty for する itself,
      // 愛 for 愛する. 可能形 is the suppletive できる.
      const kanaStem = reading.endsWith("する")
        ? reading.slice(0, -2)
        : reading;
      const kanjiStem = headword.endsWith("する")
        ? headword.slice(0, -2)
        : headword;
      const suffixes = [
        "する",
        "します",
        "して",
        "した",
        "しない",
        "すれば",
        "しよう",
        "できる",
        "される",
        "させる",
      ];
      return build(VERB_FORMS, kanaStem, kanjiStem, suffixes);
    }
    case "kuru": {
      // 来る stem-vowel changes (く/き/こ), so kana and kanji suffixes
      // differ: kana stem drops くる, kanji stem drops only る
      // (やってくる -> やって + 来ます-style suffixes on やって来).
      const kanaStem = reading.endsWith("くる")
        ? reading.slice(0, -2)
        : reading;
      // Kana-spelled くる (やってくる) conjugates like the reading;
      // only a kanji 来 carries the short suffixes.
      const kanjiStem = headword.endsWith("来る")
        ? headword.slice(0, -1)
        : kanaStem;
      const kanaSuffixes = [
        "くる",
        "きます",
        "きて",
        "きた",
        "こない",
        "くれば",
        "こよう",
        "こられる",
        "こられる",
        "こさせる",
      ];
      const kanjiSuffixes = [
        "る",
        "ます",
        "て",
        "た",
        "ない",
        "れば",
        "よう",
        "られる",
        "られる",
        "させる",
      ];
      return build(
        VERB_FORMS,
        kanaStem,
        kanjiStem,
        kanaSuffixes,
        headword.endsWith("来る") ? kanjiSuffixes : kanaSuffixes,
      );
    }
  }
}

const ADJ_FORMS = ["辞書形", "です形", "ない形", "た形", "て形", "ば形"] as const;

/** Adjective forms for イ形 / ナ形 POS, or null. A word that is both
 *  (名・ナ形・自動3) returns its na-adjective forms here and its verb
 *  forms via parseVerb/conjugateVerb. 連体 demonstratives (こんな)
 *  return null — they don't conjugate as na-adjectives. */
export function adjectiveForms(
  headword: string,
  reading: string,
  pos: string,
): ConjugatedForm[] | null {
  const p = cleanPos(pos);
  if (p.includes("イ形")) {
    // いい conjugates from よい except 辞書形/です形.
    const kanaStem = reading === "いい" ? "よ" : reading.slice(0, -1);
    const kanjiStem =
      headword === "いい" ? "よ" : kanjiStemOf(headword);
    const suffixes = ["い", "いです", "くない", "かった", "くて", "ければ"];
    const forms = build(ADJ_FORMS, kanaStem, kanjiStem, suffixes);
    if (reading === "いい") {
      forms[0] = { form: "辞書形", kana: "いい", kanji: headword };
      forms[1] = { form: "です形", kana: "いいです", kanji: headword + "です" };
    }
    return forms;
  }
  if (p.includes("ナ形") && !p.includes("連体")) {
    // Bare stem is the dictionary form: 静か/です/じゃない/だった/で/なら.
    const suffixes = ["", "です", "じゃない", "だった", "で", "なら"];
    return build(ADJ_FORMS, reading, headword, suffixes);
  }
  return null;
}
