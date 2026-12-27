# Fantasy SMX league bot + push worker

Cloudflare Worker `fantasy-smx-push` (https://fantasy-smx-push.jarens-contests.workers.dev)
runs the league and sends its phone notifications.

- **League engine** (`engine.js`, rules in `../league-core.js`): sets up each new
  season from supermotocross.com/schedule (rounds, rider pool from last year's
  450 results, draft date), opens the draft with a random order, auto-picks when
  a pick clock runs out (and everything left 2h before round 1), copies the live
  timing order into `state.live` during races, and scores each round from the
  official results (box score → season points table → SX live timing final),
  including holeshots and the wildcard draw/reshuffle. It writes only changed
  fields, with an `updateTime` precondition, and keeps daily KV backups.
- The cron fires every minute. A full run happens every 5 minutes, and every
  minute on race nights or when a pick clock/draft opening is due (keeps KV
  writes under the free-plan cap). Saves in the app also trigger a run.
- After the engine, it works out who needs to know what (`notify-core.js`, shared with
  the app) and sends Web Push messages. Each alert is sent once (some repeat:
  "you're on the clock" every 4 hours, injured-rider reminders on race weekend).
- Alerts go out as soon as they happen. There are no quiet hours.
- Each delivered alert is added to that person's log (`inbox:<accountId>` in KV,
  last 60 items or 60 days). The app-icon badge is the number of unread alerts.
  Opening the bell in the app marks them read; "Clear all" empties the log.

## Endpoints

| Method | Path | Body | What |
|---|---|---|---|
| GET | `/health` | | status |
| GET | `/vapid` | | public VAPID key |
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
`VAPID_PRIVATE_JWK` secret, and sets the every-minute cron. Set `CF_API_TOKEN` if
your environment doesn't inject one. To set a brand-new VAPID key pair, pass
`VAPID_PRIVATE_JWK='<jwk json>'` and update `VAPID_PUBLIC_KEY` in both
`deploy.sh` and `index.html` (everyone then re-enables notifications once).
