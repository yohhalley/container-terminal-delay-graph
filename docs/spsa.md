# SPSA from random starts

## First round: moves per hour and boxes left behind

`npm run spsa -- --inversions 0` tunes the 23 settings that may be tuned (`src/sim/params.ts`; the four stowage limits stay fixed) from five random starts, each on its own scenario (a seed: the vessel schedule, cargo and transshipment, and random events, on the same layout). Raw results: `spsa.json`.

- Score: quay crane moves per hour over days 8 to 16, less 1 per 100 boxes left behind.
- On eight scenarios not used for tuning, the five end points scored 0.3 to 0.7 moves per hour above the start values (23.9). The average of the five scored 0.6 above.
- The score does not see weight inversions. Boxes loaded onto a lighter one: 3.5% with the start values, 5.6% with the average, 2.4% to 9.9% with single end points.
- These results were not adopted, because the share of boxes on lighter ones rose.

## Second round: also counting boxes loaded onto a lighter one

`npm run spsa` uses the same five starts, and the score also loses 1 for every 2.5% of boxes loaded onto one that is lighter by more than the tolerance. Raw results: `spsa-weight.json`. The average of the five end points, rounded, is now the start value of each setting in `src/sim/params.ts`.

Checked on eight more scenarios (seeds 701 to 708), none used before, days 8 to 16:

| | Previous start values | New start values | Average of the first round |
|---|---|---|---|
| QC moves per hour, normal traffic | 23.8 | 24.3 | 24.5 |
| QC moves per hour, berth overlap | 23.2 | 23.6 | 24.1 |
| Loaded onto a lighter box, normal traffic | 3.4% | 1.9% | 5.4% |
| Loaded onto a lighter box, berth overlap | 3.2% | 1.8% | 5.4% |
| Boxes left behind, normal traffic | 39 | 37 | 37 |
| Boxes left behind, berth overlap | 254 | 251 | 264 |

The gain with normal traffic (`grounded`) is 0.5 ± 0.1 (standard error), and with berth overlap 0.4 ± 0.2.

To go back, set `start` in `src/sim/params.ts` to the previous values:

| Setting | Previous | New | Unit |
|---|---|---|---|
| Boxes per allocated block (yard) | 80 | 55 | boxes |
| Outside allocation (yard) | 180 | 120 | points |
| Empty stack (yard) | 30 | 120 | points |
| Weight mismatch (yard) | 40 | 65 | points / class |
| Mixed stack (yard) | 80 | 40 | points |
| Likely rehandle (yard) | 200 | 300 | points / box |
| RTG busy (yard) | 150 | 370 | points / job |
| RTG in another block (yard) | 180 | 530 | points |
| Block fullness (yard) | 100 | 200 | points |
| Distance to block (yard) | 15 | 18 | points / 100 m |
| QC push rate (equipment) | 35 | 35 | moves/h |
| Min trucks per QC (equipment) | 3 | 4 | trucks |
| Max trucks per QC (equipment) | 7 | 9 | trucks |
| Empty travel (equipment) | 60 | 35 | points / min |
| Load priority (equipment) | 60 | 85 | points |
| Truck waiting (equipment) | 10 | 6 | points / min |
| QC waiting (equipment) | 90 | 240 | points |
| RTG block change (equipment) | 240 | 730 | points |
| Yard rehandle (vessel) | 90 | 40 | points / box |
| RTG delay to QC (vessel) | 100 | 40 | % |
| RTG in another block (vessel) | 180 | 160 | points |
| Same block in a row (vessel) | 30 | 140 | points |
| Distance to QC (vessel) | 15 | 2 | points / 100 m |

## Three targets, one at a time (30 December)

Same five starts, but SPSA sees one target only (`--target waiting | mph | missed`). Each row is the average of the
five end points, on eight new seeds (801 to 808).

| Tuned for | Waiting and idle | QC moves/h | Missed boxes | Late vessels | On a lighter box |
| --- | --- | --- | --- | --- | --- |
| Start values | 58% | 24.3 | 61 | 21% | 2.0% |
| Least waiting and idle (`spsa-waiting.json`) | 52% | 22.8 | 84 | 37% | 5.9% |
| Moves per hour (`spsa-mph.json`) | 59% | 24.6 | 62 | 21% | 6.8% |
| Missed boxes (`spsa-missed.json`) | 58% | 24.5 | 62 | 22% | 3.8% |

- Least waiting swaps RTG idle time for RTG driving (700 to 1,373 h). RTG working time stays the same.
- Fewer crews with the same cargo (seeds 801 to 804): 10% fewer drivers costs almost nothing, 30% fewer lowers waiting
  from 55% to 50% but late vessels go from 19% to 58%. With `overlap`, 10% fewer already doubles late vessels.
