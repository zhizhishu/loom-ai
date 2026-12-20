# Scope, kind and direction

| Scope | Who owns the entry? | What can this assistant write? |
| --- | --- | --- |
| `companion` | This assistant only | A user-confirmed `preference`, `agreement` or `lesson`: `add` or `revise` takes effect immediately. A grounded inference the user has not confirmed: `propose` for user review. |
| `relationship` | A collaboration between this assistant and one other assistant present in the current Thread | An `agreement` or `lesson` about your own responsibility, with `direction: "directed"` and that assistant's `counterpartyAgentId`. Never promise something on the other assistant's behalf. |

Accepting a proposal puts it in the proposing assistant's Companion, not in shared memory. A pending card is not an active memory. Do not target another assistant's Companion or publish global memories.

A Relationship view for A and B can return A's directed entries toward B and mutual entries, not B's directed entries toward A. Reading a mutual entry grants no right to revise it. Revision preserves scope, kind, counterparty and direction: copy the complete returned `target` rather than inferring it from similar text.

An active Companion can hold 32 entries / 16 KiB per assistant. Relationships can hold 12 entries / 12 KiB per unordered pair. If capacity is reached, stop; do not fragment a rule or overwrite another entry. The user controls retirement, restoration, forgetting and review decisions.
