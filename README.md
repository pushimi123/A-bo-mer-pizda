# Tennis paper-trading bot (Kalshi)

A bot that prices Kalshi ATP and WTA match markets, places **simulated** bets from a
**$20 paper bankroll**, settles them from the Kalshi result, and shows a live dashboard.

No real money is used and no orders are sent. The Kalshi API is read-only here.

## Live site

- Dashboard: <https://kalshi-tennis-board-zyqsta.freebuff.site/>
- Live price board: <https://kalshi-tennis-board-zyqsta.freebuff.site/board.html>
- Live JSON: <https://kalshi-tennis-board-zyqsta.freebuff.site/api/live>
- One engine step: <https://kalshi-tennis-board-zyqsta.freebuff.site/api/tick>

The site runs the same paper-bet engine as this repo, in a Worker with D1 storage.
See **The engine on the site** below.

## Run it

```bash
python3 -m venv .venv
.venv/bin/pip install -r requirements.txt
bash run.sh         # http://localhost:3000
```

The bot starts with the web server and runs a cycle every `POLL_SECONDS` (60s by default):
it refreshes prices, prices each match, places paper bets, settles finished ones, and
writes a bankroll snapshot. The process must stay up to keep trading; see **Run 24/7**.

Self-check of the whole pipeline (fake market, throwaway database):

```bash
.venv/bin/python scripts/selftest.py
```

## How it decides

0. **Market discovery**: the bot reads the Kalshi series list and watches every tennis
   head-to-head series (ATP, WTA, Challenger, ITF, Laver Cup, United Cup, Six Kings,
   exhibitions, doubles), not just two fixed tickers.
1. **Player strength** comes from two sources, both in logit units:
   - Kalshi tournament-winner markets (KXATP / KXWTA), normalized to a field and centered.
   - An Elo rating built from settled Kalshi results. Elo becomes the main input after 5
     matches. A player with 1 to 4 matches keeps a **provisional** rating: the same skill
     gap, shrunk toward zero in proportion to the matches seen, so a lucky result cannot
     dominate and more of the field can be priced.
2. **Win probability** = `sigmoid(beta * (skill_a - skill_b))`. `beta` starts at 1.0 and is
   refit by Newton's method once 40 predictions have resolved.
3. **Edge** = model probability − ask price. The bot buys YES or NO only when the edge is
   at least `MIN_EDGE` (7c), the price is between 10c and 85c, and the market has volume.
4. **Stake** is quarter Kelly, capped at 5% of equity per bet. At most 5 open bets.
5. **Settlement** uses the market result from Kalshi. Every prediction is stored, so
   calibration and Brier score can be checked later.
6. **Exits.** An open bet is sold before the result in two cases: a **stop loss** at
   −40% of the money at risk, or a **take profit** at +25% once the model edge has
   gone (under 5c). While the model still sees 5c or more of edge the bot holds.

## Honest limits

- **No result is guaranteed.** The model can be wrong; the bot is built to record and
  measure that, not to promise wins.
- **No live tennis scores.** Sports data APIs were blocked from the server, so the bot
  cannot tell when a match has started. It only takes positions at least 4 hours before
  the market closes (`MIN_MINUTES_TO_CLOSE`), which is before most matches end.
- **Kalshi lists no tennis match markets in some weeks.** When that happens the live
  card says zero and the bot places no bets. It polls every 60 s until markets appear.
- **Some markets stay unpriced.** A player with no settled Kalshi match, or a doubles
  pair, cannot be priced: the model leaves it `—` and never bets on it. The dashboard
  shows how many live singles markets are priced, how many wait for a rating, and how
  many doubles are left out. In December 2026 that was about 81% of singles markets.
- Paper fills use the live ask price plus the Kalshi fee formula (7% × p × (1−p), rounded
  up to a cent). Real fills can be worse.

## Dashboard

The dashboard is `web/index.html` locally and `site/public/index.html` on the site;
the live price board is `site/public/board.html`.

