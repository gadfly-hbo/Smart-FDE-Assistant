# SFDE-B02-A 离线工程阶段验收归档

**结论为 PASS，阻断项为 0。** 经工程自测、非作者独立复核、PMA 复验及用户确认，第二批离线工程阶段正式通过。该结论覆盖下列离线能力。Qoder 可信授权可行性尚未验证，第二批真实宿主行为和独立留出均为 `NOT_PROVED`。第三批未启动。

## 交付范围

| 依据 | 已验收的工程能力 | 使用边界 |
| --- | --- | --- |
| [SFDE-04](../../../specs/r2/SFDE-04-企业工作空间与存储基础.md) | [工作空间 Skill](../../../skills/sfde-workspace/SKILL.md)及 6 项工作空间操作，覆盖 SQLite 初始化、检查、诊断、备份、恢复和迁移 | 离线验证使用受控测试绑定。缺少可信绑定时企业操作返回 `SCOPE_DENIED`，退出码 3 |
| [SFDE-05](../../../specs/r2/SFDE-05-工程成果关系与跨环境接管.md) | 14 项操作覆盖任务、成果、对象、修订、关系、追溯、影响分析和交接 | 按清单交接并恢复到新工作空间，保留历史修订引用。未提供自动同步 |
| [SFDE-06](../../../specs/r2/SFDE-06-用户需求与产品能力设计.md) | [需求设计 Skill](../../../skills/sfde-requirements/SKILL.md)及公开合成案例 | 验证工程结构和案例约束，真实对话中的需求判断待评审 |
| [SFDE-10A](../../../specs/r2/SFDE-10-智能应用构建与工程资源.md) | 4 项构建操作覆盖列表、检查模板、初始化、核验，提供[最小对比展示](../../../resources/build-templates/comparison-view/template.json) | 支持 CSV、JSON 和 XLSX 的最小子集。限一个模板，不含 10B、10C |
| [SFDE-12A](../../../specs/r2/SFDE-12-综合工程交付与整包集成.md) | [综合入口 Skill](../../../skills/sfde/SKILL.md)及跨模块组合验证 | 仅前置入口，完整整包集成留给 12B |

复用[第一批](../b01/SFDE-B01-验收归档.md)统一 CLI 和已有 5 项操作。本批新增 24 项，累计实现 29/32。`reference.inspect`、`reference.check`、`reference.verify` 仍返回 `CAPABILITY_NOT_AVAILABLE`。工作空间保存工程记录和引用，领域资产原件与正式产品能力继续由各责任方维护。

## 验收依据与版本定位

| 项目 | 冻结时的记录 |
| --- | --- |
| 最终修正 | `SFDE-B02-A-FIX-PATCH-01`，包版本 `0.1.0` |
| 验收时的源码版本 | `98b9448ef13bd32f836a84d126b6a5223c693ff8+candidate.3f9caabe56554cc2` |
| 产品输入 SHA-256（133 个文件） | `3f9caabe56554cc2879f406659d7bafc495024882c4c3cb3ac7e0e34ebb82bd1` |
| 包共享内容 SHA-256（126 个文件） | `4344804896ff7bbba87d3ac7aedb137cfd283155ea2fb172ba674ba4fb6ef6eb` |
| 评测逻辑 SHA-256 | `0d49cb2001a92a6432b47397b0338e400579d6391d15b02db349a66d1709f533` |

验收时以 B01 提交为基线冻结工作区。使用 `git log --diff-filter=A --format=%H -- docs/engineering/b02/SFDE-B02-A-验收归档.md` 可定位首次交付本归档的提交。检出后重新构建，版本前缀随 Git HEAD 更新，核对产品输入和包共享内容摘要即可识别相同实现。`evals/b02/candidate-identity.json` 是回归测试读取的早期候选清单，仅用于核对历史清单自身的一致性。最终版本以上表为准。

## 验收结果与剩余风险

- 冻结候选全量测试 321/321 通过，其中 B02 专项 68/68。另行执行的历史 r2fix4 专项 13/13 通过。独立复核通过，PMA 补验了失败清理及包内路径。
- 集中返修覆盖并发建库、企业身份边界、交接时的对象及修订映射、原件核验、展示结果一致性与运行时基线。最后一轮按 P01～P06 关闭 `build.init` 失败清理问题。
- P01～P02 验证并发创建时保留成功方的产物，失败方仅清理自身创建且未变化的资源。P03～P05 验证并发新增、用户修改或替换的文件以及被替换的目录都得到保留。P06 核对源码、实际包内模块与冻结候选的一致性。
- 文件身份检查和删除分步执行，仍有极短的并发窗口。无法确认所有权时保留现场。重试遇到 `TARGET_EXISTS` 时先检查已有内容，避免覆盖。
- 非阻断事项保留两项。S-N 涉及交接清单中源侧未导出引用的提示，接管时需结合检查和恢复结果判断。S-O 涉及 SQLite 繁忙错误分类，冻结前出现过一次并发测试失败，冻结后专项通过，持续关注。

## 在干净检出中离线复验

使用 Node.js 24.21.0 和系统 `zip`。在仓库根目录运行以下命令，无需宿主登录、企业凭证或私有材料。

```sh
npm run test:b02
npm run check:package
npm run doctor:qoder
printf '%s\n' '{"contractVersion":1,"requestId":"b02-list","input":{}}' | node build/packages/qoder/plugin/sfde-assistant/tools/sfde.mjs build list --json --input -
```

预期专项测试通过、包校验通过，离线自检可返回分项结果，模板列表包含 `comparison-view`。自检只调用包内 CLI。测试绑定仅供隔离测试使用。

[公开矩阵](../../../evals/b02/public/acceptance-matrix.json)与合成案例仅供后续验收准备。独立留出、认证材料、原始运行证据及内部复核记录保留在本地。可信授权验证、Qoder 公开行为验收和独立留出须按阶段另行启动。
