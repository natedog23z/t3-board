# T3 Mission Control (`t3-board`)

A mobile-first PWA with a live, read-only view of `t3-relay` workflows and threads. Data lives in
[`@vercel/board`](https://vercel.com/docs/board), so production needs no database.

- `POST /api/t3-relay` checks the signed webhook (Bearer + `X-Relay-Signature`) and ingests it into
  board threads (`wf-<runId>` epics, `th-<threadId>` threads, `evt-<eventId>` replies).
- `/` shows epic cards with 6-stage progress (Plan → Review → Build → QA → CI → Ship), PR and
  preview links, and a timeline sheet. It refreshes every 7s.
- Each `run-mission` parent has one card with its wave, VM budget, latest verified commit and
  steering revision. Open the card to copy a pause, resume, steer or stop request. Review the
  repository and revision, then submit the JSON through `mission-control` in authenticated T3.
  Copying never starts a workflow. Keep credentials out of steering text. If the revision changes,
  refresh and prepare a new request. Private briefs and detailed failure reasons stay in T3.
- `/inspect` is the board's own inspector, mounted read-only.

```sh
npm install
npm run dev:local                                  # local SQLite board at .board/
curl -X POST localhost:3000/api/dev/seed           # sample epics
npm run typecheck && npm test && npm run build
```

Deploy and wiring instructions are in [SETUP.md](./SETUP.md).

The optional Game Lab thread pilot uses a stable Mission group across parent changes. Its compact progress label adds role, used and reserved minutes, recovery state, evidence availability and active count. Only the authenticated T3 parent accepts steering. The dashboard never receives the underlying proof or a control token.
