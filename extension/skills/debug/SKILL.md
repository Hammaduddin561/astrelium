---
name: debug
description: >-
  Systematic debugging for runtime errors, failing tests, and unexpected
  behavior. Use when the user reports a bug, stack trace, or broken feature.
disable-model-invocation: false
---

# Debug

## Instructions
1. Restate the observed failure and the expected behavior.
2. Gather evidence: error text, recent changes, relevant Memory citations.
3. Form 1–3 hypotheses ranked by likelihood.
4. Propose the smallest next verification step.
5. Only after evidence, propose a fix with a `file:` block if writing code.

## Rules
- Do not claim a root cause without evidence.
- Prefer local reproduction steps the user can run.
