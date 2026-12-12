import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import { execFile } from 'child_process';
import { promisify } from 'util';

const execFileAsync = promisify(execFile);

export type GitHubRepo = {
  id: number;
  name: string;
  full_name: string;
  private: boolean;
  html_url: string;
  clone_url: string;
  ssh_url: string;
  default_branch: string;
  description: string | null;
  updated_at: string;
  language: string | null;
  owner: { login: string };
};

const API = 'https://api.github.com';
export const GITHUB_REPO_SCOPES = ['read:user', 'user:email', 'repo'] as const;

function headers(token: string): Record<string, string> {
  return {
    Authorization: `Bearer ${token}`,
    Accept: 'application/vnd.github+json',
    'User-Agent': 'Astrelium',
    'X-GitHub-Api-Version': '2022-11-28'
  };
}

async function gh<T>(token: string, pathname: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`${API}${pathname}`, {
    ...init,
    headers: {
      ...headers(token),
      ...(init?.headers || {})
    }
  });
  if (!res.ok) {
    const body = await res.text();
    throw new Error(`GitHub ${res.status}: ${body.slice(0, 300)}`);
  }
  if (res.status === 204) return undefined as T;
  return (await res.json()) as T;
}

export class GitHubReposService {
  constructor(private readonly getToken: () => Promise<string | undefined>) {}

  private async token() {
    const token = await this.getToken();
    if (!token) throw new Error('Sign in with GitHub first (Astrelium: Sign In → Continue with GitHub)');
    return token;
  }

  async listRepos(opts?: { type?: 'all' | 'owner' | 'public' | 'private'; perPage?: number }) {
    const token = await this.token();
    const type = opts?.type || 'owner';
    const perPage = opts?.perPage || 50;
    return gh<GitHubRepo[]>(
      token,
      `/user/repos?sort=updated&per_page=${perPage}&affiliation=owner,collaborator&type=${type}`
    );
  }

  async createRepo(payload: {
    name: string;
    description?: string;
    private?: boolean;
    autoInit?: boolean;
  }) {
    const token = await this.token();
    const name = payload.name.trim().replace(/\s+/g, '-');
    if (!name) throw new Error('Repository name required');
    return gh<GitHubRepo>(token, '/user/repos', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name,
        description: payload.description || '',
        private: Boolean(payload.private),
        auto_init: payload.autoInit !== false
      })
    });
  }

  async getRepo(owner: string, repo: string) {
    const token = await this.token();
    return gh<GitHubRepo>(token, `/repos/${owner}/${repo}`);
  }

  /**
   * Clone into parentDir/repoName and optionally open the folder.
   */
  async cloneRepo(repo: GitHubRepo, parentDir: string, openAfter = true) {
    const token = await this.token();
    if (!fs.existsSync(parentDir)) {
      fs.mkdirSync(parentDir, { recursive: true });
    }
    const target = path.join(parentDir, repo.name);
    if (fs.existsSync(target)) {
      throw new Error(`Folder already exists: ${target}`);
    }

    const authUrl = repo.clone_url.replace(
      'https://',
      `https://x-access-token:${encodeURIComponent(token)}@`
    );

    await execFileAsync('git', ['clone', authUrl, target], {
      windowsHide: true,
      timeout: 10 * 60 * 1000,
      maxBuffer: 10 * 1024 * 1024
    });

    if (openAfter) {
      const uri = vscode.Uri.file(target);
      await vscode.commands.executeCommand('vscode.openFolder', uri, true);
    }
    return target;
  }

  async openInBrowser(repo: GitHubRepo) {
    await vscode.env.openExternal(vscode.Uri.parse(repo.html_url));
  }
}
