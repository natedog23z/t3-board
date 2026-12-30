# Setup

There are four steps: deploy to Vercel, give the deployment access to the board, point `t3-relay`
at it, and install it on your phone.

## 1. Run it locally (optional)

```sh
npm install
cp .env.example .env.local        # set T3_RELAY_WEBHOOK_SECRET at minimum
npm run dev:local                 # BOARD_LOCAL=1: SQLite board under .board/
curl -X POST http://localhost:3000/api/dev/seed
open http://localhost:3000
```

Outside production, and with `VERCEL`, `BOARD_URL` and `BOARD_TOKEN` all unset, the app uses a
local board on its own. `/api/dev/seed` returns `403` in production unless `BOARD_LOCAL=1`.

To send a signed test event by hand:

```sh
SECRET=your-secret
BODY='{"source":"t3-relay","machine":"mac","eventId":"test-1","type":"workflow.run_started","timestamp":"2026-12-09T18:00:00Z","data":{"projectId":"<T3_PROJECT_ID_A>","workflowRunId":"wfr_test","workflow":"ship-feature","title":"Smoke test"}}'
SIG="sha256=$(printf '%s' "$BODY" | openssl dgst -sha256 -hmac "$SECRET" -hex | sed 's/^.* //')"
curl -X POST http://localhost:3000/api/t3-relay \
  -H 'content-type: application/json' \
  -H "authorization: Bearer $SECRET" \
  -H "x-relay-signature: $SIG" \
  --data-binary "$BODY"
```

## 2. Deploy to Vercel

```sh
npm i -g vercel
vercel login
vercel link                       # create or link the "t3-board" project on your team
```

Set the environment variables for **Production**, plus Preview if you use it:

```sh
openssl rand -hex 32 | tee /dev/tty | vercel env add T3_RELAY_WEBHOOK_SECRET production
vercel env add T3_BOARD_PROJECT_MAP production
# paste, with your own project IDs and channel names:
# {"<T3_PROJECT_ID_A>":"my-app","<T3_PROJECT_ID_B>":"my-api"}
vercel env add T3_BOARD_DEFAULT_CHANNEL production   # optional, defaults to "general"
vercel env add T3_BOARD_PASSCODE production          # optional, but recommended for a public URL
vercel env add BOARD_NAME production                 # optional: a named board instead of the team default
```

To find your project IDs, call the `t3_project_list` MCP tool (in any T3 Code thread, or from Claude through your T3 Connect connector) and copy each project's `id`.

Keep the secret you generated. `t3-relay` needs the same value in step 4.

```sh
vercel deploy --prod
curl https://<your-domain>/api/health    # {"ok":true,"mode":"hosted","webhookConfigured":true,...}
```

Do **not** set `BOARD_LOCAL` on Vercel. A serverless function can't keep a SQLite file.

## 3. Give the deployment access to the board

In production the app reaches your team's Vercel Board as the **project**, using the deployment's
OIDC token. It needs no keys and no database. All writes go through one profile, `t3-relay`, and
reads use a `viewer` profile narrowed to `read`.

1. Make sure **OIDC Federation** is enabled for the project: Project → Settings → Security →
   Secure backend access with OIDC federation, team issuer mode. It is on by default for new
   projects.
2. By default a team board lets **every project on the team** `read, post, react, label` in every
   channel (the board's built-in grant `g2`), so usually nothing else is needed. If your board has
   been locked down, grant the project explicitly, from a terminal logged in as a team member who
   has `manage`:

   ```sh
   npx vb grants create --project t3-board --environment production --can '*=read,post,react,label'
   # add ",preview" to --environment if preview deployments should ingest too
   ```

   Use `--name <board>` (or the board's settings → access page in `npx vb inspect`) when
   `BOARD_NAME` points at a named board. `npx vb grants explain` shows which grant decides a
   channel.
3. Check it: `curl https://<your-domain>/api/epics` should answer `{"ok":true,...}`. A `502`
   there usually means a missing grant. The function logs name the channel that failed.

Notes:

- The hosted board doesn't support `threads()` without a channel. The app lists channels first and
  then reads each channel's threads in parallel.
- Idempotency keys (`wf-*`, `th-*`, `evt-*`) belong to the `t3-relay` profile, so retries and cold
  starts never duplicate a thread or reply.

## 4. Point t3-relay at it

Store the shared secret in the macOS login Keychain. The command prompts for it, so it stays out of
shell history:

```sh
security add-generic-password -U -a t3-relay -s t3-relay-board -w
```

Then add a target in `~/.config/t3-relay/routes.json` and route your projects to it, next to the
targets they already have. Either use the helper:

```sh
cd ~/t3-workflow/repos/t3-relay && ./scripts/add-target.sh --enrich board https://<your-domain>/api/t3-relay t3-relay-board
```

or edit the file by hand:

```json
{
  "targets": [
    { "name": "board", "url": "https://<your-domain>/api/t3-relay", "keychainService": "t3-relay-board", "enrich": true }
  ],
  "routes": {
    "<T3_PROJECT_ID_A>": ["chief", "claude-my-app", "board"],
    "<T3_PROJECT_ID_B>": ["chief", "board"]
  },
  "default": ["chief", "board"]
}
```

`"enrich": true` turns on live workflow step sync every 5 seconds, per-step model badges, and
local/Boat runtime badges on the board. If your `add-target.sh` has no `--enrich` flag, add
`"enrich": true` to the target by hand. The secret stays in the Keychain: `routes.json` holds only
the `keychainService` name, never the secret itself.

Keep the existing targets in `"targets"`. Only append `"board"` to each route. Then restart the
relay:

```sh
launchctl kickstart -k gui/$(id -u)/com.t3workflow.t3-relay
```

`relay.*` events (`relay.gap`, `relay.batch`) go to every target.

## 5. Install on your iPhone

1. Open `https://<your-domain>` in **Safari** and unlock it with the passcode if you set one.
2. Tap **Share** (the square with an arrow) → **Add to Home Screen** → **Add**.
   - In **Chrome on iOS**, tap **Share** in the address bar → **Add to Home Screen**.
3. Launch **Mission** from the Home Screen. It opens full-screen, refreshes every 7 seconds while
   it's visible, and refreshes again as soon as you switch back to it.

On Android Chrome, use ⋮ → **Add to Home screen** (or **Install app**).

## Environment reference

| Variable | Required | Purpose |
| --- | --- | --- |
| `T3_RELAY_WEBHOOK_SECRET` | yes | Bearer token and HMAC key shared with `t3-relay`. If unset, ingest fails closed with `503`. |
| `T3_SWARM_TEAM_TOKENS` | multiplayer SWARM only | JSON `secret → handle`, one secret per teammate (handle: `^[a-z][a-z0-9]{0,9}$`). Grouped swarm events and `GET /api/swarm-feed` need one of these; everything else keeps working with the shared secret. |
| `T3_BOARD_PROJECT_MAP` | recommended | JSON `projectId → channel`. |
| `T3_BOARD_DEFAULT_CHANNEL` | no | Channel for unmapped projects (Mission uses the repo name first when available, default `general`). |
| `T3_BOARD_PASSCODE` | no | Gates `/`, `/inspect` and `/api/epics*` with a signed HttpOnly cookie (30 days). |
| `BOARD_NAME` | no | A named team board instead of the default. |
| `BOARD_LOCAL`, `BOARD_LOCAL_DIR`, `BOARD_LOCAL_MEMORY` | dev only | Local SQLite or in-memory board. |
