/**
 * Every CLI command registers the agent-kernel provider, and the package behind it loads the
 * kernel and the Pi SDK. Registering must not load it, or each command pays for it at startup.
 * Runs in its own `bun test` invocation, because `mock.module` is process-wide.
 */
import { expect, mock, test } from 'bun:test';

let packageLoaded = false;

mock.module('@codecaine-ai/agent-kernel/archon-provider', () => {
  packageLoaded = true;
  return {
    AGENT_KERNEL_CAPABILITIES: {},
    createAgentKernelProvider: () => ({
      async *sendQuery() {
        yield { type: 'settled' };
      },
    }),
  };
});

test('the agent-kernel package loads at the first node, not at registration', async () => {
  const { getAgentProvider } = await import('../../registry');
  const { registerAgentKernelProvider } = await import('./index');

  registerAgentKernelProvider();
  const provider = getAgentProvider('agent-kernel');
  expect(
    await provider.checkCredential({ env: {}, cwd: '/', signal: new AbortController().signal })
  ).toEqual({
    state: 'not_checked',
    source: 'native',
  });
  expect(packageLoaded).toBe(false);

  const chunks = [];
  for await (const chunk of provider.sendQuery('hi', '/')) chunks.push(chunk);
  expect(chunks).toEqual([{ type: 'settled' }]);
  expect(packageLoaded).toBe(true);
});
