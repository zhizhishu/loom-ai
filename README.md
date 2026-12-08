<div align="center">

# LOOM

### Assemble a team of agents that grows together.

A workspace for long-lived coding-agent teams.<br>
Bring your installed Agents into shared conversations, divide the work,<br>
inspect execution and file changes, and keep useful knowledge for the next task.

<p>
  <a href="https://github.com/zhizhishu/loom-ai/releases"><img src="https://img.shields.io/badge/macOS-arm64%20%2B%20x64-111111?logo=apple&logoColor=white" alt="macOS arm64 + x64"></a>
  <a href="https://github.com/zhizhishu/loom-ai/releases"><img src="https://img.shields.io/badge/Windows-x64-0078D4?logo=windows11&logoColor=white" alt="Windows x64"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-4b8f77" alt="MIT License"></a>
  <a href="https://www.rust-lang.org/"><img src="https://img.shields.io/badge/Rust-1.85%2B-000000?logo=rust&logoColor=white" alt="Rust 1.85+"></a>
  <a href="https://nodejs.org/"><img src="https://img.shields.io/badge/Node.js-24%2B-339933?logo=node.js&logoColor=white" alt="Node.js 24+"></a>
  <a href="https://linux.do/"><img src="https://img.shields.io/badge/LINUX%20DO-Community-1f6feb" alt="LINUX DO Community"></a>
</p>

<p>
  <a href="https://github.com/zhizhishu/loom-ai"><strong>Repository</strong></a>
  · <a href="https://github.com/zhizhishu/loom-ai/releases"><strong>Download</strong></a>
  · <a href="./docs/README.md"><strong>Docs</strong></a>
  · <a href="https://github.com/zhizhishu/loom-ai/releases"><strong>Releases</strong></a>
</p>

<p><strong>English</strong> | <a href="README.zh-CN.md">简体中文</a></p>

</div>

https://github.com/user-attachments/assets/5922b023-a956-416e-b9c5-4df7e209ec1b

<p align="center"><sub>Watch a real team workflow · 64s · No audio</sub></p>

<details>
<summary>Workspace screenshot</summary>

<p align="center"><a href="docs/assets/readme/workspace-team-ready.png"><img src="docs/assets/readme/workspace-team-ready.png" alt="Four teammates are mentioned; Gugu and Cheese have replied with their execution cards expanded in the right-hand Overview, while Dingding and Bunny are still running" width="100%"></a></p>

</details>

## Work together, from the first request to the next task

Start with one teammate, then bring in another when the work needs a second perspective. Keep their roles, conversations, unfinished tasks, and useful agreements available when you return.

| Capability | What you can do |
| --- | --- |
| **[Lasting teammates](./docs/architecture/team-management.md)** | Give each teammate a name, role, responsibilities, and working principles. Choose their Agent, model, and permissions separately. |
| **[Shared conversations](./docs/architecture/dynamic-camp-membership.md)** | Address the right teammates, exchange findings, and hand off work. Open a separate one-on-one conversation when you need a focused discussion. |
| **[Visible execution](./docs/architecture/execution-evaluation.md)** | Follow tool activity, respond to approvals, preview files, and inspect changes alongside the conversation. |
| **[Ongoing work](./docs/architecture/missions.md)** | Track larger goals on the Mission board, schedule recurring work, and save agreements as collaborative memory. |
| **[Skills and tools](./docs/contracts/skills-rebuild-v1.md)** | Use native Skills, configure LOOM collaboration tools, and connect MCP services supported by your Agent. |
| **[Remote access](./docs/guides/server-access.md)** | Return to your workspace through a browser. Connect Desktop teammates to external messaging channels. |

## Keep your teammates. Choose how they work.

A teammate's identity stays with the team across projects. An implementer and a reviewer can have different responsibilities, use different Agents, and keep their own ways of working.

Connect installed coding Agents such as **Codex CLI, Claude Code, Pi Coding Agent, DeepSeek Harness, and OpenCode**. Model choices, permissions, Skills, and MCP capabilities depend on the Agent and host platform.

<p align="center"><a href="docs/assets/readme/teammates-agents.png"><img src="docs/assets/readme/teammates-agents.png" alt="Four English demo teammates configured with Codex CLI, Claude Code, Pi Coding Agent, and DeepSeek Harness; Dingding’s profile and permissions are open" width="100%"></a></p>

[Teammates and configuration](./docs/architecture/team-management.md) · [Agents and models](./docs/development/runtime-integration-checklist.md) · [Platform compatibility](./docs/runtime-compatibility.md)

## Keep longer work in view

Use the Mission board for a goal you will return to: improving a download flow, preparing a release, or working through a project review. Choose a project and team, continue in its conversation, and inspect the accumulated file changes and delivery.

Tasks record responsibility; execution records show what ran. Finishing a run, completing a mission, and merging code are separate actions.

<p align="center"><a href="docs/assets/readme/missions.png"><img src="docs/assets/readme/missions.png" alt="An Orbit mission with its goal, project, and team filled in" width="100%"></a></p>

[Mission board](./docs/architecture/missions.md) · [Tasks and ownership](./docs/architecture/missions.md) · [Scheduled work](./docs/architecture/scheduled-automation.md) · [Collaborative memory](./docs/architecture/online-memory-capture.md)

## Continue from another device

Enable Web access in LOOM Desktop, or run an independent LOOM Server on your own host. Open the workspace in a browser to continue the conversation and follow the work. Agents and project files stay on the host you connect to; separate instances keep separate data.

