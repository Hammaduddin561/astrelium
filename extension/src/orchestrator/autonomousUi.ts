import * as vscode from 'vscode';
import { buildEvidenceForPrompt } from '../memory/memoryUi';
import { SkillsHost } from '../skills/skillsHost';
import { skillsPromptFor } from '../skills/skillsUi';

/**
 * IDE-side autonomous mission briefing.
 * Full multi-agent loop runs in desktop Mission Control; here we produce a
 * grounded plan the agent/chat can follow immediately.
 */
export async function startAutonomousMission(skills: SkillsHost) {
  const goal = await vscode.window.showInputBox({
    title: 'Astrelium Autonomous Mission',
    prompt: 'What goal should the orchestrator pursue?',
    placeHolder: 'Add login gate tests and fix failing auth paths',
    ignoreFocusOut: true
  });
  if (!goal) return;

  const evidence = buildEvidenceForPrompt(goal);
  const skillsBlock = skillsPromptFor(skills, goal);

  const plan = [
    '# Autonomous mission plan',
    '',
    `## Goal`,
    goal,
    '',
    '## Suggested loop',
    '1. Investigate — map relevant files from Memory evidence',
    '2. Implement — smallest patch that advances the goal',
    '3. Verify — confirm doneWhen / tests / STATUS',
    '4. Repeat until pass, blocked, or max iterations',
    '',
    '## Active skills',
    skillsBlock || '_No matching skills — enable skills from Astrelium: Skills_',
    '',
    '## Memory evidence',
    evidence || '_No memory pack — run Astrelium: Memory Layer → Build index_',
    '',
    '## Desktop tip',
    'For the full autonomous orchestrator (live Wren/Moss/Rook loop + approvals), open the Astrelium desktop app → Mission Control → **Autonomous**.',
    ''
  ].join('\n');

  const doc = await vscode.workspace.openTextDocument({
    content: plan,
    language: 'markdown'
  });
  await vscode.window.showTextDocument(doc, { preview: false });

  const next = await vscode.window.showInformationMessage(
    'Autonomous plan ready',
    'Copy goal to clipboard'
  );
  if (next === 'Copy goal to clipboard') {
    await vscode.env.clipboard.writeText(goal);
  }
}
