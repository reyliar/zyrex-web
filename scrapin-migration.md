# Scrapin migration inventory

This document records every Scrapin-dependent path found before removal.

## Website / Worker

- `js/audios.js` calls `/api/audios/collection`, `/api/audios/download` and `/api/audios/log`.
- `workers/api.js` used Scrapin for the TikTok collection feed and watermark-free audio/video resolution.
- `workers/api.js` used Scrapin profile resolution for TikTok and Instagram creator links.
- `workers/api.js` used Scrapin product endpoints for Payhip, Patreon, Boosty and related store URLs.
- `workers/api.js` used rendered HTML scraping for creator aggregators and store link discovery.
- `admin-publish.html` calls `/api/scrape` for product enrichment.
- `js/chunks/wizard.chunk.js` calls `/api/hlx/resolve` and `/api/scrape` during creator/product discovery.
- `admin-leaks.html` calls `/api/hlx/resolve` and store discovery from creator bios.
- `wrangler.workers.toml` documented `SCRAPIN_API_KEY` as a Worker secret.
- `js/i18n.js` contained Scrapin-specific user-facing copy.

## Bot

- `zyrex-bot/start.py` retains the legacy `/api/audio/stream` URL migration logic.
- `zyrex-bot/aisha_bot.py` had no web search provider and explicitly told the model not to claim web searches.
- `zyrex-bot/data/payhip_scraper_perf.json` is retained as migration evidence only.

## Replacement contract

The Worker calls the Zyrex API through `ZYREX_API_URL` with `ZYREX_API_KEY`.
The API is expected to provide `/v1/scrape`, `/v1/profile`, `/v1/product`,
`/v1/audio/collection`, `/v1/audio/resolve`, and `/v1/search` over HTTPS.
Provider secrets stay on the VPS.
