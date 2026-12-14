#!/usr/bin/env python3
"""Generate src/data/hsk{1..6}.ts (New HSK 1-6, Chinese for Japanese speakers).

Word list: krmanik/HSK-3.0-words-list (the submodule of
krmanik/Anki-xiehanzi), "New HSK (2025)/Anki xiehanzi/HSK_Level_{n}.txt"
— HSK 3.0 (2025 syllabus) entries with hanzi, pinyin, part of speech
(Chinese abbreviations) and CC-CEDICT English definitions. The word
list is CC BY-SA 4.0 (see that repo's License.md: "HSK 3.0 word lists
... CC BY-SA 4.0"; CC-CEDICT likewise CC BY-SA 4.0; Anki-xiehanzi
itself is MIT/GPL-3.0). https://github.com/krmanik/HSK-3.0-words-list

Japanese glosses were authored for Tango from the CC-CEDICT English
definitions (sense-disambiguated by pinyin/POS, false-friend aware),
seeded/cross-checked against Hanbi (CC BY-SA 4.0) for HSK 1-3; the
gloss/example data is therefore CC BY-SA 4.0. HSK 1-3 entries keep
their previous order/ids (progress is keyed "BOOK:id"): previous
tuples are read back from src/data/hskbooks.ts (legacy) or
src/data/hsk{1,2,3}.ts, new sense entries from the krmanik list are
appended, and two legacy sense entries not in the krmanik list
（过 guo in HSK2, 得 dé in HSK3) are retained so no progress is lost.
HSK 4-6 follow the krmanik frequency order and are meaning-only
(example fields empty).

Gloss batch files: JSON arrays of {"hanzi", "pinyin", "ja"} named
out_*.json in the gloss directory (authored per batch; see README).

Usage:
  python3 scripts/build_hsk_data.py /path/to/HSK-3.0-words-list /tmp/hsk-gloss
"""
import json
import pathlib
import re
import sys
import unicodedata

ROOT = pathlib.Path(__file__).resolve().parent.parent

POS_JA = {
    "名": "名詞", "动": "動詞", "形": "形容詞", "副": "副詞",
    "代": "代名詞", "量": "量詞", "数": "数詞", "助": "助詞",
    "连": "接続詞", "介": "介詞", "叹": "感動詞", "数量": "数量詞",
    "前缀": "接頭辞", "后缀": "接尾辞", "拟声": "擬声語",
}


def pos_ja(pos_zh: str) -> str:
    parts = []
    for token in re.split(r"[、，]", pos_zh):
        token = token.strip().strip("（）()")
        ja = POS_JA.get(token)
        if ja and ja not in parts:
            parts.append(ja)
    return "・".join(parts)


def toneless(pinyin: str) -> str:
    decomposed = unicodedata.normalize("NFD", pinyin)
    stripped = "".join(c for c in decomposed if not unicodedata.combining(c))
    return stripped.replace("ü", "u").replace("Ü", "U").replace("'", "").replace("’", "")


def norm_pinyin(pinyin: str) -> str:
    return pinyin.replace("’", "'").lower()


def read_existing(level: int) -> list:
    """Previous HSK1-3 tuples, from split files or the legacy bundle."""
    for path in [ROOT / f"src/data/hsk{level}.ts", ROOT / "src/data/hskbooks.ts"]:
        if not path.exists():
            continue
        m = re.search(rf"export const HSK{level}_WORDS[^=]*=\s*\[(.*?)\n\];",
                      path.read_text(), re.S)
        if not m:
            continue
        rows = []
        for line in m.group(1).splitlines():
            line = line.strip().rstrip(",")
            if line.startswith("["):
                rows.append(json.loads(line))
        if rows:
            return rows
    return []


def read_krmanik(repo: pathlib.Path, level: int) -> list:
    path = repo / "New HSK (2025)" / "Anki xiehanzi" / f"HSK_Level_{level}.txt"
    rows = []
    for line in path.read_text().splitlines():
        f = line.split("\t")
        if len(f) >= 8:
            rows.append({"hanzi": f[0], "pinyin": f[2], "pos_zh": f[5]})
    return rows


