#!/usr/bin/env node
/**
 * Search the IGDB API for PlayStation games and add them to ps-games.json.
 *
 * Usage:
 *   node scripts/add-ps-game.js              search and add games
 *   node scripts/add-ps-game.js --platinum   toggle platinum trophies
 *   node scripts/add-ps-game.js --refresh    re-read every rating from IGDB (non-interactive)
 *
 * Requires Twitch developer credentials (IGDB uses Twitch OAuth).
 * Set TWITCH_CLIENT_ID and TWITCH_CLIENT_SECRET in .env
 * Get them at https://dev.twitch.tv/console/apps
 */

import { readFileSync, writeFileSync, existsSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';

// Loaded in run() for the interactive modes only, so --refresh runs without node_modules.
let search, confirm;

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, '..');
const OUTPUT_PATH = join(ROOT, 'public', 'data', 'ps-games.json');

const envPath = join(ROOT, '.env');
if (existsSync(envPath)) {
  for (const line of readFileSync(envPath, 'utf8').split('\n')) {
    const match = line.match(/^\s*([^#=]+?)\s*=\s*(.*)\s*$/);
    if (match && !process.env[match[1]]) process.env[match[1]] = match[2];
  }
}

const CLIENT_ID = process.env.TWITCH_CLIENT_ID;
const CLIENT_SECRET = process.env.TWITCH_CLIENT_SECRET;

if (!CLIENT_ID || !CLIENT_SECRET) {
  console.error('Error: TWITCH_CLIENT_ID and TWITCH_CLIENT_SECRET are required in .env');
  console.error('Get them at https://dev.twitch.tv/console/apps');
  process.exit(1);
}

const PS_PLATFORMS = {
  167: 'PS5',
  48: 'PS4',
  9: 'PS3',
  8: 'PS2',
  7: 'PS1',
  38: 'PSP',
  46: 'PS Vita',
};
const PS_IDS = Object.keys(PS_PLATFORMS);
// Newest console first. A game on several PlayStations gets the newest one.
const PS_NEWEST_FIRST = [167, 48, 46, 9, 38, 8, 7];

let accessToken = null;

async function authenticate() {
  const res = await fetch(
    `https://id.twitch.tv/oauth2/token?client_id=${CLIENT_ID}&client_secret=${CLIENT_SECRET}&grant_type=client_credentials`,
    { method: 'POST' }
  );
  if (!res.ok) throw new Error(`Twitch auth failed: ${res.status}`);
  const data = await res.json();
  accessToken = data.access_token;
}

async function igdbQuery(endpoint, body) {
  const res = await fetch(`https://api.igdb.com/v4/${endpoint}`, {
    method: 'POST',
    headers: {
      'Client-ID': CLIENT_ID,
      'Authorization': `Bearer ${accessToken}`,
      'Content-Type': 'text/plain',
    },
    body,
  });
  if (!res.ok) throw new Error(`IGDB error: ${res.status}`);
  return res.json();
}

async function searchGames(query) {
  const platformFilter = PS_IDS.join(',');
  const results = await igdbQuery('games', `
    search "${query}";
    fields name, platforms, genres.name, cover.image_id, first_release_date, rating, collections.name, themes.name, involved_companies.company.name, involved_companies.developer, url, websites.url, websites.category;
    where platforms = (${platformFilter});
    limit 10;
  `);
  return results;
}

function getPlatform(game) {
  if (!game.platforms) return 'PS4';
  const id = PS_NEWEST_FIRST.find((id) => game.platforms.includes(id));
  return id ? PS_PLATFORMS[id] : 'PS4';
}

function getCoverUrl(game) {
  if (!game.cover || !game.cover.image_id) return null;
  return `https://images.igdb.com/igdb/image/upload/t_cover_big/${game.cover.image_id}.jpg`;
}

function getYear(game) {
  if (!game.first_release_date) return '?';
  return new Date(game.first_release_date * 1000).getFullYear().toString();
}

function loadGames() {
  try {
    return JSON.parse(readFileSync(OUTPUT_PATH, 'utf8'));
  } catch {
    return [];
  }
}

function saveGames(games) {
  writeFileSync(OUTPUT_PATH, JSON.stringify(games, null, 2) + '\n');
}

async function runPlatinum() {
  const games = loadGames();
  console.log(`\nToggle platinum trophies (Ctrl+C to exit).\n`);

  while (true) {
    const choice = await search({
      message: 'Search a game to toggle platinum:',
      source: (input) => {
        const filtered = games
          .map((g, i) => ({ ...g, index: i }))
          .filter((g) => !input || g.title.toLowerCase().includes(input.toLowerCase()));
        return filtered.map((g) => ({
          name: `${g.platinum ? '🏆' : '  '} ${g.title}`,
          value: g.index,
        }));
      },
    });

    games[choice].platinum = !games[choice].platinum;
    const status = games[choice].platinum ? 'earned' : 'removed';
    console.log(`  → Platinum ${status} for "${games[choice].title}"\n`);
    saveGames(games);
  }
}

async function runRefresh() {
  // Not loadGames(): an unreadable file must fail the run, not look like an empty list.
  const games = JSON.parse(readFileSync(OUTPUT_PATH, 'utf8'));
  const withId = [];
  for (const g of games) {
    if (Number.isInteger(g.igdbId)) withId.push(g);
    else console.log(`  skipped (no igdbId): ${g.title}`);
  }

  await authenticate();
  const ratings = new Map();
  // IGDB returns 10 rows unless told otherwise and at most 500 per request.
  for (let i = 0; i < withId.length; i += 500) {
    const ids = withId.slice(i, i + 500).map((g) => g.igdbId);
    const rows = await igdbQuery('games', `fields rating; where id = (${ids.join(',')}); limit 500;`);
    for (const row of rows) ratings.set(row.id, row.rating);
  }

  let changed = 0;
  for (const g of withId) {
    const rating = ratings.get(g.igdbId);
    if (!rating) {
      console.log(`  kept ${g.rating} (IGDB returned no rating): ${g.title}`);
      continue;
    }
    const rounded = Math.round(rating);
    if (rounded === g.rating) continue;
    console.log(`  ${g.title}: ${g.rating} → ${rounded}`);
    g.rating = rounded;
    changed++;
  }

  if (!changed) {
    console.log(`No score changed (${withId.length} games checked).`);
    return;
  }
  saveGames(games);
  console.log(`Updated ${changed} of ${withId.length} scores.`);
}

async function run() {
  if (process.argv.includes('--refresh')) {
    return runRefresh();
  }

  ({ search, confirm } = await import('@inquirer/prompts'));

  if (process.argv.includes('--platinum')) {
    return runPlatinum();
  }

  console.log('Authenticating with Twitch...');
  await authenticate();
  console.log('Authenticated.\n');

  const games = loadGames();
  const existing = new Set(games.map((g) => g.title));

  console.log(`Currently tracking ${games.length} games.`);
  console.log('Search for games to add (Ctrl+C to exit).\n');

  while (true) {
    const resultsById = new Map();

    const selected = await search({
      message: 'Search for a game:',
      source: async (input) => {
        if (!input || input.length < 3) return [];
        await new Promise((r) => setTimeout(r, 400));
        try {
          const results = await searchGames(input);
          for (const g of results) resultsById.set(g.id, g);
          return results.map((game) => {
            const platform = getPlatform(game);
            const year = getYear(game);
            const alreadyAdded = existing.has(game.name);
            const prefix = alreadyAdded ? '[✓]' : '   ';
            return {
              name: `${prefix} ${game.name} (${platform}, ${year})`,
              value: game.id,
            };
          });
        } catch (err) {
          return [{ name: `Error: ${err.message}`, value: null }];
        }
      },
    });

    if (!selected) continue;

    const game = resultsById.get(selected);
    if (!game) continue;

    if (existing.has(game.name)) {
      console.log(`  "${game.name}" is already in your list.\n`);
      continue;
    }

    const platform = getPlatform(game);
    const genre = game.genres?.[0]?.name || null;
    const cover = getCoverUrl(game);
    const rating = game.rating ? Math.round(game.rating) : null;
    // IGDB lists the most specific series first; a game can be in several.
    const collection = game.collections?.[0]?.name || null;
    const themes = game.themes?.map((t) => t.name) || [];
    const developer = game.involved_companies
      ?.find((c) => c.developer)?.company?.name || null;
    const psStoreUrl = game.websites?.find((w) => w.url?.includes('store.playstation.com'))?.url || null;
    const url = psStoreUrl || game.url || null;

    console.log(`\n  Title:      ${game.name}`);
    console.log(`  Platform:   ${platform}`);
    console.log(`  Genre:      ${genre || '—'}`);
    console.log(`  Year:       ${getYear(game)}`);
    console.log(`  Rating:     ${rating ? `${rating}/100` : '—'}`);
    console.log(`  Collection: ${collection || '—'}`);
    console.log(`  Themes:     ${themes.length ? themes.join(', ') : '—'}`);
    console.log(`  Developer:  ${developer || '—'}`);
    console.log(`  URL:        ${url || '—'}`);
    console.log(`  Cover:      ${cover ? 'yes' : 'no'}`);

    const ok = await confirm({ message: `Add "${game.name}" to your list?`, default: true });

    if (ok) {
      const platinum = await confirm({ message: 'Platinum trophy earned?', default: false });
      const entry = { title: game.name, igdbId: game.id, platform, genre, cover, rating, collection, themes, developer, url, platinum };
      games.push(entry);
      existing.add(game.name);
      saveGames(games);
      console.log(`  → Added! (${games.length} games total)\n`);
    } else {
      console.log('  → Skipped.\n');
    }
  }
}

run().catch((err) => {
  if (err.name === 'ExitPromptError') process.exit(0);
  console.error(err);
  process.exit(1);
});
