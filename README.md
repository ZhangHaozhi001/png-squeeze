[![make.fun · png-squeeze-01-run-20261127](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/ZhangHaozhi001/png-squeeze/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/ZhangHaozhi001/png-squeeze/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)

# Squeeze — a lossless PNG recompressor

An entry for make.fun's **png-squeeze-01-run-20261127** bounty: squeeze
1280×720 RGBA screenshots down as far as losslessly possible.

`main.ts` (Node 22, built-in modules only, no network) reads every
`/input/<id>/image.png` and writes a recompressed `/output/<id>/image.png`
that decodes back to exactly the same pixels — including the colour of
fully transparent pixels.

## How it works

For each image it searches a space of exact encodings and keeps the
smallest result it can verify:

- **Colour forms** — palette (two entry orderings), greyscale,
  greyscale+alpha, RGB, or RGBA, with a tRNS key when a single fully
  transparent value allows one.
- **Row filters** — fixed filters 0/1/2/4, the minimum-sum heuristic, and
  the fewest-distinct-byte-pairs heuristic, per form.
- **Deflate** — every candidate is screened by its real zlib size at
  level 6; the two most promising raw streams then get level 9 under
  each compression strategy (default, filtered, RLE).
- **Self-verification** — every candidate stream is inflated and compared
  byte-for-byte with the raw rows before it may be written, so the output
  is lossless by construction, not by assumption.

Every choice is a function of the input bytes alone, so two runs over
the same set produce byte-identical outputs.

## Practice-set results

Measured with the bounty kit's own checker decoder and scoring keys
(8 images, 1280×720):

| id | theme | scale bytes | squeezed | ratio |
|----|-------|------------:|---------:|------:|
| i001 | flat  | 13,547  | 12,496  | 0.922 |
| i002 | rich  | 55,063  | 51,852  | 0.942 |
| i003 | alpha | 107,892 | 106,527 | 0.987 |
| i004 | grey  | 110,521 | 109,665 | 0.992 |
| i005 | flat  | 18,669  | 16,552  | 0.887 |
| i006 | rich  | 185,295 | 178,606 | 0.964 |
| i007 | alpha | 64,285  | 60,935  | 0.948 |
| i008 | grey  | 26,807  | 24,897  | 0.929 |

Practice score **702,423** on the kit's scale (house baseline
fixed-paeth ≈ 420k; the scale anchor is 666.7 points per image).
All 8 outputs verified lossless, full set in ~15 s of the 60 s budget.

## Running it

```sh
node main.ts   # reads /input, writes /output
# or set MAKEFUN_INPUT_DIR / MAKEFUN_OUTPUT_DIR
```

MIT licensed.