LOOM Desktop also connects to **Feishu and DingTalk**, so you can send requests and receive results in those channels. See the channel guide for setup and availability.

<p align="center"><a href="docs/assets/readme/remote-access.png"><img src="docs/assets/readme/remote-access.png" alt="Reference layout of LOOM's mobile conversation and Desktop Channels settings" width="100%"></a></p>

[Deployment and remote access](./docs/guides/server-access.md) · [Channels](./docs/architecture/feishu-channel.md)

## Get started

| Where you want to work | Start here |
| --- | --- |
| **On your desktop** | [Download LOOM Desktop](https://github.com/zhizhishu/loom-ai/releases) for macOS Apple Silicon, macOS Intel, or Windows x64. Install it fresh; this beta does not upgrade earlier installations. |
| **On your own server** | [Install LOOM Server](./docs/guides/installation.md). Server packages, host requirements, release limitations, and setup are documented separately. |

LOOM is in beta and ships as a fresh installation. It does not upgrade or migrate earlier installations, databases, browser sessions or node pairings, and it does not clean up old directories or data automatically; sign in and pair again on the new installation.

1. **Prepare one Agent.** Install and sign in to a supported coding Agent on the host, then check it in **Settings → Agents**.
2. **Choose a teammate.** Set their Agent, model, and permissions. One teammate is enough to get started.
3. **Give it a small task.** Open a project conversation, ask the teammate to explain the project, and inspect the execution before assigning a change.

[Complete quick start](./docs/guides/README.md) · [Try a two-teammate workflow](./docs/architecture/dynamic-camp-membership.md)

## How it fits together

LOOM keeps the team's collaboration state and coordinates execution. The coding Agents perform the work using their own tools, authentication, and configured model services.

<p align="center"><a href="docs/assets/readme/architecture-overview.svg"><img src="docs/assets/readme/architecture-overview.svg" alt="Desktop and browser clients connect to one LOOM Host and Core instance, which stores team state and coordinates installed Agents working with host files and configured model services" width="100%"></a></p>

Desktop and standalone Server share the Host implementation. Each instance has its own data and environment; connecting through a browser does not migrate or synchronize them. Channel integration is provided by Desktop.

[How work moves through LOOM](./docs/architecture/foundational-invariants.md) · [Engineering architecture](https://github.com/zhizhishu/loom-ai/blob/main/docs/architecture/README.md)

## Documentation and development

| You want to… | Read |
| --- | --- |
| Learn to use LOOM | [English documentation](./docs/README.md) · [中文文档](./docs/README.md) |
| Configure your tools | [Agents](./docs/development/runtime-integration-checklist.md) · [Skills](./docs/contracts/skills-rebuild-v1.md) · [MCP](./docs/architecture/builtin-tool-runtime.md) |
| Connect another device | [Desktop Web](./docs/guides/server-access.md) · [Server installation](./docs/guides/installation.md) · [Connection options](./docs/guides/server-access.md) |
| Build from source or contribute | [Developer guide](https://github.com/zhizhishu/loom-ai/blob/main/docs/development/README.md) · [Architecture](https://github.com/zhizhishu/loom-ai/blob/main/docs/architecture/README.md) · [Compatibility evidence](https://github.com/zhizhishu/loom-ai/blob/main/docs/runtime-compatibility.md) |

**Project documents**

| Document | What it covers |
| --- | --- |
| [PRODUCT.md](./PRODUCT.md) | What LOOM is for, who it serves, and what it does not claim |
| [DESIGN.md](./DESIGN.md) | Visual system and interaction principles |
| [CONTEXT.md](./CONTEXT.md) | Domain glossary and stable product terminology |
| [LOOM-IMPLEMENTATION.md](./LOOM-IMPLEMENTATION.md) | Implementation progress, failures, and acceptance evidence |
| [docs/decisions/CURRENT.md](./docs/decisions/CURRENT.md) | Current product decisions and their authority |
| [docs/loom/LOOM-ARCHITECTURE.md](./docs/loom/LOOM-ARCHITECTURE.md) | Architecture and the reuse source for each layer |
| [SECURITY.md](./SECURITY.md) | Report a vulnerability privately |
| [CONTRIBUTING.md](./CONTRIBUTING.md) | Contribution rules and the documentation map |

The engineering guides are primarily in Chinese. Start with the developer guide for environment setup and isolated development data, then:

```sh
git clone https://github.com/zhizhishu/loom-ai.git
cd loom-ai
pnpm install --frozen-lockfile
pnpm dev
```

## Contributing

[Issues](https://github.com/zhizhishu/loom-ai/issues) and [pull requests](https://github.com/zhizhishu/loom-ai/pulls) are welcome. Include the LOOM version, host platform, and steps to reproduce when reporting a problem.

LOOM connects coding agents through native protocols and ACP. See [Agent integration](contributing/agent-integrations.md) for existing adapters, implementation notes, and current gaps.

## License

[MIT](https://github.com/zhizhishu/loom-ai/blob/main/LICENSE) — free to use, modify, distribute, and use commercially.

## Community

<p align="center">
  <a href="docs/assets/readme/wechat-group.png"><img src="docs/assets/readme/wechat-group.png" alt="QR code for the LOOM WeChat group" width="320"></a><br>
  <sub>Scan with WeChat · Click the image to view full size</sub>
</p>
