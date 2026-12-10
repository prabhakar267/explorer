# Scripts

## manage-visited.js

Interactive CLI to mark/unmark UNESCO World Heritage Sites and US National Parks as visited. Provides a fuzzy search interface to find sites and toggle their visited status. Data is saved to `public/data/visited-unesco.json` (UNESCO reference numbers, the `id` field of `unesco-sites.json`) and `public/data/visited-parks.json` (park `id`s from `us-parks.json` (the NPS `parkCode`, except `seki-sequoia` and `seki-kings-canyon`, which share the parkCode `seki`)), so renaming a site does not lose a visit.

```bash
npm run visited
```

## add-ps-game.js

Search the IGDB API for PlayStation games (PS1–PS5) and add them to the tracker. Fetches cover art, rating, developer, and themes. The link is the game's official site, else its PlayStation Store page, else its IGDB page. Data is saved to `public/data/ps-games.json`.

Requires Twitch developer credentials in `.env`:

```
TWITCH_CLIENT_ID=your_client_id
TWITCH_CLIENT_SECRET=your_client_secret
```

Get credentials at https://dev.twitch.tv/console/apps

```bash
npm run games
```

To toggle platinum trophy status on existing games:

```bash
npm run games -- --platinum
```

To re-read every game's IGDB rating (stored as a float rounded to 2 decimals; the UI shows 1) (non-interactive; the `Refresh PlayStation scores` workflow runs this weekly):

```bash
npm run games -- --refresh
```

Each entry is looked up by its `igdbId`, which new adds store automatically. An entry without one is skipped, and a game IGDB returns no rating for keeps its stored score. The file is rewritten only if a score moved.

## extract-us-parks.cjs

Fetches the canonical 64 US National Parks from the NPS API and writes `public/data/us-parks.json`. The expected count is asserted via `EXPECTED_PARKS` — bump it when a park is designated or redesignated.

```bash
node scripts/extract-us-parks.cjs
```

Optionally set `NPS_API_KEY` in `.env` to avoid the `DEMO_KEY` rate limit. Get a key at https://developer.nps.gov.

## extract-park-boundaries.cjs

Fetches park boundary polygons (GeoJSON `MultiPolygon`) from `/mapdata/parkboundaries/{parkCode}` for every park in `us-parks.json`. Writes one file per park to `public/data/park-boundaries/{parkCode}.json` and an index at `public/data/park-boundaries/index.json`.

```bash
node scripts/extract-park-boundaries.cjs
```

Requires `NPS_API_KEY` in `.env` (the boundaries endpoint is rate-limited and `DEMO_KEY` runs out quickly across one call per park).

Each polygon is passed through `simplify-park-boundaries.cjs` before it is written, so the committed files are already simplified.

## simplify-park-boundaries.cjs

Simplifies the boundary GeoJSON in `public/data/park-boundaries/` in place using [mapshaper](https://github.com/mbloch/mapshaper): Visvalingam simplification at a 20 m tolerance (keeping every ring), coordinates rounded to 5 decimals (~1 m), and NPS metadata stripped down to `fullName`. The raw API output is survey-grade (Grand Canyon alone is 8.6 MB); simplified, the whole directory is ~2 MB instead of ~22 MB.

`extract-park-boundaries.cjs` runs this automatically. Run it by hand only after changing the tolerance or precision constants at the top of the script:

```bash
npm run boundaries:simplify          # all parks
npm run boundaries:simplify -- grca  # one park
```
