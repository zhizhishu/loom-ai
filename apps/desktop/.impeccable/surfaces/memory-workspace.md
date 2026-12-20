---
version: 8
slug: "memory-workspace"
primary_target: "apps/desktop/src/renderer/src/MemoryLibrary.tsx"
related_targets:
  - "apps/desktop/src/renderer/src/loom-native/BotMemoryTab.tsx"
  - "apps/desktop/src/renderer/src/loom-native/MemoryFeedPrimitives.tsx"
  - "apps/desktop/src/renderer/src/loom-native/memory-native.css"
---

# Memory workspace surface brief

## Reading and editing

Settings presents memories in a single feed. Choose an assistant or search the feed
without opening a second detail pane. Each card identifies its owner and lets the
user edit the body in place. Keep forgotten content out of the feed. Permanently
forgetting a record requires confirmation. In an assistant’s own Memory tab, keep
the feed scoped to that assistant.

Quick creation asks for the assistant, kind and body. Do not ask the user to author
retrieval keys or a review schedule. Preserve the current assistant when creating
from a filtered list; do not silently assign an unowned record to an assistant.

## Suggestions and automatic learning

A suggestion is not yet a saved memory. Show who proposed it and let the user
remember, edit then remember, or dismiss it on the same card. Filtering by
assistant also filters pending suggestions. Editing must not change the owner.
Keep the automatic-learning switch, confirmation mode and run-now action separate
from individual card decisions. At narrow widths controls wrap rather than pushing
the list sideways.

Use Core receipts and a fresh read to distinguish a rejected action from one that
succeeded but could not be refreshed. Preserve unsaved text and do not replay a
write just because a read failed.

## Inheritance

Follow [DESIGN.md](../../../../DESIGN.md) and the
[accessibility baseline](../../../../docs/ui/qa/accessibility.md) for theme,
focus, and keyboard behavior. Memory ownership, capacity and persistence belong
to Contracts and Core.
