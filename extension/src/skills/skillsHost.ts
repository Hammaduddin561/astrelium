import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';

const FRONTMATTER_RE = /^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/;

export type AstreliumSkill = {
  id: string;
  name: string;
  description: string;
  disableModelInvocation: boolean;
  body: string;
  path: string;
  dir: string;
  source: 'bundled' | 'user' | 'project';
  enabled: boolean;
};

function parseFrontmatter(raw: string) {
  const text = String(raw || '').replace(/^\uFEFF/, '');
  const match = text.match(FRONTMATTER_RE);
  if (!match) return { meta: {} as Record<string, unknown>, body: text.trim() };
  const meta: Record<string, unknown> = {};
  const lines = match[1].split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const idx = line.indexOf(':');
    if (idx <= 0) continue;
    const key = line.slice(0, idx).trim();
    let value: unknown = line.slice(idx + 1).trim();
    if (value === '>' || value === '>-' || value === '|' || value === '|-') {
      const collected: string[] = [];
      while (i + 1 < lines.length && /^\s+/.test(lines[i + 1])) {
        i += 1;
        collected.push(lines[i].trim());
      }
      value = collected.join(' ').trim();
    } else if (
      (typeof value === 'string' && value.startsWith('"') && value.endsWith('"')) ||
      (typeof value === 'string' && value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (value === 'true') value = true;
    else if (value === 'false') value = false;
    meta[key] = value;
  }
  return { meta, body: match[2].trim() };
}

function slugify(name: string) {
  return String(name || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
}

function readSkillDir(dir: string, source: AstreliumSkill['source']): AstreliumSkill | null {
  const skillFile = path.join(dir, 'SKILL.md');
  if (!fs.existsSync(skillFile)) return null;
  try {
    const raw = fs.readFileSync(skillFile, 'utf8');
    const { meta, body } = parseFrontmatter(raw);
    const id = slugify(String(meta.name || path.basename(dir)));
    if (!id) return null;
    return {
      id,
      name: String(meta.name || id),
      description: String(meta.description || '').trim(),
      disableModelInvocation: Boolean(meta['disable-model-invocation']),
      body,
      path: skillFile,
      dir,
      source,
      enabled: true
    };
  } catch {
    return null;
  }
}

function listDirs(root: string | undefined) {
  if (!root || !fs.existsSync(root)) return [] as string[];
  return fs
    .readdirSync(root, { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => path.join(root, e.name));
}

export class SkillsHost {
  private enabledOverrides: Record<string, boolean> = {};

  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly bundledRoot: string
  ) {
    this.enabledOverrides =
      this.context.globalState.get<Record<string, boolean>>('astrelium.skills.enabled', {}) || {};
  }

  private savePrefs() {
    void this.context.globalState.update('astrelium.skills.enabled', this.enabledOverrides);
  }

  userRoot() {
    return path.join(this.context.globalStorageUri.fsPath, 'skills');
  }

  projectRoot() {
    const ws = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    return ws ? path.join(ws, '.astrelium', 'skills') : undefined;
  }

  discover(): AstreliumSkill[] {
    const byId = new Map<string, AstreliumSkill>();
    const add = (root: string | undefined, source: AstreliumSkill['source']) => {
      for (const dir of listDirs(root)) {
        const skill = readSkillDir(dir, source);
        if (skill) byId.set(skill.id, skill);
      }
    };
    add(this.bundledRoot, 'bundled');
    add(this.userRoot(), 'user');
    add(this.projectRoot(), 'project');

    return [...byId.values()]
      .map((skill) => {
        const override = this.enabledOverrides[skill.id];
        return {
          ...skill,
          enabled: typeof override === 'boolean' ? override : !skill.disableModelInvocation
        };
      })
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  list() {
    return this.discover().map((s) => ({
      id: s.id,
      name: s.name,
      description: s.description,
      source: s.source,
      enabled: s.enabled,
      path: s.path
    }));
  }

  setEnabled(id: string, enabled: boolean) {
    this.enabledOverrides[id] = Boolean(enabled);
    this.savePrefs();
    return this.list();
  }

  matchForQuery(query: string, limit = 3) {
    const q = String(query || '').toLowerCase();
    const terms = q.match(/[a-z0-9_]{3,}/g) || [];
    const scored = this.discover()
      .filter((s) => s.enabled)
      .map((skill) => {
        const hay = `${skill.name}\n${skill.description}\n${skill.body}`.toLowerCase();
        let score = skill.disableModelInvocation ? 0 : 0.35;
        for (const term of terms) {
          if (skill.name.toLowerCase().includes(term)) score += 2;
          if (skill.description.toLowerCase().includes(term)) score += 1.2;
          if (hay.includes(term)) score += 0.25;
        }
        if (q.includes(skill.id)) score += 5;
        return { skill, score };
      });
    return scored
      .filter((x) => x.score >= 0.9)
      .sort((a, b) => b.score - a.score)
      .slice(0, limit)
      .map((x) => x.skill);
  }

  formatForPrompt(skills: AstreliumSkill[]) {
    if (!skills.length) return '';
    const blocks = skills.map(
      (s) =>
        `### Skill: ${s.name} (${s.id})\n${s.description ? `_${s.description}_\n\n` : ''}${s.body}`
    );
    return `Active Astrelium skills (follow these when relevant):\n\n${blocks.join('\n\n---\n\n')}`;
  }

  create(payload: { name: string; description?: string; body?: string; scope?: 'user' | 'project' }) {
    const id = slugify(payload.name);
    if (!id) throw new Error('Skill name required');
    const root = payload.scope === 'project' ? this.projectRoot() : this.userRoot();
    if (!root) throw new Error(payload.scope === 'project' ? 'Open a workspace first' : 'User skills unavailable');
    const dir = path.join(root, id);
    if (fs.existsSync(path.join(dir, 'SKILL.md'))) throw new Error(`Skill already exists: ${id}`);
    fs.mkdirSync(dir, { recursive: true });
    const desc = (payload.description || '').trim() || `Astrelium skill ${id}`;
    const body =
      (payload.body || '').trim() ||
      '## Instructions\n\nDescribe how the agent should behave when this skill is active.';
    fs.writeFileSync(
      path.join(dir, 'SKILL.md'),
      `---\nname: ${id}\ndescription: ${desc}\ndisable-model-invocation: false\n---\n\n# ${payload.name || id}\n\n${body}\n`,
      'utf8'
    );
    this.enabledOverrides[id] = true;
    this.savePrefs();
    return this.discover().find((s) => s.id === id)!;
  }

  remove(id: string) {
    const skill = this.discover().find((s) => s.id === id);
    if (!skill) throw new Error('Skill not found');
    if (skill.source === 'bundled') throw new Error('Cannot delete bundled skills');
    fs.rmSync(skill.dir, { recursive: true, force: true });
    delete this.enabledOverrides[id];
    this.savePrefs();
    return this.list();
  }
}
