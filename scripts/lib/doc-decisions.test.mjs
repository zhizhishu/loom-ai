import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, unlink, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  anchorMatches,
  documentAnchors,
  formatDiagnostics,
  parseMarkdownLinks,
  validateContextChangeRecords as validateContextChangeRecordsRaw,
  validateCurrentDocuments as validateCurrentDocumentsRaw,
  validateDecisionRepository as validateDecisionRepositoryRaw,
  validateMarkdownLinks as validateMarkdownLinksRaw,
} from "./doc-decisions.mjs";

const repositoryRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);

// Temp fixtures are outside Git, and production mode fails closed without a
// tracked inventory, so fixture mode must be explicit here.
const FIXTURE = { mode: "fixture" };
const validateCurrentDocuments = (root, options = {}) =>
  validateCurrentDocumentsRaw(root, { ...FIXTURE, ...options });
const validateDecisionRepository = (root, options = {}) =>
  validateDecisionRepositoryRaw(root, { ...FIXTURE, ...options });
const validateMarkdownLinks = (root, options = {}) =>
  validateMarkdownLinksRaw(root, { ...FIXTURE, ...options });
const validateContextChangeRecords = (root, options = {}) =>
  validateContextChangeRecordsRaw(root, { ...FIXTURE, ...options });

const PACKAGE_SCRIPTS = {
  "docs:check:version": "node scripts/check-doc-version.mjs",
  "docs:check:decisions": "node scripts/check-doc-decisions.mjs",
  "docs:check:ci":
    "node scripts/check-doc-version.mjs && node scripts/check-doc-decisions.mjs --require-base",
  "docs:test": "node --test scripts/lib/doc-decisions.test.mjs",
  "docs:check": "pnpm docs:check:version && pnpm docs:check:decisions",
  test: "pnpm docs:test && pnpm docs:check && vitest run",
};

const CI_WORKFLOW = `name: CI

on:
  pull_request:

jobs:
  gate:
    name: gate
    runs-on: ubuntu-latest
    steps:
      - name: Run diff-aware documentation governance
        env:
          DOCS_BASE_REF: \${{ github.event.pull_request.base.sha }}
        run: |
          if [[ -z "$DOCS_BASE_REF" ]]; then
            export DOCS_BASE_REF="$GITHUB_SHA"
          fi
          pnpm docs:check:ci
`;

