import { resolvePackageRootFrom } from "../core/paths.ts";
import type { HostBindingResolver } from "../core/binding.ts";
import type { HostBindingBroker } from "../core/binding.ts";

export type HostTarget = "codex" | "qoder";

export interface HostAdapterInfo {
  hostTarget: HostTarget;
  clientName: string;
  manifestPath: string;
  skillsRoot: string;
  envHints: string[];
}

export const HOST_ADAPTERS: Record<HostTarget, HostAdapterInfo> = {
  codex: {
    hostTarget: "codex",
    clientName: "Codex CLI",
    manifestPath: ".codex-plugin/plugin.json",
    skillsRoot: "skills",
    envHints: ["CODEX_HOME", "CODEX_THREAD_ID"],
  },
  qoder: {
    hostTarget: "qoder",
    clientName: "Qoder CN CLI/Desktop",
    manifestPath: ".qoder-plugin/plugin.json",
    skillsRoot: "skills",
    envHints: ["QODER_CONFIG_DIR", "QODERCN_CONFIG_DIR", "QODERCN_CLI"],
  },
};

export function detectHostFromEnv(env: Record<string, string | undefined> = process.env): HostTarget | "unknown" {
  if (env.QODERCN_CLI === "1" || env.QODER_CONFIG_DIR || env.QODERCN_CONFIG_DIR) return "qoder";
  if (env.CODEX_HOME || env.CODEX_THREAD_ID) return "codex";
  return "unknown";
}

export function packageRootForAdapter(entryUrl: string): string {
  return resolvePackageRootFrom(new URL(entryUrl).pathname);
}

export function adapterFor(host: HostTarget): HostAdapterInfo {
  return HOST_ADAPTERS[host];
}

export interface HostRuntimeContext {
  hostTarget: HostTarget;
  broker: HostBindingBroker;
  resolver: HostBindingResolver;
}

/**
 * Creates a trusted in-process host context for a specific host adapter. This function must be
 * called by host adapter code inside the host process; serialized JSON/env cannot construct it.
 */
export function createHostRuntimeContext(hostTarget: HostTarget, broker: HostBindingBroker): HostRuntimeContext {
  if (broker.hostKind && broker.hostKind !== hostTarget) {
    throw new Error("adapter hostKind does not match broker hostKind");
  }
  return {
    hostTarget,
    broker,
    resolver: broker.createResolver(),
  };
}
