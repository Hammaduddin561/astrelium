import * as vscode from 'vscode';
import { MemoryIndex } from './index';

function workspaceRoot(): string | undefined {
  return vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
}

function getMemory(): MemoryIndex {
  const root = workspaceRoot();
  if (!root) throw new Error('Open a folder / workspace first');
  return new MemoryIndex(root);
}

export async function manageMemoryLayer() {
  const pick = await vscode.window.showQuickPick(
    [
      { label: '$(database) Build / refresh index', id: 'index' as const },
      { label: '$(info) Memory status', id: 'status' as const },
      { label: '$(search) Search memory', id: 'search' as const },
      { label: '$(book) Build evidence pack', id: 'pack' as const }
    ],
    { title: 'Astrelium · Memory Layer', placeHolder: 'Manage local source memory' }
  );
  if (!pick) return;

  try {
    if (pick.id === 'index') {
      await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: 'Indexing workspace memory…' },
        async () => {
          const mem = getMemory();
          mem.initialise();
          return mem.index();
        }
      ).then((result) => {
        vscode.window.showInformationMessage(
          `Memory indexed ${result.indexed} files (skipped ${result.skipped})`
        );
      });
      return;
    }

    if (pick.id === 'status') {
      const status = getMemory().status();
      if (!status.initialised) {
        vscode.window.showInformationMessage('Memory layer not initialised — build the index first.');
        return;
      }
      vscode.window.showInformationMessage(
        `Memory: ${status.records} files · ${status.chunks} chunks · ${status.stale_records} stale · rev ${(status.source_revision || 'n/a').slice(0, 8)}`
      );
      return;
    }

    if (pick.id === 'search') {
      const query = await vscode.window.showInputBox({
        title: 'Search memory',
        prompt: 'Word or identifier',
        placeHolder: 'authentication middleware'
      });
      if (!query) return;
      const hits = getMemory().search(query, { limit: 12 });
      if (!hits.length) {
        vscode.window.showInformationMessage('No memory hits');
        return;
      }
      const item = await vscode.window.showQuickPick(
        hits.map((h) => ({
          label: h.path,
          description: `${h.language} · score ${h.score.toFixed(2)}${h.stale ? ' · stale' : ''}`,
          detail: h.matched_terms.slice(0, 8).join(', '),
          hit: h
        })),
        { title: 'Memory search results' }
      );
      if (!item) return;
      const root = workspaceRoot()!;
      const uri = vscode.Uri.file(`${root}/${item.hit.path}`);
      await vscode.window.showTextDocument(uri);
      return;
    }

    if (pick.id === 'pack') {
      const query = await vscode.window.showInputBox({
        title: 'Evidence pack',
        prompt: 'What should the pack answer?',
        placeHolder: 'where is user authentication handled'
      });
      if (!query) return;
      const pack = getMemory().evidencePack(query, { limit: 8, maxCharacters: 12000 });
      const doc = await vscode.workspace.openTextDocument({
        content: getMemory().formatPackForPrompt(pack) || '(empty pack)',
        language: 'markdown'
      });
      await vscode.window.showTextDocument(doc, { preview: true });
    }
  } catch (error) {
    vscode.window.showErrorMessage(error instanceof Error ? error.message : String(error));
  }
}

const IGNORED_SEGMENT = /[\\/](\.astrelium-memory|\.git|node_modules|out|dist|build|\.vscode-test)[\\/]/;

/**
 * Keeps workspace memory fresh without any user action.
 * Indexes on activation and re-indexes (debounced) after files change.
 */
export function startWorkspaceMemoryAutoSync(context: vscode.ExtensionContext): void {
  let timer: NodeJS.Timeout | undefined;
  let running = false;
  let pending = false;

  const sync = (): void => {
    if (running) {
      pending = true;
      return;
    }
    running = true;
    try {
      if (workspaceRoot()) {
        const mem = getMemory();
        mem.initialise();
        mem.index();
      }
    } catch {
      // Memory is best-effort; a failed refresh must never disturb the editor.
    } finally {
      running = false;
      if (pending) {
        pending = false;
        schedule(1000);
      }
    }
  };

  const schedule = (delayMs: number): void => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = undefined;
      sync();
    }, delayMs);
  };

  const onFileEvent = (uri: vscode.Uri): void => {
    if (IGNORED_SEGMENT.test(uri.fsPath)) return;
    schedule(3000);
  };

  const watcher = vscode.workspace.createFileSystemWatcher('**/*');
  context.subscriptions.push(
    watcher,
    watcher.onDidCreate(onFileEvent),
    watcher.onDidChange(onFileEvent),
    watcher.onDidDelete(onFileEvent),
    vscode.workspace.onDidChangeWorkspaceFolders(() => schedule(500)),
    { dispose: () => { if (timer) clearTimeout(timer); } }
  );

  schedule(1500);
}

export function buildEvidenceForPrompt(query: string): string {
  try {
    const mem = getMemory();
    if (!mem.isInitialised()) {
      mem.initialise();
      mem.index();
    }
    const pack = mem.evidencePack(query, { limit: 6, maxCharacters: 9000, preferCode: true });
    return mem.formatPackForPrompt(pack);
  } catch {
    return '';
  }
}
