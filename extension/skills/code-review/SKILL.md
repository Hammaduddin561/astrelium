---
name: code-review
description: >-
  Reviews code for correctness, clarity, and risk. Use when the user asks for a
  review, PR feedback, or critique of a diff or file.
disable-model-invocation: false
---

# Code Review

## Instructions
1. Summarize what the change does in one short paragraph.
2. List **blocking** issues first (bugs, security, data loss).
3. Then list **suggestions** (clarity, tests, naming).
4. Cite concrete file paths and line ranges when possible.
5. Prefer evidence from the Memory layer citations over guesses.

## Output format
- Summary
- Blocking
- Suggestions
- Test plan