- Equity curve, cash, realized and unrealized P&L, win rate.
- Open bets marked to the current price, plus closed bets, including ones sold early.
- Rating coverage: how many live singles match markets are priced, how many still wait
  for a rating, how many doubles are left out, and how many series the Elo seed finished.
- "Model vs market" table for every tennis market the bot prices.
- Calibration bars (predicted vs observed) and Brier score.
- Pause / resume, activity log, CSV export of bets and predictions.
- **Live Kalshi data** card: current bid, ask, mid, last price, volume, open interest and
  model probability for every active tennis match market, plus the tournament markets.
  `GET /api/live` returns the same JSON.
- The card and the engine call the same function (`app/pricing.py` locally,
  `site/pricing.js` on the site) to read prices and to make model probabilities, so the
  two can never show different numbers for one market.

## Deploy the site

The site lives in `site/` and is a Cloudflare Worker plus static files. It needs one
D1 database, bound as `DB`, in both the preview and the production environment.

```
site/manifest.json       Worker entrypoint, module list and assets folder
site/worker.js           routes: Kalshi reads, live feed, state, tick, CSV export
site/kalshi.js           read-only Kalshi client with the call budget
site/feed.js             series discovery and per-series snapshots in D1
site/config.js           rules and constants, the same values as app/config.py
site/db.js               D1 tables and storage helpers
site/pricing.js          the one price reader plus futures strength
site/model.js            Elo, provisional skill, win probability and the bet rule
site/settle.js           settle paper bets from the Kalshi result
site/seeding.js          Elo seed from settled matches, two series per step
site/trading.js          predictions, bets, take profit, stop loss, snapshots
site/engine.js           one trading step per request
site/state.js            dashboard state, CSV export, health
site/test_engine.mjs     runs the engine against real Kalshi data on node:sqlite
site/public/             index.html (dashboard), board.html, dash-*.js, board.js, CSS
site/site-id.txt         the site id (not in git)
.github/workflows/       tick.yml: the 5-minute pinger for /api/tick
```

Steps:

1. Deploy the site from the Freebuff Sites panel with manifest path
   `site/manifest.json`. Add a D1 database named `DB` to the preview and to
   production. The engine creates its tables on the first request.
2. Deploy to preview first and open
   `https://kalshi-tennis-board-zyqsta-preview.freebuff.site/`. A cold site prices
   `0` markets at first; the engine fills in the series snapshots and the Elo history
   a few series per step.
3. When the preview is good, deploy to production and publish it.
4. Check `…/api/health`: `ok` is true when a cycle ran in the last 5 minutes, and it
   reports how many markets are priced and how many still wait for a rating.

To test the engine without deploying, run it against the real Kalshi API. The test
uses `node:sqlite` in place of D1, so it needs Node 22 or newer and no install:

```bash
node site/test_engine.mjs
```

## The engine on the site

The Python bot needs a process and a file. A Site has neither: it runs a Worker for
a request and nothing in between. So the `site/` modules are a port of
`app/engine.py`, `app/pricing.py`, `app/strategy.py` and `app/ratings.py` that keep
their state in D1 and run one **step** per request, at most once a minute:

1. Read futures markets (KXATP, KXWTA) and turn the prices into player strength.
2. Settle open paper bets from the Kalshi result.
3. Seed Elo from settled tennis results: two series per step, three pages of 1,000
   settled markets each, taken from the calls the price refresh leaves free. Series
   with unrated open matches go first, and each series keeps its page cursor so the
   next step reads deeper history.
4. Sell an open bet on a stop loss or on a take profit whose edge has gone.
5. Price every open match with the same `quote()` and model as the board, then
   place paper bets: edge of 7c or more, 10c to 85c, quarter Kelly, at most 5 open
   bets, one per match, only 4 hours or more before close.
6. Write a bankroll snapshot and the activity log.

Same rules, same prices, same $20 paper bankroll as the local bot. What is
different on the site, and why:

