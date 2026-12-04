# newmusicnow (KazPicks)

New albums and singles each week.

- `scripts/build-data.mjs` builds `data/releases.json` from ListenBrainz (every new release),
  Apple + Deezer charts (what's being played) and critic RSS feeds (what's being covered).
  No API keys. Run it locally with `node scripts/build-data.mjs`.
- `.github/workflows/update-releases.yml` runs it daily and commits the result.
  You can also run it by hand from the repo's Actions tab.
- `index.html` reads `data/releases.json`. Hosted on GitHub Pages.
- If a source breaks, the page says which one is down; the rest keep working.
