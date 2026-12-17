# OpenPaper L · Which picture goes on the wall?

**Try Feedback first on stock firmware.** In simulation it kept faces believable, the wedding dress nearly neutral and the trees green. Print gave the astronaut and wet street more life. Try Balance for smoother cheeks up close. The real frame under evening light gets the deciding vote.

**Judge blind first.** [Portrait](panel/blind-portrait.bmp) and [lake](panel/blind-lake.bmp) repeat one native crop four times. Pick a letter separately at 1–3 m, then inspect cheeks and sky at 40 cm. Each card is shuffled independently. Check `panel/key.json` afterwards. [Compare on screen](compare.html) · [Full BMPs](panel/)

### Ranking for family photos

I ranked by faces, neutral colours, detail, grain and robustness. Six native photos count equally. Distances show simulated mean ΔE₀₀ against a paper-scaled original. Grain measures close-up brightness variation on smooth surfaces. Lower is better. CPU excludes decoding and file output.

| Choice                 | 40 cm |   1 m |   3 m | Grain | CPU s |
| ---------------------- | ----: | ----: | ----: | ----: | ----: |
| **1 Feedback**         |  5.64 |  1.68 |  1.53 |  7.32 |  4.78 |
| **2 Balance**          |  5.72 |  2.80 |  2.66 |  6.38 |  6.39 |
| **3 Print**            |  5.96 |  2.55 |  2.40 |  7.17 |  4.78 |
| 4 Swap                 |  5.76 |  1.74 |  1.60 |  7.51 |  2.46 |
| 5 Recipe               |  5.91 |  1.83 |  1.60 |  7.59 |  0.42 |
| 6 Mapped Sierra 2      |  6.25 |  3.33 |  3.09 |  6.45 |  0.60 |
| 7 Mapped JJN           |  6.38 |  3.39 |  3.13 |  6.62 |  0.67 |
| 8 Colour direct search |  7.37 |  4.27 |  4.16 |  7.59 |  1.60 |
| 9 Vendor Auto          |  9.30 |  7.95 |  7.75 |  5.42 |  0.75 |
| 10 Calibrated JJN      |  9.88 |  7.97 |  7.78 |  7.02 |  0.59 |
| 10 Calibrated Sierra 2 |  9.83 |  8.02 |  7.83 |  6.80 |  0.50 |
| 10 Sierra 3            |  9.87 |  7.98 |  7.79 |  6.99 |  0.52 |
| 10 Floyd–Steinberg     |  9.54 |  8.05 |  7.88 |  6.03 |  0.46 |
| 14 Blue noise          | 12.04 | 10.63 | 10.40 |  6.67 |  0.46 |
| 15 Atkinson            | 12.74 | 11.50 | 11.39 |  6.27 |  0.48 |

**Colour preparation mattered most.** Feeding Jarvis–Judice–Ninke (JJN) the new ink mixtures in its RGB space cut 1 m error from 7.97 to 3.39. Switching JJN to Sierra 2 alone barely moved it. Shared assumptions favour the new methods. These numbers cannot establish a hardware win.

<div style="break-before:page"></div>

## 2 · Which colours the panel can show

![Predicted gamut in three Lab projections. Circles are measured patches.](gamut.png)

Large circles mark six measured inks, small circles the 45 measured mixtures. The cloud projects 20,349 recipes in sixteenth steps. Paper spans L* 16.8–77.9. Weak green (a* −14.9) limits foliage. Bright saturated blue is out of reach. Half black, half white measured L* 47.3 and b* −9.6, a cool grey.

**Model.** A Yule–Nielsen approximation in XYZ with n = 3 here equals averaging Lab. Add a fitted Lab correction per ink pair, scaled by four times the product of their coverages. It vanishes at pure ink. Six blurred ink masks estimate local coverage. One Bayer pattern cannot separate physical spread and dot gain from lighting, camera and placement.

| Prediction test                      | Mean ΔE₀₀ |
| ------------------------------------ | --------: |
| Simple XYZ area average              |      6.10 |
| Cube-root model alone                |      5.94 |
| Hold out each mixture, refit on 44   |      2.74 |
| Hold out all three ratios of a pair  |      5.94 |
| Separate three-ink check, one sample |      3.84 |

Single-patch median 2.37, 95th percentile 5.57, worst 7.65 at 75% black with green. Separately, camera reference-card error averaged about 4.5. Maximum same-ink position difference was 4.28. Dot spread and warm-light response remain unmeasured.

### Recommended v3 pipeline

1. Orient from EXIF. Crop around supplied focus or centre. Resample to 1200 × 1600 with Lanczos3 in sRGB. Match Lab to paper white and black, admitting the blue shadow cast gradually. Use a mild S curve, a small lift for skin and bounded sharpening at 2.1 and 15 pixels.
2. Protect hue when boosting skin, sky and leaves. Interpolate nearby recipes, penalising brightness variation and coloured dots in greys. Lock monochrome to black and white. Colour masks can mistake brick for skin.
3. Diffuse six ink fractions separately in alternating directions. **Feedback** revisits each pixel up to six times. Try changing its ink or exchanging it with a neighbour. Minimise filtered brightness and colour error on several scales. Penalise unlikely inks. Recompute interactions every two sweeps.
4. Pack top down, high nibble first. Black, blue, green, red, yellow and white map to 0, 1, 2, 3, 5 and 6.

<div style="break-before:page"></div>

## 3 · Why these three made the cut

**At 1:1 and wall size**, JJN and Sierra 2 looked close. Sierra 2 showed more vertical texture in the lake sky. Feedback kept eyelids, knitwear and the bracelet clear. Print boosts contrast, sharpening and chroma. I preferred its warmer portrait and street reflections despite worse scores. Two inks preserved the infant’s eyes but left a cool, grainy scan.

