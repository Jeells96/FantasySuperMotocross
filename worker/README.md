# Fantasy SMX push worker

Cloudflare Worker `fantasy-smx-push` (https://fantasy-smx-push.jarens-contests.workers.dev)
sends the league's phone notifications and keeps each person's notification log.

- Every 5 minutes (and right after any save in the app) it reads `league/state`
  from Firestore, works out who needs to know what (`notify-core.js`, shared with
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

## Deploy

```sh
./worker/deploy.sh                 # uses the Cloudflare API (account c5d1f3dd…)
```

The script bundles `notify-core.js` + `worker/worker.js`, uploads them, binds the
`fantasy-smx-push` KV namespace and `VAPID_PUBLIC_KEY`, keeps the existing
`VAPID_PRIVATE_JWK` secret, and sets the 5-minute cron. Set `CF_API_TOKEN` if
your environment doesn't inject one. To set a brand-new VAPID key pair, pass
`VAPID_PRIVATE_JWK='<jwk json>'` and update `VAPID_PUBLIC_KEY` in both
`deploy.sh` and `index.html` (everyone then re-enables notifications once).