function fixtureDocs() {
  return {
    "README.md": "# Fixture root\n\n夹具仓库根说明。\n",
    "CONTEXT.md": "# Fixture Context\n\n## Fixture context\n\n领域术语夹具。\n",
    "LOOM-IMPLEMENTATION.md": "# Fixture implementation\n\n实现状态夹具。\n",
    "package.json": JSON.stringify({ name: "fixture", scripts: PACKAGE_SCRIPTS }, null, 2),
    ".github/workflows/ci.yml": CI_WORKFLOW,
    "docs/README.md": `---
document_type: documentation-index
---

# Fixture 文档导航

当前决策入口：[当前决定](decisions/CURRENT.md)与[决策治理](decisions/README.md)。

## 从这里开始

| 你想做什么 | 入口 |
|---|---|
| 查看当前决策 | [当前决定](decisions/CURRENT.md) |

## 权威性与冲突处理

夹具说明。
`,
    "docs/decisions/CURRENT.md": `---
document_type: current-decision-navigation
---

# Fixture 当前规范与已决策产品导航

本页连接当前权威与已决策产品；不创造规范，也不推断实现完成。

<a id="decided-products"></a>

## 已决策产品与治理

| ID | 决定键 | 已决定内容 | 当前权威 |
| --- | --- | --- | --- |
| D1 | \`builtin-pi\` | 主助手等于内置 Pi 加 Pi Purge，开箱即用且四个运行端并存。 | [LOOM 架构](../loom/LOOM-ARCHITECTURE.md) |
| D2 | \`db-zero-migration\` | 旧数据库零迁移：不升级旧库，检测到旧契约直接拒绝启动。 | [当前基础不变量](../architecture/current.md#test-decision) |
| D3 | \`retire-docs-versions\` | 退役 docs/versions 与版本内决定，旧 ADR 正文冻结在 Git 历史。 | [决策治理](README.md)、[权威覆盖](AUTHORITY-COVERAGE.md)、[旧 ID 映射](LEGACY-MAP.md) |
| D4 | \`loom-hard-cut\` | rovai 到 loom 硬切改名：不迁移旧包与旧状态，按重装处理。 | [夹具术语](../../CONTEXT.md) |
| D5 | \`multi-platform-validation\` | 验证分工固定：Colab 隔离机重编译，GitHub Actions 打包终验。 | [LOOM 验收](../loom/LOOM-ACCEPTANCE.md) |

<a id="governance-boundary"></a>

## 治理边界

- 当前语义只由 Architecture、Contracts、UI、Development 与 CONTEXT 拥有。
- 历史理由只按文本引用，不再生成指向退役路径的链接。

## 当前规范主题导航

| 主题 | 当前权威 |
| --- | --- |
| 基础不变量 | [当前基础不变量](../architecture/current.md#test-decision) |
| 决策治理 | [决策治理](README.md) |
`,
    "docs/decisions/README.md": `---
document_type: decision-governance
---

# Fixture 当前决策治理

## 文档模型

- 只有一份当前导航：[CURRENT.md](CURRENT.md)。
- 当前主题覆盖见 [AUTHORITY-COVERAGE.md](AUTHORITY-COVERAGE.md)，退役追溯见 [LEGACY-MAP.md](LEGACY-MAP.md)。

## 决定准入

1. 改变成本较高；
2. 只看代码无法理解原因；
3. 存在真实可行的替代方案。

## 当前规范同步

当前语义必须在同一变更写入拥有它的当前权威。

## 已退役的历史载体

- docs/versions 与版本内决定已退役；
- 一次性迁移清单已删除；
- 数字 ADR 不再新增。

## 自动治理

\`\`\`bash
pnpm docs:test
pnpm docs:check
DOCS_BASE_REF=<base> pnpm docs:check:ci
\`\`\`
`,
    "docs/decisions/AUTHORITY-COVERAGE.md": `---
document_type: decision-authority-coverage
---

# Fixture 当前主题覆盖

## 当前主题覆盖

| 当前主题 | 权威类型 | 当前权威章节 | 说明 |
| --- | --- | --- | --- |
| 基础不变量 | Architecture | [当前基础不变量](../architecture/current.md#test-decision) | 夹具架构章节。 |
| 夹具合同 | Contract | [Contracts](../contracts/README.md#fixture-contract) | 夹具合同索引。 |
| 夹具界面 | UI | [UI](../ui/README.md#fixture-ui) | 夹具界面索引。 |
| 夹具开发 | Development | [Development](../development/README.md#fixture-development) | 夹具开发索引。 |
| 领域术语 | Context | [CONTEXT](../../CONTEXT.md#fixture-context) | 夹具术语。 |
| 决策治理 | Development | [Development](../development/README.md#fixture-development) | 治理规则在决策目录内自述。 |
| 架构索引 | Architecture | [架构索引](../architecture/README.md#fixture-架构索引) | 架构入口。 |
| 文档路由 | Development | [Development](../development/README.md#fixture-development) | 文档入口。 |
`,
    "docs/decisions/LEGACY-MAP.md": `---
document_type: legacy-decision-map
---

# Fixture 旧决定退役登记

## 退役与 Git 历史

docs/versions 与旧的数字 ADR 已退役；旧正文不再随仓库分发。

- 查旧版本原文：\`git log -- docs/versions\`。
- 查旧 ADR 原文：\`git log -- docs/adr\`。
- 查当前规范归属：[当前主题覆盖](AUTHORITY-COVERAGE.md)。
`,
    "docs/adr/README.md": `# Fixture 数字 ADR 已退役

- 当前规范与理由导航：[Decisions CURRENT](../decisions/CURRENT.md)。
- 当前决策治理：[Decisions README](../decisions/README.md)。
- 旧 ID 追溯：[LEGACY-MAP](../decisions/LEGACY-MAP.md)。
`,
    "docs/loom/LOOM-ARCHITECTURE.md": `# Fixture LOOM 架构计划书

现行文档。交接见 [LOOM-HANDOFF.md](LOOM-HANDOFF.md)，验收见 [LOOM-ACCEPTANCE.md](LOOM-ACCEPTANCE.md)。

## 0. 一句话

一个永远在的 Bot。

## 1. 已拍板（工兵不得改）

| # | 决定 | 含义 |
|---|---|---|
| 4 | **主助手 = 内置 Pi + Pi Purge** | LOOM 自带，开箱即用。 |
| 6 | **一个 Core，一个库** | Rust Core + SQLite 是唯一事实中心。 |
`,
    "docs/loom/LOOM-HANDOFF.md":
      "# Fixture LOOM 交接\n\n架构见 [LOOM-ARCHITECTURE.md](LOOM-ARCHITECTURE.md)。\n",
    "docs/loom/LOOM-ACCEPTANCE.md":
      "# Fixture LOOM 验收\n\n架构见 [LOOM-ARCHITECTURE.md](LOOM-ARCHITECTURE.md)。\n",
    "docs/loom/README.md": `# Fixture LOOM 文档导航

| 需要了解 | 只看这一份 |
|---|---|
| 架构 | [LOOM-ARCHITECTURE.md](LOOM-ARCHITECTURE.md) |
| 当前决策 | [当前决定](../decisions/CURRENT.md) |
`,
    "docs/architecture/README.md": `# Fixture 架构索引

## Fixture 架构索引

<!-- architecture-index:begin -->
- [Current](current.md)
<!-- architecture-index:end -->
`,
    "docs/architecture/current.md": `# Fixture 当前基础不变量

<a id="test-decision"></a>

## Test decision

当前夹具章节。
`,
    "docs/contracts/README.md":
      "# Fixture Contracts\n\n## Fixture contract\n\n字段合同索引。\n",
    "docs/ui/README.md": "# Fixture UI\n\n## Fixture ui\n\n界面规范索引。\n",
    "docs/development/README.md":
      "# Fixture Development\n\n## Fixture development\n\n本地开发入口。\n",
    "docs/development/context-changes/pi-system-prompt.md": `---
document_type: model-context-change
revision: 3
confirmed_revision: 3
confirmation_status: confirmed
confirmed_by: echo
confirmed_at: 2026-12-05
---

# Fixture 模型上下文变更：Pi system prompt

## 变更前

当前 RUN_INPUT 不包含 system prompt 覆盖字段。

## 变更后

RUN_INPUT.messages[0] 增加只读 system prompt 摘要字段，其余字段不变。

## 明确不变

选择、预算、证据边界与 Profile 版本不变。

## 二次确认

开发者已阅读完整前后对照，并同意实施 revision 3。

## 验证

执行 formatter 回归与两条关键负向测试。
`,
    "skills/demo/SKILL.md": `# Fixture skill

夹具技能；治理入口见 [决策治理](../../docs/decisions/README.md)。
`,
  };
}

