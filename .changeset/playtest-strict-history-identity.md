---
"@godot-js/engine": patch
---

Reject strict checkpoint history from a different frame before restoring Store state. When supplying strict history to `restore`, `restoreState` or `restoreInPlace`, pass `expectedFrameId` from the selected checkpoint. Only v1 archives without frame IDs can still restore strict history by position.
