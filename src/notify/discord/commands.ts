import { REST, Routes, SlashCommandBuilder } from 'discord.js';
import { z } from 'zod';
import { type ResolvedConfig } from '../../config/types.js';
import { ALL_EFFORTS } from '../../coordinator/models.js';
import { logger } from '../../logs/logger.js';

export const TaskPromptSchema = z
  .string()
  .trim()
  .min(1, 'Prompt is required')
  .max(4000, 'Prompt exceeds 4000 character limit');

export const buildSlashCommandDefinitions = (): unknown[] => [
  new SlashCommandBuilder()
    .setName('quota')
    .setDescription('Check remaining Antigravity model quota headroom')
    .toJSON(),
  new SlashCommandBuilder()
    .setName('dispatch')
    .setDescription('Dispatch a background continuation task to Antigravity swarm')
    .addStringOption((opt) =>
      opt
        .setName('repository')
        .setDescription('Target repository ID or name (prompted in a modal when omitted)')
        .setRequired(false)
        .setAutocomplete(true)
    )
    .addStringOption((opt) =>
      opt
        .setName('prompt')
        .setDescription('Task prompt; omit to open the dispatch modal')
        .setRequired(false)
    )
    .addStringOption((opt) =>
      opt
        .setName('model')
        .setDescription('Model override (e.g. gemini-4-argon, claude-opus-5-5)')
        .setRequired(false)
        .setAutocomplete(true)
    )
    .addStringOption((opt) =>
      opt
        .setName('effort')
        .setDescription('Reasoning effort')
        .setRequired(false)
        .addChoices(...ALL_EFFORTS.map((effort) => ({ name: effort, value: effort })))
    )
    .toJSON(),
  new SlashCommandBuilder()
    .setName('status')
    .setDescription('Show coordinator forecast, active runs, and runner counts')
    .toJSON(),
  new SlashCommandBuilder()
    .setName('backlog')
    .setDescription('List pending backlog items or add a new item')
    .addSubcommand((sub) => sub.setName('list').setDescription('List top pending backlog items'))
    .addSubcommand((sub) =>
      sub
        .setName('add')
        .setDescription('Add a new item to the backlog')
        .addStringOption((opt) =>
          opt
            .setName('repository')
            .setDescription('Target repository ID or name (prompted in a modal when omitted)')
            .setRequired(false)
            .setAutocomplete(true)
        )
        .addStringOption((opt) =>
          opt
            .setName('prompt')
            .setDescription('Task prompt; omit to open the backlog modal')
            .setRequired(false)
        )
        .addStringOption((opt) =>
          opt
            .setName('title')
            .setDescription('Optional short title (auto-derived from prompt when omitted)')
            .setRequired(false)
        )
    )
    .toJSON(),
];

export const registerSlashCommands = async (config: ResolvedConfig): Promise<void> => {
  if (!config.discordToken || !config.discordClientId) return;
  try {
    const rest = new REST({ version: '10' }).setToken(config.discordToken);
    const commands = buildSlashCommandDefinitions();

    if (config.discordGuildId) {
      await rest.put(
        Routes.applicationGuildCommands(config.discordClientId, config.discordGuildId),
        { body: commands }
      );
    } else {
      await rest.put(Routes.applicationCommands(config.discordClientId), {
        body: commands,
      });
    }
    logger
      .child('notify:discord')
      .info('Registered Discord application commands (/quota, /dispatch, /status, /backlog).');
  } catch (err: any) {
    logger.child('notify:discord').warn('Failed to register Discord commands: %s', err.message);
  }
};
