import type { ProviderCapabilities } from '@archon/provider-contract';

/**
 * A copy of the package's `AGENT_KERNEL_CAPABILITIES`. The package exports it only next to the
 * kernel, and importing that costs every command its load time. `provider.test.ts` compares the two.
 */
export const AGENT_KERNEL_CAPABILITIES: ProviderCapabilities = {
  backgroundWork: 'none',
  sessionResume: false,
  mcp: false,
  hooks: false,
  skills: false,
  plugins: false,
  agents: false,
  toolRestrictions: false,
  structuredOutput: 'enforced',
  requiresAllPropertiesRequired: false,
  envInjection: false,
  costControl: false,
  costReporting: false,
  effortControl: false,
  fallbackModel: false,
  sandbox: false,
  settingSources: false,
  nativeTools: false,
  containerExec: false,
};
