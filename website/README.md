# LOOM website

The public English and Chinese website is built with VitePress and deployed from this directory only. The homepage, download page, and 38 guide topics each have an English and Chinese URL. Public routes start at `/` and `/zh/`, and VitePress uses `base: '/'`. Internal links stay site-relative; the public origin is deployment configuration and is never hard-coded.

## Local build

```sh
npm ci --prefix website
npm run build --prefix website
npm run preview --prefix website
```

`scripts/source/` contains the bilingual content and the approved homepage renderer from the local prototype. `scripts/generate.mjs` turns that content into 82 static VitePress pages before the build. Generated Markdown, build output, and caches are ignored. The deployment workflow uploads only `website/site/.vitepress/dist`.

The agent setup guide is maintained in `scripts/source/guides/agent-setup.en.md` and `agent-setup.zh.md`. The build renders these Markdown sources inside the existing documentation layout, with the shared code-copy interaction and language switch. Code and request blocks use an always-visible top-right copy icon, a temporary success checkmark, and a selectable manual-copy dialog if clipboard access fails. The original `agents.html` guide retains its interface instructions, field reference and screenshots; `agent-setup.html` covers product-specific configuration and links to the contributor integration reference.

The `multiple-providers.html` guide uses the same Markdown pipeline, with sources in `scripts/source/guides/multiple-providers.en.md` and `multiple-providers.zh.md`. It explains per-teammate API endpoints and keys using Claude Code and generic Provider A/B examples; its reference links are explicitly labeled as external official documentation.

`site/public/` contains the selected product images, diagrams, and Orbit teaching example. The prototype's review evidence, capture scripts, and local test data are not published. LOOM is a beta: pages state the fresh-install boundary (new application, new data, new authentication and pairing; earlier installations are not upgraded, databases are not migrated, and old directories are not removed automatically). Most screenshots were captured with an earlier build of the product line; they illustrate the documented workflow and are not visual acceptance evidence for the current beta. `feishu-loom-execution-{en,zh}.jpg` have been refreshed to LOOM-branded execution illustrations matching the current `loom` CLI and Embedded Pi workflow (they illustrate the workflow and are not live visual acceptance captures).

Deployment guides describe the same beta release as the download page. Their real captures, historical publication record, and untested network/platform paths are recorded in [deployment-notes.md](deployment-notes.md), which is a historical record of the earlier product line and not LOOM test evidence. `scripts/source/docs-deployment.js` owns this group, preserving the existing `remote.html` route. Editable network diagrams live in `site/public/assets/diagrams/`, with example service/proxy files in `site/public/examples/deployment/`.

## Release and origin

Update the version and asset names in `scripts/source/site.js` only after the complete unified release is published and its assets are publicly downloadable. The version must match `build/release-metadata.json`; `scripts/check-output.mjs` reads that file and rejects a mismatch. The download page links to Desktop (`LOOM-<version>-arm64.dmg`, `LOOM-<version>-x64.dmg`, `LOOM-<version>-x64.exe`) and Server (`loom-server-<version>-<target>.tar.gz|zip` for macOS arm64/x64, Windows x64 and Linux x64 GNU) from the live release repository `zhizhishu/loom-ai`. Verify versions, shared source SHA, release metadata and all download assets together.

Set `LOOM_SITE_ORIGIN` (for example `https://example.com`) when the site is served from a public origin. The sitemap is emitted only when that variable is set; with it unset the build stays origin-agnostic and publishes no sitemap. Hosting configuration (custom domain, DNS records, TLS) belongs to the deployment, not this repository, and must not be copied from the earlier product's domain.

The deployment workflow runs on changes under `website/` merged into `main`, and can also run manually. It does not build or publish the desktop app.
