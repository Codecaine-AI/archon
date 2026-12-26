/**
 * The binding files of one install's bindings folder, and the LaunchAgent each one
 * schedules. A binding file is `<bindings folder>/<bindingId>.json`; the folder is a
 * convention of the operator, so every tool here takes it from the server's context.
 */
import { randomUUID } from 'node:crypto';
import { mkdir, rename, unlink, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { getArchonHome } from '@archon/paths';
import type { WorkflowHost } from '@archon/core/workflows/host-store';
import type { StartBindingInspection } from '@archon/workflows/resource-start-store';
import { FileStoreLockHeldError, withFileStoreLock } from '@archon/workflows/file-store';
import {
  bindingFilePath,
  macosNativeScheduleInstalled,
  macosTriggerJobLabel,
  type ReadBinding,
  readBinding,
  timerScheduleId,
  validateBindingDocument,
  type TimerTriggerConfig,
} from '@archon/core/workflows/timer-bindings';
import {
  assertKnownRunAsUser,
  fireTimerBinding,
  installTimerSchedule,
  removeTimerSchedule,
  type TriggerDispatch,
} from '../commands/trigger';
import {
  assertMacosLaunchdSession,
  NativeScheduleConflictError,
  type NativeScheduleOptions,
  removeMacosNativeSchedule,
  restoreMacosNativeSchedulePlist,
} from '../triggers/native-schedule';
import { assertPlistAbsent, UnloadedJobError } from '../triggers/launch-agent-file';
import { type OwnJob, readOwnJobs, UnprovedJobError } from './own-jobs';

export interface TriggerToolContext {
  host: WorkflowHost;
  /** Absolute folder that holds `<bindingId>.json` binding files. */
  bindingsDir: string;
  /** Hands an admitted start to its executor; the CLI spawns a detached `trigger execute`. */
  dispatch: TriggerDispatch;
  /** The environment a fire reads a calling node's identity from. */
  env: NodeJS.ProcessEnv;
  /** launchd seams; tests replace the launchctl call and the LaunchAgents folder. */
  nativeSchedule?: NativeScheduleOptions;
}

/** How long a tool waits for another call on the same binding before it refuses. */
const BINDING_LOCK_TIMEOUT_MS = 5_000;

/**
 * The tail of each binding lock's queue in this process. The file-store lock queues
 * callers of one process before its timed acquisition, so a deadline there would not
 * cover the wait behind a slow or hung call. This queue sits in front of it and counts
 * that wait against the same deadline.
 */
const bindingQueues = new Map<string, Promise<void>>();

function busyError(bindingId: string, holder: string, cause?: unknown): Error {
  return new Error(
    `Binding '${bindingId}' is busy: another set_binding, remove_binding or fire_binding holds its lock${holder}. Try again shortly.`,
    cause === undefined ? undefined : { cause }
  );
}

/** True when `previous` settles before `deadline`; false when the deadline comes first. */
async function settlesBefore(previous: Promise<void>, deadline: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<boolean>(resolveExpired => {
    timer = setTimeout(() => resolveExpired(false), Math.max(0, deadline - Date.now()));
  });
  try {
    return await Promise.race([previous.then(() => true), expired]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Run `operation` holding the lock of one binding: `<bindings folder>/.locks/<bindingId>/lock`,
 * shared by every server process on this install. One deadline covers the wait behind
 * earlier calls in this process and the acquisition of the lock file. A caller whose
 * deadline passes is refused and never runs. A lock file whose owner process is provably
 * gone on this host is broken; a live or unprovable owner is waited on, then refused.
 */
async function withBindingLock<T>(
  context: TriggerToolContext,
  bindingId: string,
  operation: () => Promise<T>
): Promise<T> {
  bindingFilePath(context.bindingsDir, bindingId);
  const deadline = Date.now() + BINDING_LOCK_TIMEOUT_MS;
  const root = join(context.bindingsDir, '.locks', bindingId);
  const previous = bindingQueues.get(root) ?? Promise.resolve();
  let finish!: () => void;
  const finished = new Promise<void>(resolveFinished => (finish = resolveFinished));
  // A later caller waits for this one and every caller before it, even when this one gives up.
  const tail = previous.then(() => finished);
  bindingQueues.set(root, tail);
  // The entry goes only when its whole tail has settled, and only if no later caller
  // replaced it. A caller that gives up early must not drop a predecessor still running.
  void tail.then(() => {
    if (bindingQueues.get(root) === tail) bindingQueues.delete(root);
  });
  let acquired = false;
  try {
    if (!(await settlesBefore(previous, deadline))) throw busyError(bindingId, ' in this server');
    await mkdir(root, { recursive: true, mode: 0o700 });
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw busyError(bindingId, ' in this server');
    const run = (): Promise<T> => {
      acquired = true;
      return operation();
    };
    return await withFileStoreLock(root, run, remaining);
  } catch (error) {
    // Once the operation runs, a held lock is another one, such as the workflow store's own.
    if (acquired || !(error instanceof FileStoreLockHeldError)) throw error;
    const owner = error.owner ? ` (process ${String(error.owner.pid)} on ${error.owner.host})` : '';
    const busy = busyError(bindingId, owner, error);
    busy.message += ` If no Archon process holds it, remove ${error.path}.`;
    throw busy;
  } finally {
    finish();
  }
}

async function scheduleInstalled(
  config: TimerTriggerConfig,
  options: NativeScheduleOptions | undefined
): Promise<boolean> {
  return await macosNativeScheduleInstalled(timerScheduleId(config), options);
}

/** The valid binding at `<bindingId>.json`, or an error that says why there is none. */
export async function requireBinding(
  context: TriggerToolContext,
  bindingId: string
): Promise<{ path: string; config: TimerTriggerConfig }> {
  const path = bindingFilePath(context.bindingsDir, bindingId);
  const read = await readBinding(path, bindingId);
  if (read.kind === 'missing')
    throw new Error(`No binding '${bindingId}': ${path} does not exist.`);
  if (read.kind === 'invalid') throw new Error(`Binding file ${path} is invalid: ${read.reason}`);
  return { path, config: read.config };
}

function fireOutcome(binding: StartBindingInspection | undefined): {
  started: boolean;
  runId: string | null;
  reason: string | null;
} {
  const disposition = binding?.disposition;
  if (disposition?.status === 'admitted')
    return { started: true, runId: disposition.runId, reason: null };
  if (disposition)
    return {
      started: false,
      runId: null,
      reason: `The start was ${disposition.status}: ${disposition.blocker.kind} ${disposition.blocker.id} holds the binding's resource.`,
    };
  return {
    started: false,
    runId: null,
    reason: `Preparation is ${binding?.status ?? 'unknown'}${binding?.error ? `: ${binding.error}` : ''}.`,
  };
}

/** Start one run of a binding now, as `archon trigger fire --config <file>` does. */
export async function fireBinding(context: TriggerToolContext, bindingId: string) {
  const receipt = await withBindingLock(context, bindingId, async () => {
    const { path } = await requireBinding(context, bindingId);
    return await fireTimerBinding(context.host, path, context.dispatch, context.env);
  });
  if (!receipt) throw new Error('The start was accepted, but its receipt is not readable.');
  const binding = receipt.bindings.find(entry => entry.bindingId === bindingId);
  return {
    bindingId,
    receiptId: receipt.id,
    ...fireOutcome(binding),
    requestId: binding?.disposition?.requestId ?? null,
  };
}

/** Dotted paths of the values that differ between two JSON documents. */
function changedPaths(before: unknown, after: unknown, prefix = ''): string[] {
  const isObject = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null && !Array.isArray(value);
  if (!isObject(before) || !isObject(after))
    return JSON.stringify(before) === JSON.stringify(after) ? [] : [prefix || '(document)'];
  const keys = [...new Set([...Object.keys(before), ...Object.keys(after)])].sort();
  return keys.flatMap(key =>
    changedPaths(before[key], after[key], prefix ? `${prefix}.${key}` : key)
  );
}

/**
 * Writes the document, as the caller wrote it and not its parsed form with defaults
 * filled in, to a new temporary file beside `path`. Only `commit` replaces `path`.
 */
async function prepareBindingFile(
  path: string,
  document: unknown
): Promise<{ commit: () => Promise<void>; discard: () => Promise<void> }> {
  const temporary = `${path}.${randomUUID()}.tmp`;
  await writeFile(temporary, `${JSON.stringify(document, null, 2)}\n`, {
    encoding: 'utf8',
    flag: 'wx',
    mode: 0o600,
  });
  return {
    commit: () => rename(temporary, path),
    discard: () => unlink(temporary).catch(() => undefined),
  };
}

type ScheduleAction = 'installed' | 'unchanged' | 'replaced';

/**
 * Install the new document's LaunchAgent. An identical job stays loaded, so a change that
 * leaves the plist alone (inputs, workflow, resource) does not reload it or fire `runAtLoad`.
 * A job whose plist differs is removed and installed again, when it is still proved to be
 * this binding's own.
 */
async function applySchedule(
  context: TriggerToolContext,
  config: TimerTriggerConfig,
  path: string
): Promise<ScheduleAction> {
  const options = context.nativeSchedule;
  const wasInstalled = await scheduleInstalled(config, options);
  const id = timerScheduleId(config);
  try {
    await installTimerSchedule(context.host, config, path, options);
    return wasInstalled ? 'unchanged' : 'installed';
  } catch (error) {
    if (!(error instanceof NativeScheduleConflictError)) throw error;
    const jobs = await readOwnJobs(
      {
        configPath: resolve(path),
        archonHome: getArchonHome(),
        ids: new Set([id]),
        searchAll: false,
      },
      options
    );
    const conflict = jobs.find(job => job.id === id);
    if (!conflict)
      throw new UnprovedJobError(error.path, 'the conflicting plist is no longer present');
    await removeMacosNativeSchedule(conflict, options);
  }
  await installTimerSchedule(context.host, config, path, options);
  return 'replaced';
}

export class BindingScheduleError extends Error {
  constructor(
    message: string,
    readonly state: {
      bindingId: string;
      file: string;
      onDisk: string;
      installed: string;
      error: string;
    }
  ) {
    super(message);
    this.name = 'BindingScheduleError';
  }
}

async function installedState(
  context: TriggerToolContext,
  config: TimerTriggerConfig
): Promise<string> {
  try {
    return (await scheduleInstalled(config, context.nativeSchedule))
      ? 'A LaunchAgent for this binding is installed; it may be the old schedule.'
      : 'No LaunchAgent for this binding is installed.';
  } catch (error) {
    return `Unknown: ${error instanceof Error ? error.message : String(error)}`;
  }
}

const errorText = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/**
 * The installed jobs that the new document replaces: a new `sourceInstanceId` names a
 * different LaunchAgent, and the old one would keep firing this file. A valid previous
 * document names its job. Without one, every installed job that fires this file is an old
 * one. The job with the new document's own label is proved here too, because
 * `applySchedule` may replace it. Any of them without the proof refuses the whole call.
 */
async function readReplacedJobs(
  context: TriggerToolContext,
  path: string,
  before: ReadBinding,
  config: TimerTriggerConfig
): Promise<OwnJob[]> {
  const newId = timerScheduleId(config);
  const ids = new Set([newId]);
  if (before.kind === 'valid') ids.add(timerScheduleId(before.config));
  try {
    const jobs = await readOwnJobs(
      {
        configPath: resolve(path),
        archonHome: getArchonHome(),
        ids,
        searchAll: before.kind !== 'valid',
      },
      context.nativeSchedule
    );
    return jobs.filter(job => job.id !== newId);
  } catch (error) {
    throw new Error(`Binding file ${path}: nothing was changed. ${errorText(error)}`, {
      cause: error,
    });
  }
}

/** How a message names an old job: by its document when that is known, else by its label. */
function jobName(before: ReadBinding, job: OwnJob): string {
  return before.kind === 'valid'
    ? "The previous document's schedule"
    : `The old LaunchAgent ${macosTriggerJobLabel(job.id)}`;
}

/**
 * Put removed jobs back, each from its own plist byte for byte: it keeps the PATH and
 * program arguments of the shell that installed it. The text says whether each one did.
 */
async function restoreJobs(
  context: TriggerToolContext,
  before: ReadBinding,
  jobs: readonly OwnJob[]
): Promise<string> {
  const results: string[] = [];
  for (const job of jobs) {
    try {
      await restoreMacosNativeSchedulePlist(job.id, job.plist, context.nativeSchedule);
      results.push(`${jobName(before, job)} is installed again, from its saved plist.`);
    } catch (error) {
      results.push(`${jobName(before, job)} is NOT installed: ${errorText(error)}`);
    }
  }
  return results.join(' ');
}

/** Remove every replaced job. When one stays, the ones already removed go back. */
async function removeReplacedJobs(
  context: TriggerToolContext,
  before: ReadBinding,
  jobs: readonly OwnJob[]
): Promise<void> {
  for (const [index, job] of jobs.entries()) {
    try {
      await removeMacosNativeSchedule(job, context.nativeSchedule);
    } catch (error) {
      const name =
        before.kind === 'valid'
          ? `The schedule of the previous document (sourceInstanceId '${before.config.sourceInstanceId}')`
          : jobName(before, job);
      const count = error instanceof UnloadedJobError ? index + 1 : index;
      const restored = await restoreJobs(context, before, jobs.slice(0, count));
      throw new Error(
        `${name} could not be removed cleanly, so nothing was written: ${errorText(error)}${restored && ` ${restored}`}`,
        { cause: error }
      );
    }
  }
}

const UNWRITTEN_FILE: Record<ReadBinding['kind'], string> = {
  valid: 'The previous binding document, unchanged.',
  invalid: 'The previous invalid file, unchanged.',
  missing: 'No binding file.',
};

/**
 * Replace the binding file with the prepared document, and return the jobs it replaced.
 * They are proved before anything changes, and removed before the write: once the new
 * document replaces the file, nothing records them. The document is already on disk beside
 * the file. A replacement at an earlier path or a failed rename triggers rollback.
 */
async function commitDocument(
  context: TriggerToolContext,
  bindingId: string,
  path: string,
  document: unknown,
  before: ReadBinding,
  config: TimerTriggerConfig
): Promise<OwnJob[]> {
  const replaced = await readReplacedJobs(context, path, before, config);
  await mkdir(context.bindingsDir, { recursive: true, mode: 0o700 });
  const prepared = await prepareBindingFile(path, document);
  try {
    await removeReplacedJobs(context, before, replaced);
    try {
      // Another writer could have filled an earlier slot during a later bootout.
      for (const job of replaced) await assertPlistAbsent(job.path);
      await prepared.commit();
    } catch (error) {
      if (replaced.length === 0) throw error;
      const installed = await restoreJobs(context, before, replaced);
      const message = errorText(error);
      throw new BindingScheduleError(
        `Binding file ${path} was not written: ${message} ${installed}`,
        {
          bindingId,
          file: path,
          onDisk: UNWRITTEN_FILE[before.kind],
          installed,
          error: message,
        }
      );
    }
    return replaced;
  } finally {
    await prepared.discard();
  }
}

async function writeAndSchedule(
  context: TriggerToolContext,
  bindingId: string,
  document: unknown,
  config: TimerTriggerConfig
) {
  const path = bindingFilePath(context.bindingsDir, bindingId);
  const before = await readBinding(path, bindingId);
  const replaced = await commitDocument(context, bindingId, path, document, before, config);
  const changes =
    before.kind === 'valid'
      ? changedPaths(before.config, config)
      : [
          before.kind === 'missing' ? '(new binding)' : '(replaced an invalid file)',
          ...replaced.map(job => `(removed the old LaunchAgent ${macosTriggerJobLabel(job.id)})`),
        ];
  let schedule: ScheduleAction;
  try {
    schedule = await applySchedule(context, config, path);
  } catch (error) {
    const message = errorText(error);
    const installed = await installedState(context, config);
    throw new BindingScheduleError(
      `Binding file ${path} was written, but its schedule was not installed: ${message} ${installed}`,
      { bindingId, file: path, onDisk: 'The new binding document.', installed, error: message }
    );
  }
  return { bindingId, file: path, created: before.kind === 'missing', changes, schedule };
}

/**
 * Validate and write one binding, then put its schedule in place. Validation, the run-as
 * user and the launchd session are checked before the write, so a refusal writes nothing.
 * The read, the write and the schedule change hold the binding's lock. A schedule failure
 * after the write is a `BindingScheduleError` that says what is on disk and what is installed.
 */
export async function setBinding(
  context: TriggerToolContext,
  bindingId: string,
  document: unknown
) {
  bindingFilePath(context.bindingsDir, bindingId);
  const config = validateBindingDocument(document);
  if (config.binding.bindingId !== bindingId)
    throw new Error(
      `The document's binding.bindingId '${config.binding.bindingId}' differs from the target '${bindingId}'.`
    );
  await assertKnownRunAsUser(context.host, config);
  await assertMacosLaunchdSession(context.nativeSchedule);
  return await withBindingLock(context, bindingId, () =>
    writeAndSchedule(context, bindingId, document, config)
  );
}

/** Remove one binding's LaunchAgent, then its file. A failed removal keeps the file. */
export async function removeBinding(context: TriggerToolContext, bindingId: string) {
  return await withBindingLock(context, bindingId, async () => {
    const { path, config } = await requireBinding(context, bindingId);
    if (await scheduleInstalled(config, context.nativeSchedule))
      await assertMacosLaunchdSession(context.nativeSchedule);
    const scheduleRemoved = await removeTimerSchedule(config, context.nativeSchedule);
    await unlink(path);
    return { bindingId, file: path, scheduleRemoved, fileRemoved: true };
  });
}
