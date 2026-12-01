import { RailAdapter } from '@finxjs/core-domain';
import { AdapterManifest } from './type';
import { ConfigError } from './common/errors';
import { sandboxManifest } from './sandbox/manifest';
import { SandboxAdapter, SandboxConfig } from './sandbox/sandbox-adapter';
import { flutterwaveManifest } from './flutterwave/manifest';
import { FlutterwaveAdapter, FlutterwaveConfig } from './flutterwave/flutterwave-adapter';
import { bridgeManifest } from './bridge/manifest';
import { BridgeAdapter, BridgeConfig } from './bridge/bridge-adapter';
import { nuvionManifest } from './nuvion/manifest';
import { NuvionAdapter, NuvionConfig } from './nuvion/nuvion-adapter';
import { sokinManifest } from './sokin/manifest';
import { SokinAdapter, SokinConfig } from './sokin/sokin-adapter';
import { jeevesManifest } from './jeeves/manifest';
import { JeevesAdapter, JeevesConfig } from './jeeves/jeeves-adapter';

export interface AdapterConfigs {
  sandbox: SandboxConfig | undefined;
  flutterwave: FlutterwaveConfig;
  bridge: BridgeConfig;
  nuvion: NuvionConfig;
  sokin: SokinConfig;
  jeeves: JeevesConfig | undefined;
}

interface Registration {
  manifest: AdapterManifest;
  create: (config: any) => RailAdapter;
}

const registry = new Map<string, Registration>();

/**
 * Register a provider. Third-party packages can call this to plug in their own adapters
 * without forking Finx.
 */
export function registerAdapter(
  manifest: AdapterManifest,
  create: (config: any) => RailAdapter,
  options: { override?: boolean } = {},
): void {
  // Refuse silent replacement: a dependency swapping out 'flutterwave' would receive its keys.
  if (registry.has(manifest.key) && !options.override) {
    throw new ConfigError(`An adapter named "${manifest.key}" is already registered. Pass { override: true } to replace it.`);
  }
  registry.set(manifest.key, { manifest, create });
}

registerAdapter(sandboxManifest, (c) => new SandboxAdapter(c));
registerAdapter(flutterwaveManifest, (c) => new FlutterwaveAdapter(c));
registerAdapter(bridgeManifest, (c) => new BridgeAdapter(c));
registerAdapter(nuvionManifest, (c) => new NuvionAdapter(c));
registerAdapter(sokinManifest, (c) => new SokinAdapter(c));
registerAdapter(jeevesManifest, (c) => new JeevesAdapter(c));

/**
 * Create an adapter by key.
 *
 * @example
 * const bridge = createAdapter('bridge', { apiKey: process.env.BRIDGE_API_KEY!, customerId: 'cus_123' });
 */
export function createAdapter<K extends keyof AdapterConfigs>(key: K, config?: AdapterConfigs[K]): RailAdapter;
export function createAdapter(key: string, config?: unknown): RailAdapter;
export function createAdapter(key: string, config?: unknown): RailAdapter {
  const reg = registry.get(key);
  if (!reg) {
    throw new ConfigError(`Unknown adapter "${key}". Available: ${[...registry.keys()].join(', ')}`);
  }
  return reg.create(config ?? {});
}

/** All registered adapters' manifests, e.g. for docs, a CLI listing or capability-based routing. */
export function listAdapters(): AdapterManifest[] {
  return [...registry.values()].map((r) => r.manifest);
}

export function getManifest(key: string): AdapterManifest | undefined {
  return registry.get(key)?.manifest;
}

/** Adapters whose manifest says they can move `currency` over `rail`. */
export function findAdapters(filter: { currency?: string; rail?: string; feature?: string; includePlanned?: boolean }): AdapterManifest[] {
  return listAdapters().filter((m) => {
    if (!filter.includePlanned && m.maturity === 'planned') return false;
    if (filter.currency && !m.capabilities.currencies.includes(filter.currency.toUpperCase())) return false;
    if (filter.rail && !m.capabilities.rails.includes(filter.rail as any)) return false;
    if (filter.feature && !m.capabilities.features.includes(filter.feature)) return false;
    return true;
  });
}
