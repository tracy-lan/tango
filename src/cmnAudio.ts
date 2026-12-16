/*
 * Chinese pronunciation recordings from hugolpz/audio-cmn
 * (https://github.com/hugolpz/audio-cmn), CC BY-SA 4.0, streamed at
 * runtime via jsDelivr (GitHub raw as fallback); none is redistributed
 * here. Two sets:
 *   64k/hsk/cmn-{hanzi}.mp3        whole-word recordings (Yue Tan)
 *   64k/syllabs/cmn-{pinyin}.mp3   single syllables with tone number
 *                                  (Chen Wang), e.g. cmn-ni3.mp3
 * Playback chain for an HSK word (see playChineseWord in App.tsx):
 * whole-word recording first; if that file does not exist (about 9%
 * of our HSK 1-3 words), the word is assembled syllable by syllable
 * from its pinyin; zh-CN text-to-speech is the final fallback.
 */

const CMN_BASES = [
  "https://cdn.jsdelivr.net/gh/hugolpz/audio-cmn@master/",
  "https://raw.githubusercontent.com/hugolpz/audio-cmn/master/",
];

/** Candidate URLs (CDN, then GitHub raw) for one repo-relative path. */
function cmnUrls(path: string): string[] {
  return CMN_BASES.map((base) => base + path.split("/").map(encodeURIComponent).join("/"));
}

/** Whole-word recording candidates for a hanzi headword. */
export function cmnWordUrls(hanzi: string): string[] {
  return cmnUrls(`64k/hsk/cmn-${hanzi}.mp3`);
}

/*
 * Toneless Mandarin syllables that exist in the syllabs set, used to
 * segment a word's pinyin. Note the set's spelling: ü is "v" after
 * l/n (lv, nv) but plain "u" after j/q/x/y (ju, qu, xu, yu).
 */
const SYLLABLES = new Set(
  (
    "a ai an ang ao ba bai ban bang bao bei ben beng bi bian biao bie bin bing bo bu " +
    "ca cai can cang cao ce cei cen ceng cha chai chan chang chao che chen cheng chi chong chou chu chua chuai chuan chuang chui chun chuo ci cong cou cu cuan cui cun cuo " +
    "da dai dan dang dao de dei den deng di dia dian diao die ding diu dong dou du duan dui dun duo " +
    "e ei en eng er fa fan fang fe fei fen feng fiao fo fou fu " +
    "ga gai gan gang gao ge gei gen geng gong gou gu gua guai guan guang gui gun guo " +
    "ha hai han hang hao he hei hen heng hm hng hong hou hu hua huai huan huang hui hun huo " +
    "ji jia jian jiang jiao jie jin jing jiong jiu ju juan jue jun jv " +
    "ka kai kan kang kao ke kei ken keng kong kou ku kua kuai kuan kuang kui kun kuo " +
    "la lai lan lang lao le lei leng li lia lian liang liao lie lin ling liu lo long lou lu luan lun luo lv lvan lve " +
    "m ma mai man mang mao me mei men meng mi mian miao mie min ming miu mo mou mu " +
    "n na nai nan nang nao ne nei nen neng ng ni nia nian niang niao nie nin ning niu nong nou nu nuan nun nuo nv nve " +
    "o ou pa pai pan pang pao pei pen peng pi pian piao pie pin ping po pou pu " +
    "qi qia qian qiang qiao qie qin qing qiong qiu qu quan que qun " +
    "ran rang rao re ren reng ri rong rou ru rua ruan rui run ruo " +
    "sa sai san sang sao se sen seng sha shai shan shang shao she shei shen sheng shi shou shu shua shuai shuan shuang shui shun shuo si song sou su suan sui sun suo " +
    "ta tai tan tang tao te tei teng ti tian tiao tie ting tong tou tu tuan tui tun tuo " +
    "wa wai wan wang wei wen weng wo wu xi xia xian xiang xiao xie xin xing xiong xiu xu xuan xue xun " +
    "ya yai yan yang yao ye yi yin ying yong you yu yuan yue yun " +
    "za zai zan zang zao ze zei zen zeng zha zhai zhan zhang zhao zhe zhei zhen zheng zhi zhong zhou zhu zhua zhuai zhuan zhuang zhui zhun zhuo zi zong zou zu zuan zui zun zuo"
  ).split(" "),
);

