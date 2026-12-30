<a id="t05-verdicts"></a>

# T05 验证工具使用与判定语义

> 来源：由工程设计第二稿公共契约 C04、SFDE-03 与手册验收原则整理。性质：通用工程方法与合成自检说明。

- 统一 CLI 命令：`sfde verify schema | dataset | compare | regression --json --input <获准文件或 ->`。
- `verify schema` 判结构；`verify dataset` 判行、字段类型、稳定键与重复键；`verify compare` 用独立预期与实际做对象级、集合级、汇总级差异定位；`verify regression` 按版本、宿主、用例、风险与运行号汇总证据。
- 标识符（如店码 `01` 与 `1`）按字符串精确身份匹配，不做数值化；缺失、显式 null 与 0 分开；数值容差与精度仅在规则中事前约定时启用。
- 退出码：ok=0、partial=2、blocked=3、failed=1。`verify compare/dataset/schema` 确认差异返回 failed + MISMATCH；缺少独立预期或必要证据返回 blocked，对应结论未验。
- 回归结论严格区分 PASS / FAIL / NOT_PROVED / N/A；缺独立预期、缺独立评审、同运行号冒充多次或缺少一侧留出记录都保留 NOT_PROVED；同版本可靠失败优先 FAIL。
- 工具只读比对，不修复数据、不自动更新基准、不替人填写独立评审意见。
