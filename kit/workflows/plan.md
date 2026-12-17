---
name: plan
description: Start of any non-trivial change. Turn the request into one plan (goal, design, boundary tests) for a single human approval.
---

# plan

Input: a request from the human (issue, PR description or message). Output: one plan and one approval. No implementation code in this step.

## 0. Catch up

Skip this step unless the human is new to this repository or their latest merged PR here is more than 90 days old, owners included. Then post a catch-up limited to the code the request touches: what changed there since their last merged PR, the decisions in `.agentkit/project.md` and the entries in `docs/hard-problems.md` that apply. It goes into the PR under "Brief and design" as a `Catch-up:` line. In an established repository, `pr-policy` requires that line from a non-owner who is new or returning.

## 1. Resolve the goal

Read the request, then the code it touches. List what is ambiguous, contradictory or decided by default: edge cases, failure modes, scale, existing data, user-visible changes. Ask in one batch, with options and a recommendation. Repeat until every Done-when item is testable.

## 2. Write the plan

```
Goal:
Constraints:
Non-goals:
Done when:
Risk: low | high, with the reason
Design: components changed, interfaces with exact types, data flow
Boundary changes: externally observable behavior; mark breaking changes
Alternatives: at least two, each with why it lost
Risks: what could regress, what verbs/contract cannot verify
Tests: one boundary test per Done-when item and per boundary change
Slices: one behavior each; mark which are independent
```

`Risk` follows the rules in `.agentkit/pr.json`. State `high` also for money, authentication, personal data, locking, migrations or a breaking change, whatever the paths say.

## 3. Check the plan

High risk only. One fresh subagent gets the written plan alone and restates the goal and design in its own words. Then, with the code paths the plan touches, it reports blocking, major and minor findings verified against the code. Where the restatement differs from the intent, fix the text. Fix or answer each finding. Once, no second round.

## 4. Get approval

- High risk: post the plan and the check results. Stop. Proceed only on explicit approval.
- Low risk: post the plan and continue. The human can stop you at any time.
- A breaking change or an open question is never low risk.

Approval covers the listed tests. A test that is not in the plan, or a change to an existing contract test or fixture, needs its own approval.

## 5. Write the tests

Write the planned tests at the system boundary (HTTP, CLI, public module API, rendered UI), where `verbs/contract` runs them. Name them by behavior. Run `verbs/contract`: each new test must fail because the behavior is absent, not from a setup error. They are then frozen for `execute`.

A migration skips this step: its tests are the fixtures `migrate` recorded, and they stay green on the old implementation.

The plan goes into the pull request description under "Brief and design" in compact form (`Goal:`, `Design:`, `Alternatives:`, `Risks:`) and is not committed as a file. If a decision should outlive this change, add one line to `.agentkit/project.md` under Decisions.

Next: `execute`, or `migrate` for a migration.
