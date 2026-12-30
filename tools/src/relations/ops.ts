// SFDE-05 T02/T06 operation exports.
import type { OperationContext, OperationResult } from "../core/types.ts";
import { findEntities, registerTask, registerArtifact, registerObject, findObject } from "./common.ts";
import { runRelationAdd, runRevisionRecord, runTraceShow, runImpactShow } from "./graph.ts";
import { runHandoffPrepare, runHandoffInspect, runHandoffRestore, runHandoffVerify } from "./handoff.ts";

export const runTaskFind = (ctx: OperationContext): Promise<OperationResult> => findEntities(ctx, "Task");
export const runArtifactFind = (ctx: OperationContext): Promise<OperationResult> => findEntities(ctx, "Artifact");
export { registerTask, registerArtifact, registerObject, findObject, runRelationAdd, runRevisionRecord, runTraceShow, runImpactShow, runHandoffPrepare, runHandoffInspect, runHandoffRestore, runHandoffVerify };
