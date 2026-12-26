/**
 * Proves which installed LaunchAgents belong to one binding, before set_binding removes or
 * replaces them. launchd itself records no owner, so the proof is read from the job's plist:
 * its label, its ARCHON_HOME and the binding file it fires. No error here shows any of the
 * plist's content, because a job of another tool can hold a secret in its arguments.
 */
import { lstat, readdir, readFile, realpath, stat } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, parse, sep } from 'node:path';
import {
  macosLaunchAgentsDirectory,
  macosTriggerJobLabel,
  MACOS_TRIGGER_JOB_LABEL_PREFIX,
} from '@archon/core/workflows/timer-bindings';
import { type PlistSnapshot, readPlistSnapshot } from '../triggers/launch-agent-file';
import type { NativeScheduleOptions } from '../triggers/native-schedule';
import { cliProgramArguments } from '../utils/cli-program-arguments';

/** The schedule id and the exact file that proved the binding owns this job. */
export interface OwnJob extends PlistSnapshot {
  id: string;
}

/** An installed job that is not proved to be the binding's own. It must stay as it is. */
export class UnprovedJobError extends Error {
  constructor(path: string, reason: string) {
    super(
      `LaunchAgent ${path} is not proved to be this binding's own job: ${reason}. ` +
        'Check that plist. If it is an old job of this binding, unload and delete it by hand, then try again.'
    );
    this.name = 'UnprovedJobError';
  }
}

const PLIST = '.plist';
/** `timerScheduleId` returns a SHA-256 in hex. */
const SCHEDULE_ID = /^[0-9a-f]{64}$/;

const raw = String.raw;
const TEXT = raw`<string>([^<]*)</string>`;
const NUMBER = raw`<integer>\d+</integer>`;
const CALENDAR_ENTRY = raw`<dict>(?:\s*<key>(?:Hour|Minute|Weekday|Day)</key>\s*${NUMBER})*\s*</dict>`;
/**
 * A whole plist in a form that `renderMacosLaunchAgent` writes, and nothing else: another
 * key, a comment or an attribute could change what launchd runs. Older versions wrote no PATH.
 */
const ARCHON_PLIST = new RegExp(
  [
    raw`^<\?xml[^>]*\?>`,
    '<!DOCTYPE[^>[]*>',
    raw`<plist version="1\.0">`,
    '<dict>',
    raw`<key>Label</key>\s*${TEXT}`,
    raw`<key>ProgramArguments</key>\s*<array>((?:\s*<string>[^<]*</string>)+)\s*</array>`,
    raw`<key>WorkingDirectory</key>\s*${TEXT}`,
    raw`<key>EnvironmentVariables</key>\s*<dict>\s*<key>ARCHON_HOME</key>\s*${TEXT}`,
    raw`(?:<key>PATH</key>\s*<string>[^<]*</string>\s*)?</dict>`,
    raw`(?:<key>StartInterval</key>\s*${NUMBER}|<key>StartCalendarInterval</key>\s*<array>(?:\s*${CALENDAR_ENTRY})+\s*</array>)`,
    raw`<key>RunAtLoad</key>\s*<(?:true|false)/>`,
    raw`</dict>\s*</plist>\s*$`,
  ].join(raw`\s*`)
);
const UNKNOWN_ENTITY = /&(?!(?:amp|lt|gt|quot|apos);)/;

/** The reverse of the escapes that `renderMacosLaunchAgent` writes. */
function unescapeXml(value: string): string {
  return value
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&quot;', '"')
    .replaceAll('&apos;', "'")
    .replaceAll('&amp;', '&');
}

interface ParsedJob {
  label: string;
  command: string[];
  workingDirectory: string;
  archonHome: string;
}

function parseJob(plist: string): ParsedJob | undefined {
  const match = ARCHON_PLIST.exec(plist);
  if (!match || UNKNOWN_ENTITY.test(plist)) return undefined;
  const [, label = '', list = '', workingDirectory = '', archonHome = ''] = match;
  return {
    label: unescapeXml(label),
    command: [...list.matchAll(/<string>([^<]*)<\/string>/g)].map(item =>
      unescapeXml(item[1] ?? '')
    ),
    workingDirectory: unescapeXml(workingDirectory),
    archonHome: unescapeXml(archonHome),
  };
}

/**
 * Resolve the parent, since the binding file itself can be gone. Bun's realpath and
 * path.resolve both collapse link/.. before following the link. Resolve each directory
 * before taking its parent, just as the job does after changing to WorkingDirectory.
 */
async function canonicalFile(file: string, workingDirectory = ''): Promise<string | undefined> {
  if (!isAbsolute(file) && !isAbsolute(workingDirectory)) return undefined;
  if (file.endsWith('/')) return undefined;
  const path = isAbsolute(file) ? file : `${workingDirectory}${sep}${file}`;
  try {
    const { root, dir, base } = parse(path);
    if (!(await stat(dir)).isDirectory()) return undefined;
    let directory = root;
    for (const part of dir.slice(root.length).split(sep)) {
      directory = part === '..' ? dirname(await realpath(directory)) : join(directory, part);
    }
    return join(await realpath(directory), base);
  } catch {
    return undefined;
  }
}

/**
 * Whether `script` is Archon's CLI: this process's own, or the `archon` command of an
 * `@archon/cli` package, such as another checkout's. Its path alone proves nothing, because
 * other repositories have a `packages/cli/src/cli.ts` too.
 */
