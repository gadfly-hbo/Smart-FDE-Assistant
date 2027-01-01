# SFDE-B03-1B 与 B03-1C-01 工程验收归档及并行委托复盘

**2027-01-01，用户正式确认两项离线工程验收通过（PASS），四项返修均关闭，剩余阻断 0 项。** B03-1B 交付需求推导与综合规划增量，B03-1C-01 交付资源发现及单条合成引用核验。范围按[第三批补充约定](SFDE-B03-开发执行与验收补充约定.md#plan)执行。

[返回第三批导航](../../../README.md#b03) · [独立检出](#checkout) · [并行委托复盘](#parallel) · [授权与后续边界](#limits)

## 一、工程成果与版本

例如，用户要沿用旧报告里的查询来完成一项新任务。[S02](../../../skills/sfde-requirements/SKILL.md) 先依据 [R01](../../../references/practice/r01-action-to-requirement.md) 明确用户动作、可验收结果和缺少的证据。[S03](../../../skills/sfde-discovery/SKILL.md) 再沿 [R02](../../../references/practice/r02-reference-discovery.md) 查找入口、维护方与现行版本。同名工具如果只能跑内置样例，仍须另核业务适用性。授权发生变化时，[S01](../../../skills/sfde/SKILL.md) 按 [R08](../../../references/practice/r08-delivery-handoff.md) 区分可继续交付、必须暂停和需重新核验的部分。

| 追溯项 | 值 |
| --- | --- |
| 统一起点 | `40aa520fa231e3c08f1c337c966e9cb1bdf9ed98`，含 [B03-1A 已验收成果](SFDE-B03-1A-验收归档与首次委托复盘.md) |
| 单项候选后缀 | 1B 为 `ca00cc413db31273`，1C-01 为 `3ab518672c40b8ad` |
| 已验收组合 | `40aa520fa231e3c08f1c337c966e9cb1bdf9ed98+candidate.7254976d5bae7611` |
| 工程提交 | [`cdb894dbd7bef3586fe8ed1f8d864e3060c161c6`](https://github.com/gadfly-hbo/Smart-FDE-Assistant/commit/cdb894dbd7bef3586fe8ed1f8d864e3060c161c6)，7 个修改、16 个新增，逐文件核对最终组合 |
| 产品输入 SHA-256 | `7254976d5bae7611cdb172a32874ba498e47c3930c79e68d235a68280e82d23e` |
| 最小包共享内容 SHA-256 | `974ab226ef2e9ddb7de1891e73fda1cf87b371e779067c369c77753d12366a1c`，不用于核对 ZIP 字节 |
| 末次补正 | [1B 组合测试](../../../tests/b03-1b/practice-r01-r08.test.ts) SHA-256 为 `2c24e0bdf0bfba015a148e75e43303543888c3085808fc030861eb0c9c8c3ca6`。产品摘要未覆盖全部测试，须单独核对此文件 |

工程提交的下一笔提交加入本归档、README 和 AGENTS.md，三者随工程成果一起检出。资料沿用首版修订，按提交与内容摘要区分返修版本。包版本保持 `0.1.0`。

## 二、PMA 定向复验与独立授权复核

下表 R01～R04 为本轮返修编号，与专业资料编号分开使用。

| 返修项 | 关闭依据 |
| --- | --- |
| R01 撤权语义 | 独立复核与 PMA 离线查验实际 Qoder ZIP 的 meta、core、topic、full 四层输出。仅准汇总与汇总权限撤回分开处理。撤回后禁止重读、复显和传递旧汇总，不擅自删除，独立获准部分可继续。恢复时按新范围重核 |
| R02 单项批准 | 隔离副本独立构建，[授权专项](../../../tests/b03-1c-01/reference-inspect-minimal-prior.test.ts) 4/4 通过。限定主体、会话、企业、项目、操作、唯一目标、用途及时效。非目标不查询。已批准目标的资源归属有差异时，允许核对归属后拒绝返回。撤权后旧批准持续失效，新批准可取回 v4 |
| R03 拒绝与副作用 | 对比调用前后的合成资源、业务状态、批准记录与调用目录，审计和查询轨迹单列。固定测试请求标识并核对回显，旧误报条件复跑 2/2 通过。结论限于受观察对象的持久状态 |
| R04 组合兼容 | 修正固定数量断言后，两个新增测试仍与正式 R02 标识冲突。用实际增量复现 13/15，仅补正一个测试文件。独立 1B、加入首轮 R02、加入最终 1C-01 三种输入均为 15/15 |

**最终组合**　联合运行 [1B 专项](../../../tests/b03-1b) 15 项与 [1C-01 专项](../../../tests/b03-1c-01) 12 项，合计 27/27。关联回归为 SFDE-02 14/14、B02-EXT-02 26/26、契约及 B02 受影响路径 16/16，共 56/56。独立复跑不叠加，未重复执行全量历史回归。

**资料及分发**　199 个既有别名的首选和 27 个旧专题详情保持不变。组合包包含 6 个来源、30 个专题、16 个片段，检包核对了 139 条链接。Qoder ZIP 的 146 个文件与包目录一致，测试替身和运行记录未随包分发。

<a id="checkout"></a>

## 三、独立检出与复验

使用 Node.js 24.21.0 或更高版本，在空闲目录执行。保留分支历史，按首次加入本归档的提交定位统一基线，避免分支前移后误用最新版。后续派单以 `git rev-parse HEAD` 输出的完整提交为准。

```sh
git clone --single-branch --branch feat/sfde-b03 https://github.com/gadfly-hbo/Smart-FDE-Assistant.git sfde-b03-1bc
cd sfde-b03-1bc
baseline=$(git log -1 --diff-filter=A --format=%H -- docs/engineering/b03/SFDE-B03-1B-1C-01-验收归档与并行委托复盘.md)
git switch --detach "$baseline"
git rev-parse HEAD
npm run pack:minimal
npm run check:package
node --test --test-reporter=tap tests/b03-1b/*.test.ts tests/b03-1c-01/*.test.ts
node build/packages/qoder/plugin/sfde-assistant/tools/reference-cli.mjs lookup --query '旧报告里的查询' --depth topic --json
```

预期检包成功，联合专项 27 项通过，查询首选 `topic-r02-discovery`。重建的 `sourceRevision` 前缀对应检出提交，产品输入和共享内容摘要应与上表相同。默认 `npm test` 未包含这两组新增专项，请使用上面的显式命令。无需工程 Agent 的工作树、历史运行目录、留出样本或企业授权。

<a id="parallel"></a>

## 四、并行委托复盘

PMA 将两项工程拆给独立的 Codex CLI 工作树。首轮开发并行等待约 24 分钟，两单用时相加约 43 分钟。集中返修两单分别用时 14 分 57 秒和 20 分 53 秒，均使用 `zai / glm-5.4`，无供应商切换。以上未计后续单文件补正、回执补核和 PMA 复验。未执行串行对照，不能据此计算实测提效比例。

| 观察 | 已纳入[仓库协作约定](../../../AGENTS.md)的做法 |
| --- | --- |
| 5 个共享文件按归属合入，无文本冲突。首轮组合仍有 4 项失败 | 明确允许清单、片段清单、专题索引、来源声明和检包逻辑的修改位置。PMA 按 1B、1C-01 顺序合入，核对各自增量，再联合执行两侧测试 |
| 返修时只用自造增量，仍可能占用正式标识 | 交接实际增量和相对路径摘要，含新增文件。用测试专属标识，按输入核对集合、修订和变化量，保留缺项与重复反例 |
| 1B 自测遇到两项套接字 EINVAL，1C-01 曾并发构建同一冷启动目录 | 短临时路径复验 1B 当时同版的专项与隔离用例 18/18。1C-01 在测试内协调冷启动。联合复验先构建同一版本，再运行两侧专项 |
| 末次单文件补正的回执因状态行格式被拒，补交又遇长度和格式问题 | 保留原记录。进程退出且文件稳定后，以只读方式补交正式 DONE 回执。PMA 核对唯一文件及三组复验结果，避免重复开发 |

<a id="limits"></a>

## 五、授权与后续边界

- [07A 合成原端](../../../tests/b03-1c-01/synthetic-reference-endpoint.ts) 只证明单项引用的最小批准路径。生产 `reference.inspect`、`reference.check`、`reference.verify` 均未开放。通用只读授权不足以表达本次专项批准。
- [1B 合成观察项](../../../tests/b03-1b/fixtures/b03-1b-behavior-observations.json)与 [1C-01 合成场景](../../../tests/b03-1c-01/scenarios.md)供后续验证使用。真实 Qoder 行为、企业原端、L2/L3 和独立留出仍为 `NOT_PROVED`。私有样本、认证材料及原始运行证据只在本地保管。
- B03-1C-02（07B）尚未启动。进入前需另行确认可信入口、批准范围和回退方式，并取得用户授权。本次通过不代表完整 SFDE-07 或第三批整体验收通过。
