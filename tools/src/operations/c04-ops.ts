import { ISSUE_CODES, makeIssue } from "../core/errors.ts";
import { OperationRegistry, defineUnimplemented } from "../core/registry.ts";
import type { OperationDefinition, OperationHandler } from "../core/types.ts";
import { loadSchemaFile } from "../verify/io.ts";
import { runVerifySchema } from "../verify/schema.ts";
import { runVerifyDataset } from "../verify/dataset.ts";
import { runVerifyCompare } from "../verify/compare.ts";
import { runVerifyRegression } from "../verify/regression.ts";
import { runDoctor } from "../plugin/doctor.ts";
import { runWorkspaceInspect, runWorkspaceInit, runWorkspaceDoctor, runWorkspaceBackup, runWorkspaceMigrate, runWorkspaceRestore } from "../workspace/ops.ts";
import {
  runTaskFind, registerTask, runArtifactFind, registerArtifact, registerObject, findObject,
  runRelationAdd, runRevisionRecord, runTraceShow, runImpactShow,
  runHandoffPrepare, runHandoffInspect, runHandoffRestore, runHandoffVerify,
} from "../relations/ops.ts";
import { runBuildList, runBuildInspect, runBuildInit, runBuildCheck } from "../build/ops.ts";
import { runReferenceInspect } from "../references/inspect-op.ts";
import { runReferenceCheck, runReferenceVerify } from "../references/batch-op.ts";

type UnimplementedSpec = {
  name: string;
  cli: [string, string];
  ownerSpec: string;
  summary: string;
  requiresBinding?: boolean;
};

// SFDE-07 T03 (B03-1C-02-A / B1): all three reference.* operations are implemented behind the dedicated
// trusted approval (each with its own exact action). No C04 operation remains declared-only.
const UNIMPLEMENTED_OPS: UnimplementedSpec[] = [];

function implementedSchema(packageRoot: string, name: string): Record<string, unknown> {
  return loadSchemaFile(packageRoot, `schemas/v1/${name}`);
}

