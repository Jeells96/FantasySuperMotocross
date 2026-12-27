# Fantasy SMX league bot + push worker

Cloudflare Worker `fantasy-smx-push` (https://fantasy-smx-push.jarens-contests.workers.dev)
runs the league and sends its phone notifications.

- **League engine** (`engine.js`, rules in `../league-core.js`): sets up each new
  season from supermotocross.com/schedule (rounds, rider pool from last year's
  450 results, draft date) for each series in turn (Supercross → Pro Motocross →
  SMX Playoffs), opens the draft with a random order (no pick timer), and scores
  each round from the official results (box score → season points table),
  including holeshots and the wildcard draw/reshuffle. If results still aren't
  up 12 hours after the start, only the admin gets a heads-up. It writes only
  changed fields, with an `updateTime` precondition, and keeps daily KV backups.
- Runs: right after any save in the app (`/kick`), hourly (`0 * * * *`), and
  every 10 minutes on UTC Saturdays/Sundays (`*/10 * * * SAT,SUN`) — that one only
  does work while a race's results are due. Live points during races are worked
  out in the app from `/live` (an 8-second edge-cached relay of the official
  timing feed), so nothing is stored or polled server-side.
- After the engine, it works out who needs to know what (`notify-core.js`, shared with
  the app) and sends Web Push messages. Each alert is sent once (some repeat:
  "you're on the clock" every 6 hours between 9 AM and 9 PM, injured-rider reminders on race weekend).
- Alerts go out as soon as they happen. There are no quiet hours.
- Each delivered alert is added to that person's log (`inbox:<accountId>` in KV,
  last 60 items or 60 days). The app-icon badge is the number of unread alerts.
  Opening the bell in the app marks them read; "Clear all" empties the log.

## Endpoints

| Method | Path | Body | What |
|---|---|---|---|
| GET | `/health` | | status |
| GET | `/vapid` | | public VAPID key |
| GET | `/live?series=sx\|mx\|smx` | | official live timing feed (relay) |
| POST | `/subscribe` | `{accountId, subscription, tz}` | save this phone for an account |
| POST | `/unsubscribe` | `{endpoint}` | forget this phone |
| POST | `/test` | `{accountId}` | send a test alert |
| POST | `/kick` | `{}` | run a check now (rate limited) |
| POST | `/inbox` | `{accountId}` | notification log + unread count |
| POST | `/inbox/read` | `{accountId}` | mark all read |
| POST | `/inbox/clear` | `{accountId}` | empty the log |
| POST | `/run` | | run the league engine now (retries results immediately) |
| POST | `/engine-status` | | last engine run |
| POST | `/backups` | | list automatic backups |
| POST | `/backup` | `{key}` | one backup |

## Deploy

```sh
./worker/deploy.sh                 # uses the Cloudflare API (account c5d1f3dd…)
```

The script bundles `notify-core.js` + `worker/worker.js`, uploads them, binds the
`fantasy-smx-push` KV namespace and `VAPID_PUBLIC_KEY`, keeps the existing
`VAPID_PRIVATE_JWK` secret, and sets the two crons. Set `CF_API_TOKEN` if
your environment doesn't inject one. To set a brand-new VAPID key pair, pass
`VAPID_PRIVATE_JWK='<jwk json>'` and update `VAPID_PUBLIC_KEY` in both
`deploy.sh` and `index.html` (everyone then re-enables notifications once).
