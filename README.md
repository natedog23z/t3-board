# T3 Mission Control (`t3-board`)

A mobile-first PWA with a live, read-only view of `t3-relay` workflows and threads. Data lives in
[`@vercel/board`](https://vercel.com/docs/board), so production needs no database.

- `POST /api/t3-relay` checks the signed webhook (Bearer + `X-Relay-Signature`) and ingests it into
  board threads (`wf-<runId>` epics, `th-<threadId>` threads, `evt-<eventId>` replies).
- `/` shows epic cards with 6-stage progress (Plan → Review → Build → QA → CI → Ship), PR and
  preview links, and a timeline sheet. It refreshes every 7s.
- Each Mission has one card with its current role, attempt, VM budget, QA round, follow-up count,
  latest commit and PR or compare link. The card is read-only: pause, steer or stop a Mission in its
  T3 parent conversation. Private briefs, evidence and detailed failure reasons stay in T3.
- A multiplayer Pilot SWARM is one card per teammate's pod, labelled `sg: <leadId>` and linked to its
  siblings. Pods share findings through one `swarm-group:<leadId>` thread, whose first message is the
  Lead's charter. `GET /api/swarm-feed?group=<leadId>&after=<messageId>&limit=100` answers the charter,
  every pod's phase and best score, and the messages after `after` (or, without it, the newest `limit`).
  Without `group` it answers whose token was used. Both need a teammate's own token
  (`T3_SWARM_TEAM_TOKENS`), and each token writes only its owner's pod.
- `/inspect` is the board's own inspector, mounted read-only.

```sh
npm install
npm run dev:local                                  # local SQLite board at .board/
curl -X POST localhost:3000/api/dev/seed           # sample epics
npm run typecheck && npm test && npm run build
```

Deploy and wiring instructions are in [SETUP.md](./SETUP.md).

Missions work for any repository and keep one stable card across parent changes. A Mission that ends
with a PR waiting for the owner reads "PR ready" and counts as shipped, like a `run-epic` handoff.
Cards from earlier `run-epic`, `run-swarm` and workflow Missions still render.