HEADER = """// New HSK {level} Chinese vocabulary for Japanese speakers (reverse
// direction), one lazy chunk per level (src/data/hsk1.ts ... hsk6.ts).
//
// Word list: krmanik/HSK-3.0-words-list (submodule of
// krmanik/Anki-xiehanzi), "New HSK (2025)" Anki xiehanzi lists —
// HSK 3.0 (2025 syllabus) hanzi, pinyin and part of speech, with
// CC-CEDICT English definitions used as the gloss source. Word list
// and CC-CEDICT: CC BY-SA 4.0 (Anki-xiehanzi code: MIT/GPL-3.0).
// Japanese glosses were authored for Tango from those definitions
// (sense-disambiguated, false-friend aware; HSK 1-3 also seeded and
// cross-checked against Hanbi, CC BY-SA 4.0), so the gloss/example
// data here is CC BY-SA 4.0. See README "Word data" and
// scripts/build_hsk_data.py. Not affiliated with CLEC.
// Tuple: [hanzi, pinyin (tone marks), pinyin (toneless), partOfSpeechJa,
// meaningJa, exampleZh, exampleJa]. HSK 4-6 are meaning-only (example
// fields empty). Pronunciation: human recordings from
// hugolpz/audio-cmn (CC BY-SA 4.0) streamed at runtime — see
// src/cmnAudio.ts. Example sentences use zh-CN TTS.
export type HskWordTuple = readonly [string, string, string, string, string, string, string];
"""


def main() -> None:
    repo = pathlib.Path(sys.argv[1])
    gloss_dir = pathlib.Path(sys.argv[2])
    glosses = {}
    for path in sorted(gloss_dir.glob("out_*.json")):
        for entry in json.loads(path.read_text()):
            glosses[(entry["hanzi"], norm_pinyin(entry["pinyin"]))] = entry["ja"].strip()

    existing = {lvl: read_existing(lvl) for lvl in (1, 2, 3)}
    authored = {}
    for rows in existing.values():
        for r in rows:
            authored[(r[0], norm_pinyin(r[1]))] = r

    for level in range(1, 7):
        source = read_krmanik(repo, level)
        if level <= 3:
            # Keep previous entries in place (progress ids preserved);
            # fix curly apostrophes in pinyin to match the source.
            words = []
            for r in existing[level]:
                r = list(r)
                r[1] = r[1].replace("’", "'")
                words.append(r)
            seen = {(r[0], norm_pinyin(r[1])) for r in words}
            for src in source:
                key = (src["hanzi"], norm_pinyin(src["pinyin"]))
                if key in seen:
                    continue
                seen.add(key)
                prev = authored.get(key)
                if prev:  # same word, new sense entry: reuse gloss/example
                    words.append([src["hanzi"], src["pinyin"], toneless(src["pinyin"]),
                                  pos_ja(src["pos_zh"]), prev[4], prev[5], prev[6]])
                else:
                    ja = glosses.get(key)
                    if not ja:
                        raise SystemExit(f"missing gloss HSK{level} {key}")
                    words.append([src["hanzi"], src["pinyin"], toneless(src["pinyin"]),
                                  pos_ja(src["pos_zh"]), ja, "", ""])
        else:
            words = []
            for src in source:
                key = (src["hanzi"], norm_pinyin(src["pinyin"]))
                prev = authored.get(key)
                ja = prev[4] if prev else glosses.get(key)
                if not ja:
                    raise SystemExit(f"missing gloss HSK{level} {key}")
                words.append([src["hanzi"], src["pinyin"], toneless(src["pinyin"]),
                              pos_ja(src["pos_zh"]), ja, "", ""])
        out = ROOT / f"src/data/hsk{level}.ts"
        lines = [HEADER.format(level=level), f"// HSK {level}: {len(words)} words",
                 f"export const HSK{level}_WORDS: readonly HskWordTuple[] = ["]
        for w in words:
            lines.append("  " + json.dumps(w, ensure_ascii=False) + ",")
        lines.append("];")
        lines.append("")
        out.write_text("\n".join(lines))
        print(f"HSK{level}: {len(words)} -> {out}")


if __name__ == "__main__":
    main()