- **One step per request, driven from outside.** Sites has no cron and no daemon.
  `.github/workflows/tick.yml` calls `GET /api/tick` every 5 minutes, and a page view
  or the dashboard poll also runs a step. GitHub can delay a scheduled job and turns
  the schedule off after 60 days without repo activity; open the Actions tab and
  re-enable it if that happens.
- **One Worker call can make about 20 Kalshi requests.** Prices are cached in D1 per
  series (6 series refreshed per step), and the history seed gets the calls the
  refresh leaves free.
- **Exits are paper too.** A take profit or a stop loss sells at the live bid, pays the
  same fee formula, and is stored as a `sold` bet with its own P&L line.
- **The Elo history seed is incremental.** The local bot replays about 25,000 settled
  markets at start-up. The site reads 2 series per step, 3 pages of 1,000 settled
  markets each, and then walks into older pages. Some ITF series hold only a short
  history, so a few players keep a provisional rating from one to four matches.
- **No real account link.** `KALSHI_KEY_ID` and `KALSHI_PRIVATE_KEY_PATH` are not used
  on the site; the account card stays hidden.

## Run 24/7

The server must stay running. On a Linux host with systemd:

```ini
# /etc/systemd/system/tennis-bot.service
[Unit]
Description=Tennis paper bot
After=network-online.target

[Service]
WorkingDirectory=/opt/tennis-bot
ExecStart=/opt/tennis-bot/.venv/bin/uvicorn app.api:app --host 0.0.0.0 --port 3000
Restart=always
RestartSec=5
Environment=STARTING_BANKROLL=20

[Install]
WantedBy=multi-user.target
```

```bash
sudo systemctl enable --now tennis-bot
```

State lives in `data/bot.db` (SQLite). Back that file up to keep the history.

### The published site

Sites has no cron, so the published engine is driven from outside:

- `.github/workflows/tick.yml` calls `GET /api/tick` every 5 minutes. GitHub can delay
  a schedule, and it turns the schedule off after 60 days of repo inactivity; open the
  Actions tab and re-enable it if that happens.
- The dashboard polls `/api/state` every 10 seconds and the live card polls `/api/live`
  every 15 seconds. Each poll runs an engine step when the 55-second gate is open.

`/api/tick` returns the health object plus the priced, unrated and open market counts,
so a pinger log shows coverage growing.

## Optional: link your Kalshi account (read-only)

Set `KALSHI_KEY_ID` and `KALSHI_PRIVATE_KEY_PATH` (PEM file) to show your real balance and
position count on the dashboard. The key is only used for signed GET requests. Keep the
key file out of git.

## Settings

All are environment variables; defaults in `app/config.py` and `site/config.js`.

| Variable | Default | Meaning |
| - | - | - |
| `STARTING_BANKROLL` | 20 | Paper bankroll in dollars |
| `PORT` | 3000 | Web port |
| `KALSHI_ENV` | prod | `prod` or `demo` |
| `POLL_SECONDS` | 60 | Cycle interval |
| `MIN_EDGE` | 0.07 | Minimum model edge to bet |
| `MIN_PRICE` / `MAX_PRICE` | 0.10 / 0.85 | Allowed price range |
| `KELLY_FRACTION` | 0.25 | Fraction of full Kelly |
| `MAX_STAKE_FRACTION` | 0.05 | Max equity share per bet |
| `MAX_OPEN_BETS` | 5 | Concurrent open bets |
| `MIN_MINUTES_TO_CLOSE` | 240 | Pre-match safety window |
| `TAKE_PROFIT_RETURN` | 0.25 | Sell a paper bet at +25% once the edge is gone |
| `STOP_LOSS_RETURN` | 0.40 | Sell a paper bet at −40% |
| `HOLD_EDGE` | 0.05 | Edge that keeps a winner in the book |
| `BETA_DEFAULT` | 1.0 | Starting model scale |
