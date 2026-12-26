import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { existsSync } from 'node:fs';
import * as fs from 'node:fs/promises';
import {
  appendFile,
  chmod,
  mkdir,
  mkdtemp,
  open,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  symlink,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { hostname, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { trackTempRoots } from '@archon/paths/test-utils';
import { createFileWorkflowHost } from '@archon/core/workflows/file-host';
import type { WorkflowHost } from '@archon/core/workflows/host-store';
import { FileStoreLockHeldError } from '@archon/workflows/file-store';
import { setPlatformPolicies } from '@archon/core/platforms/registry';
import { defaultPlatformPolicies } from '@archon/adapters/platform-policies';
import * as trigger from '../commands/trigger';
import { NativeScheduleConflictError } from '../triggers/native-schedule';
import { createTriggerMcpServer } from './trigger-mcp-server';
import type { listBindings } from '@archon/core/workflows/timer-bindings';
import type { removeBinding, setBinding } from './trigger-bindings';
import type { getRun, listRuns, listWorkflows } from './trigger-runs';

const roots = trackTempRoots();
/** A credential-named env key, so the server's redaction treats its value as a secret. */
const SECRET_ENV_KEY = 'ARCHON_MCP_TEST_TOKEN';
const SECRET = 'hub-secret-value-4242';
// Restore the keys in place: assigning a new object to process.env drops Bun's
// case-insensitive Windows env.
const prior = Object.fromEntries(
  ['ARCHON_HOME', 'DATABASE_URL', 'GITHUB_APP_ID', SECRET_ENV_KEY].map(key => [
    key,
    process.env[key],
  ])
);

interface Fixture {
  home: string;
  project: string;
  bindingsDir: string;
  launchAgents: string;
  host: WorkflowHost;
  userId: string;
  launchctl: string[][];
  /** Make the next matching launchctl subcommand fail, as launchd does without a session. */
  failLaunchctl: Set<string>;
  /** Request ids the server handed to its executor. */
  dispatched: string[];
  /** Runs before each faked launchctl call, to stall it or change the disk under it. */
  hooks: { beforeLaunchctl?: (args: readonly string[]) => Promise<void> };
  client: Client;
}

let fixture: Fixture;

beforeEach(async () => {
  // The real path: preparation canonicalizes the launch folder (/var is /private/var on macOS).
  const home = await realpath(roots(await mkdtemp(join(tmpdir(), 'archon-trigger-mcp-'))));
  process.env.ARCHON_HOME = home;
  process.env.DATABASE_URL = '';
  process.env.GITHUB_APP_ID = '';
  process.env[SECRET_ENV_KEY] = SECRET;
  // Workflow discovery reads platform policies, as every CLI route sets them first.
  setPlatformPolicies(defaultPlatformPolicies);
  const project = join(home, 'project');
  await mkdir(join(project, '.archon', 'workflows'), { recursive: true });
  const host = await createFileWorkflowHost(join(home, 'store'));
  const user = await host.records.users.findOrCreateUserByPlatformIdentity(
    'cli',
    'tester',
    'tester'
  );
  if (!user) throw new Error('The file host did not create the test user.');
  const launchctl: string[][] = [];
  const failLaunchctl = new Set<string>();
  const bindingsDir = join(home, 'triggers');
  const launchAgents = join(home, 'LaunchAgents');
  const dispatched: string[] = [];
  const hooks: Fixture['hooks'] = {};
  const server = createTriggerMcpServer({
    host,
    bindingsDir,
    // Record the hand-off only; the admitted run stays pending and holds its resource.
    dispatch: async requestId => {
      dispatched.push(requestId);
    },
    env: {},
    nativeSchedule: {
      platform: 'darwin',
      uid: 501,
      launchAgentsDirectory: launchAgents,
      runCommand: async (_executable, args) => {
        launchctl.push([...args]);
        await hooks.beforeLaunchctl?.(args);
        if (failLaunchctl.has(args[0] ?? '')) throw new Error(`launchctl ${args[0]} failed: 125`);
      },
    },
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'test', version: '1' });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  fixture = {
    home,
    project,
    bindingsDir,
    launchAgents,
    host,
    userId: user.id,
    launchctl,
    failLaunchctl,
    dispatched,
    hooks,
    client,
  };
});

afterEach(async () => {
  // A test can make the bindings folder unwritable; the temp tree must stay removable.
  if (existsSync(fixture.bindingsDir)) await chmod(fixture.bindingsDir, 0o700);
  await fixture.client.close();
  for (const [key, value] of Object.entries(prior)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

function binding(
  overrides: {
    schedule?: unknown;
    inputs?: unknown;
    bindingId?: string;
    sourceInstanceId?: string;
    runAsUserId?: string;
  } = {}
) {
  return {
    version: 1,
    sourceInstanceId: overrides.sourceInstanceId ?? 'hub-refresh',
    binding: {
      bindingId: overrides.bindingId ?? 'refresh',
      bindingRevision: null,
      hostId: 'hub',
      runAsUserId: overrides.runAsUserId ?? fixture.userId,
      resource: 'refresh',
      overlap: 'skip',
      launch: {
        cwd: fixture.project,
        workflowName: 'refresh',
        inputs: overrides.inputs ?? {},
        isolation: { kind: 'in-place' },
      },
    },
    schedule: overrides.schedule ?? { intervalSeconds: 1800, runAtLoad: false },
  };
}

async function call(
  name: string,
  args: Record<string, unknown> = {}
): Promise<{ isError: boolean; text: string }> {
  const result = await fixture.client.callTool({ name, arguments: args });
  const content = result.content as { type: string; text: string }[];
  return { isError: result.isError === true, text: content[0]?.text ?? '' };
}

/** Each tool's JSON result, typed by the function behind it. */
interface ToolResults {
  list_bindings: Awaited<ReturnType<typeof listBindings>>;
  set_binding: Awaited<ReturnType<typeof setBinding>>;
  remove_binding: Awaited<ReturnType<typeof removeBinding>>;
  get_run: Awaited<ReturnType<typeof getRun>>;
  list_runs: Awaited<ReturnType<typeof listRuns>>;
  list_workflows: Awaited<ReturnType<typeof listWorkflows>>;
}

async function callOk<Name extends keyof ToolResults>(
  name: Name,
  args: Record<string, unknown> = {}
): Promise<ToolResults[Name]> {
  const result = await call(name, args);
  expect(result.isError, result.text).toBe(false);
  return JSON.parse(result.text) as ToolResults[Name];
}

/** The binding files only; the folder also holds the `.locks` folder of binding locks. */
async function bindingFiles(): Promise<string[]> {
  return existsSync(fixture.bindingsDir)
    ? (await readdir(fixture.bindingsDir)).filter(name => name.endsWith('.json'))
    : [];
}

/** Registers the launch folder as a folder project, so registration reads no git remote. */
async function registerProject(): Promise<string> {
  const existing = await fixture.host.records.codebases.findCodebaseByDefaultCwd(fixture.project);
  if (existing) return existing.id;
  const codebase = await fixture.host.records.codebases.createCodebase({
    name: 'project',
    default_cwd: fixture.project,
    kind: 'folder',
  });
  return codebase.id;
}

async function writeWorkflow(description = 'Refresh state'): Promise<void> {
  await writeFile(
    join(fixture.project, '.archon', 'workflows', 'refresh.yaml'),
    `name: refresh\ndescription: ${description}\nnodes:\n  - id: run\n    bash: echo ok\n`
  );
}

async function launchAgentFiles(): Promise<string[]> {
  return existsSync(fixture.launchAgents) ? await readdir(fixture.launchAgents) : [];
}

const subcommands = (): string[] => fixture.launchctl.map(args => args[0] ?? '');

describe('list_bindings', () => {
  test('lists a valid binding with its schedule and an invalid file with the reason', async () => {
    await mkdir(fixture.bindingsDir, { recursive: true });
    await writeFile(join(fixture.bindingsDir, 'refresh.json'), JSON.stringify(binding()));
    await writeFile(join(fixture.bindingsDir, 'broken.json'), JSON.stringify({ version: 1 }));

    const listed = await callOk('list_bindings');

    expect(listed.bindings).toEqual([
      {
        file: 'broken.json',
        status: 'invalid',
        reason: expect.stringContaining('binding'),
      },
      {
        file: 'refresh.json',
        status: 'valid',
        bindingId: 'refresh',
        workflowName: 'refresh',
        cwd: fixture.project,
        hostId: 'hub',
        schedule: { intervalSeconds: 1800, runAtLoad: false },
        scheduleInstalled: false,
      },
    ]);
  });
});

describe('set_binding', () => {
  test('refuses an id that is not a plain slug and writes nothing', async () => {
    for (const bindingId of ['../escape', '.hidden', 'a/b']) {
      const result = await call('set_binding', {
        bindingId,
        document: binding({ bindingId }),
      });
      expect(result.isError).toBe(true);
      expect(result.text).toContain('not a plain slug');
    }
    expect(await bindingFiles()).toEqual([]);
    expect(fixture.launchctl).toEqual([]);
  });

  test('refuses a document that fails the schema and writes nothing', async () => {
    const { schedule: _schedule, ...withoutSchedule } = binding();

    const result = await call('set_binding', { bindingId: 'refresh', document: withoutSchedule });

    expect(result.isError).toBe(true);
    expect(result.text).toContain('schedule');
    expect(await bindingFiles()).toEqual([]);
    expect(fixture.launchctl).toEqual([]);
  });

  test('refuses a document whose bindingId differs from the target', async () => {
    const result = await call('set_binding', { bindingId: 'other', document: binding() });

    expect(result.isError).toBe(true);
    expect(result.text).toContain("differs from the target 'other'");
    expect(await bindingFiles()).toEqual([]);
  });

  test('writes a new binding with mode 600 and installs its LaunchAgent', async () => {
    const written = await callOk('set_binding', { bindingId: 'refresh', document: binding() });

    expect(written).toMatchObject({ bindingId: 'refresh', created: true, schedule: 'installed' });
    const path = join(fixture.bindingsDir, 'refresh.json');
    expect(JSON.parse(await readFile(path, 'utf8'))).toEqual(binding());
    if (process.platform !== 'win32') expect((await stat(path)).mode & 0o777).toBe(0o600);
    expect(await bindingFiles()).toEqual(['refresh.json']);
    expect(subcommands()).toEqual(['print', 'bootstrap']);
    expect(await launchAgentFiles()).toHaveLength(1);
    const plist = await readFile(
      join(fixture.launchAgents, (await launchAgentFiles())[0]!),
      'utf8'
    );
    expect(plist).toContain(`<string>${path}</string>`);
    expect((await callOk('list_bindings')).bindings).toMatchObject([{ scheduleInstalled: true }]);
  });

  test('a changed schedule replaces the LaunchAgent and reports the change', async () => {
    await callOk('set_binding', { bindingId: 'refresh', document: binding() });
    fixture.launchctl.length = 0;

    const changed = await callOk('set_binding', {
      bindingId: 'refresh',
      document: binding({ schedule: { calendar: [{ hour: 4, minute: 0 }], runAtLoad: false } }),
    });

    expect(changed).toMatchObject({ created: false, schedule: 'replaced' });
    expect(changed.changes).toEqual(['schedule.calendar', 'schedule.intervalSeconds']);
    expect(subcommands()).toEqual(['print', 'bootout', 'bootstrap']);
    const [plist] = await launchAgentFiles();
    expect(await readFile(join(fixture.launchAgents, plist!), 'utf8')).toContain(
      'StartCalendarInterval'
    );
  });

  test('a change the plist does not carry leaves the loaded job alone', async () => {
    await callOk('set_binding', { bindingId: 'refresh', document: binding() });
    fixture.launchctl.length = 0;

    const changed = await callOk('set_binding', {
      bindingId: 'refresh',
      document: binding({ inputs: { repository: 'acme/widgets' } }),
    });

    expect(changed).toMatchObject({
      schedule: 'unchanged',
      changes: ['binding.launch.inputs.repository'],
    });
    expect(subcommands()).not.toContain('bootout');
    expect(subcommands()).not.toContain('bootstrap');
  });

  test('a failed install after the write says what is on disk and what is installed', async () => {
    fixture.failLaunchctl.add('bootstrap');

    const result = await call('set_binding', { bindingId: 'refresh', document: binding() });

    expect(result.isError).toBe(true);
    const state = JSON.parse(result.text);
    expect(state).toMatchObject({
      bindingId: 'refresh',
      file: join(fixture.bindingsDir, 'refresh.json'),
      onDisk: 'The new binding document.',
      installed: 'No LaunchAgent for this binding is installed.',
      error: 'launchctl bootstrap failed: 125',
    });
    expect(state.message).toContain('was written, but its schedule was not installed');
    expect(JSON.parse(await readFile(state.file, 'utf8'))).toEqual(binding());
    expect(await launchAgentFiles()).toEqual([]);
  });

  test('without a launchd GUI session it refuses before writing', async () => {
    fixture.failLaunchctl.add('print');

    const result = await call('set_binding', { bindingId: 'refresh', document: binding() });

    expect(result.isError).toBe(true);
    expect(result.text).toContain('launchd GUI domain gui/501 is not available');
    expect(await bindingFiles()).toEqual([]);
  });
});

describe('remove_binding', () => {
  test('removes the LaunchAgent, then the file', async () => {
    await callOk('set_binding', { bindingId: 'refresh', document: binding() });
    fixture.launchctl.length = 0;

    const removed = await callOk('remove_binding', { bindingId: 'refresh' });

    expect(removed).toMatchObject({ scheduleRemoved: true, fileRemoved: true });
    expect(subcommands()).toEqual(['print', 'bootout']);
    expect(await bindingFiles()).toEqual([]);
    expect(await launchAgentFiles()).toEqual([]);
  });

  test('keeps the file when launchd cannot remove the schedule', async () => {
    await callOk('set_binding', { bindingId: 'refresh', document: binding() });
    fixture.failLaunchctl.add('bootout');

    const result = await call('remove_binding', { bindingId: 'refresh' });

    expect(result.isError).toBe(true);
    expect(await bindingFiles()).toEqual(['refresh.json']);
  });

  test('names the missing file for an unknown binding', async () => {
    const result = await call('remove_binding', { bindingId: 'absent' });

    expect(result.isError).toBe(true);
    expect(result.text).toContain("No binding 'absent'");
  });
});

describe('fire_binding', () => {
  test('refuses an unknown binding without starting anything', async () => {
    const result = await call('fire_binding', { bindingId: 'absent' });

    expect(result.isError).toBe(true);
    expect(result.text).toContain("No binding 'absent'");
    expect(await fixture.host.deps.store.listStartReceipts()).toEqual([]);
  });
});

describe('runs', () => {
  async function createRun(userMessage = ''): Promise<string> {
    const run = await fixture.host.deps.store.createWorkflowRun({
      workflow_name: 'bash-only',
      user_message: userMessage,
      codebase_id: await registerProject(),
      working_path: fixture.project,
    });
    return run.id;
  }

  test('get_run returns the run and states that it has no transcript', async () => {
    const runId = await createRun();

    const detail = await callOk('get_run', { runId });

    expect(detail.run).toMatchObject({ id: runId, workflow_name: 'bash-only', status: 'pending' });
    expect(detail.nodes).toEqual([]);
    expect(detail.transcript).toMatchObject({ text: null, reason: 'The file does not exist.' });
    expect(detail.executorLog).toBeNull();
  });

  test('get_run reports an unknown run as a tool error', async () => {
    const result = await call('get_run', { runId: crypto.randomUUID() });

    expect(result.isError).toBe(true);
    expect(result.text).toContain('Workflow run not found');
  });

  test('list_runs lists runs across projects up to the limit', async () => {
    const first = await createRun();

    const listed = await callOk('list_runs', { limit: 5 });

    expect(listed.runs.map(run => run.id)).toEqual([first]);
  });

  test('list_workflows lists the workflows of each binding launch folder', async () => {
    await writeWorkflow();
    await mkdir(fixture.bindingsDir, { recursive: true });
    await writeFile(join(fixture.bindingsDir, 'refresh.json'), JSON.stringify(binding()));

    const listed = await callOk('list_workflows');

    expect(listed.folders).toHaveLength(1);
    const [folder] = listed.folders;
    expect(folder).toMatchObject({ cwd: fixture.project, bindingIds: ['refresh'], errors: [] });
    const names = folder && 'workflows' in folder ? folder.workflows.map(entry => entry.name) : [];
    expect(names).toContain('refresh');
  });
});

describe('redaction of successful results', () => {
  async function createRun(userMessage: string): Promise<string> {
    const run = await fixture.host.deps.store.createWorkflowRun({
      workflow_name: 'bash-only',
      user_message: userMessage,
      codebase_id: await registerProject(),
      working_path: fixture.project,
    });
    return run.id;
  }

  test('list_runs redacts a credential value stored in a run field', async () => {
    await createRun(`deploy with ${SECRET}`);

    const result = await call('list_runs', { limit: 5 });

    expect(result.isError).toBe(false);
    expect(result.text).not.toContain(SECRET);
    expect(result.text).toContain('deploy with [REDACTED]');
  });

  test('get_run redacts the run row, node event fields and the transcript tail', async () => {
    const runId = await createRun(`token ${SECRET}`);
    await fixture.host.deps.store.persistWorkflowEvent({
      workflow_run_id: runId,
      event_type: 'node_failed',
      step_name: 'boom',
      data: { error: `curl failed with ${SECRET}` },
    });
    const first = await callOk('get_run', { runId });
    const transcriptPath = first.transcript.path;
    if (!transcriptPath) throw new Error('The run has no transcript path.');
    await mkdir(join(transcriptPath, '..'), { recursive: true });
    await writeFile(transcriptPath, `${JSON.stringify({ type: 'assistant', content: SECRET })}\n`);

    const result = await call('get_run', { runId });

    expect(result.isError).toBe(false);
    expect(result.text).not.toContain(SECRET);
    const detail = JSON.parse(result.text) as ToolResults['get_run'];
    expect(detail.run.user_message).toBe('token [REDACTED]');
    expect(detail.nodes).toMatchObject([
      { nodeId: 'boom', state: 'failed', error: 'curl failed with [REDACTED]' },
    ]);
    expect(detail.transcript.text).toContain('[REDACTED]');
  });

  test('list_workflows redacts a credential value in a workflow field', async () => {
    await writeWorkflow(`Uses ${SECRET}`);
    await mkdir(fixture.bindingsDir, { recursive: true });
    await writeFile(join(fixture.bindingsDir, 'refresh.json'), JSON.stringify(binding()));

    const result = await call('list_workflows');

    expect(result.isError).toBe(false);
    expect(result.text).not.toContain(SECRET);
    expect(result.text).toContain('Uses [REDACTED]');
  });
});

describe('the log tail of get_run', () => {
  test('a last line longer than the limit gives a reason, not an empty text', async () => {
    const run = await fixture.host.deps.store.createWorkflowRun({
      workflow_name: 'bash-only',
      user_message: 'go',
      codebase_id: await registerProject(),
      working_path: fixture.project,
    });
    const { path } = (await callOk('get_run', { runId: run.id })).transcript;
    if (!path) throw new Error('The run has no transcript path.');
    await mkdir(join(path, '..'), { recursive: true });
    await writeFile(path, `{"row":1}\n{"row":"${'x'.repeat(2000)}"}\n`);

    const cut = await callOk('get_run', { runId: run.id, maxLogBytes: 1024 });
    expect(cut.transcript).toMatchObject({
      text: null,
      reason: expect.stringContaining('maxLogBytes'),
    });

    // An unfinished line has no newline at all, so none of the window is a whole line.
    await writeFile(path, `{"row":"${'x'.repeat(2000)}`);
    const unfinished = await callOk('get_run', { runId: run.id, maxLogBytes: 1024 });
    expect(unfinished.transcript).toMatchObject({ text: null });

    await appendFile(path, '"}\n{"row":3}\n');
    const tail = await callOk('get_run', { runId: run.id, maxLogBytes: 1024 });
    expect(tail.transcript).toMatchObject({ text: '{"row":3}\n', truncated: true });
  });
});

describe('a changed sourceInstanceId', () => {
  test('a failed removal of the old schedule writes nothing, and a retry leaves one schedule', async () => {
    await callOk('set_binding', { bindingId: 'refresh', document: binding() });
    const [oldPlist] = await launchAgentFiles();
    const moved = binding({ sourceInstanceId: 'hub-refresh-moved' });
    fixture.failLaunchctl.add('bootout');

    const refused = await call('set_binding', { bindingId: 'refresh', document: moved });

    expect(refused.isError).toBe(true);
    expect(refused.text).toContain("sourceInstanceId 'hub-refresh') could not be removed");
    expect(refused.text).toContain('nothing was written');
    const path = join(fixture.bindingsDir, 'refresh.json');
    expect(JSON.parse(await readFile(path, 'utf8'))).toEqual(binding());
    expect(await launchAgentFiles()).toEqual([oldPlist]);

    fixture.failLaunchctl.delete('bootout');
    await callOk('set_binding', { bindingId: 'refresh', document: moved });

    const plists = await launchAgentFiles();
    expect(plists).toHaveLength(1);
    expect(plists[0]).not.toBe(oldPlist);
    expect(JSON.parse(await readFile(path, 'utf8'))).toEqual(moved);
  });
});

describe('the binding lock', () => {
  function lockPath(bindingId: string): string {
    return join(fixture.bindingsDir, '.locks', bindingId, 'lock');
  }

  test('two set_binding calls at once leave one schedule for the file', async () => {
    const results = await Promise.all([
      call('set_binding', { bindingId: 'refresh', document: binding({ sourceInstanceId: 'a' }) }),
      call('set_binding', { bindingId: 'refresh', document: binding({ sourceInstanceId: 'b' }) }),
    ]);

    expect(results.map(result => result.isError)).toEqual([false, false]);
    expect(await launchAgentFiles()).toHaveLength(1);
    const listed = await callOk('list_bindings');
    expect(listed.bindings).toMatchObject([{ status: 'valid', scheduleInstalled: true }]);
    expect(existsSync(lockPath('refresh'))).toBe(false);
  });

  test('a lock held by another live process is refused with a plain error', async () => {
    await mkdir(join(lockPath('refresh'), '..'), { recursive: true });
    // The parent process is alive, so it stands for another server holding the lock.
    await writeFile(
      lockPath('refresh'),
      JSON.stringify({ host: hostname(), pid: process.ppid, instance: crypto.randomUUID() })
    );

    const result = await call('set_binding', { bindingId: 'refresh', document: binding() });

    expect(result.isError).toBe(true);
    expect(result.text).toContain("Binding 'refresh' is busy");
    expect(result.text).toContain(`process ${String(process.ppid)}`);
    expect(await bindingFiles()).toEqual([]);
  }, 15_000);

  test('a held lock under a symbolic link to the bindings folder is still a busy binding', async () => {
    const folder = join(fixture.home, 'linked-triggers');
    await mkdir(join(folder, '.locks', 'refresh'), { recursive: true });
    await symlink(folder, fixture.bindingsDir);
    await writeFile(
      lockPath('refresh'),
      JSON.stringify({ host: hostname(), pid: process.ppid, instance: crypto.randomUUID() })
    );

    const result = await call('set_binding', { bindingId: 'refresh', document: binding() });

    expect(result.isError).toBe(true);
    expect(result.text).toContain("Binding 'refresh' is busy");
  }, 15_000);

  test('a lock of the workflow store is not reported as the binding lock', async () => {
    await mkdir(fixture.bindingsDir, { recursive: true });
    await writeFile(join(fixture.bindingsDir, 'refresh.json'), JSON.stringify(binding()));
    const storeLock = join(fixture.home, 'store', 'lock');
    fixture.host.deps.store.acceptStartReceipt = async () => {
      throw new FileStoreLockHeldError(storeLock, null);
    };

    const result = await call('fire_binding', { bindingId: 'refresh' });

    expect(result.isError).toBe(true);
    expect(result.text).toContain(storeLock);
    expect(result.text).not.toContain('another set_binding, remove_binding or fire_binding');
  });

  test('a lock whose owner process is gone is broken and the call proceeds', async () => {
    const exited = Bun.spawn([process.execPath, '-e', '0']);
    await exited.exited;
    await mkdir(join(lockPath('refresh'), '..'), { recursive: true });
    await writeFile(
      lockPath('refresh'),
      JSON.stringify({ host: hostname(), pid: exited.pid, instance: crypto.randomUUID() })
    );

    await callOk('set_binding', { bindingId: 'refresh', document: binding() });

    expect(await bindingFiles()).toEqual(['refresh.json']);
    expect(existsSync(lockPath('refresh'))).toBe(false);
  });
});

describe('a binding file that names another binding', () => {
  test('a symbolic link is listed as invalid and cannot remove or fire its target', async () => {
    await callOk('set_binding', { bindingId: 'refresh', document: binding() });
    await symlink(
      join(fixture.bindingsDir, 'refresh.json'),
      join(fixture.bindingsDir, 'alias.json')
    );
    fixture.launchctl.length = 0;

    const removed = await call('remove_binding', { bindingId: 'alias' });
    const fired = await call('fire_binding', { bindingId: 'alias' });
    const listed = await callOk('list_bindings');

    expect(removed.isError).toBe(true);
    expect(removed.text).toContain('symbolic link');
    expect(fired.isError).toBe(true);
    expect(fired.text).toContain('symbolic link');
    expect(subcommands()).not.toContain('bootout');
    expect(await launchAgentFiles()).toHaveLength(1);
    expect(await fixture.host.deps.store.listStartReceipts()).toEqual([]);
    expect(listed.bindings).toMatchObject([
      { file: 'alias.json', status: 'invalid', reason: expect.stringContaining('symbolic link') },
      { file: 'refresh.json', status: 'valid' },
    ]);
  });

  test('a document whose bindingId differs from its file name is invalid', async () => {
    await callOk('set_binding', { bindingId: 'refresh', document: binding() });
    await writeFile(join(fixture.bindingsDir, 'copy.json'), JSON.stringify(binding()));

    const removed = await call('remove_binding', { bindingId: 'copy' });
    const listed = await callOk('list_bindings');

    expect(removed.isError).toBe(true);
    expect(removed.text).toContain("differs from its file name 'copy.json'");
    expect(await launchAgentFiles()).toHaveLength(1);
    expect(listed.bindings).toMatchObject([
      { file: 'copy.json', status: 'invalid', reason: expect.stringContaining('differs') },
      { file: 'refresh.json', status: 'valid' },
    ]);
  });
});

describe('fire_binding starts', () => {
  test('returns the run id of a started run, then the reason for a skipped start', async () => {
    await writeWorkflow();
    await registerProject();
    await mkdir(fixture.bindingsDir, { recursive: true });
    await writeFile(join(fixture.bindingsDir, 'refresh.json'), JSON.stringify(binding()));

    const started = await call('fire_binding', { bindingId: 'refresh' });
    expect(started.isError, started.text).toBe(false);
    const first = JSON.parse(started.text) as { started: boolean; runId: string | null };
    expect(first).toMatchObject({ started: true, reason: null });
    expect(first.runId).toEqual(expect.any(String));
    expect(fixture.dispatched).toHaveLength(1);

    // The first run is still pending, so it holds the resource and `overlap: skip` applies.
    const skipped = await call('fire_binding', { bindingId: 'refresh' });
    expect(skipped.isError, skipped.text).toBe(false);
    expect(JSON.parse(skipped.text)).toMatchObject({
      started: false,
      runId: null,
      reason: `The start was skipped: run ${String(first.runId)} holds the binding's resource.`,
    });
    expect(fixture.dispatched).toHaveLength(1);
  });
});

describe('set_binding run-as user', () => {
  test('refuses an unknown run-as user and writes nothing', async () => {
    const result = await call('set_binding', {
      bindingId: 'refresh',
      document: binding({ runAsUserId: crypto.randomUUID() }),
    });

    expect(result.isError).toBe(true);
    expect(result.text).toContain('unknown run-as user');
    expect(await bindingFiles()).toEqual([]);
    expect(fixture.launchctl).toEqual([]);
  });
});

describe('a failed write after the old schedule is removed', () => {
  /** Changes sourceInstanceId; the removal of the old job succeeds, then the folder refuses the file. */
  async function failWriteAfterBootout(
    failReinstall: boolean
  ): Promise<{ text: string; oldPlist: string }> {
    await callOk('set_binding', { bindingId: 'refresh', document: binding() });
    const [oldPlist] = await launchAgentFiles();
    if (!oldPlist) throw new Error('The first set_binding installed no LaunchAgent.');
    fixture.hooks.beforeLaunchctl = async args => {
      if (args[0] !== 'bootout') return;
      await chmod(fixture.bindingsDir, 0o500);
      if (failReinstall) fixture.failLaunchctl.add('bootstrap');
    };
    const result = await call('set_binding', {
      bindingId: 'refresh',
      document: binding({ sourceInstanceId: 'hub-refresh-moved' }),
    });
    expect(result.isError).toBe(true);
    expect(JSON.parse(await readFile(join(fixture.bindingsDir, 'refresh.json'), 'utf8'))).toEqual(
      binding()
    );
    return { text: result.text, oldPlist };
  }

  test('installs the old schedule again and says so', async () => {
    const { text, oldPlist } = await failWriteAfterBootout(false);

    expect(JSON.parse(text)).toMatchObject({
      onDisk: 'The previous binding document, unchanged.',
      installed: "The previous document's schedule is installed again, from its saved plist.",
      error: expect.stringContaining('EACCES'),
    });
    expect(await launchAgentFiles()).toEqual([oldPlist]);
  });

  test('says the old schedule is not installed when that install fails too', async () => {
    const { text } = await failWriteAfterBootout(true);

    expect(JSON.parse(text)).toMatchObject({
      onDisk: 'The previous binding document, unchanged.',
      installed:
        "The previous document's schedule is NOT installed: launchctl bootstrap failed: 125",
      error: expect.stringContaining('EACCES'),
    });
    expect(await launchAgentFiles()).toEqual([]);
  });
});

describe('structural fields and free text', () => {
  const GHS_SHAPED = 'ghs_ABCDEFGHIJKLMNOPQRSTUVWX';

  test('a ghs_-shaped binding id round-trips through list_bindings and remove_binding', async () => {
    const written = await callOk('set_binding', {
      bindingId: GHS_SHAPED,
      document: binding({ bindingId: GHS_SHAPED }),
    });
    expect(written.bindingId).toBe(GHS_SHAPED);

    const listed = await callOk('list_bindings');
    expect(listed.bindings).toMatchObject([
      { file: `${GHS_SHAPED}.json`, status: 'valid', bindingId: GHS_SHAPED },
    ]);

    const removed = await callOk('remove_binding', { bindingId: GHS_SHAPED });
    expect(removed).toMatchObject({ bindingId: GHS_SHAPED, fileRemoved: true });
    expect(await bindingFiles()).toEqual([]);
  });

  test('a free-text field with the same shape is still redacted', async () => {
    await fixture.host.deps.store.createWorkflowRun({
      workflow_name: 'bash-only',
      user_message: `use ${GHS_SHAPED}`,
      codebase_id: await registerProject(),
      working_path: fixture.project,
    });

    const result = await call('list_runs', { limit: 5 });

    expect(result.text).not.toContain(GHS_SHAPED);
    expect(result.text).toContain('use [REDACTED]');
  });

  test('a structural field that holds a real credential value is still redacted', async () => {
    await callOk('set_binding', { bindingId: SECRET, document: binding({ bindingId: SECRET }) });

    const result = await call('list_bindings');

    expect(result.text).not.toContain(SECRET);
    expect(JSON.parse(result.text)).toMatchObject({
      bindings: [{ file: '[REDACTED].json', bindingId: '[REDACTED]' }],
    });
  });
});

describe('the in-process wait for the binding lock', () => {
  test('a call queued behind a hung call is refused at the deadline and never runs', async () => {
    let release!: () => void;
    const hung = new Promise<void>(resolveHung => (release = resolveHung));
    fixture.hooks.beforeLaunchctl = async args => {
      if (args[0] === 'bootstrap') await hung;
    };
    const first = call('set_binding', { bindingId: 'refresh', document: binding() });
    while (!fixture.launchctl.some(args => args[0] === 'bootstrap')) await Bun.sleep(5);

    const started = Date.now();
    const second = await call('set_binding', {
      bindingId: 'refresh',
      document: binding({ inputs: { late: true } }),
    });
    const waitedMs = Date.now() - started;

    expect(second.isError).toBe(true);
    expect(second.text).toContain("Binding 'refresh' is busy");
    expect(second.text).toContain('in this server');
    expect(waitedMs).toBeLessThan(6_000);
    release();
    expect((await first).isError).toBe(false);
    // Let a wrongly queued second call run, if it were still waiting.
    await Bun.sleep(50);
    expect(JSON.parse(await readFile(join(fixture.bindingsDir, 'refresh.json'), 'utf8'))).toEqual(
      binding()
    );
    expect(fixture.launchctl.filter(args => args[0] === 'bootstrap')).toHaveLength(1);
  }, 15_000);
});

describe('the restore keeps the installed plist', () => {
  const originalPath = process.env.PATH;
  afterEach(() => {
    process.env.PATH = originalPath;
  });

  test('a failed rename puts back the plist bytes of the first install, not this server PATH', async () => {
    process.env.PATH = '/original-install/bin';
    await callOk('set_binding', { bindingId: 'refresh', document: binding() });
    const [plistName] = await launchAgentFiles();
    if (!plistName) throw new Error('The first set_binding installed no LaunchAgent.');
    const installedBytes = await readFile(join(fixture.launchAgents, plistName), 'utf8');
    expect(installedBytes).toContain('/original-install/bin');
    process.env.PATH = '/ssh-server/bin';
    fixture.hooks.beforeLaunchctl = async args => {
      if (args[0] === 'bootout') await chmod(fixture.bindingsDir, 0o500);
    };

    const result = await call('set_binding', {
      bindingId: 'refresh',
      document: binding({ sourceInstanceId: 'hub-refresh-moved' }),
    });

    expect(result.isError).toBe(true);
    expect(JSON.parse(result.text)).toMatchObject({
      installed: "The previous document's schedule is installed again, from its saved plist.",
    });
    expect(await launchAgentFiles()).toEqual([plistName]);
    expect(await readFile(join(fixture.launchAgents, plistName), 'utf8')).toBe(installedBytes);
  });

  test('a document that cannot be prepared leaves the old schedule alone', async () => {
    await callOk('set_binding', { bindingId: 'refresh', document: binding() });
    const plists = await launchAgentFiles();
    fixture.launchctl.length = 0;
    await chmod(fixture.bindingsDir, 0o500);

    const result = await call('set_binding', {
      bindingId: 'refresh',
      document: binding({ sourceInstanceId: 'hub-refresh-moved' }),
    });

    expect(result.isError).toBe(true);
    expect(result.text).toContain('EACCES');
    expect(subcommands()).not.toContain('bootout');
    expect(await launchAgentFiles()).toEqual(plists);
    expect(JSON.parse(await readFile(join(fixture.bindingsDir, 'refresh.json'), 'utf8'))).toEqual(
      binding()
    );
  });
});

describe('structural paths only where the tool builds them', () => {
  const GHS_SHAPED = 'ghs_ABCDEFGHIJKLMNOPQRSTUVWX';

  test('caller data under run metadata is fully redacted whatever its keys are named', async () => {
    const run = await fixture.host.deps.store.createWorkflowRun({
      workflow_name: 'bash-only',
      user_message: '',
      codebase_id: await registerProject(),
      working_path: fixture.project,
      // `run.id` as one key: a stored key that spells a result path is still caller data.
      metadata: {
        id: GHS_SHAPED,
        'run.id': GHS_SHAPED,
        inputs: { name: GHS_SHAPED, description: GHS_SHAPED },
      },
    });

    const result = await call('get_run', { runId: run.id });
    const listed = await call('list_runs', { limit: 5 });

    expect(result.isError).toBe(false);
    expect(result.text).not.toContain(GHS_SHAPED);
    const detail = JSON.parse(result.text) as ToolResults['get_run'];
    expect(detail.run.id).toBe(run.id);
    expect(detail.run.metadata).toMatchObject({
      id: '[REDACTED]',
      'run.id': '[REDACTED]',
      inputs: { name: '[REDACTED]', description: '[REDACTED]' },
    });
    expect(listed.text).not.toContain(GHS_SHAPED);
  });
});

describe('the in-process queue after a caller gave up', () => {
  test('a third call behind a hung call and a refused one is refused too and never runs', async () => {
    let release!: () => void;
    const hung = new Promise<void>(resolveHung => (release = resolveHung));
    fixture.hooks.beforeLaunchctl = async args => {
      if (args[0] === 'bootstrap') await hung;
    };
    const first = call('set_binding', { bindingId: 'refresh', document: binding() });
    while (!fixture.launchctl.some(args => args[0] === 'bootstrap')) await Bun.sleep(5);
    const second = await call('set_binding', {
      bindingId: 'refresh',
      document: binding({ inputs: { second: true } }),
    });
    expect(second.text).toContain('in this server');

    const started = Date.now();
    const third = await call('set_binding', {
      bindingId: 'refresh',
      document: binding({ inputs: { third: true } }),
    });
    const waitedMs = Date.now() - started;

    expect(third.isError).toBe(true);
    expect(third.text).toContain('in this server');
    expect(waitedMs).toBeLessThan(6_000);
    release();
    expect((await first).isError).toBe(false);
    await Bun.sleep(50);
    expect(JSON.parse(await readFile(join(fixture.bindingsDir, 'refresh.json'), 'utf8'))).toEqual(
      binding()
    );
    expect(fixture.launchctl.filter(args => args[0] === 'bootstrap')).toHaveLength(1);

    // Once every caller has settled, the queue is empty and a new call runs at once.
    fixture.hooks.beforeLaunchctl = undefined;
    const next = Date.now();
    await callOk('set_binding', { bindingId: 'refresh', document: binding({ inputs: { d: 1 } }) });
    expect(Date.now() - next).toBeLessThan(1_000);
  }, 25_000);
});

describe('the job a set_binding replaces must be proved to be its own', () => {
  const moved = () => binding({ sourceInstanceId: 'hub-refresh-moved' });
  const bindingPath = (): string => join(fixture.bindingsDir, 'refresh.json');
  const plistPath = (name: string): string => join(fixture.launchAgents, name);
  const label = (name: string): string => name.slice(0, -'.plist'.length);
  const service = (name: string): string => `gui/501/${label(name)}`;
  const OTHER = `com.archon.trigger.${'0'.repeat(64)}.plist`;
  const SECRET_ARGUMENT = 'other-tool-password-9317';
  const bun = `<string>${process.execPath}</string>`;
  const ownScript = `<string>${resolve(process.argv[1] ?? '')}</string>`;

  type State = 'valid' | 'invalid' | 'deleted';
  /** Installs the binding, then leaves its file valid, breaks it or deletes it. */
  async function install(state: State): Promise<string> {
    await callOk('set_binding', { bindingId: 'refresh', document: binding() });
    const [name] = await launchAgentFiles();
    if (!name) throw new Error('The first set_binding installed no LaunchAgent.');
    if (state === 'invalid') await writeFile(bindingPath(), '{"version":1}');
    if (state === 'deleted') await unlink(bindingPath());
    return name;
  }

  type Edit = readonly [find: string, replace: string];
  async function editPlist(from: string, edits: readonly Edit[], to = from): Promise<void> {
    let text = await readFile(plistPath(from), 'utf8');
    for (const [find, replace] of edits) {
      expect(text).toContain(find);
      text = text.replaceAll(find, () => replace);
    }
    await writeFile(plistPath(to), text.replaceAll(label(from), label(to)));
  }

  /** A checkout whose `packages/cli/src/cli.ts` belongs to the package `name`. */
  async function checkout(name: string): Promise<string> {
    const cli = join(fixture.home, `checkout-${name.replace(/\W/g, '')}`, 'packages', 'cli');
    await mkdir(join(cli, 'src'), { recursive: true });
    await writeFile(join(cli, 'src', 'cli.ts'), '');
    await writeFile(
      join(cli, 'package.json'),
      JSON.stringify({ name, bin: { archon: './src/cli.ts' } })
    );
    return cli;
  }

  /** The jobs that the faked launchd holds, by the plist path each was loaded from. */
  function loadedJobs(): string[] {
    const loaded = new Set<string>();
    for (const [command, target, path] of fixture.launchctl) {
      if (command === 'bootstrap' && path) loaded.add(path);
      if (command === 'bootout' && target)
        loaded.delete(path ?? plistPath(`${target.slice(target.lastIndexOf('/') + 1)}.plist`));
    }
    return [...loaded];
  }

  /** What a refusal must leave alone: loaded jobs, plists and the files of the bindings folder. */
  async function installState() {
    const plists: Record<string, string> = {};
    for (const name of await launchAgentFiles())
      plists[name] = await readFile(plistPath(name), 'utf8').catch(() => '(cannot be read)');
    const files = (await readdir(fixture.bindingsDir)).filter(name => name !== '.locks');
    const document = await readFile(bindingPath(), 'utf8').catch(() => null);
    return { loaded: loadedJobs(), plists, files, document };
  }

  /** The call refuses, names `plist`, shows nothing of its content, and changes nothing. */
  async function expectRefusal(document: unknown, plist: string, why: string): Promise<void> {
    const before = await installState();

    const refused = await call('set_binding', { bindingId: 'refresh', document });

    expect(refused.isError, why).toBe(true);
    expect(refused.text, why).toContain(plistPath(plist));
    expect(refused.text, why).toContain('nothing was changed');
    expect(refused.text, why).not.toContain(SECRET_ARGUMENT);
    expect(await installState(), why).toEqual(before);
  }

  for (const state of ['invalid', 'deleted'] as const) {
    test(`a new sourceInstanceId over a file that is ${state} removes the old LaunchAgent`, async () => {
      const oldPlist = await install(state);

      const written = await callOk('set_binding', { bindingId: 'refresh', document: moved() });

      const plists = await launchAgentFiles();
      expect(plists).toHaveLength(1);
      expect(plists[0]).not.toBe(oldPlist);
      expect(loadedJobs()).toEqual([plistPath(plists[0]!)]);
      expect(written.schedule).toBe('installed');
      expect(written.changes).toContain(`(removed the old LaunchAgent ${label(oldPlist)})`);
      expect(JSON.parse(await readFile(bindingPath(), 'utf8'))).toEqual(moved());
    });
  }

  test("a Bun upgrade or another Archon checkout keeps a job the binding's own", async () => {
    const archon = await checkout('@archon/cli');
    const link = join(archon, 'project-link');
    await symlink(fixture.project, link);
    const commands: Record<string, Edit[]> = {
      'an older Bun': [[bun, '<string>/old/bun-1.0/bin/bun</string>']],
      'another Archon checkout': [[ownScript, `<string>${join(archon, 'src/cli.ts')}</string>`]],
      'a script in the folder of the job': [
        [ownScript, '<string>./src/cli.ts</string>'],
        [`<string>${fixture.project}</string>`, `<string>${archon}</string>`],
      ],
      'a binding file named from the folder of the job': [
        [`<string>${bindingPath()}</string>`, '<string>../triggers/refresh.json</string>'],
      ],
      'a binding file above the physical working directory': [
        [`<string>${fixture.project}</string>`, `<string>${link}</string>`],
        [bindingPath(), '../triggers/refresh.json'],
      ],
    };
    for (const [why, edits] of Object.entries(commands)) {
      for (const state of ['valid', 'invalid', 'deleted'] as const) {
        for (const document of [binding(), moved()]) {
          const oldPlist = await install(state);
          const own = await readFile(plistPath(oldPlist), 'utf8');
          await editPlist(oldPlist, edits);

          await callOk('set_binding', { bindingId: 'refresh', document });

          const plists = await launchAgentFiles();
          expect(plists, why).toHaveLength(1);
          expect(plists[0] === oldPlist, why).toBe(document.sourceInstanceId === 'hub-refresh');
          if (plists[0] === oldPlist)
            expect(await readFile(plistPath(oldPlist), 'utf8'), why).toBe(own);
          await callOk('remove_binding', { bindingId: 'refresh' });
        }
      }
    }
  });

  test('proves every plist form that Archon writes', async () => {
    const schedule = {
      calendar: [
        { hour: 3, minute: 15, weekday: 1 },
        { hour: 4, minute: 0 },
      ],
    };
    const document = (sourceInstanceId: string) => {
      const value = binding({ sourceInstanceId, schedule: { ...schedule, runAtLoad: true } });
      value.binding.launch.cwd = `${fixture.project}/it's <a> & "b" &amp;`;
      return value;
    };
    await callOk('set_binding', { bindingId: 'refresh', document: document('first') });
    const [first = ''] = await launchAgentFiles();
    // Archon wrote no PATH into the plist before it needed one.
    const text = await readFile(plistPath(first), 'utf8');
    const withoutPath = text.replace(/\s*<key>PATH<\/key>\s*<string>[^<]*<\/string>/, '');
    expect(withoutPath).not.toContain('PATH');
    await writeFile(plistPath(first), withoutPath);
    await unlink(bindingPath());

    await callOk('set_binding', { bindingId: 'refresh', document: document('second') });
    await unlink(bindingPath());
    await callOk('set_binding', { bindingId: 'refresh', document: document('third') });

    expect(await launchAgentFiles()).toHaveLength(1);
  });

  test('an unproved job that takes the new label after the check is not replaced', async () => {
    const oldPlist = await install('deleted');
    await callOk('set_binding', { bindingId: 'refresh', document: moved() });
    const [newPlist = ''] = await launchAgentFiles();
    const foreign = join(fixture.home, 'foreign');
    await editPlist(newPlist, [[bun, `<string>/x/${SECRET_ARGUMENT}</string>`]], oldPlist);
    await rename(plistPath(oldPlist), foreign);
    fixture.launchctl.length = 0;
    fixture.hooks.beforeLaunchctl = async args => {
      if (args[0] !== 'bootout') return;
      await rename(foreign, plistPath(oldPlist));
    };

    const failed = await call('set_binding', { bindingId: 'refresh', document: binding() });

    expect(failed.isError).toBe(true);
    expect(failed.text).toContain('is not proved');
    expect(failed.text).toContain('was written, but its schedule was not installed');
    expect(failed.text).not.toContain(SECRET_ARGUMENT);
    expect(await readFile(plistPath(oldPlist), 'utf8')).toContain(SECRET_ARGUMENT);
    expect(fixture.launchctl).toEqual([
      ['print', 'gui/501'],
      ['bootout', service(newPlist)],
    ]);
  });

  /** Each edit takes one part of the proof away from an installed plist. */
  async function unprovedEdits(oldPlist: string): Promise<Record<string, Edit[]>> {
    const other = await checkout('@other/cli');
    const config = `<string>${bindingPath()}</string>`;
    const home = `<string>${fixture.home}</string>`;
    return {
      'another label': [[`<string>${label(oldPlist)}</string>`, '<string>com.example.x</string>']],
      'another Archon home': [[home, '<string>/Users/other/.archon</string>']],
      'more arguments after the binding file': [
        [config, `${config}<string>--password=${SECRET_ARGUMENT}</string>`],
      ],
      'another tool around the command': [
        [bun, `<string>/usr/bin/logger</string><string>${SECRET_ARGUMENT}</string>${bun}`],
      ],
      'another program with the Archon script': [[bun, `<string>/x/${SECRET_ARGUMENT}</string>`]],
      'a released binary, whose file has no proof': [
        [ownScript, ''],
        [bun, '<string>/usr/local/bin/archon-darwin-arm64</string>'],
      ],
      'the script of another repository': [
        [ownScript, `<string>${join(other, 'src/cli.ts')}</string>`],
      ],
      // The server's own working folder holds Archon's src/cli.ts; the job's folder does not.
      'a relative script that is Archon only from the folder of the server': [
        [ownScript, '<string>src/cli.ts</string>'],
        [`<string>${fixture.project}</string>`, `<string>${other}</string>`],
      ],
      'a script that is gone': [[ownScript, '<string>/gone/packages/cli/src/cli.ts</string>']],
      'a Program key that replaces the arguments': [
        ['<key>RunAtLoad</key>', `<key a="">Program</key>${home}<key>RunAtLoad</key>`],
      ],
      'a hidden home': [['<key>ARCHON_HOME</key>', `<!-- ${home} --><key>ARCHON_HOME</key>`]],
      'a plist cut short': [['</plist>', '']],
    };
  }

  for (const state of ['valid', 'invalid', 'deleted'] as const) {
    test(`an old job without the full proof stays, over a file that is ${state}`, async () => {
      const oldPlist = await install(state);
      const own = await readFile(plistPath(oldPlist), 'utf8');
      for (const [why, edits] of Object.entries(await unprovedEdits(oldPlist))) {
        await writeFile(plistPath(oldPlist), own);
        await editPlist(oldPlist, edits);
        // Its own label is the label of the new document, or of the one before it.
        await expectRefusal(binding(), oldPlist, `${why}, same label`);
        await expectRefusal(moved(), oldPlist, `${why}, new label`);
      }
    });

    test(`an old job whose plist cannot be read stays, over a file that is ${state}`, async () => {
      const oldPlist = await install(state);
      const break_: Record<string, () => Promise<void>> = {
        'a binary plist': () => writeFile(plistPath(oldPlist), 'bplist00'),
        'a folder': async () => void (await mkdir(plistPath(oldPlist))),
        'a link to nothing': () => symlink('/gone/job.plist', plistPath(oldPlist)),
      };
      for (const [why, prepare] of Object.entries(break_)) {
        await rm(plistPath(oldPlist), { recursive: true });
        await prepare();
        await expectRefusal(binding(), oldPlist, `${why}, same label`);
        await expectRefusal(moved(), oldPlist, `${why}, new label`);
      }
    });
  }

  test('the own label on a job of another bindings folder is not replaced', async () => {
    const oldPlist = await install('valid');
    await editPlist(oldPlist, [[bindingPath(), '/other/triggers/refresh.json']]);

    await expectRefusal(binding(), oldPlist, 'another file, same label');
    await expectRefusal(moved(), oldPlist, 'another file, new label');
  });

  test('a case-variant plist at a known path cannot evade the check before the write', async () => {
    const name = await install('valid');
    const variant = name.toUpperCase();
    await editPlist(name, [[bun, `<string>/x/${SECRET_ARGUMENT}</string>`]]);
    await rename(plistPath(name), plistPath(variant));
    expect(await launchAgentFiles()).toEqual([variant]);
    // On a case-sensitive volume the two names are distinct. The other file must stay.
    if (!existsSync(plistPath(name))) {
      await callOk('set_binding', { bindingId: 'refresh', document: binding() });
      expect(await readFile(plistPath(variant), 'utf8')).toContain(SECRET_ARGUMENT);
      return;
    }

    await expectRefusal(binding(), name, 'the new label');
    await expectRefusal(moved(), name, 'the previous label');
    await unlink(bindingPath());
    await expectRefusal(binding(), name, 'the new label during recovery');
    await expectRefusal(moved(), name, 'an old label found only by recovery');
    expect(subcommands()).not.toContain('bootout');
  });

  test('a conflicting plist that disappears before proof does not authorize replacement', async () => {
    const name = await install('valid');
    fixture.launchctl.length = 0;
    const installSchedule = spyOn(trigger, 'installTimerSchedule').mockImplementationOnce(
      async () => {
        await unlink(plistPath(name));
        throw new NativeScheduleConflictError(plistPath(name));
      }
    );
    try {
      const result = await call('set_binding', { bindingId: 'refresh', document: binding() });

      expect(result.isError).toBe(true);
      expect(result.text).toContain('is not proved');
      expect(result.text).toContain(plistPath(name));
      expect(subcommands()).toEqual(['print']);
      expect(await launchAgentFiles()).toEqual([]);
    } finally {
      installSchedule.mockRestore();
    }
  });

  test('a symlinked working directory changes which binding a relative config fires', async () => {
    const name = await install('deleted');
    const link = join(fixture.home, 'link');
    await symlink(join(fixture.project, '.archon'), link);
    await mkdir(join(fixture.project, 'triggers'));
    await writeFile(join(fixture.project, 'triggers', 'refresh.json'), 'another binding');
    const config = '../triggers/refresh.json';
    expect(resolve(link, config)).toBe(bindingPath());
    expect(await readFile(`${link}/${config}`, 'utf8')).toBe('another binding');
    await editPlist(name, [
      [`<string>${fixture.project}</string>`, `<string>${link}</string>`],
      [bindingPath(), config],
    ]);
    const saved = await readFile(plistPath(name), 'utf8');

    await expectRefusal(binding(), name, 'the known label fires a different binding');
    await callOk('set_binding', { bindingId: 'refresh', document: moved() });

    expect(subcommands()).not.toContain('bootout');
    expect(await readFile(plistPath(name), 'utf8')).toBe(saved);
    expect(loadedJobs()).toHaveLength(2);
  });

  test('a symlinked working directory cannot turn another script into the Archon CLI', async () => {
    const name = await install('valid');
    const archon = await checkout('@archon/cli');
    const other = await checkout('@other/cli');
    const link = join(archon, 'link');
    await symlink(join(other, 'src'), link);
    await editPlist(name, [
      [`<string>${fixture.project}</string>`, `<string>${link}</string>`],
      [ownScript, '<string>../src/cli.ts</string>'],
    ]);

    await expectRefusal(moved(), name, 'the physical parent holds another CLI');
    expect(subcommands()).not.toContain('bootout');
  });

  test('a label that no binding can have is not proof', async () => {
    const oldPlist = await install('invalid');
    await editPlist(oldPlist, [], 'com.archon.trigger.wake.plist');

    await expectRefusal(moved(), 'com.archon.trigger.wake.plist', 'not a binding label');
  });

  test('jobs that do not fire this file stay, and do not stop the call', async () => {
    const oldPlist = await install('deleted');
    const kept: Record<string, Edit[]> = {
      [OTHER]: [[bindingPath(), join(fixture.bindingsDir, 'other.json')]],
      [OTHER.replace('00.', '01.')]: [[bindingPath(), `${bindingPath()}.bak`]],
      [OTHER.replace('00.', '02.')]: [[bindingPath(), `/backup${bindingPath()}`]],
    };
    for (const [name, edits] of Object.entries(kept)) await editPlist(oldPlist, edits, name);
    // Another tool's plist is never read.
    await writeFile(plistPath('com.example.tool.plist'), 'bplist00');

    await callOk('set_binding', { bindingId: 'refresh', document: moved() });

    const plists = await launchAgentFiles();
    expect(plists).toEqual(
      expect.arrayContaining([...Object.keys(kept), 'com.example.tool.plist'])
    );
    expect(plists).not.toContain(oldPlist);
    expect(plists).toHaveLength(5);
  });

  test('two unchanged old jobs unload before the new schedule starts', async () => {
    const first = await install('invalid');
    const last = OTHER.replaceAll('0', 'f');
    await editPlist(first, [], last);
    fixture.launchctl.length = 0;

    await callOk('set_binding', { bindingId: 'refresh', document: moved() });

    const names = await launchAgentFiles();
    expect(names).toHaveLength(1);
    expect([first, last]).not.toContain(names[0]);
    expect(fixture.launchctl).toEqual([
      ['print', 'gui/501'],
      ['bootout', service(first)],
      ['bootout', service(last)],
      ['bootstrap', 'gui/501', plistPath(names[0]!)],
    ]);
    expect(JSON.parse(await readFile(bindingPath(), 'utf8'))).toEqual(moved());
  });

  for (const change of ['foreign program', 'same bytes in a new file', 'missing file'] as const) {
    test(`a later job changes during the first bootout: ${change}`, async () => {
      const first = await install('invalid');
      const last = OTHER.replaceAll('0', 'f');
      await editPlist(first, [], last);
      const before = await installState();
      fixture.launchctl.length = 0;
      let swapped = false;
      fixture.hooks.beforeLaunchctl = async ([command]) => {
        if (command !== 'bootout' || swapped) return;
        if (change === 'foreign program')
          await editPlist(last, [[bun, `<string>/foreign/${SECRET_ARGUMENT}</string>`]]);
        else if (change === 'missing file') await unlink(plistPath(last));
        else {
          const copy = join(fixture.home, 'copy');
          await writeFile(copy, before.plists[last]!);
          await rename(copy, plistPath(last));
        }
        swapped = true;
      };

      const refused = await call('set_binding', { bindingId: 'refresh', document: moved() });

      expect(swapped).toBe(true);
      expect(refused.isError).toBe(true);
      expect(refused.text).toContain(plistPath(last));
      expect(refused.text).not.toContain(SECRET_ARGUMENT);
      expect(fixture.launchctl).toEqual([
        ['print', 'gui/501'],
        ['bootout', service(first)],
        ['bootstrap', 'gui/501', plistPath(first)],
      ]);
      const after = await installState();
      expect(after.document).toBe(before.document);
      expect(after.files).toEqual(before.files);
      expect(after.plists[first]).toBe(before.plists[first]);
      if (change === 'foreign program') expect(after.plists[last]).toContain(SECRET_ARGUMENT);
      else if (change === 'missing file') expect(after.plists[last]).toBeUndefined();
      else expect(after.plists[last]).toBe(before.plists[last]);
    });
  }

  for (const sameLabel of [false, true]) {
    test(`a replacement at the current path survives bootout (same label: ${sameLabel})`, async () => {
      const name = await install('valid');
      const replacement = join(fixture.home, 'replacement');
      await writeFile(replacement, SECRET_ARGUMENT);
      const document = sameLabel
        ? binding({ schedule: { intervalSeconds: 73, runAtLoad: false } })
        : moved();
      fixture.launchctl.length = 0;
      fixture.hooks.beforeLaunchctl = async ([command]) => {
        if (command === 'bootout') await rename(replacement, plistPath(name));
      };

      const refused = await call('set_binding', { bindingId: 'refresh', document });

      expect(existsSync(replacement)).toBe(false);
      expect(refused.isError).toBe(true);
      expect(refused.text).toContain(plistPath(name));
      expect(refused.text).not.toContain(SECRET_ARGUMENT);
      expect(await readFile(plistPath(name), 'utf8')).toBe(SECRET_ARGUMENT);
      expect(await launchAgentFiles()).toEqual([name]);
      expect(fixture.launchctl).toEqual([
        ['print', 'gui/501'],
        ['bootout', service(name)],
      ]);
      // A same-label conflict goes through applySchedule after the document was committed.
      expect(JSON.parse(await readFile(bindingPath(), 'utf8'))).toEqual(
        sameLabel ? document : binding()
      );
    });
  }

  for (const step of ['rename', 'unlink'] as const) {
    test(`a swap at the final ${step} of the old plist cannot delete the replacement`, async () => {
      const name = await install('valid');
      const path = plistPath(name);
      const replacement = join(fixture.home, 'replacement');
      await writeFile(replacement, SECRET_ARGUMENT);
      const realRename = fs.rename;
      const realUnlink = fs.unlink;
      fixture.launchctl.length = 0;
      const spy =
        step === 'rename'
          ? spyOn(fs, 'rename').mockImplementation(async (source, dest) => {
              if (source === path) await realRename(replacement, path);
              return realRename(source, dest);
            })
          : spyOn(fs, 'unlink').mockImplementation(async victim => {
              if (String(victim).startsWith(fixture.launchAgents) && existsSync(replacement))
                await realRename(replacement, path);
              return realUnlink(victim);
            });
      try {
        const refused = await call('set_binding', { bindingId: 'refresh', document: moved() });

        expect(existsSync(replacement)).toBe(false);
        expect(refused.isError).toBe(true);
        expect(await readFile(path, 'utf8')).toBe(SECRET_ARGUMENT);
        expect(JSON.parse(await readFile(bindingPath(), 'utf8'))).toEqual(binding());
        expect(subcommands()).toEqual(step === 'rename' ? ['print'] : ['print', 'bootout']);
        expect(await launchAgentFiles()).toEqual([name]);
      } finally {
        spy.mockRestore();
      }
    });
  }

  for (const kind of ['symlink', 'directory'] as const) {
    test(`a ${kind} swapped in at rename stays at the original path`, async () => {
      const name = await install('valid');
      const path = plistPath(name);
      const target = join(fixture.home, 'other.plist');
      await writeFile(target, SECRET_ARGUMENT);
      fixture.launchctl.length = 0;
      const realRename = fs.rename;
      const spy = spyOn(fs, 'rename').mockImplementation(async (source, dest) => {
        if (source === path) {
          await unlink(path);
          if (kind === 'symlink') await symlink('../other.plist', path);
          else await mkdir(path);
        }
        return realRename(source, dest);
      });
      try {
        const refused = await call('set_binding', { bindingId: 'refresh', document: moved() });

        expect(refused.isError).toBe(true);
        expect(subcommands()).toEqual(['print']);
        if (kind === 'symlink') expect(await fs.readlink(path)).toBe('../other.plist');
        else expect((await fs.lstat(path)).isDirectory()).toBe(true);
        expect(await readFile(target, 'utf8')).toBe(SECRET_ARGUMENT);
        expect(await launchAgentFiles()).toEqual([name]);
        expect(JSON.parse(await readFile(bindingPath(), 'utf8'))).toEqual(binding());
      } finally {
        spy.mockRestore();
      }
    });
  }

  test('a write through an open plist handle during bootout survives cleanup', async () => {
    const name = await install('valid');
    const writer = await open(plistPath(name), 'r+');
    try {
      fixture.hooks.beforeLaunchctl = async ([command]) => {
        if (command !== 'bootout') return;
        await writer.truncate(0);
        await writer.writeFile(SECRET_ARGUMENT);
      };
      const refused = await call('set_binding', { bindingId: 'refresh', document: moved() });

      expect(refused.isError).toBe(true);
      expect(refused.text).not.toContain(SECRET_ARGUMENT);
      expect(await readFile(plistPath(name), 'utf8')).toBe(SECRET_ARGUMENT);
      expect(JSON.parse(await readFile(bindingPath(), 'utf8'))).toEqual(binding());
    } finally {
      await writer.close();
    }
  });

  test('a failed bootout keeps both files when a replacement prevents restoration', async () => {
    const name = await install('valid');
    const original = await readFile(plistPath(name), 'utf8');
    fixture.launchctl.length = 0;
    fixture.hooks.beforeLaunchctl = async ([command]) => {
      if (command !== 'bootout') return;
      await writeFile(plistPath(name), SECRET_ARGUMENT, { flag: 'wx' });
      throw new Error('bootout failed');
    };

    const refused = await call('set_binding', { bindingId: 'refresh', document: moved() });

    expect(refused.isError).toBe(true);
    expect(refused.text).toContain('bootout failed');
    expect(refused.text).not.toContain(SECRET_ARGUMENT);
    expect(await readFile(plistPath(name), 'utf8')).toBe(SECRET_ARGUMENT);
    const [directory] = (await launchAgentFiles()).filter(file => file !== name);
    const [saved] = await readdir(plistPath(directory!));
    const recoveryPath = join(plistPath(directory!), saved!);
    expect(refused.text).toContain(recoveryPath);
    expect(await readFile(recoveryPath, 'utf8')).toBe(original);
    expect(JSON.parse(await readFile(bindingPath(), 'utf8'))).toEqual(binding());
    expect(subcommands()).toEqual(['print', 'bootout']);
  });

  test('a failed second bootout cannot adopt an identical replacement of the first job', async () => {
    const first = await install('invalid');
    const last = OTHER.replaceAll('0', 'f');
    await editPlist(first, [], last);
    const before = await installState();
    fixture.launchctl.length = 0;
    fixture.hooks.beforeLaunchctl = async ([command, target]) => {
      if (command !== 'bootout' || target !== service(last)) return;
      await writeFile(plistPath(first), before.plists[first]!, { flag: 'wx' });
      throw new Error('second bootout failed');
    };

    const refused = await call('set_binding', { bindingId: 'refresh', document: moved() });

    expect(refused.isError).toBe(true);
    expect(refused.text).toContain('second bootout failed');
    expect(refused.text).toContain(plistPath(first));
    expect(refused.text).not.toContain('is installed again');
    expect(subcommands()).toEqual(['print', 'bootout', 'bootout']);
    const after = await installState();
    expect(after.document).toBe(before.document);
    expect(after.plists).toEqual(before.plists);
  });

  for (const phase of ['second bootout', 'failed rollback bootstrap'] as const) {
    test(`a replacement of the first job during ${phase} survives rollback`, async () => {
      const first = await install('invalid');
      const last = OTHER.replaceAll('0', 'f');
      await editPlist(first, [], last);
      const before = await installState();
      fixture.launchctl.length = 0;
      let bootouts = 0;
      fixture.hooks.beforeLaunchctl = async ([command]) => {
        if (command === 'bootout' && ++bootouts === 2) {
          if (phase === 'second bootout') await writeFile(plistPath(first), SECRET_ARGUMENT);
          else throw new Error('second bootout failed');
        }
        if (command === 'bootstrap' && phase === 'failed rollback bootstrap') {
          await writeFile(plistPath(first), SECRET_ARGUMENT);
          throw new Error('rollback bootstrap failed');
        }
      };

      const refused = await call('set_binding', { bindingId: 'refresh', document: moved() });

      expect(bootouts).toBe(2);
      expect(refused.isError).toBe(true);
      expect(refused.text).not.toContain(SECRET_ARGUMENT);
      expect(refused.text).toContain(plistPath(first));
      const after = await installState();
      expect(after.document).toBe(before.document);
      expect(after.plists).toEqual({ ...before.plists, [first]: SECRET_ARGUMENT });
      expect(fixture.launchctl.filter(([cmd]) => cmd === 'bootstrap')).toEqual([
        ['bootstrap', 'gui/501', plistPath(phase === 'second bootout' ? last : first)],
      ]);
    });
  }

  test('when the second of 2 old jobs does not unload, the first is loaded again', async () => {
    const oldPlist = await install('invalid');
    const last = OTHER.replaceAll('0', 'f');
    await editPlist(oldPlist, [], last);
    const before = await installState();
    fixture.hooks.beforeLaunchctl = async args => {
      if (args[0] === 'bootout' && args[1] === service(last)) throw new Error('bootout: 5');
    };

    const refused = await call('set_binding', { bindingId: 'refresh', document: moved() });

    expect(refused.isError).toBe(true);
    expect(refused.text).toContain('nothing was written');
    expect(refused.text).toContain('is installed again, from its saved plist');
    const after = await installState();
    expect({ ...after, loaded: [] }).toEqual({ ...before, loaded: [] });
    expect(after.loaded).toContain(plistPath(oldPlist));
  });

  for (const state of ['invalid', 'deleted'] as const) {
    test(`a failed write over a file that is ${state} puts the old job back`, async () => {
      const oldPlist = await install(state);
      const before = await installState();
      fixture.hooks.beforeLaunchctl = async args => {
        if (args[0] === 'bootout') await chmod(fixture.bindingsDir, 0o500);
      };

      const failed = await call('set_binding', { bindingId: 'refresh', document: moved() });

      expect(failed.isError).toBe(true);
      expect(JSON.parse(failed.text)).toMatchObject({
        onDisk: state === 'invalid' ? 'The previous invalid file, unchanged.' : 'No binding file.',
        installed: expect.stringContaining('is installed again, from its saved plist'),
        error: expect.stringContaining('EACCES'),
      });
      await chmod(fixture.bindingsDir, 0o700);
      const after = await installState();
      expect(after.plists).toEqual(before.plists);
      expect(after.loaded).toEqual([plistPath(oldPlist)]);
      expect(after.document).toBe(before.document);
    });
  }
});
