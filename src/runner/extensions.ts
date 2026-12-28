import { randomBytes } from 'node:crypto';
import { mkdirSync, readdirSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  RUNNER_EXTENSION_NAME_RE,
  type RunnerExtensionPayload,
  type RunnerExtensionsBundle,
} from '../shared/contracts.js';

export interface MaterializedSkill {
  name: string;
  description: string;
  filePath: string;
}

export interface MaterializedRule {
  name: string;
  description: string;
  content: string;
  filePath: string;
}

export interface MaterializedExtensions {
  dir: string;
  hash: string;
  skills: MaterializedSkill[];
  rules: MaterializedRule[];
}

export const resolveRunnerExtensionsDir = (
  explicitDir?: string,
  runnerStatePath?: string
): string => {
  const explicit = explicitDir?.trim();
  if (explicit) return path.resolve(explicit);
  const statePath = runnerStatePath?.trim();
  if (statePath) return path.join(path.dirname(path.resolve(statePath)), 'extensions');
  return path.join(os.tmpdir(), 'agylity-runner-extensions');
};

const isSafeExtensionName = (name: string): boolean =>
  name.length > 0 && name.length <= 64 && RUNNER_EXTENSION_NAME_RE.test(name);

const isInsideDir = (parentDir: string, candidatePath: string): boolean => {
  const rel = path.relative(path.resolve(parentDir), path.resolve(candidatePath));
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
};

const writeFileAtomic = (filePath: string, content: string): void => {
  mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  try {
    writeFileSync(tmpPath, content, { encoding: 'utf8', mode: 0o600 });
    renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      unlinkSync(tmpPath);
    } catch {}
    throw err;
  }
};

const formatSkillMarkdown = (ext: RunnerExtensionPayload): string => {
  if (ext.content.trimStart().startsWith('---')) {
    return ext.content;
  }
  const frontmatter = [
    '---',
    `name: ${ext.name}`,
    ...(ext.description ? [`description: ${JSON.stringify(ext.description)}`] : []),
    '---',
    '',
  ].join('\n');
  return `${frontmatter}\n${ext.content}`;
};

const cleanupStaleEntries = (dir: string, keep: ReadonlySet<string>): void => {
  for (const entry of readdirSync(dir)) {
    if (keep.has(entry)) continue;
    rmSync(path.join(dir, entry), { recursive: true, force: true });
  }
};

const compareByName = (a: { name: string }, b: { name: string }): number =>
  a.name < b.name ? -1 : a.name > b.name ? 1 : 0;

/**
 * Materializes enabled coordinator extensions into an isolated runner-local directory
 * without touching `~/.gemini` or any target repository's `.agents/` directory.
 */
export const materializeRunnerExtensions = (
  extensionsDir: string,
  bundle: RunnerExtensionsBundle
): MaterializedExtensions => {
  const rootDir = path.resolve(extensionsDir);
  const skillsDir = path.join(rootDir, 'skills');
  const rulesDir = path.join(rootDir, 'rules');

  mkdirSync(skillsDir, { recursive: true });
  mkdirSync(rulesDir, { recursive: true });

  const keepSkillEntries = new Set<string>();
  const keepRuleEntries = new Set<string>();
  const skills: MaterializedSkill[] = [];
  const rules: MaterializedRule[] = [];

  for (const ext of bundle.extensions) {
    if (!isSafeExtensionName(ext.name)) {
      throw new Error(`Refusing unsafe runner extension name: '${ext.name}'`);
    }
    if (ext.kind === 'skill') {
      const skillFolder = path.join(skillsDir, ext.name);
      const filePath = path.join(skillFolder, 'SKILL.md');
      if (!isInsideDir(skillsDir, skillFolder) || !isInsideDir(skillsDir, filePath)) {
        throw new Error(`Refusing skill path outside extensions dir: '${ext.name}'`);
      }
      writeFileAtomic(filePath, formatSkillMarkdown(ext));
      keepSkillEntries.add(ext.name);
      skills.push({ name: ext.name, description: ext.description, filePath });
    } else if (ext.kind === 'rule') {
      const fileName = `${ext.name}.md`;
      const filePath = path.join(rulesDir, fileName);
      if (!isInsideDir(rulesDir, filePath)) {
        throw new Error(`Refusing rule path outside extensions dir: '${ext.name}'`);
      }
      writeFileAtomic(filePath, ext.content);
      keepRuleEntries.add(fileName);
      rules.push({ name: ext.name, description: ext.description, content: ext.content, filePath });
    }
  }

  cleanupStaleEntries(skillsDir, keepSkillEntries);
  cleanupStaleEntries(rulesDir, keepRuleEntries);

  skills.sort(compareByName);
  rules.sort(compareByName);

  return { dir: rootDir, hash: bundle.hash, skills, rules };
};

export const buildExtensionsPromptSuffix = (
  extensions: MaterializedExtensions | undefined
): string => {
  if (!extensions || (extensions.skills.length === 0 && extensions.rules.length === 0)) {
    return '';
  }

  const lines: string[] = [
    '',
    '',
    '[Coordinator Extensions]',
    `External extensions are materialized read-only at ${extensions.dir}. Do not modify or commit files there.`,
  ];

  if (extensions.rules.length > 0) {
    lines.push('', 'Active rules (follow these in addition to repository instructions):');
    for (const rule of extensions.rules) {
      const header = rule.description
        ? `### Rule: ${rule.name} (${rule.description})`
        : `### Rule: ${rule.name}`;
      lines.push(header, rule.content.trimEnd(), '');
    }
    if (lines[lines.length - 1] === '') lines.pop();
  }

  if (extensions.skills.length > 0) {
    lines.push('', 'Available skills (read SKILL.md when relevant to the task):');
    for (const skill of extensions.skills) {
      const desc = skill.description ? `: ${skill.description}` : '';
      lines.push(`- ${skill.name} (${skill.filePath})${desc}`);
    }
  }

  return lines.join('\n');
};
