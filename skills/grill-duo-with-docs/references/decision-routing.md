# Decisions and current authority

Repository navigation and current governance override these defaults. Start with `docs/decisions/CURRENT.md` and `docs/README.md`; the historical version directories and ADR freeze chain are retired.

| Confirmed content | Owner |
| --- | --- |
| Domain terms and concept boundaries | Applicable `CONTEXT.md` |
| Component responsibilities, authority, data/control flow | `docs/architecture/` |
| Fields, states, protocols, errors, idempotency, concurrency and recovery | `docs/contracts/` |
| Important current rationale, tradeoffs and consequences | `docs/decisions/CURRENT.md` |
| Implementation, acceptance and temporary measures | `LOOM-IMPLEMENTATION.md` and linked qualification evidence |
| Renderer/UX contract | `docs/ui/` |
| Development and operations | `docs/development/` |
| Reversible local implementation choice | Code, tests or no durable record |

Update the current decision entry only when all three hold: later change is costly; code/specification alone cannot explain why; and real alternatives required a tradeoff.

A decision explains the choice. Put resulting current semantics directly in their owning authority; a link to rationale is insufficient. Do not create numbered ADR files, maintain a global accepted/superseded graph, or rewrite historical decisions to hide a new change.
