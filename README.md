# T3 Mission Control (`t3-board`)

A mobile-first PWA with a live, read-only view of `t3-relay` workflows and threads. Data lives in
[`@vercel/board`](https://vercel.com/docs/board), so production needs no database.

- `POST /api/t3-relay` checks the signed webhook (Bearer + `X-Relay-Signature`) and ingests it into
  board threads (`wf-<runId>` epics, `th-<threadId>` threads, `evt-<eventId>` replies).
- `/` shows epic cards with 6-stage progress (Plan → Review → Build → QA → CI → Ship), PR and
  preview links, and a timeline sheet. It refreshes every 7s.
- `/inspect` is the board's own inspector, mounted read-only.

```sh
npm install
npm run dev:local                                  # local SQLite board at .board/
curl -X POST localhost:3000/api/dev/seed           # sample epics
npm run typecheck && npm test && npm run build
```

Deploy and wiring instructions are in [SETUP.md](./SETUP.md). The design is in [PLAN.md](./PLAN.md).
