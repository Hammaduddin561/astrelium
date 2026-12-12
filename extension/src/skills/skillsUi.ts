import * as vscode from 'vscode';
import { SkillsHost } from './skillsHost';

export async function manageSkills(host: SkillsHost) {
  const pick = await vscode.window.showQuickPick(
    [
      { label: '$(list-unordered) Browse / toggle skills', id: 'list' as const },
      { label: '$(add) Create skill', id: 'create' as const },
      { label: '$(trash) Delete user/project skill', id: 'delete' as const }
    ],
    { title: 'Astrelium · Skills', placeHolder: 'Manage agent skills' }
  );
  if (!pick) return;

  if (pick.id === 'list') {
    const skills = host.list();
    if (!skills.length) {
      vscode.window.showInformationMessage('No skills found');
      return;
    }
    const item = await vscode.window.showQuickPick(
      skills.map((s) => ({
        label: `${s.enabled ? '$(check)' : '$(circle-slash)'} ${s.name}`,
        description: s.source,
        detail: s.description || s.path,
        skill: s
      })),
      { title: 'Toggle a skill' }
    );
    if (!item) return;
    host.setEnabled(item.skill.id, !item.skill.enabled);
    vscode.window.showInformationMessage(
      `${item.skill.name} ${item.skill.enabled ? 'disabled' : 'enabled'}`
    );
    return;
  }

  if (pick.id === 'create') {
    const name = await vscode.window.showInputBox({
      title: 'Create skill',
      prompt: 'Skill id / name (kebab-case)',
      placeHolder: 'api-design'
    });
    if (!name) return;
    const description = await vscode.window.showInputBox({
      title: 'Description',
      prompt: 'When should this skill activate?',
      placeHolder: 'Helps design REST APIs when the user mentions endpoints…'
    });
    const scopePick = await vscode.window.showQuickPick(
      [
        { label: 'User (all workspaces)', value: 'user' as const },
        { label: 'Project (.astrelium/skills)', value: 'project' as const }
      ],
      { title: 'Skill scope' }
    );
    if (!scopePick) return;
    try {
      const skill = host.create({
        name,
        description: description || undefined,
        scope: scopePick.value
      });
      const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(skill.path));
      await vscode.window.showTextDocument(doc);
      vscode.window.showInformationMessage(`Created skill ${skill.id}`);
    } catch (error) {
      vscode.window.showErrorMessage(error instanceof Error ? error.message : String(error));
    }
    return;
  }

  if (pick.id === 'delete') {
    const removable = host.list().filter((s) => s.source !== 'bundled');
    if (!removable.length) {
      vscode.window.showInformationMessage('No user/project skills to delete');
      return;
    }
    const item = await vscode.window.showQuickPick(
      removable.map((s) => ({ label: s.name, description: s.source, id: s.id })),
      { title: 'Delete skill' }
    );
    if (!item) return;
    try {
      host.remove(item.id);
      vscode.window.showInformationMessage(`Deleted ${item.id}`);
    } catch (error) {
      vscode.window.showErrorMessage(error instanceof Error ? error.message : String(error));
    }
  }
}

export function skillsPromptFor(host: SkillsHost, query: string) {
  const matched = host.matchForQuery(query, 3);
  return host.formatForPrompt(matched);
}