- To compare crews, change `crews`, not `trucksPerQc`: another fleet size shifts the random numbers and so the cargo.
- Suggested score, not used for tuning yet, lower is better: unproductive crew hours per 1,000 moves (QC waiting,
  RTG idle or driving, truck waiting or idle) + % of vessels leaving late + missed boxes / 10.

## SPSA by the book (30 December)

One pair per iteration, 80 iterations, the last iterate is the result (`scripts/spsa-book.ts`, `spsa-book.json`). Gains
from Spall (1998): alpha 0.602, gamma 0.101, A 8, c 0.30 (spread of the score between runs that differ only in random
events), a 0.088 (first moves of about 0.1 of a dial). Scores, average of the five starts:

| Values | 4 testing seeds | 8 new seeds (`spsa-check.json`) | 8 new seeds, `overlap` |
| --- | --- | --- | --- |
| Original defaults | 22.6 | 22.3 | 19.4 |
| Random starts | 20.7 | not run | not run |
| 1 pair × 80 iterations | 23.4 | 23.0 | 20.4 |
| 4 pairs × 20 iterations | 23.5 | 22.9 | not run |

Averaging pairs is not needed: the same simulations give the same score. The start values stay as they are (23.2 on
the 8 new seeds). About 22% of the nudged values hit the end of a dial, so a smaller c is worth a test.

## By the book, three targets and a combined score (31 December)

`scripts/spsa-targets.ts`, raw runs in `docs/targets/`. Same five starts, 1 pair × 80 iterations, c 0.30, `a` set from 20
trial gradients per target. Combined score, lower is better: U + V + M / 10 + 10 × max(0, H − 3), with U unproductive
crew hours per 1,000 moves, V % late vessels, M missed boxes, H % of boxes on a lighter box. SPSA minimizes its
logarithm. `crews` adds truck drivers (60 to 100%) and RTG crews (50 to 100%) as two more dials.

Final test on 8 new seeds (`check.json`), normal traffic / `overlap`, average of the five end points:

| Tuned for | Combined score | Late vessels | Missed boxes | On a lighter box | QC moves/h |
| --- | --- | --- | --- | --- | --- |
| Original defaults | 298 / 209 | 28 / 36% | 79 / 219 | 3.3 / 3.2% | 23.2 / 23.2 |
| Start values | 296 / 189 | 27 / 25% | 77 / 210 | 1.9 / 1.8% | 23.6 / 23.8 |
| Least waiting and idle | 367 / 364 | 57 / 92% | 86 / 200 | 8.1 / 7.9% | 20.8 / 18.6 |
| Moves per hour | 351 / 232 | 26 / 20% | 73 / 220 | 8.6 / 8.1% | 23.9 / 24.4 |
| Missed boxes | 352 / 306 | 43 / 62% | 79 / 209 | 6.8 / 6.9% | 22.0 / 20.9 |
| Combined | 291 / 201 | 28 / 34% | 80 / 218 | 2.2 / 2.1% | 23.5 / 23.2 |
| Combined + crews | 262 / 233 | 47 / 69% | 86 / 218 | 2.4 / 2.2% | 21.7 / 20.5 |

- With crews as dials, one point per % of late vessels is too little: drivers go home and vessels leave late. In normal
  traffic the ranking flips at about 2.5 points per %.
- The start values are unchanged: they do better than the combined-score result with `overlap`.
- Results differ slightly between computers. `crews` and `check` ran on Linux, the other targets on a Mac.

## Train on one scenario, test on nine (31 December, second round)

`scripts/spsa-cross.ts`, raw runs in `docs/cross/`. The next section repeats this at three traffic levels. Traffic is set by `weeklyMoves` (30,000 quay moves a week to train, 50,000
for the last test) and crews by `crews.perQc`: trucks and RTGs manned per QC expected to work in the shift. SPSA tunes 25 dials
on each of 10 scenarios, 80 iterations each, and every end point runs on the other nine and on 10 new, busier ones.
Combined score: U + 3V + M / 10 + 10 × max(0, H − 3), with QC idle time while a vessel is alongside now part of U.

| Parameters | Score at 30,000 / 50,000 | Late vessels | QC moves/h | Crews per QC (trucks + RTGs) |
| --- | --- | --- | --- | --- |
| Original defaults, full crew | 411 / 265 | 13 / 30% | 24.4 / 23.9 | all 70, 20 to 24 |
| Start values, full crew | 406 / 259 | 14 / 28% | 24.5 / 24.1 | all 70, 20 to 24 |
| Original defaults, 6 + 2 | 347 / 262 | 17 / 29% | 23.4 / 24.3 | 6 + 2 |
| Least waiting | 456 / 544 | 54 / 95% | 19.8 / 17.3 | 5.2 + 1.2 |
| Moves per hour | 392 / 296 | 15 / 30% | 24.1 / 23.9 | 7.2 + 2.6 |
| Combined | 290 / 258 | 15 / 33% | 23.0 / 23.6 | 4.6 + 2.4 |
| Original defaults, learnt crews | 307 / 254 | 18 / 32% | 22.7 / 23.8 | 4.6 + 2.4 |

