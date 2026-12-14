#!/usr/bin/env python3
"""Generate src/data/hskbooks.ts (HSK 1-3, Chinese for Japanese speakers).

Sources (see README "Word data" for licenses/attribution):
  1. itsyujay/hsk3-vocabulary dist/hsk3_words.json (CC BY 4.0):
     HSK 3.0 (2025 syllabus) hanzi, pinyin, POS, English definition,
     Chinese example sentence.
     https://raw.githubusercontent.com/itsyujay/hsk3-vocabulary/main/dist/hsk3_words.json
  2. Japanese glosses + example translations authored for Tango from
     each record's English definition/example (sense-disambiguated),
     seeded/cross-checked against Hanbi character/example Japanese
     meanings (CC BY-SA 4.0, https://hanbi.apps.air.build/data/).
     The authored gloss files are JSON arrays of
     {"id", "ja", "example_ja"} in /tmp/hsk-batches/out*.json.

Usage:
  python3 scripts/build_hsk_data.py /path/to/hsk3_words.json /tmp/hsk-batches
"""
import json
import pathlib
import sys
import unicodedata

POS_JA = {
    "noun": "名詞",
    "verb": "動詞",
    "adjective": "形容詞",
    "adverb": "副詞",
    "pronoun": "代名詞",
    "classifier": "量詞",
    "numeral": "数詞",
    "numeral-classifier": "数量詞",
    "conjunction": "接続詞",
    "particle": "助詞",
    "preposition": "介詞",
    "suffix": "接尾辞",
    "prefix": "接頭辞",
    "interjection": "感動詞",
}


def toneless(pinyin: str) -> str:
    decomposed = unicodedata.normalize("NFD", pinyin)
    stripped = "".join(c for c in decomposed if not unicodedata.combining(c))
    return stripped.replace("ü", "u").replace("Ü", "U")


def main() -> None:
    source = pathlib.Path(sys.argv[1])
    batch_dir = pathlib.Path(sys.argv[2])
    records = json.loads(source.read_text())
    selected = sorted(
        (r for r in records if r["level"] in (1, 2, 3)),
        key=lambda r: (r["level"], r["no"]),
    )
    glosses: dict[str, dict] = {}
    for path in sorted(batch_dir.glob("out*.json")):
        for entry in json.loads(path.read_text()):
            glosses[entry["id"]] = entry
    missing = [r["id"] for r in selected if r["id"] not in glosses]
    if missing:
        raise SystemExit(f"missing Japanese glosses for {len(missing)} records: {missing[:10]}")

    by_level: dict[int, list[list[str]]] = {1: [], 2: [], 3: []}
    for r in selected:
        g = glosses[r["id"]]
        pos = "・".join(POS_JA.get(p, p) for p in r["pos_en"])
        by_level[r["level"]].append(
            [
                r["hanzi"],
                r["pinyin"],
                toneless(r["pinyin"]),
                pos,
                g["ja"].strip(),
                r["example_zh"],
                g["example_ja"].strip(),
            ]
        )

    out = pathlib.Path(__file__).resolve().parent.parent / "src/data/hskbooks.ts"
    lines = [
        "// HSK 1-3 Chinese vocabulary for Japanese speakers (reverse direction).",
        "//",
        "// Base data: itsyujay/hsk3-vocabulary (HSK 3.0 / 2025 syllabus),",
        "// CC BY 4.0 — hanzi, pinyin, part of speech, English definition and",
        "// Chinese example sentence per word. Japanese glosses and example",
        "// translations were authored for Tango from each record's English",
        "// definition/example (sense-disambiguated), seeded and cross-checked",
        "// against Hanbi Japanese meanings (CC BY-SA 4.0); the resulting",
        "// Japanese gloss/example data is therefore CC BY-SA 4.0. See README",
        "// \"Word data\" and scripts/build_hsk_data.py. Not affiliated with CLEC.",
        "// Tuple: [hanzi, pinyin (tone marks), pinyin (toneless), partOfSpeechJa,",
        "// meaningJa, exampleZh, exampleJa]. Pronunciation is zh-CN TTS.",
        "export type HskWordTuple = readonly [string, string, string, string, string, string, string];",
        "",
    ]
    for level in (1, 2, 3):
        words = by_level[level]
        lines.append(f"// HSK {level}: {len(words)} words")
        lines.append(f"export const HSK{level}_WORDS: readonly HskWordTuple[] = [")
        for w in words:
            lines.append("  " + json.dumps(w, ensure_ascii=False) + ",")
        lines.append("];")
        lines.append("")
    out.write_text("\n".join(lines))
    print({level: len(words) for level, words in by_level.items()}, "->", out)


if __name__ == "__main__":
    main()
