---
name: migrate
description: Replace an implementation (language, framework, infrastructure) behind a fixed boundary using recorded behavior and differential testing.
---

# migrate

## 1. Record current behavior, before `plan`

Goal: `verbs/contract` observes every behavior the new implementation must preserve.

1. Enumerate the boundary: routes, commands, message types, file formats.
2. For each, probe the current implementation. Check:
   - float and decimal formatting, rounding
   - key and list ordering
   - timezones, date formats, DST
   - null vs absent vs empty
   - error status codes, error body shape, error message text
   - encoding, Unicode normalization, large payloads
   - headers, content types, pagination
   - concurrency and idempotency
   - latency and memory envelope
3. Record each as a fixture: input, expected output. Prefer recorded real traffic when available.
4. Add property-based input generators for the differential harness.
5. Report coverage per boundary item and behaviors judged accidental. Ask whether to preserve those.

Then run `plan`. A migration is always high risk.

## 2. Replace, after the plan is approved

Precondition: `verbs/contract` green on the old implementation.

1. Build the new implementation behind the same boundary.
2. Differential loop: run old and new on identical inputs (fixtures, then generated). Diff outputs.
3. Nonempty diff: fix the new implementation, rerun. Do not edit fixtures to match new output.
4. A diff that reflects a bug in the old implementation: stop, report, wait for a decision.
5. Done when: fixture diff empty, N generated inputs diff empty (N from the plan), `verbs/contract` green against new.
6. Switch verbs to the new implementation in a separate commit.
