---
name: map
description: Draft or redraw the project's system map (.agentkit/architecture.json), with decisions, cited sources and stories, for review as a tour page.
---

# map

Use when the project has no `.agentkit/architecture.json`, or `agentkit status` reports the map is out of date.

Write the map to `.agentkit/architecture.proposed.json`. Do not edit `architecture.json` directly.

1. Code pass. A subagent reads the code and writes parts, links, flows, evidence (file and line range for each part, link and decision), entry files, test globs, and decisions. Take decisions from `.agentkit/project.md` Decisions and from the code. Each decision names the options that lost, the tradeoffs, and at least one piece of code evidence.
2. Research pass. A second subagent covers only the decisions where outside practice matters. For each it records sources: title, URL, accessed date and the claim the source supports. It lists only sources it actually read. No source from memory.
3. Story pass. Write at most five stories. Choose from: hard problems with tradeoffs, decisions where real alternatives lost, PRs with blocking or major review findings, and chains of problems that follow one assumption. Each story has an arc (`context`, `tension`, `options`, `decision`, `debate`, `outcome`, `open`) and beats; every beat has at least one ref. Outcomes use only numbers found in tests, benchmarks or records. A beat about judgment cites a record that shows a person deciding. Prose is plain and concrete, with no hype. A small system gets no stories.
4. Citation check. A fresh subagent, with only the proposal and the repository, checks a sample of evidence (the lines say what the note claims), every source (the URL supports the claim) and every story beat against its refs. Fix or drop what fails.
5. Run `agentkit status`. Fix validation errors, unmapped files and missing evidence. Unmapped files belong to a part or to `ignore`.
6. Run `agentkit tour --proposed` and tell the human the page path. Stop. Revise on feedback.
7. On approval: move the proposal over `.agentkit/architecture.json` and commit it alone, subject `Update system map`.

## Level of detail

- 5 to 30 parts. A part is something a person would draw on a whiteboard: an app, a service, an agent, a job, a queue, a data store, an external system, a role.
- Merge small modules into the part they serve. Split a part only when it runs, deploys or fails separately.
- Links describe how parts talk at run time, including HTTP, queues, tool calls and handoffs to people, not only code imports.
- 2 to 5 flows for the paths that matter most: the main user action, the riskiest path, anything with money or personal data.

## Format

```json
{
  "version": 1,
  "name": "scheduler",
  "summary": "Booking app with email reminders.",
  "groups": [{ "id": "backend", "name": "Backend", "summary": "Server side." }],
  "parts": [
    { "id": "web", "name": "Web app", "kind": "app", "summary": "Booking UI.", "tech": "React", "paths": ["src/web/**"] },
    {
      "id": "api",
      "name": "API",
      "kind": "service",
      "summary": "Bookings and availability.",
      "group": "backend",
      "paths": ["src/api/**"],
      "entry": [{ "path": "src/api/main.ts" }],
      "tests": ["test/api/**"],
      "evidence": [{ "path": "src/api/main.ts", "lines": [1, 40], "note": "Route table." }]
    },
    { "id": "db", "name": "Database", "kind": "store", "summary": "Bookings.", "tech": "Postgres", "group": "backend" }
  ],
  "links": [
    { "id": "web-api", "from": "web", "to": "api", "kind": "calls", "summary": "REST." },
    { "id": "api-db", "from": "api", "to": "db", "kind": "writes", "summary": "Stores bookings.", "evidence": [{ "path": "src/api/db.ts" }] }
  ],
  "flows": [
    {
      "id": "book",
      "name": "Book an appointment",
      "steps": [
        { "ref": "web-api", "note": "Web posts the booking." },
        { "ref": "api-db", "note": "API stores it." }
      ]
    }
  ],
  "decisions": [
    {
      "id": "store-in-transaction",
      "title": "Store the booking before sending mail",
      "refs": ["api", "api-db"],
      "chose": "Commit the booking, then queue the email.",
      "alternatives": [{ "option": "Send mail inside the transaction", "whyNot": "A slow mail server holds row locks." }],
      "tradeoffs": ["A crash after commit needs a retry job."],
      "evidence": [{ "path": "src/api/db.ts", "lines": [10, 30] }],
      "sources": [{ "title": "Transactional outbox", "url": "https://example.com/outbox", "accessed": "2026-11-20", "claim": "Side effects belong after commit." }]
    }
  ],
  "stories": [
    {
      "id": "mail-after-commit",
      "title": "Mail without holding locks",
      "hook": "Sending mail inside the booking transaction held row locks for seconds.",
      "arc": {
        "context": "Booking and mail shared one request.",
        "tension": "The mail server is slow and can fail after sending.",
        "options": "Send inside the transaction, or commit first and queue.",
        "decision": "Commit first, queue the mail.",
        "debate": "Review asked what happens on a crash between commit and queue.",
        "outcome": "A retry job closes the gap; a test kills the process between the two.",
        "open": "Cancellation mail is still synchronous."
      },
      "beats": [
        { "text": "A booking arrives at the API.", "highlight": ["web-api"], "refs": [{ "evidence": { "path": "src/api/main.ts" } }] },
        { "text": "Mail is queued only after commit.", "highlight": ["api-db"], "refs": [{ "decision": "store-in-transaction" }] }
      ]
    }
  ],
  "sources": { "hardProblems": "docs/hard-problems.md" },
  "ignore": ["docs/**", "*.md"]
}
```

- `id`: lowercase letters, digits and hyphens; unique within parts, links and flows.
- Part `kind`: `human`, `app`, `agent`, `service`, `job`, `queue`, `store`, `external`, `other`.
- Link `kind`: `calls`, `reads`, `writes`, `publishes`, `subscribes`, `uses-tool`, `hands-off`, `other`.
- `paths`: globs (`**`, `*`, `?`) for the files that implement the part. Omit for parts with no code here, such as external systems and people.
- `groups`: optional boxes that gather parts; a part's `group` names one.
- Part `entry`: the files where a reader should start. Part `tests`: globs for its tests. Part and link `evidence`: `{ path, lines?: [start, end], note? }`; the path must exist.
- Decision `refs`: part or link ids. `evidence` needs at least one entry. `sources` entries need `title`, `url`, `accessed` (YYYY-MM-DD) and `claim`.
- Story beat `refs`: each is one of `{ evidence }`, `{ pr: number }`, `{ hardProblem: number }`, `{ decision: id }`, `{ source }`. `highlight`: part or link ids the beat lights up.
- `sources.hardProblems`: path of the project's hard-problems record, if it has one.
- Flow step `ref`: a part or link id. `note` says what happens at that step in one sentence.
- `ignore`: globs for files that belong to no part (docs, configuration, fixtures). agentkit-managed files and `.agentkit/` are ignored already.
