---
name: map
description: Draft or redraw the project's system map (.agentkit/architecture.json) for review in the agentkit UI.
---

# map

Use when the project has no `.agentkit/architecture.json`, or the agentkit UI reports the map is out of date.

1. Read the project: entry points, services, background jobs, data stores, external APIs, agents and their tools, and where people act.
2. Write the map to `.agentkit/architecture.proposed.json` in the format below. Do not edit `architecture.json` directly.
3. Run `agentkit status`. Fix validation errors. Unmapped files belong to a part or to `ignore`.
4. Tell the human the proposal is ready in the agentkit UI (Projects → architecture → Proposed). Stop. Revise on feedback.
5. On approval: move the proposal over `.agentkit/architecture.json` and commit it alone, subject `Update system map`.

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
  "parts": [
    { "id": "web", "name": "Web app", "kind": "app", "summary": "Booking UI.", "tech": "React", "paths": ["src/web/**"] },
    { "id": "api", "name": "API", "kind": "service", "summary": "Bookings and availability.", "paths": ["src/api/**"] },
    { "id": "db", "name": "Database", "kind": "store", "summary": "Bookings.", "tech": "Postgres" }
  ],
  "links": [
    { "id": "web-api", "from": "web", "to": "api", "kind": "calls", "summary": "REST." },
    { "id": "api-db", "from": "api", "to": "db", "kind": "writes", "summary": "Stores bookings." }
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
  "ignore": ["docs/**", "*.md"]
}
```

- `id`: lowercase letters, digits and hyphens; unique within parts, links and flows.
- Part `kind`: `human`, `app`, `agent`, `service`, `job`, `queue`, `store`, `external`, `other`.
- Link `kind`: `calls`, `reads`, `writes`, `publishes`, `subscribes`, `uses-tool`, `hands-off`, `other`.
- `paths`: globs (`**`, `*`, `?`) for the files that implement the part. Omit for parts with no code here, such as external systems and people.
- Flow step `ref`: a part or link id. `note` says what happens at that step in one sentence.
- `ignore`: globs for files that belong to no part (docs, configuration, fixtures). agentkit-managed files and `.agentkit/` are ignored already.