async function isArchonScript(script: string): Promise<boolean> {
  if (script === cliProgramArguments()[1]) return true;
  try {
    const file = await realpath(script);
    const root = file.slice(0, -'/src/cli.ts'.length);
    if (join(root, 'src', 'cli.ts') !== file) return false;
    const manifest = JSON.parse(await readFile(join(root, 'package.json'), 'utf8')) as {
      name?: unknown;
      bin?: { archon?: unknown };
    } | null;
    return manifest?.name === '@archon/cli' && manifest.bin?.archon === './src/cli.ts';
  } catch {
    // A script or package that cannot be read proves nothing.
    return false;
  }
}

/**
 * Whether the command before `trigger fire` is Archon's CLI. Bun's own path does not count,
 * so a Bun upgrade changes nothing. A compiled binary counts only when it is this process's
 * own: its name is no proof, and nothing on the machine ties another file to a release.
 */
async function isArchonCli(prefix: readonly string[], workingDirectory: string): Promise<boolean> {
  const [executable = '', script] = prefix;
  if (prefix.length === 1)
    return cliProgramArguments().length === 1 && executable === process.execPath;
  if (prefix.length !== 2 || script === undefined || basename(executable) !== 'bun') return false;
  const file = await canonicalFile(script, workingDirectory);
  return file !== undefined && (await isArchonScript(file));
}

/** What the lookup needs to know about the binding that set_binding is about to write. */
export interface BindingJobs {
  /** Absolute path of the binding file. */
  configPath: string;
  archonHome: string;
  /** Schedule ids of the documents that are known. A job with such a label must be proved. */
  ids: ReadonlySet<string>;
  /**
   * Also look for jobs of unknown documents that fire the file. Needed when the file is
   * invalid or gone, because then nothing else names its old job.
   */
  searchAll: boolean;
}

/** Why `job` is not proved to be the binding's own, or undefined when it is. */
async function missingProof(
  job: ParsedJob,
  id: string,
  binding: BindingJobs,
  firesFile: (argument: string | undefined) => Promise<boolean>
): Promise<string | undefined> {
  if (job.label !== macosTriggerJobLabel(id)) return 'its Label differs from its file name';
  if (!binding.ids.has(id) && !SCHEDULE_ID.test(id)) return 'its Label is not one of a binding';
  if (job.archonHome !== binding.archonHome) return 'it has another ARCHON_HOME';
  const [trigger, fire, config, file] = job.command.slice(-4);
  if (trigger !== 'trigger' || fire !== 'fire' || config !== '--config' || !(await firesFile(file)))
    return 'its command is not a `trigger fire` of this binding file';
  if (!(await isArchonCli(job.command.slice(0, -4), job.workingDirectory)))
    return "its program is not proved to be Archon's CLI";
  return undefined;
}

/** A dangling link occupies the path too. The read below must refuse it. */
async function jobFileExists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (code === 'ENOENT') return false;
    throw new UnprovedJobError(path, `it cannot be checked (${code ?? 'unknown error'})`);
  }
}

function isJobFile(file: string): boolean {
  return file.startsWith(MACOS_TRIGGER_JOB_LABEL_PREFIX) && file.endsWith(PLIST);
}

async function listedJobFiles(directory: string): Promise<string[]> {
  try {
    return (await readdir(directory)).filter(file => isJobFile(file.toLowerCase()));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}

/** Probe the same paths install and remove use. Directory entries can differ in case. */
async function jobFiles(directory: string, binding: BindingJobs): Promise<string[]> {
  const files = new Set<string>();
  for (const id of binding.ids) {
    const file = `${macosTriggerJobLabel(id)}${PLIST}`;
    if (await jobFileExists(join(directory, file))) files.add(file);
  }
  if (!binding.searchAll) return [...files];
  for (const entry of await listedJobFiles(directory)) {
    // Only the filesystem can say whether the lower-case schedule path exists.
    const file = entry.toLowerCase();
    if (entry === file || (await jobFileExists(join(directory, file)))) files.add(file);
    else if (isJobFile(entry)) files.add(entry);
  }
  return [...files].sort();
}

/**
 * The installed jobs of one binding, each proved to be its own. Throws an `UnprovedJobError`
 * for a job that has one of the known labels or fires the binding file but lacks the proof,
 * and for one that cannot be read or parsed, because it may be the job in question. Reads only.
 */
export async function readOwnJobs(
  binding: BindingJobs,
  options?: NativeScheduleOptions
): Promise<OwnJob[]> {
  const directory = macosLaunchAgentsDirectory(options);
  const files = await jobFiles(directory, binding);
  if (files.length === 0) return [];
  const target = await canonicalFile(binding.configPath);
  if (!target) throw new Error(`Cannot resolve the binding folder of ${binding.configPath}.`);
  const jobs: OwnJob[] = [];
  for (const file of files) {
    const id = file.slice(MACOS_TRIGGER_JOB_LABEL_PREFIX.length, -PLIST.length);
    const path = join(directory, file);
    let snapshot: PlistSnapshot;
    try {
      snapshot = await readPlistSnapshot(path);
    } catch (error) {
      const { code } = error as NodeJS.ErrnoException;
      throw new UnprovedJobError(path, `it cannot be read (${code ?? 'unknown error'})`);
    }
    const job = parseJob(snapshot.plist);
    if (!job) throw new UnprovedJobError(path, 'it is not a plist in the form Archon writes');
    const firesFile = async (argument: string | undefined): Promise<boolean> =>
      argument !== undefined &&
      basename(argument) === basename(target) &&
      (await canonicalFile(argument, job.workingDirectory)) === target;
    if (!binding.ids.has(id)) {
      const matches = await Promise.all(job.command.map(firesFile));
      if (!matches.includes(true)) continue;
    }
    const missing = await missingProof(job, id, binding, firesFile);
    if (missing !== undefined) throw new UnprovedJobError(path, missing);
    jobs.push({ id, ...snapshot });
  }
  return jobs;
}