- The combined result beats the original defaults in all 90 tests on other scenarios. About 85% of the gain is the crews.
- Correction: until 31 December a QC counted as idle after its vessel had left. The waiting figures in the sections above are
  therefore too high, and those SPSA runs for least waiting followed a distorted measure. The combined score did not use it.

## Three traffic levels (1 January)

The same study, trained at 30,000, 50,000 and 70,000 quay moves a week, 10 scenarios each (seeds 2001 to 2030). Every end point
runs at all three levels: `docs/cross/<target>-<traffic>.json` and `check-<traffic>.json`. The quay can do about 58,800 moves a
week, so 70,000 is an overload: 55,000 to 58,000 get done and vessels wait over two days for a berth, which the score leaves out.
If no vessel leaves at all (a few poor random starts at 70,000), all of them count as late.

Combined score by the level trained at and the level tested at, never on the training scenario:

| Parameters | At 30,000 | At 50,000 | At 70,000 | Crews per QC |
| --- | --- | --- | --- | --- |
| Combined, trained at 30,000 | **290** | 258 | 299 | 4.6 + 2.4 |
| Combined, trained at 50,000 | 340 | **261** | 260 | 6.3 + 2.5 |
| Combined, trained at 70,000 | 357 | 262 | **243** | 6.5 + 2.5 |
| Original defaults, 6 + 2 | 348 | 258 | 249 | 6 + 2 |
| Original defaults, full crew | 413 | 272 | 304 | all 70, 20 to 24 |

- Training at the right level matters at 30,000 and 70,000, and makes no difference at 50,000.
- Against 6 + 2 the gain is 59 ± 4 points at 30,000, none at 50,000, and 6 ± 6 at 70,000, which can be chance.
- The fleet has 5 trucks and 1.7 RTGs per QC when all 14 work, so the ratios learnt at the busier levels mean "man everything".
- The runs agree on the crews and on four rules: RTG in another block (yard), box to move out of the way, bonus for loading and
  expected wait at the RTG. The other end points scatter almost as much as the random starts.

## Counting yard rehandles (1 January, second round)

An RTG that moves boxes out of the way counts as working, so no score above saw that time: 11, 19 and 30% of RTG working time at
30,000, 50,000 and 70,000 moves a week with the original defaults. Two targets were added: `rehandles` (boxes moved out of the way
per 100 picked) and `full` (the combined score plus 1 point for each of those). Checks now hold 169 sets.

Each row trained and tested at the same level, 30,000 / 50,000 / 70,000:

| Parameters | New score | Rehandles per 100 | Late vessels |
| --- | --- | --- | --- |
| Original defaults, full crew | 429 / 303 / 362 | 16 / 31 / 58 | 14 / 32 / 47% |
| Original defaults, 6 + 2 | 365 / 287 / 304 | 17 / 30 / 55 | 18 / 28 / 29% |
| Rehandles | 356 / 318 / 394 | 6 / 19 / 42 | 32 / 34 / 49% |
| Combined, old | 312 / 293 / 297 | 23 / 32 / 54 | 15 / 28 / 27% |
| Combined with rehandles | 302 / 297 / 293 | 15 / 31 / 52 | 15 / 29 / 26% |

- Tuned for rehandles, `rehandleStack`, `emptyStack`, `yardDistance` and `rtgChange` converge. The last two go low, where the
  combined score wants them high: a tidy yard costs trips.
- In the new combined score only `rehandleStack` moves closer together. `boxesPerBlock`, `outsideAllocation`, `rtgBusy` and
  `blockFull` scatter under every target.
- At 50,000 moves, sets trained at 30,000 do better than those trained at 50,000 (by 14 ± 5 points).

## Non value added time as the score (1 January, 30,000 moves a week only)

`nva` is the time crewed machines wait, are idle or (RTGs) do a rehandle, in hours per 1,000 moves. `nvalimit` adds 10 points for
every % of vessels leaving late above 15%. Trained and tested like the other targets; checks are in `docs/cross/check-nva*-30000.json`.