const TONE_OF: Record<string, number> = {};
const PLAIN_OF: Record<string, string> = {};
for (const [tone, marked, plain] of [
  [1, "āēīōūǖ", "aeiouv"],
  [2, "áéíóúǘ", "aeiouv"],
  [3, "ǎěǐǒǔǚ", "aeiouv"],
  [4, "àèìòùǜ", "aeiouv"],
] as const) {
  [...marked].forEach((ch, i) => {
    TONE_OF[ch] = tone;
    PLAIN_OF[ch] = plain[i] as string;
  });
}
PLAIN_OF["ü"] = "v";

/**
 * Split tone-mark pinyin into toned syllable file stems, e.g.
 * pinyinToSyllables("nǐ hǎo", "你好") -> ["ni3", "hao3"].
 * The hanzi count pins the syllable count (儿化 merges into the
 * previous syllable: 哪儿 nǎr -> ["na3"]; 女儿 nǚ'ér keeps its own
 * syllable: ["nv3", "er2"]). A syllable with no tone mark is neutral
 * tone (5). Returns null when the pinyin cannot be segmented
 * (e.g. 谁 "shéi/shuí" — that word has a whole-word recording).
 */
export function pinyinToSyllables(pinyin: string, hanzi: string): string[] | null {
  const letters: string[] = [];
  const tones: number[] = [];
  for (const ch of pinyin.toLowerCase()) {
    if (" ’'·-".includes(ch)) continue;
    letters.push(PLAIN_OF[ch] ?? ch);
    tones.push(TONE_OF[ch] ?? 0);
  }
  let plain = letters.join("");
  let syllableCount = [...hanzi].length;
  const hasBoundary = pinyin.includes("'") || pinyin.includes("’");
  if (!hasBoundary && hanzi.endsWith("儿") && plain.endsWith("r") && syllableCount > 1) {
    // Erhua: 儿 colours the previous syllable instead of adding one.
    plain = plain.slice(0, -1);
    tones.pop();
    syllableCount -= 1;
  }
  // Segment into exactly syllableCount known syllables (longest first).
  const memo = new Map<string, [string, number][] | null>();
  const segment = (index: number, remaining: number): [string, number][] | null => {
    if (remaining === 0) return index === plain.length ? [] : null;
    const key = `${index}:${remaining}`;
    const cached = memo.get(key);
    if (cached !== undefined) return cached;
    let result: [string, number][] | null = null;
    for (let len = Math.min(6, plain.length - index); len >= 1; len--) {
      const candidate = plain.slice(index, index + len);
      if (!SYLLABLES.has(candidate)) continue;
      const rest = segment(index + len, remaining - 1);
      if (rest) {
        result = [[candidate, index], ...rest];
        break;
      }
    }
    memo.set(key, result);
    return result;
  };
  const parts = segment(0, syllableCount);
  if (!parts) return null;
  return parts.map(([syllable, index]) => {
    const tone = tones.slice(index, index + syllable.length).find((t) => t > 0) ?? 5;
    return `${syllable}${tone}`;
  });
}

/**
 * Per-syllable recording candidates for a word, in playback order.
 * Neutral-tone (5) syllables mostly have no file in the set, so they
 * fall back to the same syllable in tone 1. Null when unsegmentable.
 */
export function cmnSyllableUrls(pinyin: string, hanzi: string): string[][] | null {
  const syllables = pinyinToSyllables(pinyin, hanzi);
  if (!syllables) return null;
  return syllables.map((stem) => {
    const urls = cmnUrls(`64k/syllabs/cmn-${stem}.mp3`);
    if (stem.endsWith("5")) urls.push(...cmnUrls(`64k/syllabs/cmn-${stem.slice(0, -1)}1.mp3`));
    return urls;
  });
}

/**
 * Recording candidates for one toned syllable stem (e.g. "bo1",
 * "ma3") — the pinyin chart plays single syllables directly.
 * Neutral tone (5) falls back to tone 1, as in cmnSyllableUrls.
 */
export function cmnSyllableStemUrls(stem: string): string[] {
  const urls = cmnUrls(`64k/syllabs/cmn-${stem}.mp3`);
  if (stem.endsWith("5")) urls.push(...cmnUrls(`64k/syllabs/cmn-${stem.slice(0, -1)}1.mp3`));
  return urls;
}

/** Tone number (1-5) per hanzi character, for tone-coloured display. */
export function hanziTones(pinyin: string, hanzi: string): number[] | null {
  const syllables = pinyinToSyllables(pinyin, hanzi);
  if (!syllables) return null;
  const tones = syllables.map((s) => Number(s.slice(-1)) || 5);
  while (tones.length < [...hanzi].length) tones.push(tones[tones.length - 1] ?? 5);
  return tones;
}
