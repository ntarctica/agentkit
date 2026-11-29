---
name: acceptance
description: After architecture approval. Encode approved behavior as failing boundary tests.
---

# acceptance

Input: approved architecture.

1. Write tests at the system boundary (HTTP, CLI, public module API, rendered UI). Not internal functions.
2. One test per Done-when item and per boundary change. Name tests by behavior.
3. Put them where `verbs/contract` runs them.
4. Run `verbs/contract`. Each new test must fail, and fail because the behavior is absent, not from setup errors.
5. Show the human: test names, key assertions, failure output.
6. On approval, these tests are frozen for `execute`.
