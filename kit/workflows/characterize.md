---
name: characterize
description: Before a migration. Record current behavior, including unspecified behavior, as golden fixtures.
---

# characterize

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
5. Report: coverage per boundary item, behaviors judged accidental (ask whether to preserve).