| | Hand-set, full crew | Hand-set, 6 + 2 | Combined with rehandles | `nva` | `nvalimit` |
| --- | --- | --- | --- | --- | --- |
| Non value added hours per 1,000 moves | 349 | 266 | 224 | 158 | 239 |
| Late vessels | 14% | 18% | 15% | 91% | 14% |
| QC moves per hour | 24.5 | 23.3 | 23.1 | 15.8 | 23.6 |
| Rehandles per 100 boxes | 16 | 17 | 15 | 29 | 22 |
| On a lighter box | 3.9% | 4.2% | 3.0% | 5.9% | 6.1% |
| Trucks + RTGs per QC | all | 6 + 2 | 4.6 + 2.5 | 2.3 + 1.7 | 5.1 + 2.5 |

- Alone, the score removes trucks until every vessel is late. At 90 s each, rehandles are 1 to 2% of it.
- The size of a part is not its influence. In the combined score, crew hours are 78% of the points, but in the last 40 iterations the
  difference between the two simulations of a pair comes 56% from late vessels, 16% from crew hours, 14% from the stowage
  limit and 13% from rehandles (shares of variance).

## Minimum proof of concept (1 January, 30,000 moves a week)

`scripts/spsa-poc.ts`, raw runs in `spsa-poc.json`. 8 parameters tuned, 17 at the original defaults. 5 random starts on the same 4
scenarios, 20 iterations of 4 averaged pairs, the best of the 5 on 10 other scenarios, then a test on 10 new ones. Score `full`.

| Set | Trucks + RTGs per QC | Winnowing | Test |
| --- | --- | --- | --- |
| Start 5 (winner) | 4.6 + 2.9 | 326 | 328 |
| Start 1 / 2 / 3 / 4 | 4.5 + 2.7 / 4.5 + 2.3 / 7.2 + 2.4 / 4.6 + 2.3 | 341 / 359 / 384 / 391 | 344 / 350 / 397 / 377 |
| Original defaults, winner's crews | 4.6 + 2.9 | not run | 342 |
| Original defaults, 6 + 2 | 6 + 2 | 371 | 381 |

- The winner beats 6 + 2 by 53 ± 8 points, in 10 of 10 scenarios. The crews alone give 39 ± 10, the 6 rules another 13 ± 8.
- Not converged: spread 10 to 12% of the dial for `quayDistance`, `rtgsPerQc` and `rtgDelay`, 16 to 20% for `rtgChange`,
  `yardDistance` and `trucksPerQc` (one start stuck at 7.2), 26 to 27% for `mixedStack` and `rehandleStack`.
- The steps shrink from about 10% of a dial to under 1%, so a start far away never arrives.

### Larger steps for longer (second round)

Same starts, training and winnowing scenarios and first move, but A 20 instead of 2 and 40 iterations instead of 20, and 10 new
test scenarios (`spsa-poc-steps.json`; the command is at the top of the script).

| Spread of the 5 runs, % of the dial | Start | 20 iterations, A 2 | 40 iterations, A 20 |
| --- | --- | --- | --- |
| `trucksPerQc` / `rtgsPerQc` | 33 / 27 | 20 / 11 | 1 / 3 |
| `yardDistance` / `rtgDelay` | 11 / 26 | 17 / 12 | 3 / 4 |
| `quayDistance` / `rtgChange` | 26 / 25 | 10 / 16 | 10 / 16 |
| `mixedStack` / `rehandleStack` | 22 / 30 | 26 / 27 | 17 / 24 |

- Winnowing scores 315 to 326 (first round 326 to 391). Test: the five sets 300 to 313, original defaults with 6 + 2 347, with the
  winner's crews 319, the winner of the first round 305. Average of the five against 6 + 2: 40 ± 7 points better.
- Every start now gets to the same score, but the best score did not improve. The remaining scatter hardly changes the score.

### The same recipe at 50,000 moves a week (2 January)

24 scenarios of its own (`spsa-poc-50000.json`). Test on 10 new scenarios:

| Set | Trucks + RTGs per QC | Score | Late vessels |
| --- | --- | --- | --- |
| The five tuned sets, average | 6.6 + 2.7 | 295 (291 to 304) | 29% |
| Original defaults, winner's crews | 5.9 + 2.8 | 294 | 28% |
| Original defaults, 6 + 2 | 6 + 2 | 304 | 31% |
| Set learnt at 30,000 moves | 4.4 + 2.6 | 311 | 41% |

- The five starts agree again, but the gain over 6 + 2 is not clear: 8 ± 6 points. With all 14 QCs at work the fleet gives 5 trucks and
  1.7 RTGs per QC, so both man everything. With the same crews the tuned rules are level with the defaults (+1 ± 5).
- The set learnt at 30,000 moves is 16 ± 8 points worse than the sets learnt here.
- Spread, % of the dial: `yardDistance` 3, `quayDistance` 4, `rtgsPerQc` 6, `rtgDelay` 10, `rtgChange` and `trucksPerQc` 12,
  `rehandleStack` 19, `mixedStack` 20.
