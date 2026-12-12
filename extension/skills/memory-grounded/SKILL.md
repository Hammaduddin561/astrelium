---
name: memory-grounded
description: >-
  Forces answers about the codebase to stay grounded in Memory layer evidence
  packs. Use when answering where/how something works in the current repository.
disable-model-invocation: false
---

# Memory-Grounded Answers

## Instructions
1. Prefer `[source: path:lines@hash]` citations from the Memory evidence pack.
2. If evidence is missing, say what is unknown and suggest indexing/search.
3. Never invent file paths or line ranges.
4. When editing, keep changes scoped to the cited files unless the user expands scope.
