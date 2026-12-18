import type { ProviderRegistry } from '@archon/provider-contract';
import { getArchonEnvNames, getWorkflowFolderSearchPaths } from '@archon/paths';
import { join, relative } from 'node:path';
import { loadScopeDirectory } from './load-dir';

/** List authored files before scope overrides, include expansion or installed pack resolution. */
export async function listProjectWorkflowFiles(cwd: string, providers: ProviderRegistry) {
  const [folder] = getWorkflowFolderSearchPaths();
  const root = join(cwd, folder);
  const { workflows, errors } = await loadScopeDirectory(
    { providers, configuredEnvNames: getArchonEnvNames(cwd) },
    root,
    root,
    'project'
  );
  const files = [];
  for (const { filePath, workflow } of workflows.values()) {
    if (filePath !== undefined)
      files.push({ workflowName: workflow.name, path: relative(cwd, filePath) });
  }
  return { files, errors };
}
