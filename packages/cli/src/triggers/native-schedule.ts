import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import { access, link, lstat, mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { promisify } from 'node:util';
import {
  macosLaunchAgentsDirectory,
  macosTriggerJobLabel as jobLabel,
} from '@archon/core/workflows/timer-bindings';
import { type TimerCalendar, timerCalendarSchema } from '@archon/workflows/schemas/resource-start';
import {
  assertSamePlist,
  type PlistSnapshot,
  removeMatchingPlist,
  UnloadedJobError,
} from './launch-agent-file';

export interface NativeScheduleConfig {
  id: string;
  programArguments: readonly [string, ...string[]];
  workingDirectory: string;
  archonHome: string;
  /** The installing shell's PATH; launchd's default PATH lacks bun, gh, and provider CLIs. */
  path: string;
  /** A fixed interval (`StartInterval`) or local clock times (`StartCalendarInterval`). */
  schedule:
    | { intervalSeconds: number; runAtLoad: boolean }
    | { calendar: TimerCalendar; runAtLoad: boolean };
}

export interface RenderedMacosLaunchAgent {
  label: string;
  plist: string;
}

export interface NativeScheduleOptions {
  platform?: NodeJS.Platform;
  uid?: number;
  launchAgentsDirectory?: string;
  runCommand?: (executable: string, args: readonly string[]) => Promise<void>;
}

const execFileAsync = promisify(execFile);

function escapeXml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}

function assertAbsolute(name: string, value: string): void {
  if (!isAbsolute(value)) {
    throw new Error(`${name} must be an absolute path`);
  }
}

function renderIntervalStart(intervalSeconds: number): string {
  if (!Number.isSafeInteger(intervalSeconds) || intervalSeconds <= 0) {
    throw new Error('Native schedule intervalSeconds must be a positive integer');
  }
  return `    <key>StartInterval</key>
    <integer>${String(intervalSeconds)}</integer>`;
}

/** launchd's own key names; an omitted key matches every value. */
const CALENDAR_KEYS = [
  ['hour', 'Hour'],
  ['minute', 'Minute'],
  ['weekday', 'Weekday'],
  ['day', 'Day'],
] as const;

function renderCalendarStart(calendar: TimerCalendar): string {
  const parsed = timerCalendarSchema.safeParse(calendar);
  if (!parsed.success) {
    throw new Error(
      `Native schedule calendar is invalid: ${parsed.error.issues.map(issue => `${issue.path.join('.')} ${issue.message}`).join('; ')}`
    );
  }
  const entries = parsed.data.map(entry => {
    const keys = CALENDAR_KEYS.flatMap(([field, key]) => {
      const value = entry[field];
      return value === undefined
        ? []
        : [`        <key>${key}</key>\n        <integer>${String(value)}</integer>`];
    });
    return `      <dict>\n${keys.join('\n')}\n      </dict>`;
  });
  return `    <key>StartCalendarInterval</key>
    <array>
${entries.join('\n')}
    </array>`;
}

export function renderMacosLaunchAgent(config: NativeScheduleConfig): RenderedMacosLaunchAgent {
  const label = jobLabel(config.id);
  const [executable, ...args] = config.programArguments;
  assertAbsolute('Native schedule executable', executable);
  assertAbsolute('Native schedule working directory', config.workingDirectory);
  assertAbsolute('Native schedule ARCHON_HOME', config.archonHome);

  if (config.path.length === 0) {
    throw new Error('Native schedule PATH must not be empty');
  }
  if (config.programArguments.some(argument => argument.length === 0)) {
    throw new Error('Native schedule program arguments must not be empty');
  }
  const start =
    'calendar' in config.schedule
      ? renderCalendarStart(config.schedule.calendar)
      : renderIntervalStart(config.schedule.intervalSeconds);
  if (typeof config.schedule.runAtLoad !== 'boolean') {
    throw new Error('Native schedule runAtLoad must be a boolean');
  }

  const programArguments = [executable, ...args]
    .map(argument => `      <string>${escapeXml(argument)}</string>`)
    .join('\n');

  return {
    label,
    plist: `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
  <dict>
    <key>Label</key>
    <string>${escapeXml(label)}</string>
    <key>ProgramArguments</key>
    <array>
${programArguments}
    </array>
    <key>WorkingDirectory</key>
    <string>${escapeXml(config.workingDirectory)}</string>
    <key>EnvironmentVariables</key>
    <dict>
      <key>ARCHON_HOME</key>
      <string>${escapeXml(config.archonHome)}</string>
      <key>PATH</key>
      <string>${escapeXml(config.path)}</string>
    </dict>
${start}
    <key>RunAtLoad</key>
    <${config.schedule.runAtLoad ? 'true' : 'false'}/>
  </dict>
</plist>
`,
  };
}

function resolveRuntime(options: NativeScheduleOptions): {
  directory: string;
  domain: string;
  runCommand: NonNullable<NativeScheduleOptions['runCommand']>;
} {
  const directory = macosLaunchAgentsDirectory(options);
  const uid = options.uid ?? process.getuid?.();
  if (uid === undefined) {
    throw new Error('Cannot determine the macOS user launchd domain');
  }

  return {
    directory,
    domain: `gui/${String(uid)}`,
    runCommand:
      options.runCommand ??
      (async (executable, args): Promise<void> => {
        await execFileAsync(executable, [...args]);
      }),
  };
}

