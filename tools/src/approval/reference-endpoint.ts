/**
 * SFDE-07 (B03-1C-02-A / B1) · controlled original-end adapter for the three reference.* operations.
 *
 * Trust boundary (C04 / SFDE-07 最小访问路径): a ControlledReferenceProvider may only be registered
 * programmatically by trusted host-side code through ReferenceEndpointRegistry.open(). Plain JSON,
 * environment variables, files, sockets, inherited descriptors, command-line arguments, MCP
 * arguments and model output can never construct or register a provider. While no provider is open
 * the capability is CLOSED: the MCP reference tools are not exposed, the C04 operation reports
 * CAPABILITY_NOT_AVAILABLE after the approval checks, and existing reference approvals are invalid.
 *
 * Synthetic providers are test material and never ship with the package.
 */
export interface ControlledReferenceEntry {
  entryRef: string;
  owner: string;
  /** Current original-end version; null = unknown and must be reported as unknown, never inferred. */
  version: string | null;
  enterpriseRef: string;
  projectScope: string;
  limitations: string[];
  status: "active" | "revoked";
}

export interface ControlledReferenceLookup {
  /** The one approved target of this single lookup; the provider must not resolve or enumerate anything else. */
  entryRef: string;
  enterpriseRef: string;
  projectScope: string;
  purpose: string;
  sessionId: string;
}

export interface ControlledReferenceProvider {
  /** Stable identity shown in the approval dialog and bound into the approval record. */
  readonly providerId: string;
  /** Read-only lookup of ONE approved reference at the original end (used by inspect, check and verify per item). Must never produce business side effects. */
  inspect(lookup: ControlledReferenceLookup): Promise<ControlledReferenceEntry | null> | ControlledReferenceEntry | null;
}

export interface OpenReferenceCapability {
  provider: ControlledReferenceProvider;
  /** Increases on every open/close so that approvals and in-flight results of an earlier capability are discarded. */
  generation: number;
}

/** Minimal controlled lifecycle: open with a trusted provider, or close. No switches, presets or platform. */
export class ReferenceEndpointRegistry {
  private provider: ControlledReferenceProvider | null = null;
  private generationCounter = 0;

  constructor(opts: { provider?: ControlledReferenceProvider } = {}) {
    if (opts.provider) this.open(opts.provider);
  }

  open(provider: ControlledReferenceProvider): OpenReferenceCapability {
    if (!provider || typeof provider.providerId !== "string" || provider.providerId.trim().length === 0 || typeof provider.inspect !== "function") {
      throw new Error("INVALID_REFERENCE_PROVIDER");
    }
    this.generationCounter += 1;
    this.provider = provider;
    return { provider: this.provider, generation: this.generationCounter };
  }

  close(): void {
    this.generationCounter += 1;
    this.provider = null;
  }

  get current(): OpenReferenceCapability | null {
    return this.provider ? { provider: this.provider, generation: this.generationCounter } : null;
  }

  isOpen(): boolean {
    return this.provider !== null;
  }

  get generation(): number {
    return this.generationCounter;
  }
}
