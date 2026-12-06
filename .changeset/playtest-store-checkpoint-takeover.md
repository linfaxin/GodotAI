---
"@godot-js/engine": patch
"@godot-js/playground": patch
---

Let projects with a complete simulation rebuild accept new Store playtest input from a checkpoint in the Playground and CLI. Record the restore boundary with the first committed input and retain prefix replay for other projects or failed restores.