/** The installed job differs from the one rendered now, often because PATH changed. */
export class NativeScheduleConflictError extends Error {
  constructor(readonly path: string) {
    super(
      `Refusing to replace an existing native schedule with different configuration: ${path}. ` +
        "The job records the installing shell's PATH, so a different PATH or an upgrade changes it. " +
        'Remove it (`archon trigger schedule remove`, or `archon workflow wake schedule remove` for the wake schedule), ' +
        'then install it again from the shell whose PATH the job should use.'
    );
    this.name = 'NativeScheduleConflictError';
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function writeOwnedConfiguration(
  path: string,
  contents: string,
  existing: 'verify' | 'refuse'
): Promise<PlistSnapshot | undefined> {
  if (existing === 'verify') {
    try {
      if ((await readFile(path, 'utf8')) !== contents) throw new NativeScheduleConflictError(path);
      return undefined;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }

  const temporaryPath = `${path}.${crypto.randomUUID()}.tmp`;
  await writeFile(temporaryPath, contents, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
  try {
    const { dev, ino } = await lstat(temporaryPath, { bigint: true });
    await link(temporaryPath, path);
    return { path, dev, ino, plist: contents };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    if (existing === 'refuse')
      throw new Error(`Another file now occupies ${path}. Left it in place.`, { cause: error });
    if ((await readFile(path, 'utf8')) !== contents) throw new NativeScheduleConflictError(path);
    return undefined;
  } finally {
    await unlink(temporaryPath).catch(() => undefined);
  }
}

export async function installMacosNativeSchedule(
  config: NativeScheduleConfig,
  options: NativeScheduleOptions = {}
): Promise<string> {
  const rendered = renderMacosLaunchAgent(config);
  return await installPlist(rendered.label, rendered.plist, resolveRuntime(options), 'verify');
}

/** Install checks an identical job. Rollback must never adopt another writer's file. */
async function installPlist(
  label: string,
  plist: string,
  runtime: ReturnType<typeof resolveRuntime>,
  existing: 'verify' | 'refuse'
): Promise<string> {
  await mkdir(runtime.directory, { recursive: true, mode: 0o700 });
  const path = join(runtime.directory, `${label}.plist`);
  const created = await writeOwnedConfiguration(path, plist, existing);
  if (!created) {
    await runtime.runCommand('/bin/launchctl', ['print', `${runtime.domain}/${label}`]);
    return path;
  }

  await assertSamePlist(created);
  try {
    await runtime.runCommand('/bin/launchctl', ['bootstrap', runtime.domain, path]);
  } catch (error) {
    // A failed rollback bootstrap must not delete a file installed in the meantime.
    try {
      await removeMatchingPlist(created);
    } catch (cleanupError) {
      throw new Error(`${errorMessage(error)} ${errorMessage(cleanupError)}`, { cause: error });
    }
    throw error;
  }
  await assertSamePlist(created);
  return path;
}

/** The installed plist of schedule `id`, byte for byte, or null when none is installed. */
export async function readMacosNativeSchedulePlist(
  id: string,
  options: NativeScheduleOptions = {}
): Promise<string | null> {
  const runtime = resolveRuntime(options);
  try {
    return await readFile(join(runtime.directory, `${jobLabel(id)}.plist`), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

/**
 * Put back a plist that `readMacosNativeSchedulePlist` read, byte for byte, and bootstrap
 * it. It keeps the PATH and program arguments of the shell that first installed the job,
 * which the process restoring it may not share.
 */
export async function restoreMacosNativeSchedulePlist(
  id: string,
  plist: string,
  options: NativeScheduleOptions = {}
): Promise<string> {
  return await installPlist(jobLabel(id), plist, resolveRuntime(options), 'refuse');
}

export async function removeMacosNativeSchedule(
  schedule: string | (PlistSnapshot & { id: string }),
  options: NativeScheduleOptions = {}
): Promise<boolean> {
  const label = jobLabel(typeof schedule === 'string' ? schedule : schedule.id);
  const runtime = resolveRuntime(options);
  const path = join(runtime.directory, `${label}.plist`);
  if (typeof schedule !== 'string') {
    if (schedule.path !== path) throw new Error(`Wrong LaunchAgent path for ${label}`);
    // A service target cannot be redirected by changing the plist while launchctl runs.
    let unloaded = false;
    try {
      await removeMatchingPlist(schedule, async () => {
        await runtime.runCommand('/bin/launchctl', ['bootout', `${runtime.domain}/${label}`]);
        unloaded = true;
      });
    } catch (cause) {
      if (unloaded) throw new UnloadedJobError(path, cause);
      throw cause;
    }
    return true;
  }
  try {
    await access(path, constants.F_OK);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }

  await runtime.runCommand('/bin/launchctl', ['bootout', runtime.domain, path]);
  await unlink(path);
  return true;
}

/**
 * Refuse when this user's launchd GUI domain is missing. Every install and remove targets
 * `gui/<uid>`, which exists only while the user has a login session on the Mac; a process
 * started over SSH with no one logged in finds no such domain. The check reads launchctl's
 * exit status, not its text.
 */
export async function assertMacosLaunchdSession(
  options: NativeScheduleOptions = {}
): Promise<void> {
  const runtime = resolveRuntime(options);
  try {
    await runtime.runCommand('/bin/launchctl', ['print', runtime.domain]);
  } catch (error) {
    throw new Error(
      `The launchd GUI domain ${runtime.domain} is not available, so no schedule can be installed or removed. ` +
        'It exists only while this user is logged in to the Mac. Log in at the Mac (or through Screen Sharing), then try again.',
      { cause: error }
    );
  }
}
