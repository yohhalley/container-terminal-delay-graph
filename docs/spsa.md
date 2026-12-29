# SPSA from random starts

`npm run spsa` tunes the 23 settings that may be tuned (`src/sim/params.ts`; the four stowage limits stay fixed) from five random starts, each on its own terminal seed. Raw results: `spsa.json`.

- Score: quay crane moves per hour over days 8 to 16, less 1 per 100 boxes left behind.
- On eight terminals not used for tuning, the five end points scored 0.3 to 0.7 moves per hour above the start values (23.9). The average of the five scored 0.6 above.
- The score does not see weight inversions. Boxes loaded onto a lighter one: 3.5% with the start values, 5.6% with the average, 2.4% to 9.9% with single end points.
- The start values in the app are unchanged.
