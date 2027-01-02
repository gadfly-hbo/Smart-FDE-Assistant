# SFDE-B03-1C-02-B1 批量引用核验与授权边界

**2027-01-02，用户正式确认 B1 离线工程验收通过，剩余阻断 0 项。** 该结论覆盖三项引用操作在合成原端上的工程实现、授权隔离、撤权与恢复。真实 Qoder 行为、真人确认及企业原端接入尚未验证。B2 尚未启动，完整 07B 和 SFDE-07 仍待验收。

[第三批导航](../../../README.md#b03) · [授权边界](#limits) · [复验与待同步项](#results) · [独立检出](#checkout) · [SFDE-07](../../../specs/b03/final/SFDE-07-资源发现与引用核验.md#access) · [补充约定](SFDE-B03-开发执行与验收补充约定.md#plan)

## 一、工程基线

| 追溯项 | 内容 |
| --- | --- |
| [A 阶段基线](SFDE-B03-1C-02-A-验收归档与授权边界.md) | `26a11d6a142572846f900c2df3d67dec0b6a91c5` |
| 首次交付 | `candidate.245d2c2c0975c49b`，复核未通过，保留原记录 |
| 最终验收候选 | `26a11d6a142572846f900c2df3d67dec0b6a91c5+candidate.ecb5e70fc8b33945` |
| 工程提交 | [`c004d1e341c3a2a2c51aae9611b2cbcce35a7a84`](https://github.com/gadfly-hbo/Smart-FDE-Assistant/commit/c004d1e341c3a2a2c51aae9611b2cbcce35a7a84)，15 份修改、5 份新增 |
| 产品输入 SHA-256 | `ecb5e70fc8b33945b49db704c19894982e7d9243c3713044832e33ab2f4bd6da` |
| 最小包共享内容 SHA-256 | `74fd27403154f3ef9c51b1cf4ed3b7f350a2970543ca6351159b87864752dada`，包版本沿用 `0.1.0` |

工程交付、PMA 复验与独立复验三份副本的 20 个文件逐一核对一致。集中返修相对首次交付改动 9 份源码和 2 份测试。工程提交保留验收原件，下一次提交将本归档与 README 纳入同一检出基线。私有材料、凭证、原始运行记录、构建目录及 ZIP 均不随 Git 提交。

<a id="limits"></a>

## 二、怎样核验旧引用

旧报表依赖两条查询时，可一次批准两条引用及本次需要的操作。先用 check 定位，再用 verify 对比历史版本。即使版本相同，业务口径和计算结果是否适用于新需求仍须另行判断。

| 目标 | CLI 操作与 MCP 工具 | 结论边界 |
| --- | --- | --- |
| 查一条引用的维护方和版本 | `reference.inspect` / `reference_inspect` | 指定引用和用途。三项中仅此项返回版本原值，未知时为 `null` |
| 批量核对能否定位 | `reference.check` / `reference_check` | 逐项给出定位状态、版本状态及限制。未给预期版本时不判一致。给定预期且检测到变化时不能报整批成功 |
| 对照预期修订 | `reference.verify` / `reference_verify` | 逐项区分一致、变化、证据不足。缺少预期、版本未知或身份不符均不能认定匹配 |

[统一注册表](../../../tools/src/operations/c04-ops.ts)的 32 项声明均有工程实现。MCP 默认只开放 12 项工作空间工具。可信宿主在进程内接入[受控原端](../../../tools/src/approval/reference-endpoint.ts)后才增加上述 3 项，实际调用仍须独立的专项批准。

- **批准范围。** 绑定可靠会话、单一企业、具体项目、原端、用途、明确的操作子集及最多 32 条引用。原工作空间四类预设不授予引用权限。同一批请求必须由一份批准完整覆盖。任一目标越界，整批按 `SCOPE_DENIED` 拒绝，原端查询数为零。
- **时效与切换。** 专项批准最长 30 分钟，单次调用绑定最长 60 秒，以最早失效的条件为准。另一企业或项目的申请会在确认前被拒，返回 `REFERENCE_SCOPE_CONFLICT`。须先撤销原范围的有效批准，再明确批准新范围。撤销新授权、重开原端均不会恢复旧权。
- **部分完成。** 按 [C04](../r2/02-公共工程契约.md#c04)，全部获准后有独立可用结果且还有未完成项才报 `partial/2`。全缺失、全变化或 verify 全部证据不足报 `blocked/3`，纯原端故障报 `failed/1`。已获准的原件确实缺失或失效才能报 `REFERENCE_MISSING`。
- **已知提示语偏差，非阻断。** [范围冲突提示](../../../tools/src/mcp/server.ts#L531)对等待确认的撤销效果描述过宽。按批准 ID 仅撤指定批准及其在途执行。若尚未切换范围，另行确认的续批可取得新 ID。按目标撤销唯一匹配项可同时取消该目标对应的待确认续批。实际切换后，旧确认不能生效。后续同步说明时应明确这一区别。

<a id="results"></a>

## 三、复验结论与待同步项

| 项目 | 首次复核问题与关闭依据 |
| --- | --- |
| R01 调用时效 | 首项超过 60 秒后曾继续访问原端。复验真实等待 61 秒，仅查询首项，迟到结果被丢弃。三项操作在 59,999 毫秒有效，从 60,000 毫秒起均拒绝交付 |
| R02 范围冲突 | 同一请求曾随批准集合大小切换项目。跨项目、跨企业申请现均拒绝，原授权不受影响。独立复验中三组迟到确认失效，9 个在途结果均未交付 |
| R03 版本证据 | 空白预期曾与空白原值匹配。现在显式空白预期触发整批 `INVALID_INPUT`，零查询。空白原端版本按未知处理，合法版本保留原义 |
| R04 返回边界 | check、verify 曾额外返回版本原值。已核对批准说明、工具描述与真实工程链返回，两项只交付状态、必要问题和限制 |
| 测试随机误报 | 固定请求号后缀 `v7` 复验通过。其他业务字段出现受限短值的负例仍能检出，生产请求号逻辑未变 |

[专项测试](../../../tests/b03-1c-02)通过 27/27。工程侧关联测试两组分别为 47/50、93/99，其中 3 项重复。PMA 在允许本地套接字的环境补跑受限的 8 项，全部通过。同版记录按用例名去重合计 **172/173**。独立授权复验通过，合成业务文件、SQLite 六张表、持续工作空间授权和原端数据前后保持一致。

**唯一未通过的是 [07A 现行状态用例](../../../tests/b03-1c-01/reference-inspect-minimal-prior.test.ts#L298)。** 该用例仍预期实现 30 项，实际 32 项。首个断言失败后，同例后续旧声明、动作映射、CLI 和 MCP 断言未执行。保留失败原状，按已确认的职责划分交 B2 连同 [S03](../../../skills/sfde-discovery/SKILL.md) 与 [R02](../../../references/practice/r02-reference-discovery.md) 的历史表述同步。阅读当前能力时以本阶段注册表和批准边界为准。

<a id="checkout"></a>

## 四、Codex CLI 独立检出与复验

使用 Node.js 24.21.0 或更高版本。首次克隆需 GitHub 仓库读取权限，检出后可离线构建。选择允许本机 Unix 套接字的短路径目录，无需工程 Agent 的原工作树、个人宿主配置或运行记录。

```sh
git clone --single-branch --branch feat/sfde-b03 https://github.com/gadfly-hbo/Smart-FDE-Assistant.git sfde-07b-b1
cd sfde-07b-b1
baseline=$(git log -1 --diff-filter=A --format=%H -- docs/engineering/b03/SFDE-B03-1C-02-B1-验收归档与授权边界.md)
git switch --detach "$baseline"
git rev-parse HEAD
npm run pack:minimal
npm run check:package
node --test --test-reporter=tap tests/b03-1c-02/*.test.ts
```

上述命令定位首次加入本归档的提交。后续独立工作树使用该完整提交 ID。检出后重建的 `sourceRevision` 前缀随 Git 提交改变。核对 `build/build-record.json` 的 `candidateDigest` 和检包输出的 `packageDigest` 应与第一节一致。共享内容摘要不用于核对 ZIP 字节。Qoder 包内共有 153 个文件。

如需复现关联测试，使用下列完整命令。B1 基线预期仅上一节的 07A 旧断言失败，命令会返回非零退出码。应核对失败位置及原因，其他失败须另行排查。

```sh
node --test --test-reporter=tap tests/b02/*.test.ts tests/b02-ext01/*.test.ts tests/b02-ext02/*.test.ts tests/b03-1c-01/*.test.ts tests/b03-1c-02/*.test.ts tests/contract/*.test.ts
```