export function createDefaultRegistry(packageRoot: string): OperationRegistry {
  const reg = new OperationRegistry();
  const doctorHandler: OperationHandler = runDoctor;
  const regWithSchema = (def: Omit<OperationDefinition, "inputSchema" | "status" | "handler"> & { schemaFile: string; handler: OperationHandler }) => {
    const { schemaFile, handler, ...rest } = def;
    reg.register({
      ...rest,
      inputSchema: implementedSchema(packageRoot, schemaFile),
      status: "implemented",
      handler,
    });
  };
  regWithSchema({
    name: "plugin.doctor",
    cli: ["plugin", "doctor"],
    ownerSpec: "SFDE-01",
    summary: "分项报告包完整性、运行时、CLI、合成样例、宿主加载与企业连接",
    schemaFile: "plugin-doctor-input.schema.json",
    readOnly: true,
    requiresBinding: false,
    idempotent: true,
    handler: doctorHandler,
  });
  regWithSchema({
    name: "verify.schema",
    cli: ["verify", "schema"],
    ownerSpec: "SFDE-03",
    summary: "按机器 Schema 检查实际结果结构",
    schemaFile: "verify-schema-input.schema.json",
    readOnly: true,
    requiresBinding: false,
    idempotent: true,
    handler: async (ctx) => runVerifySchema(ctx),
  });
  regWithSchema({
    name: "verify.dataset",
    cli: ["verify", "dataset"],
    ownerSpec: "SFDE-03",
    summary: "检查数据集字段类型、稳定键与重复键",
    schemaFile: "verify-dataset-input.schema.json",
    readOnly: true,
    requiresBinding: false,
    idempotent: true,
    handler: async (ctx) => runVerifyDataset(ctx),
  });
  regWithSchema({
    name: "verify.compare",
    cli: ["verify", "compare"],
    ownerSpec: "SFDE-03",
    summary: "按独立预期定位对象、集合与汇总级差异",
    schemaFile: "verify-compare-input.schema.json",
    readOnly: true,
    requiresBinding: false,
    idempotent: true,
    handler: async (ctx) => runVerifyCompare(ctx),
  });
  regWithSchema({
    name: "verify.regression",
    cli: ["verify", "regression"],
    ownerSpec: "SFDE-03",
    summary: "按候选版本与运行号聚合验收证据并输出独立判定",
    schemaFile: "verify-regression-input.schema.json",
    readOnly: true,
    requiresBinding: false,
    idempotent: true,
    handler: async (ctx) => runVerifyRegression(ctx),
  });
  const b02Ops: Array<{ name: string; cli: [string, string]; ownerSpec: string; summary: string; schemaFile: string; readOnly: boolean; idempotent: boolean; requiresBinding?: boolean; handler: OperationHandler }> = [
    { name: "workspace.inspect", cli: ["workspace", "inspect"], ownerSpec: "SFDE-04", summary: "检查企业工作空间身份与读写状态", schemaFile: "workspace-inspect-input.schema.json", readOnly: true, idempotent: true, handler: runWorkspaceInspect },
    { name: "workspace.init", cli: ["workspace", "init"], ownerSpec: "SFDE-04", summary: "在获准根初始化企业工作空间", schemaFile: "workspace-init-input.schema.json", readOnly: false, idempotent: false, handler: runWorkspaceInit },
    { name: "workspace.doctor", cli: ["workspace", "doctor"], ownerSpec: "SFDE-04", summary: "检查工作空间存储与字段完整性", schemaFile: "workspace-doctor-input.schema.json", readOnly: true, idempotent: true, handler: runWorkspaceDoctor },
    { name: "workspace.backup", cli: ["workspace", "backup"], ownerSpec: "SFDE-04", summary: "制作工作空间一致备份", schemaFile: "workspace-backup-input.schema.json", readOnly: false, idempotent: false, handler: runWorkspaceBackup },
    { name: "workspace.migrate", cli: ["workspace", "migrate"], ownerSpec: "SFDE-04", summary: "按兼容区间迁移工作空间", schemaFile: "workspace-migrate-input.schema.json", readOnly: false, idempotent: false, handler: runWorkspaceMigrate },
    { name: "workspace.restore", cli: ["workspace", "restore"], ownerSpec: "SFDE-04", summary: "从备份恢复工作空间", schemaFile: "workspace-restore-input.schema.json", readOnly: false, idempotent: false, handler: runWorkspaceRestore },
    { name: "task.find", cli: ["task", "find"], ownerSpec: "SFDE-05", summary: "按项目范围查询任务", schemaFile: "task-find-input.schema.json", readOnly: true, idempotent: true, handler: runTaskFind },
    { name: "task.register", cli: ["task", "register"], ownerSpec: "SFDE-05", summary: "登记稳定业务键任务", schemaFile: "task-register-input.schema.json", readOnly: false, idempotent: false, handler: registerTask },
    { name: "artifact.find", cli: ["artifact", "find"], ownerSpec: "SFDE-05", summary: "按项目范围查询成果", schemaFile: "artifact-find-input.schema.json", readOnly: true, idempotent: true, handler: runArtifactFind },
    { name: "artifact.register", cli: ["artifact", "register"], ownerSpec: "SFDE-05", summary: "登记成果及其批次修订", schemaFile: "artifact-register-input.schema.json", readOnly: false, idempotent: false, handler: registerArtifact },
    { name: "object.register", cli: ["object", "register"], ownerSpec: "SFDE-05", summary: "统一登记 Resource/Verification/Handover/Experience 对象", schemaFile: "object-register-input.schema.json", readOnly: false, idempotent: false, handler: registerObject },
    { name: "object.find", cli: ["object", "find"], ownerSpec: "SFDE-05", summary: "按类型与业务键查找统一对象", schemaFile: "object-find-input.schema.json", readOnly: true, idempotent: true, handler: findObject },
    { name: "relation.add", cli: ["relation", "add"], ownerSpec: "SFDE-05", summary: "登记带版本端点的关系", schemaFile: "relation-add-input.schema.json", readOnly: false, idempotent: false, handler: runRelationAdd },
    { name: "revision.record", cli: ["revision", "record"], ownerSpec: "SFDE-05", summary: "记录对象修订并保留旧证据", schemaFile: "revision-record-input.schema.json", readOnly: false, idempotent: false, handler: runRevisionRecord },
    { name: "trace.show", cli: ["trace", "show"], ownerSpec: "SFDE-05", summary: "沿依赖查询上游与验收依据", schemaFile: "trace-show-input.schema.json", readOnly: true, idempotent: true, handler: runTraceShow },
    { name: "impact.show", cli: ["impact", "show"], ownerSpec: "SFDE-05", summary: "沿真实消费反查受影响下游", schemaFile: "impact-show-input.schema.json", readOnly: true, idempotent: true, handler: runImpactShow },
    { name: "handoff.prepare", cli: ["handoff", "prepare"], ownerSpec: "SFDE-05", summary: "选取最少交接内容形成清单", schemaFile: "handoff-prepare-input.schema.json", readOnly: false, idempotent: false, handler: runHandoffPrepare },
    { name: "handoff.inspect", cli: ["handoff", "inspect"], ownerSpec: "SFDE-05", summary: "预览已授权交接内容与冲突", schemaFile: "handoff-inspect-input.schema.json", readOnly: true, idempotent: true, handler: runHandoffInspect },
    { name: "handoff.restore", cli: ["handoff", "restore"], ownerSpec: "SFDE-05", summary: "在目标绑定下逐项重核恢复", schemaFile: "handoff-restore-input.schema.json", readOnly: false, idempotent: false, handler: runHandoffRestore },
    { name: "handoff.verify", cli: ["handoff", "verify"], ownerSpec: "SFDE-05", summary: "复验交接引用与目标状态", schemaFile: "handoff-verify-input.schema.json", readOnly: true, idempotent: true, handler: runHandoffVerify },
    { name: "build.list", cli: ["build", "list"], ownerSpec: "SFDE-10", summary: "列出可用构建模板与资源", schemaFile: "build-list-input.schema.json", readOnly: true, idempotent: true, requiresBinding: false, handler: runBuildList },
    { name: "build.inspect", cli: ["build", "inspect"], ownerSpec: "SFDE-10", summary: "查看模板输入约束与运行要求", schemaFile: "build-inspect-input.schema.json", readOnly: true, idempotent: true, requiresBinding: false, handler: runBuildInspect },
    { name: "build.init", cli: ["build", "init"], ownerSpec: "SFDE-10", summary: "按模板初始化可修改构建目标", schemaFile: "build-init-input.schema.json", readOnly: false, idempotent: false, handler: runBuildInit },
    { name: "build.check", cli: ["build", "check"], ownerSpec: "SFDE-10", summary: "检查构建输入与输出约束", schemaFile: "build-check-input.schema.json", readOnly: true, idempotent: true, handler: runBuildCheck },
    { name: "reference.inspect", cli: ["reference", "inspect"], ownerSpec: "SFDE-07", summary: "在专项可信批准下核验单条受控引用的当前版本与限制（仅 ref/purpose，不扩权）", schemaFile: "reference-inspect-input.schema.json", readOnly: true, idempotent: true, handler: runReferenceInspect },
    { name: "reference.check", cli: ["reference", "check"], ownerSpec: "SFDE-07", summary: "在专项可信批准下整批检查有限目标引用当前是否可定位（references 为 {ref,expectedVersion?} 数组，一项未批整批拒绝，不扩权；只返回定位与版本状态，不返回原始 version）", schemaFile: "reference-check-input.schema.json", readOnly: true, idempotent: true, handler: runReferenceCheck },
    { name: "reference.verify", cli: ["reference", "verify"], ownerSpec: "SFDE-07", summary: "在专项可信批准下整批比较有限目标引用的当前身份与预期版本（差异 VERSION_CHANGED，未知或空白不报一致，不扩权；只返回版本状态，不返回原始 version）", schemaFile: "reference-verify-input.schema.json", readOnly: true, idempotent: true, handler: runReferenceVerify },
  ];
  for (const def of b02Ops) {
    const { schemaFile, ...rest } = def;
    regWithSchema({ ...rest, requiresBinding: rest.requiresBinding !== false, schemaFile });
  }
  for (const spec of UNIMPLEMENTED_OPS) {
    reg.register(
      defineUnimplemented({
        name: spec.name,
        cli: spec.cli,
        ownerSpec: spec.ownerSpec,
        summary: spec.summary,
        requiresBinding: spec.requiresBinding ?? false,
        inputSchema: { type: "object" },
      }),
    );
  }
  if (reg.listCli().length !== 32) {
    throw new Error(`C04 操作声明应为 32 项，实际 ${reg.listCli().length}`);
  }
  return reg;
}

export function registerOperation(registry: OperationRegistry, def: OperationDefinition): void {
  registry.register(def);
}

export function capabilityDeclaration(registry: OperationRegistry): Record<string, unknown> {
  return registry.capabilities();
}

export function notAvailableIssue(def: OperationDefinition) {
  return makeIssue(
    ISSUE_CODES.CAPABILITY_NOT_AVAILABLE,
    def.name,
    "never",
    `本批次未实现操作 ${def.name}（主责 ${def.ownerSpec}）`,
  );
}

export { ISSUE_CODES };
