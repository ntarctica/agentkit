---
name: architecture
description: After the brief is resolved. Propose a design for human review before any tests or code.
---

# architecture

Input: resolved brief.

Produce, in this order:

1. Components: files and modules added, changed, removed.
2. Interfaces: signatures, schemas, routes, events. Exact types.
3. Data flow: request path or state transitions, one line per hop.
4. Boundary changes: externally observable behavior that changes. Mark breaking changes.
5. Alternatives: at least two, one line each, with the tradeoff that rejected them.
6. Risks: what could regress, what is unverifiable by `verbs/contract`.
7. Test plan: which boundary tests `acceptance` will write.

Use a diagram (Mermaid) only when data flow has more than three hops.

System map: if the change adds, removes or rewires parts of the system, copy `.agentkit/architecture.json` to `.agentkit/architecture.proposed.json` and edit the copy. The format is in the `map` workflow. The human reviews it with `agentkit tour --proposed`, which writes the tour page from the proposed map.

Post the design to the human. Stop. Revise on feedback. Proceed to `acceptance` only on explicit approval.

On approval, move `architecture.proposed.json` over `architecture.json` and commit it with the change. The written design itself stays out of the repository. If a decision should outlive this change, add one line to `.agentkit/project.md` under Decisions.