**Balance** tests all 36 neighbouring ink combinations, alternating with swaps. It penalises brightness outliers on smooth skin and blends fitted, cube-root and area predictions 60/25/15 by judgement. In a separate 12 × 12 block test using area mixing alone, Balance led at 4.76 versus Feedback 5.63 and JJN 6.65. With cube-root mixing alone, conventional direct search led at 1.46.

**Recipe** stops after coverage diffusion. **Swap** preserves those ink counts during multiscale search. It looked like Feedback at a distance but scored worse on grain and detail. Conventional colour direct binary search uses one scale, toggles and swaps without interaction feedback. Auto had the least grain but shifted skin. Blue noise lost texture. Atkinson exaggerated hue shifts.

### How to read the evidence

At 150 ppi, the three distances give 41, 103 and 309 pixels per degree. Both target and prediction pass through a contrast model inspired by S-CIELAB. Lab filter widths are 0.015°, 0.032° and 0.045° with a weak subtractive brightness surround. The common target omits sharpening and gamut fitting.

[Scores](scores.csv) and [means](summary.csv) separate detail error, texture correlation (higher wins), grain, neutral chroma noise, banding, edge attenuation and directional streaks. These proxies can confuse texture with defects. Tests detect blur, stepped ramps, stripes, colour noise and wrong hue. In [fixed regions](regions.csv), varying spread σ from 0.8 to 2.4 px gave astronaut cheek errors of 1.61–1.77 for Feedback versus 15.86–16.26 for JJN. At σ 1.35, Feedback scored 1.30 on lake sky and 3.89 on leaves, versus 7.70 and 19.06 for JJN.

All 17 scenes favoured Feedback over both favourites at 1 m in simulation. Eleven smaller tests (384 × 512) added portraits, baby art, fur, grass, monochrome, a poster scan, type, paint, synthetic snow, blue gradient and bright toy balls. The toys still scored 4.30. This was exploratory, with no independent observer study.

<div style="break-before:page"></div>

## 4 · Cost, risks and reproduction

**Node 24.22.2, Apple M5 Max, one sharp worker.** A cold portrait through BMP encoding took 5.98 CPU seconds and 384 MiB peak RSS for Feedback, 7.18 s and 373 MiB for Balance, 5.74 s and 382 MiB for Print. A 10× slowdown would still fit 120 seconds. The NUC is untested. Huge inputs or concurrency could exceed 1 GB.

**Baseline fidelity.** The supplied epdoptimize 1.4.2 JS engine used the offline page’s corrected palette and automatic tone settings, with serpentine diffusion. Auto used the library suggestion. The page locked 1.2.0 and used browser resizing, so these baselines are approximations.

**Stay with stock drive.** On the documented bench, 16 raw codes gave seven groups and reduced grain 22% with little photo improvement (11.64 to 11.59). These differ from BMP indices. Two passes produced peach and grey, but a repeated portrait shifted 18.22 ΔE₀₀. Optical traces showed strong early dependence on the previous state. Five-pass Spectra35 took 256–329 seconds including staging and cooldown. [Residual DC can damage electrophoretic displays](https://statics.scnu.edu.cn/pics/aoe/2014/0508/20140508112156532.pdf). Permanent damage risk here is unquantified. No device contact or firmware build.

### Run locally from research/openpaper

```sh
date && node render.mjs /path/to/photo.jpg all
date && node --test *.test.mjs
date && node verify.mjs
```

Replace `all` with `feedback`, `balance`, `print` or another method ID in the CSV. Output defaults to `compare/render/`. Optional trailing arguments are the output directory and normalised focus x and y. Vendor paths require the supplied checkout, located automatically here or via `EPDOPTIMIZE`. The new methods need only Node and sharp.

To repeat the study, keep the two public JPEGs in `.cache/` as listed with URLs and checksums in `cases.mjs`. Run `node` on each script in order — `cases.mjs`, `evaluate.mjs`, `regions.mjs`, `gamut.mjs`, `compare.mjs`, `panel.mjs`, `verify.mjs`. The blind key persists on reruns. Bulk renders are ignored locally.

### Sources

- Supplied paperlesspaper-docs `1c0dc71`, panel calibration and DKE 13.3-inch pages, 10 November 2026 measurements JSON and CSV, 21 November photo metrics, traces and codes, Spectra35 trials. [Measured facts](patches.csv) for DEPG1330RTE133F5HP. Offline firmware `9bc585d` for profile settings only.
- [epdoptimize](https://github.com/paperlesspaper/epdoptimize) `eda8588`, Apache-2.0, library and sample set. [Astronaut Jessica Watkins](https://commons.wikimedia.org/wiki/File:Jessica_Watkins_Astronaut_portrait.jpg) by NASA/Bill Stafford. [Infant portrait 72-3413](https://www.trumanlibrary.gov/photograph-records/72-3413) by D.P. Thomson, Harry S. Truman Library & Museum.
- [Yule–Nielsen model](https://aidam.mpi-inf.mpg.de/data/pdfs/ybmr.pdf), [colour direct search](https://library.imaging.org/admin/apis/public/api/ist/website/downloadArticle/ei/29/18/art00014), [blue noise](https://hajim.rochester.edu/ece/sites/parker/assets/pdf/44%20-%20Digital%20halftoning%20technique%20using%20a%20blue-noise%20mask.pdf), [S-CIELAB](https://web.stanford.edu/~jefarrel/Publications/1990s/1997_Zhang_Silverstein_Farrell_Wandell.pdf) and [CIEDE2000 test data](https://www.hajim.rochester.edu/ece/sites/gsharma/ciede2000/).
