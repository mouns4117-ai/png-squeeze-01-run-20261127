# Squeeze screenshots into the smallest PNG

[![make.fun bounty](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/mouns4117-ai/png-squeeze-01-run-20261127/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/mouns4117-ai/png-squeeze-01-run-20261127/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)

Lossless PNG recompressor for make.fun's
[Squeeze screenshots into the smallest PNG, 27 November 2026](https://make.fun/bounty/png-squeeze-01-run-20261127)
bounty ($100 in USDC). One program (`main.ts`, Node 22, no dependencies)
reads eight 1280x720 RGBA screenshots from `/input/<id>/image.png` and writes
each back losslessly as `/output/<id>/image.png`, in as few bytes as it can.

## How it works

1. **Screening** — each screenshot is reduced to its cheapest lossless form:
   palette (<=256 colours, by count or luminance), grey / grey+alpha when all
   pixels are grey, RGB / RGBA otherwise, plus a transparent-key `tRNS` form.
   Per-row PNG filters are chosen by brute force (fixed 0/4, minimum-sum, and
   per-row best by zlib level 4 with the previous 32 KiB as dictionary).
2. **DEFLATE** — a purpose-built encoder: hash-chain LZ77 (15-bit hash,
   32 KiB window, lazy matching), optimal parsing by dynamic programming
   (two iterations, Huffman costs rebuilt between passes), block splitting at
   131,072 bytes with fresh dynamic Huffman codes per block, smallest of
   dynamic / fixed / stored per block. Deterministic: two runs write
   identical bytes, and it never reads the wall clock.
3. **PNG writer** — emits only IHDR / PLTE / tRNS / IDAT / IEND with correct
   CRC-32, one zlib stream per file.

## Practice result

On the kit's practice set: **score 690,831** (all 8 instances answered,
exact pixels), per-instance points 705 / 646 / 712 / 718 / 693 / 716 / 631 /
706 (x1,000). The house baseline, make.fun's fixed-paeth 1.0.0, scores
420,399 on the same set. Full run takes ~21 s for the set (limit 60 s),
and two runs produce byte-identical outputs.

## Run

```sh
MAKEFUN_INPUT_DIR=practice/input MAKEFUN_OUTPUT_DIR=/tmp/out node main.ts
```

## License

MIT — see [LICENSE](LICENSE).
