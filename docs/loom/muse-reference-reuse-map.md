# Muse: interaction references for LOOM

| Local snapshot | Pattern | Use in LOOM | Boundary |
| --- | --- | --- | --- |
| OpenMuse, MIT, `76b71309f49e5055d216cc57e41a68ae660e3190`. `reference/open-muse/web/src/components/Cards.tsx` and `web/src/screens/LibraryScreen.tsx` | Name the actor, show a short reason and destination, expand details only on demand; let a thumbnail open the original. | Wave 15 approval drawer and file cards: present named decisions separately from preview/navigation. | A rendered card does not confer permission. Show verified server state; do not infer completed delivery from a filename. |
| Muse Agent, MIT, `a54ba9a3b57b861b3d683e01c9adc7602ccaa479`. `reference/muse-agent/cua_hud.py` | Label visible regions so humans can refer to the same element without exchanging coordinates. | Later: a read-only annotated screenshot for collaborative review; keep source and capture time visible. | Not a desktop controller. Do not copy capture, input injection or autonomous execution. Missing or stale frames must be marked unavailable. |
| Muse Gadget Everywhere, Apache-2.0, `6244fb4141e6f47701b5ef3ec057d952385d089b`. `reference/muse-gadget-everywhere/docs/ARCHITECTURE.md` | Device-local UI distinguishes a request being accepted from its effect being shown. | Later: show paired-device identity, a small status card and explicit acknowledgment of displayed content. | No implied pairing or device commands. Keep capability, permission and observed state separate. A future code port must retain the upstream LICENSE and NOTICE. |

This map documents design references, not shipped companion/desktop integrations. It includes no Muse implementation code.