async function createFixtureRepo(overrides = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), "rovai-doc-gate-"));
  const files = { ...fixtureDocs(), ...overrides };
  for (const [repoRelative, content] of Object.entries(files)) {
    if (content === null) continue;
    const absolute = path.join(root, repoRelative);
    await mkdir(path.dirname(absolute), { recursive: true });
    await writeFile(absolute, content, "utf8");
  }
  return root;
}

async function withFixture(callback, overrides = {}) {
  const root = await createFixtureRepo(overrides);
  try {
    await callback(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function mutate(root, repoRelative, mutateText) {
  const absolute = path.join(root, repoRelative);
  const text = await readFile(absolute, "utf8");
  const next = mutateText(text);
  assert.notEqual(next, text, `Mutation of ${repoRelative} must change the file`);
  await writeFile(absolute, next, "utf8");
}

function rules(result) {
  return new Set(result.diagnostics.map((item) => item.rule));
}

test("a complete active-document fixture passes the structure gate", async () => {
  await withFixture(async (root) => {
    const structure = await validateCurrentDocuments(root);
    assert.deepEqual(
      structure.diagnostics,
      [],
      formatDiagnostics(structure.diagnostics),
    );
    assert.ok(structure.activeDocumentCount > 10);
    assert.equal(structure.decidedProducts.length, 5);
  });
});

test("a complete fixture passes the full decision governance gate", async () => {
  await withFixture(async (root) => {
    const result = await validateDecisionRepository(root, { includeLinks: true });
    assert.deepEqual(
      result.diagnostics,
      [],
      formatDiagnostics(result.diagnostics),
    );
    assert.deepEqual(
      result.decidedProducts.map((product) => product.id),
      ["D1", "D2", "D3", "D4", "D5"],
    );
    assert.deepEqual(result.contextChangeFiles, [
      "docs/development/context-changes/pi-system-prompt.md",
    ]);
    assert.ok(result.markdownFileCount >= 15);
  });
});

test("missing CURRENT.md is rejected", async () => {
  await withFixture(
    async (root) => {
      const result = await validateDecisionRepository(root, { includeLinks: false });
      assert.ok(rules(result).has("DOC_ACTIVE_MISSING"));
      assert.ok(
        result.diagnostics.some((item) => item.path === "docs/decisions/CURRENT.md"),
      );
    },
    { "docs/decisions/CURRENT.md": null },
  );
});

test("an empty or title-less active document is rejected", async () => {
  await withFixture(
    async (root) => {
      const structure = await validateCurrentDocuments(root);
      assert.ok(rules(structure).has("DOC_ACTIVE_EMPTY"));
    },
    { "docs/decisions/CURRENT.md": "---\ndocument_type: x\n---\n\n   \n" },
  );

  await withFixture(async (root) => {
    await mutate(root, "docs/decisions/CURRENT.md", (text) =>
      text.replace("# Fixture 当前规范与已决策产品导航\n", ""),
    );
    const structure = await validateCurrentDocuments(root);
    assert.ok(rules(structure).has("DOC_TITLE"));
  });
});

test("a retired dead link inside an active document is rejected", async () => {
  await withFixture(async (root) => {
    await mutate(
      root,
      "docs/decisions/CURRENT.md",
      (text) => `${text}\n- 旧版理由：[旧决定](../versions/v1.72/decisions.md)。\n`,
    );
    const result = await validateDecisionRepository(root, { includeLinks: true });
    assert.ok(
      result.diagnostics.some(
        (item) =>
          item.rule === "DOC_RETIRED_LINK" &&
          item.path === "docs/decisions/CURRENT.md",
      ),
    );
  });
});

test("resurrecting docs/versions or the migration manifest is rejected", async () => {
  await withFixture(async (root) => {
    await mkdir(path.join(root, "docs/versions/v1.72"), { recursive: true });
    await writeFile(
      path.join(root, "docs/versions/v1.72/README.md"),
      "# v1.72\n",
      "utf8",
    );
    const structure = await validateCurrentDocuments(root);
    assert.ok(
      structure.diagnostics.some(
        (item) =>
          item.rule === "DOC_RETIRED_PATH" &&
          item.path === "docs/versions/v1.72/README.md",
      ),
    );
  });

  await withFixture(async (root) => {
    await writeFile(
      path.join(root, "docs/decisions/ADR-MIGRATION-MANIFEST.json"),
      "{}\n",
      "utf8",
    );
    const structure = await validateCurrentDocuments(root);
    assert.ok(
      structure.diagnostics.some(
        (item) =>
          item.rule === "DOC_RETIRED_PATH" &&
          item.path === "docs/decisions/ADR-MIGRATION-MANIFEST.json",
      ),
    );
  });
});

test("numbered ADR resurrection is rejected", async () => {
  await withFixture(async (root) => {
    await writeFile(path.join(root, "docs/adr/0002-new.md"), "# ADR-0002\n", "utf8");
    const structure = await validateCurrentDocuments(root);
    assert.ok(rules(structure).has("DECISION_ADR_RETIRED_ENTRY"));
  });
});

test("CI and package scripts must keep one unified documentation gate", async () => {
  await withFixture(async (root) => {
    await writeFile(
      path.join(root, "package.json"),
      JSON.stringify(
        {
          name: "fixture",
          scripts: { ...PACKAGE_SCRIPTS, "docs:check:ci": "node scripts/check-doc-version.mjs" },
        },
        null,
        2,
      ),
      "utf8",
    );
    const result = await validateDecisionRepository(root, { includeLinks: false });
    assert.ok(
      result.diagnostics.some(
        (item) => item.rule === "DOC_GATE_WIRING" && item.message.includes("docs:check:ci"),
      ),
    );
  });

  await withFixture(async (root) => {
    await writeFile(
      path.join(root, ".github/workflows/ci.yml"),
      `${CI_WORKFLOW}\n      - name: Split documentation gate\n        run: pnpm docs:check:version\n`,
      "utf8",
    );
    const result = await validateDecisionRepository(root, { includeLinks: false });
    assert.ok(
      result.diagnostics.some(
        (item) =>
          item.rule === "DOC_GATE_WIRING" && item.message.includes("must not bypass"),
      ),
    );
  });

  // `DOCS_BASE_REF` is retired: a workflow that does not pass it still passes.
  await withFixture(async (root) => {
    await writeFile(
      path.join(root, ".github/workflows/ci.yml"),
      `name: CI

on:
  pull_request:

jobs:
  gate:
    name: gate
    runs-on: ubuntu-latest
    steps:
      - name: Run documentation governance
        run: pnpm docs:check:ci
`,
      "utf8",
    );
    const result = await validateDecisionRepository(root, { includeLinks: false });
    assert.ok(!rules(result).has("DOC_GATE_WIRING"), formatDiagnostics(result.diagnostics));
    assert.deepEqual(
      result.diagnostics,
      [],
      formatDiagnostics(result.diagnostics),
    );
  });

  // The real repository keeps the unchanged CI contract.
  const workflow = await readFile(
    path.join(repositoryRoot, ".github/workflows/ci.yml"),
    "utf8",
  );
  assert.equal(workflow.match(/pnpm docs:check:ci/g)?.length, 1);
  const packageJson = JSON.parse(
    await readFile(path.join(repositoryRoot, "package.json"), "utf8"),
  );
  for (const [name, command] of Object.entries(PACKAGE_SCRIPTS)) {
    const actual = packageJson.scripts[name];
    assert.equal(typeof actual, "string", `package script ${name}`);
    if (name === "test") {
      // The repository test script is long; the gate only requires the docs
      // gates to stay part of it.
      assert.ok(actual.includes("pnpm docs:test"), "test runs docs:test");
      assert.ok(actual.includes("pnpm docs:check"), "test runs docs:check");
      continue;
    }
    assert.equal(actual, command, `package script ${name}`);
  }
});

test("the five decided products stay recorded with live authority links", async () => {
  await withFixture(async (root) => {
    await mutate(root, "docs/decisions/CURRENT.md", (text) =>
      text.replace(/^\| D3 \|.*\n/m, ""),
    );
    const structure = await validateCurrentDocuments(root);
    assert.ok(
      structure.diagnostics.some(
        (item) => item.rule === "DOC_DECIDED_PRODUCTS" && item.message.includes("D3"),
      ),
    );
  });

  await withFixture(async (root) => {
    await mutate(root, "docs/decisions/CURRENT.md", (text) =>
      text.replace("| D1 | `builtin-pi` |", "| D1 | `pi-only` |"),
    );
    const structure = await validateCurrentDocuments(root);
    assert.ok(
      structure.diagnostics.some(
        (item) =>
          item.rule === "DOC_DECIDED_PRODUCTS" && item.message.includes("builtin-pi"),
      ),
    );
  });

  await withFixture(async (root) => {
    await mutate(root, "docs/decisions/CURRENT.md", (text) =>
      text.replace("| [LOOM 架构](../loom/LOOM-ARCHITECTURE.md) |", "| 无 |"),
    );
    const structure = await validateCurrentDocuments(root);
    assert.ok(
      structure.diagnostics.some(
        (item) =>
          item.rule === "DOC_DECIDED_PRODUCTS" && item.message.includes("live authority"),
      ),
    );
  });
});

test("topic coverage must point at an existing exact authority anchor", async () => {
  await withFixture(async (root) => {
    await mutate(root, "docs/decisions/AUTHORITY-COVERAGE.md", (text) =>
      text.replace(
        "[当前基础不变量](../architecture/current.md#test-decision)",
        "[当前基础不变量](../architecture/current.md#missing-authority)",
      ),
    );
    const structure = await validateCurrentDocuments(root);
    assert.ok(
      structure.diagnostics.some(
        (item) =>
          item.rule === "DECISION_COVERAGE_TARGET" &&
          item.message.includes("missing-authority"),
      ),
    );
  });

  await withFixture(async (root) => {
    await mutate(root, "docs/decisions/AUTHORITY-COVERAGE.md", (text) =>
      text.replace("| 基础不变量 | Architecture |", "| 基础不变量 | Contract |"),
    );
    const structure = await validateCurrentDocuments(root);
    assert.ok(rules(structure).has("DECISION_COVERAGE_AUTHORITY"));
  });
});

test("broken relative links and fragments in active docs are rejected", async () => {
  await withFixture(async (root) => {
    await writeFile(
      path.join(root, "skills/demo/SKILL.md"),
      "# Fixture skill\n\n[broken](../../docs/missing/page.md)\n",
      "utf8",
    );
    const links = await validateMarkdownLinks(root);
    assert.ok(
      links.diagnostics.some(
        (item) =>
          item.rule === "MARKDOWN_LINK_MISSING" &&
          item.path === "skills/demo/SKILL.md",
      ),
    );
  });

  await withFixture(async (root) => {
    await mutate(
      root,
      "docs/decisions/CURRENT.md",
      (text) => `${text}\n- 失效锚点：[不存在的章节](#missing-anchor)。\n`,
    );
    const links = await validateMarkdownLinks(root);
    assert.ok(
      links.diagnostics.some(
        (item) =>
          item.rule === "MARKDOWN_FRAGMENT_MISSING" &&
          item.path === "docs/decisions/CURRENT.md",
      ),
    );
  });
});

test("archived LOOM plans are not active link sources", async () => {
  await withFixture(async (root) => {
    await mkdir(path.join(root, "docs/loom/archive/plans"), { recursive: true });
    await writeFile(
      path.join(root, "docs/loom/archive/plans/old.md"),
      "# Old plan\n\n[dead](../../missing.md)\n",
      "utf8",
    );
    const links = await validateMarkdownLinks(root);
    assert.deepEqual(links.diagnostics, []);
    assert.ok(
      links.markdownFiles.every(
        (file) => !file.split(path.sep).join("/").includes("docs/loom/archive/"),
      ),
    );
  });
});

test("--require-base accepts any base value and never freezes history", async () => {
  await withFixture(async (root) => {
    const cases = [
      { label: "no base", baseRef: null },
      { label: "branch name main", baseRef: "main" },
      { label: "HEAD", baseRef: "HEAD" },
      { label: "short sha", baseRef: "f3c7426" },
      { label: "full sha", baseRef: "a".repeat(40) },
      { label: "irrelevant text", baseRef: "not a revision" },
      { label: "empty string", baseRef: "" },
    ];
    for (const testCase of cases) {
      const result = await validateDecisionRepository(root, {
        requireBase: true,
        baseRef: testCase.baseRef,
        includeLinks: false,
      });
      assert.deepEqual(
        result.diagnostics,
        [],
        `${testCase.label}: ${formatDiagnostics(result.diagnostics)}`,
      );
      assert.equal(result.baseRef, testCase.baseRef, testCase.label);
      assert.ok(!rules(result).has("DOC_BASE_REF"), testCase.label);
    }
  });
});

test("a confirmed current model-context record passes", async () => {
  await withFixture(async (root) => {
    const result = await validateContextChangeRecords(root);
    assert.deepEqual(
      result.diagnostics,
      [],
      formatDiagnostics(result.diagnostics),
    );
    assert.deepEqual(result.files, [
      "docs/development/context-changes/pi-system-prompt.md",
    ]);
  });
});

test("the context-change directory is optional when no record exists", async () => {
  await withFixture(async (root) => {
    await rm(path.join(root, "docs/development/context-changes"), {
      recursive: true,
      force: true,
    });
    const result = await validateContextChangeRecords(root);
    assert.deepEqual(result.diagnostics, []);
    assert.deepEqual(result.files, []);
    const gate = await validateDecisionRepository(root, { includeLinks: false });
    assert.deepEqual(gate.diagnostics, [], formatDiagnostics(gate.diagnostics));
  });
});

test("unconfirmed, mismatched and incomplete context records are rejected", async () => {
  const cases = [
    {
      label: "missing document_type",
      rule: "DOC_CONTEXT_METADATA",
      mutate: (text) => text.replace("document_type: model-context-change\n", ""),
    },
    {
      label: "draft status",
      rule: "DOC_CONTEXT_UNCONFIRMED",
      mutate: (text) =>
        text.replace("confirmation_status: confirmed", "confirmation_status: draft"),
    },
    {
      label: "placeholder confirmer",
      rule: "DOC_CONTEXT_UNCONFIRMED",
      mutate: (text) => text.replace("confirmed_by: echo", "confirmed_by: tbd"),
    },
    {
      label: "revision mismatch",
      rule: "DOC_CONTEXT_REVISION_MISMATCH",
      mutate: (text) => text.replace("confirmed_revision: 3", "confirmed_revision: 2"),
    },
    {
      label: "non numeric revision",
      rule: "DOC_CONTEXT_METADATA",
      mutate: (text) => text.replace("revision: 3", "revision: three"),
    },
    {
      label: "bad confirmed_at",
      rule: "DOC_CONTEXT_METADATA",
      mutate: (text) => text.replace("confirmed_at: 2026-12-05", "confirmed_at: last week"),
    },
    {
      label: "missing section",
      rule: "DOC_CONTEXT_SECTION",
      mutate: (text) =>
        text.replace("## 明确不变\n\n选择、预算、证据边界与 Profile 版本不变。\n\n", ""),
    },
    {
      label: "placeholder section",
      rule: "DOC_CONTEXT_SECTION",
      mutate: (text) =>
        text.replace("执行 formatter 回归与两条关键负向测试。", "TODO"),
    },
  ];
  for (const testCase of cases) {
    await withFixture(async (root) => {
      await mutate(
        root,
        "docs/development/context-changes/pi-system-prompt.md",
        testCase.mutate,
      );
      const result = await validateContextChangeRecords(root);
      assert.ok(
        rules(result).has(testCase.rule),
        `${testCase.label}: ${formatDiagnostics(result.diagnostics)}`,
      );
    });
  }
});

test("an unconfirmed context record fails the full decision gate", async () => {
  await withFixture(async (root) => {
    await mutate(
      root,
      "docs/development/context-changes/pi-system-prompt.md",
      (text) =>
        text.replace("confirmation_status: confirmed", "confirmation_status: proposed"),
    );
    const result = await validateDecisionRepository(root, { includeLinks: false });
    assert.ok(
      result.diagnostics.some(
        (item) =>
          item.rule === "DOC_CONTEXT_UNCONFIRMED" &&
          item.path === "docs/development/context-changes/pi-system-prompt.md",
      ),
      formatDiagnostics(result.diagnostics),
    );
  });
});

test("LOOM-IMPLEMENTATION.md is an active link source", async () => {
  await withFixture(async (root) => {
    const links = await validateMarkdownLinks(root);
    assert.ok(
      links.markdownFiles.some(
        (file) => file.split(path.sep).join("/").endsWith("LOOM-IMPLEMENTATION.md"),
      ),
      "LOOM-IMPLEMENTATION.md must be scanned",
    );
    assert.deepEqual(links.diagnostics, []);
  });

  await withFixture(async (root) => {
    await mutate(
      root,
      "LOOM-IMPLEMENTATION.md",
      (text) => `${text}\n[dead](docs/missing-page.md)\n`,
    );
    const links = await validateMarkdownLinks(root);
    assert.ok(
      links.diagnostics.some(
        (item) =>
          item.rule === "MARKDOWN_LINK_MISSING" &&
          item.path === "LOOM-IMPLEMENTATION.md",
      ),
      formatDiagnostics(links.diagnostics),
    );
  });
});

test("anchor and link primitives follow GitHub heading rules", () => {
  const text = `# Title

## 1. 已拍板（工兵不得改）

\`\`\`md
## Not a heading
\`\`\`

## Camp 内单聊

## Duplicate

## Duplicate

<a id="stable-anchor"></a>
`;
  const anchors = documentAnchors(text);
  assert.ok(anchors.has("1-已拍板工兵不得改"));
  assert.ok(anchors.has("camp-内单聊"));
  assert.ok(anchors.has("duplicate"));
  assert.ok(anchors.has("duplicate-1"));
  assert.ok(anchors.has("stable-anchor"));
  assert.ok(!anchors.has("not-a-heading"));
  assert.ok(anchorMatches(anchors, "camp-内单聊"));
  assert.ok(!anchorMatches(anchors, "missing"));
  // Anchors are exact: a normalized form must never satisfy a dead link.
  assert.ok(!anchorMatches(anchors, "camp内单聊"));
  assert.ok(!anchorMatches(anchors, "1已拍板工兵不得改"));

  const links = parseMarkdownLinks(`[a](../x.md#frag "title")

\`[not a link](../nope.md)\`

<!-- [hidden](../hidden.md) -->
[ref]: ../ref.md
`);
  assert.deepEqual(
    links.map((link) => link.url),
    ["../x.md#frag", "../ref.md"],
  );
});

test("explicit anchors inside code or comments are not anchors", () => {
  const text = `# Title

\`\`\`
<a id="fenced-anchor"></a>
\`\`\`

inline \`<a id="inline-anchor"></a>\` here

<!-- <a id="comment-anchor"></a> -->

<a id="real-anchor"></a>
`;
  const anchors = documentAnchors(text);
  assert.ok(anchors.has("real-anchor"));
  assert.ok(!anchors.has("fenced-anchor"));
  assert.ok(!anchors.has("inline-anchor"));
  assert.ok(!anchors.has("comment-anchor"));
});

test("link parsing handles nested labels and parenthesized destinations", () => {
  const links = parseMarkdownLinks(
    '[![alt](../img/one.png)](../target(1).md "title") and [kd](../with(paren).md)',
  );
  assert.deepEqual(
    links.map((link) => link.url),
    ["../img/one.png", "../target(1).md", "../with(paren).md"],
  );
});

test("strict anchors and balanced destinations are enforced by the gate", async () => {
  await withFixture(async (root) => {
    await mutate(
      root,
      "docs/decisions/CURRENT.md",
      (text) => `${text}\n- 归一化锚点：[strict](../architecture/current.md#testdecision)。\n`,
    );
    const links = await validateMarkdownLinks(root);
    assert.ok(
      links.diagnostics.some(
        (item) =>
          item.rule === "MARKDOWN_FRAGMENT_MISSING" &&
          item.message.includes("#testdecision"),
      ),
    );
  });

  await withFixture(async (root) => {
    await mutate(
      root,
      "docs/decisions/CURRENT.md",
      (text) => `${text}\n- 带括号目标：[paren](../architecture/with(1).md)。\n`,
    );
    const links = await validateMarkdownLinks(root);
    assert.ok(
      links.diagnostics.some(
        (item) =>
          item.rule === "MARKDOWN_LINK_MISSING" &&
          item.message.includes("with(1).md"),
      ),
    );
  });
});

test("links into forbidden untracked roots are rejected without reading them", async () => {
  await withFixture(async (root) => {
    await mkdir(path.join(root, "_artifacts"), { recursive: true });
    await writeFile(path.join(root, "_artifacts/raw.md"), "# raw\n", "utf8");
    await mutate(
      root,
      "docs/decisions/CURRENT.md",
      (text) => `${text}\n- 私有证据：[raw](../../_artifacts/raw.md)。\n`,
    );
    const links = await validateMarkdownLinks(root);
    assert.ok(
      links.diagnostics.some(
        (item) =>
          item.rule === "MARKDOWN_LINK_MISSING" &&
          item.message.includes("_artifacts/raw.md"),
      ),
    );
  });
});

test("production mode fails closed without a tracked inventory", async () => {
  await withFixture(async (root) => {
    const result = await validateDecisionRepositoryRaw(root);
    assert.ok(
      result.diagnostics.some((item) => item.rule === "DOC_GIT_INVENTORY"),
    );
    assert.equal(result.activeDocumentCount, 0);
    assert.deepEqual(result.contextChangeFiles, []);

    const contextRecords = await validateContextChangeRecordsRaw(root);
    assert.ok(
      contextRecords.diagnostics.some((item) => item.rule === "DOC_GIT_INVENTORY"),
    );
    assert.deepEqual(contextRecords.files, []);
  });

  // The real repository resolves its inventory through git, not by walking.
  const structure = await validateCurrentDocumentsRaw(repositoryRoot);
  assert.ok(
    !structure.diagnostics.some((item) => item.rule === "DOC_GIT_INVENTORY"),
  );
  assert.ok(structure.activeDocumentCount > 100);
});

test("a tracked but unreadable context record is reported, not thrown", async () => {
  await withFixture(async (root) => {
    execFileSync("git", ["-C", root, "init", "-q"]);
    execFileSync("git", ["-C", root, "add", "-A"]);
    await unlink(path.join(root, "docs/development/context-changes/pi-system-prompt.md"));
    const result = await validateContextChangeRecordsRaw(root);
    assert.deepEqual(result.files, [
      "docs/development/context-changes/pi-system-prompt.md",
    ]);
    assert.ok(
      result.diagnostics.some(
        (item) =>
          item.rule === "DOC_CONTEXT_UNREADABLE" &&
          item.path === "docs/development/context-changes/pi-system-prompt.md",
      ),
      formatDiagnostics(result.diagnostics),
    );
  });
});
