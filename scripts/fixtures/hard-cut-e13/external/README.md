# B0 外部格式与包样本冻结（hard-cut e13）

本目录是 rovai → loom hard-cut 的 **B0 冻结样本**，基线
`e13b6f8e35dcab611c76eeae90e44b29f50a7fe6`（分支 `cand/rename-b0-freeze`，版本 `0.5.1`）。
它只为后续 B5/B7 的负向验收留下“旧版真实写出/读入过的东西”，不参与生产。

## 边界（B0 只证什么）

- **证**：旧样本可读、样本集合完整、样本散列固定（见 `manifest.json` 的 `claims.proves`）。
- **不证**：不反断言新端拒绝、不做新端往返、不证包可安装、不证运行时/升级行为
  （见 `manifest.json` 的 `claims.does_not_prove`）。
- `expected_after_hard_cut` 只是给 B5/B7 的**声明式预期**（旧卡失效、旧动作 ID 失效、旧剪贴板不还原等），
  B0 不对它做任何断言。
- 硬规则（改码计划 B0）：**不能用新编码器伪造“旧样本”**。因此样本只由固定提交上的旧编码器生成，
  生成器不读工作树；包元数据只从离线归档里原样取出。

## 清单

| 文件 | 冻结内容 | 旧格式标记 |
| --- | --- | --- |
| `feishu/project-selection-card-group.json` | 旧飞书项目选择卡（群聊、2 个项目、卡片 schema 2.0） | `rovaiAction`、`select_static` 回调 |
| `feishu/project-selection-card-topic-empty.json` | 旧飞书项目选择卡（话题、空项目列表、`project_unavailable` 提示） | `rovaiAction`、无下拉框 |
| `feishu/legacy-action-values.json` | 旧发送端 `rovaiAction` 取值清单；`cancel_binding` 仅旧解析器接受、旧发送端不产出 | `bind_project` / `start_quick_chat` / `refresh_projects` |
| `dingtalk/project-card-params.json` | 旧钉钉项目选择卡参数（`flowStatus=2`、4 个按钮） | `rovai.v1.` 动作 ID、`sys_full_json_obj` |
| `dingtalk/project-card-action-ids.json` | 旧钉钉动作 ID 及旧编解码器解出的 payload | `rovai.v1.` + base64url(JSON) |
| `clipboard/structured-message.html` | 旧结构化复制端原始 HTML（含 base64 私有 payload 与转义后的可见文本） | `data-rovai-structured-camp-message-v1`、`rovai://` 引用 |
| `clipboard/structured-message.txt` | 与上述 HTML 同一次复制的纯文本回退 | 纯文本 fallback |
| `packages/root-package.json` | 旧仓库 `package.json`（verbatim） | `name=rovai-ai`、`productName=Rovai AI` |
| `packages/desktop-package.json` | 旧 `apps/desktop/package.json`（verbatim） | `@rovai/desktop` |
| `packages/server-package-manifest.json` | 旧 server 包 `manifest.json`（从离线归档 verbatim 取出） | `schemaVersion=1`、`files` 散列表 |
| `packages/package-info.txt` | 旧 server 包 `package-info`（verbatim） | `version=0.5.1`、`target=linux-x64` |
| `packages/packages.json` | B0 离线包登记表：个人包/server 包为 `present`，桌面包为 `missing_not_available` | `status`、`archive_sha256` |
| `manifest.json` | 冻结清单：每个样本的 `sha256`/`bytes`、生成来源与 hard-cut 后预期 | — |
| `generate.mjs` | 从固定提交重新生成格式样本的工具（不是样本本身） | — |

`packages/packages.json` 是 **B0 登记表，不是生产格式**，没有产品代码读取它。`missing_not_available`
表示离线机上确实没有对应产物；该条目没有路径、没有散列、没有版本产物，只有源码声明的
`declared_workspace_version` / `declared_product_version` 和一个显式空标记，不允许用新包或伪造散列冒充旧桌面包。

## 校验

```sh
node --test scripts/lib/hard-cut-external.test.mjs
```

测试只校验旧样本可读、结构完整、散列固定，以及 `missing_not_available` 没有被填上假散列。
离线归档仍在本机时，测试会额外重算归档散列并比对归档内的 `package/manifest.json`（与 `packages/server-package-manifest.json` 逐字节一致）；不在本机时跳过该项。

## 重新冻结

```sh
# 1) 格式样本：从固定提交上的旧编码器重新生成（需要 esbuild；仓库外可用 ESBUILD_BIN 指定）
node scripts/fixtures/hard-cut-e13/external/generate.mjs
# 2) 包元数据：从已登记离线归档原样取出（不要手写、不要用新包）
tar -xzOf /home/ubuntu/final2de6/loom-personal-linux-x64.tar.gz package/manifest.json \
  > scripts/fixtures/hard-cut-e13/external/packages/server-package-manifest.json
tar -xzOf /home/ubuntu/final2de6/loom-personal-linux-x64.tar.gz package/package-info \
  > scripts/fixtures/hard-cut-e13/external/packages/package-info.txt
# 3) 生成脚本会打印新的 sha256/bytes；按结果更新 manifest.json 与 packages/packages.json 的散列，
#    再跑上面的测试。散列变化本身就是要人工确认的“重新冻结”信号。
```

## 目录内禁止

- 不得用 hard-cut 之后的编码器/包生成或“刷新”这些样本。
- 不得为 `missing_not_available` 的桌面包补造路径、版本产物或散列。
- 不得在本目录加入新端拒绝/接受的断言；负向验收属于 B5/B7。
