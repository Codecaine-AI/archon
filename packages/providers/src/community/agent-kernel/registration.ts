import { createRequire } from 'node:module';

import { getArchonHome } from '@archon/paths';
import type { IAgentProvider } from '@archon/provider-contract';

import { isRegisteredProvider, registerProvider } from '../../registry';
import { AGENT_KERNEL_CAPABILITIES } from './capabilities';
import { parseAgentKernelConfigStrict } from './config';

/**
 * A provider over the kernel of the Archon home, so every run writes `~/.archon/.agent-kernel/trace.db`.
 * The package loads the kernel and the Pi SDK (over 2,000 modules), so only a node that runs
 * loads it. Every CLI command registers this provider, and most never run one.
 */
export function createArchonAgentKernelProvider(): IAgentProvider {
  const root = getArchonHome();
  return {
    checkCredential: () => Promise.resolve({ state: 'not_checked', source: 'native' }),
    async *sendQuery(prompt, cwd, resumeSessionId, options) {
      const { createAgentKernelProvider } = await import(
        '@codecaine-ai/agent-kernel/archon-provider'
      );
      const provider = createAgentKernelProvider({ root }) satisfies IAgentProvider;
      yield* provider.sendQuery(prompt, cwd, resumeSessionId, options);
    },
    getType: () => 'agent-kernel',
    getCapabilities: () => AGENT_KERNEL_CAPABILITIES,
  };
}

/**
 * Loads the one module of the package that listens for signals (`signal-exit`, through Pi's
 * `proper-lockfile`). It must listen before the host does: behind a host's once-handler it finds
 * itself the last listener and re-sends the signal, which kills the host during its cleanup.
 */
function registerPackageSignalListeners(): void {
  createRequire(Bun.resolveSync('@earendil-works/pi-coding-agent', import.meta.dir))(
    'proper-lockfile'
  );
}

/**
 * Register the agent-kernel provider: a node with `provider: agent-kernel` runs the
 * kernel bundle its `model` names. Idempotent.
 */
export function registerAgentKernelProvider(): void {
  if (isRegisteredProvider('agent-kernel')) return;
  registerPackageSignalListeners();
  registerProvider({
    id: 'agent-kernel',
    displayName: 'Agent Kernel (fork)',
    factory: createArchonAgentKernelProvider,
    capabilities: AGENT_KERNEL_CAPABILITIES,
    builtIn: false,
    parseConfig: parseAgentKernelConfigStrict,
    // Each bundle's model credentials live in its Pi agent dir, not in Archon.
    credentials: { kind: 'static', specs: [], vendorFor: () => undefined },
  });
}
