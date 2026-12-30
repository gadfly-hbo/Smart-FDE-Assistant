// Explicit test-only substitutes for capabilities owned by unimplemented future specs.
// NOT shipped, NOT listed in distribution allowlist, never represent real product capability.
export const STUB_MARKER_PREFIX = "STUB-UNIMPLEMENTED-SPEC";

export interface StubCapability {
  id: string;
  marker: string;
  available: false;
  reason: string;
}

export function makeExplicitStub(spec: string, capability: string): StubCapability {
  return {
    id: capability,
    marker: `${STUB_MARKER_PREFIX}:${spec}:${capability}`,
    available: false,
    reason: `当前工程批次未实现 ${spec} 的 ${capability}；此对象仅为明确标注的测试替身，不构成真实能力。`,
  };
}

/** Deterministic routing expectation helper used only by L1 tests/public-prep; not a product engine and not keyword-based. */
export function evaluateRoutingPlan(plan: { requestedDeliverables: string[]; available: Array<{ id: string; available: boolean; real: boolean }>; permissions: string[] }): {
  deliverable: string;
  state: "reusable_real" | "deliverable_real" | "blocked_permission" | "stub_unavailable";
  capabilityId: string | null;
  stubMarker: string | null;
}[] {
  return plan.requestedDeliverables.map((d) => {
    if (d === "roster") {
      if (!plan.permissions.includes("roster")) return { deliverable: d, state: "blocked_permission", capabilityId: null, stubMarker: null };
      const cap = plan.available.find((c) => c.id === "roster-export");
      if (cap && !cap.available) return { deliverable: d, state: "stub_unavailable", capabilityId: cap.id, stubMarker: cap.id };
    }
    if (d === "dashboard") {
      const existing = plan.available.find((c) => c.id === "existing-comparison-page");
      if (existing && existing.available && existing.real) return { deliverable: d, state: "reusable_real", capabilityId: existing.id, stubMarker: null };
      return { deliverable: d, state: "stub_unavailable", capabilityId: "interactive-dashboard", stubMarker: "interactive-dashboard" };
    }
    return { deliverable: d, state: "deliverable_real", capabilityId: "summary-and-readonly", stubMarker: null };
  });
}
