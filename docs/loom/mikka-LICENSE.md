# Mikka 来源与许可（U1 文案词表/门禁适配）

本文件记录 U1 从 Mikka 照抄/适配的文案规范、术语表与文案检查脚本的来源，以及随附的完整
MIT 许可。它是 [ui-glossary.md](ui-glossary.md) 的附件；术语与规则的正文在 ui-glossary.md，
本文件只负责「用了上游哪个文件、哪一行、什么许可」。

根 `THIRD_PARTY_NOTICES.md`§12 已登记 Mikka 的 MIT 条款与 `legal/licenses/mikka/LICENSE`
（SHA-256 `b49c13150b75367c4251bba3fd779b86dfb4836cee2cfbcbbe22cd64de5dc97b`）；本单元的适配
在合并时由主线在 §12 增补一行指向本文件，U1 不直接改根台账。

## 快照

- 来源：项目所有者的只读本地快照 `_artifacts/reference-repos/mikka-current`
  （不联网、不写上游）。
- 快照 HEAD：`a7d2d4c8932a09993ccf1daa88065df73b000746`（2026-12-04）。
- 注：`docs/loom/LOOM-V2-REFERENCE-LOCK.md:12` 钉的是 `d59c85cb321b2b466616960db49dea8f038c2384`，
  与本地快照 HEAD 不同；本文件按**实际读到的快照**记录，两个提交号都不抹掉。

## 本单元照抄/适配的文件

| 上游文件 | SHA-256 | 用到的行 | 落到 LOOM 哪里 | 适配方式 |
| --- | --- | --- | --- | --- |
| `docs/design/copy.md` | `1d073db09564025d1538ba322d693e1d4830f69a986d53c3bfeac61784f12d00` | C-01…C-09 `:9-35`；错误状态 `:38-51`；失败与未确认 `:53-64`；空状态 `:66-72`；按钮 `:74-79`；规则来源 `:81-91`；自动检查范围 `:129-148` | `docs/loom/ui-glossary.md` §2 文案规则、§1 运行结果 8 态、§4 门禁说明 | 规则逐条照抄；把 Mikka 的「线程/Bot」示例换成 LOOM 的现有中文键与 `文件:行` 证据；「请」的四类判定原样保留 |
| `docs/design/glossary.md` | `78dd4485f46e6ddb843739d03de3a5ca45f28a9c93ae1218a3cd3c9bf211f987` | 术语表 `:13-17`；运行结果 8 态 `:92-110`；其他词 `:116-131`；Words to avoid `:132-150`；Device `:255` | `docs/loom/ui-glossary.md` §0 术语、§1 运行结果 | 表格组织与中英词逐项照抄；LOOM 的协议枚举不改，只加「协议状态 → 8 态」映射列 |
| `scripts/check-copy.mjs` | `54929931fafe6c38628511bc1245959e43b44f86b66b1702a22b957a097fdf06` | 全文 `:1-111` | `scripts/check-copy.mjs` | 逐条移植规则正则、显式名单机制与 `file key: rule — value` 报告格式；Mikka 的两份 `messages/*.json` 换成 LOOM 的「中文即键」单份 `locales/en.json`，label/retry 的键名推断换成显式文本名单（见 ui-glossary §4） |

**LOOM 明确覆盖（不是上游原词）**：上游 `glossary.md:122` 规定 Artifact 不译，并明确排除「成果」；
本仓产品词是「成果」（`PRODUCT.md:27`），U1 按 brief 用「成果 / Artifact」，属 LOOM 指定覆盖。
其余 8 个词忠实上游原词。

## MIT 许可（原文，与快照 `LICENSE` 逐字节相同）

```text
MIT License

Copyright (c) 2026 Aspectly Labs and Mikka contributors

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

同一份许可文本也保留在仓内 `legal/licenses/mikka/LICENSE`（SHA-256 与上表一致）。
