import * as vscode from 'vscode';
import * as path from 'path';
import { GitHubRepo, GitHubReposService } from './GitHubRepos';

function fmtRepo(r: GitHubRepo) {
  const vis = r.private ? 'private' : 'public';
  const lang = r.language ? ` · ${r.language}` : '';
  return {
    label: `$(repo) ${r.full_name}`,
    description: `${vis}${lang}`,
    detail: r.description || r.html_url,
    repo: r
  };
}

export async function manageGitHubRepos(service: GitHubReposService) {
  const pick = await vscode.window.showQuickPick(
    [
      { label: '$(repo) Browse my repositories', id: 'list' as const },
      { label: '$(add) Create new repository', id: 'create' as const },
      { label: '$(cloud-download) Clone repository by name', id: 'clone-name' as const },
      { label: '$(link-external) Open GitHub in browser', id: 'web' as const }
    ],
    { title: 'Astrelium · GitHub Repos', placeHolder: 'Manage GitHub repositories' }
  );
  if (!pick) return;

  if (pick.id === 'list') return browseRepos(service);
  if (pick.id === 'create') return createRepoFlow(service);
  if (pick.id === 'clone-name') return cloneByNameFlow(service);
  if (pick.id === 'web') {
    await vscode.env.openExternal(vscode.Uri.parse('https://github.com'));
  }
}

async function browseRepos(service: GitHubReposService) {
  const repos = await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: 'Loading GitHub repositories…' },
    () => service.listRepos()
  );

  if (!repos.length) {
    vscode.window.showInformationMessage('No repositories found on this GitHub account.');
    return;
  }

  const item = await vscode.window.showQuickPick(repos.map(fmtRepo), {
    title: 'Your GitHub repositories',
    matchOnDescription: true,
    matchOnDetail: true,
    placeHolder: 'Select a repository'
  });
  if (!item) return;

  const action = await vscode.window.showQuickPick(
    [
      { label: '$(cloud-download) Clone & open', id: 'clone' as const },
      { label: '$(link-external) Open on GitHub', id: 'open' as const },
      { label: '$(copy) Copy clone URL', id: 'copy' as const }
    ],
    { title: item.repo.full_name }
  );
  if (!action) return;

  if (action.id === 'open') {
    await service.openInBrowser(item.repo);
    return;
  }
  if (action.id === 'copy') {
    await vscode.env.clipboard.writeText(item.repo.clone_url);
    vscode.window.showInformationMessage('Clone URL copied');
    return;
  }
  if (action.id === 'clone') {
    await cloneFlow(service, item.repo);
  }
}

async function cloneFlow(service: GitHubReposService, repo: GitHubRepo) {
  const folders = await vscode.window.showOpenDialog({
    canSelectFiles: false,
    canSelectFolders: true,
    canSelectMany: false,
    openLabel: 'Clone here',
    title: `Choose folder to clone ${repo.full_name}`
  });
  if (!folders?.[0]) return;

  const parentDir = folders[0].fsPath;
  try {
    const target = await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: `Cloning ${repo.full_name}…`,
        cancellable: false
      },
      () => service.cloneRepo(repo, parentDir, true)
    );
    vscode.window.showInformationMessage(`Cloned to ${target}`);
  } catch (error) {
    vscode.window.showErrorMessage(error instanceof Error ? error.message : String(error));
  }
}

async function createRepoFlow(service: GitHubReposService) {
  const name = await vscode.window.showInputBox({
    title: 'Create GitHub repository',
    prompt: 'Repository name',
    placeHolder: 'my-project',
    validateInput: (v) => (!v.trim() ? 'Name required' : null)
  });
  if (!name) return;

  const description = await vscode.window.showInputBox({
    title: 'Description (optional)',
    prompt: 'Short description',
    placeHolder: 'What this repo is about'
  });

  const visibility = await vscode.window.showQuickPick(
    [
      { label: 'Private', value: true },
      { label: 'Public', value: false }
    ],
    { title: 'Visibility' }
  );
  if (!visibility) return;

  try {
    const repo = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: 'Creating repository…' },
      () =>
        service.createRepo({
          name,
          description: description || undefined,
          private: visibility.value,
          autoInit: true
        })
    );

    const next = await vscode.window.showInformationMessage(
      `Created ${repo.full_name}`,
      'Clone & open',
      'Open on GitHub'
    );
    if (next === 'Open on GitHub') await service.openInBrowser(repo);
    if (next === 'Clone & open') await cloneFlow(service, repo);
  } catch (error) {
    vscode.window.showErrorMessage(error instanceof Error ? error.message : String(error));
  }
}

async function cloneByNameFlow(service: GitHubReposService) {
  const input = await vscode.window.showInputBox({
    title: 'Clone GitHub repository',
    prompt: 'owner/repo or full https URL',
    placeHolder: 'octocat/Hello-World'
  });
  if (!input) return;

  let owner = '';
  let name = '';
  const trimmed = input.trim().replace(/\.git$/, '');
  const urlMatch = trimmed.match(/github\.com[/:]([^/]+)\/([^/]+)/i);
  if (urlMatch) {
    owner = urlMatch[1];
    name = urlMatch[2];
  } else if (trimmed.includes('/')) {
    [owner, name] = trimmed.split('/');
  } else {
    vscode.window.showErrorMessage('Use owner/repo format');
    return;
  }

  try {
    const repo = await service.getRepo(owner, name);
    await cloneFlow(service, repo);
  } catch (error) {
    vscode.window.showErrorMessage(error instanceof Error ? error.message : String(error));
  }
}

export function defaultCloneParent(): string | undefined {
  const folder = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  if (!folder) return undefined;
  return path.dirname(folder);
}
