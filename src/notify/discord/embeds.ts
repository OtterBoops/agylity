import { EmbedBuilder } from 'discord.js';
import type { QuotaSnapshot, DispatchStatusUpdate, InfoNotice, StatusSnapshot } from '../types.js';
import type { BacklogTaskRecord, ForecastTierStatus } from '../../shared/contracts.js';
import {
  buildQuotaStatusEmbed,
  buildDispatchStatusEmbed,
  buildInfoNoticeEmbed,
} from '../../shared/embeds/index.js';
import type { StandardEmbed } from '../../shared/embeds/types.js';
import { AGYLITY_VERSION } from '../../version.js';

const toEmbed = (standard: StandardEmbed): EmbedBuilder => {
  const embed = new EmbedBuilder().setTitle(standard.title!).setColor(standard.color!);

  if (standard.description) {
    embed.setDescription(standard.description.slice(0, 4096));
  }

  if (standard.fields && standard.fields.length > 0) {
    embed.addFields(
      standard.fields.map((f) => ({
        name: f.name.slice(0, 256),
        value: f.value.slice(0, 1024),
        inline: f.inline ?? true,
      }))
    );
  }

  if (standard.url) {
    embed.setURL(standard.url);
  }

  if (standard.footer) {
    embed.setFooter({ text: standard.footer.text.slice(0, 2048) });
  }

  if (standard.timestamp) {
    embed.setTimestamp(new Date(standard.timestamp));
  }

  return embed;
};

export const renderQuotaEmbed = (pools: QuotaSnapshot[], baseUrl?: string): EmbedBuilder =>
  toEmbed(buildQuotaStatusEmbed(pools, { baseUrl, version: AGYLITY_VERSION }));

export const renderDispatchEmbed = (status: DispatchStatusUpdate, baseUrl?: string): EmbedBuilder =>
  toEmbed(buildDispatchStatusEmbed(status, { baseUrl, version: AGYLITY_VERSION }));

export const renderInfoEmbed = (notice: InfoNotice, baseUrl?: string): EmbedBuilder =>
  toEmbed(buildInfoNoticeEmbed(notice, { baseUrl, version: AGYLITY_VERSION }));

const FORECAST_TONE_COLORS: Record<ForecastTierStatus, number> = {
  ready: 0x31748f,
  holding: 0xf6c177,
  blocked: 0xeb6f92,
  off: 0x908caa,
};

const dashboardLink = (baseUrl: string | undefined, path: string): string | undefined => {
  const base = baseUrl?.trim().replace(/\/+$/, '');
  return base ? `${base}${path}` : undefined;
};

export const renderStatusEmbed = (snapshot: StatusSnapshot, baseUrl?: string): EmbedBuilder => {
  const { forecast, activeRuns, runnersOnline, runnersTotal } = snapshot;
  const descriptionLines = [
    `-# State: \`${forecast.state}\` · Runners: **${runnersOnline}/${runnersTotal}** online · Active: **${activeRuns.length}**`,
  ];
  for (const warning of forecast.warnings.slice(0, 3)) {
    descriptionLines.push(`> ${warning}`);
  }

  const embed = new EmbedBuilder()
    .setTitle(`[Status] ${forecast.headline}`.slice(0, 256))
    .setColor(FORECAST_TONE_COLORS[forecast.tone] ?? 0x908caa)
    .setDescription(descriptionLines.join('\n').slice(0, 4096))
    .addFields({
      name: 'Gates',
      value: [
        `**Manual:** \`${forecast.gates.manual.status}\` — ${forecast.gates.manual.reason}`,
        `**Backlog:** \`${forecast.gates.backlog.status}\` — ${forecast.gates.backlog.reason}`,
        `**Routines:** \`${forecast.gates.routines.status}\` — ${forecast.gates.routines.reason}`,
      ]
        .join('\n')
        .slice(0, 1024),
      inline: false,
    })
    .setFooter({ text: `Agylity v${AGYLITY_VERSION}` });

  const parsedTimestamp = new Date(forecast.evaluatedAt);
  embed.setTimestamp(Number.isNaN(parsedTimestamp.getTime()) ? new Date() : parsedTimestamp);

  const url = dashboardLink(baseUrl, '/tasks');
  if (url) embed.setURL(url);

  if (activeRuns.length > 0) {
    const runLines = activeRuns.slice(0, 5).map((run) => {
      const runner = run.runnerName ? ` · ${run.runnerName}` : '';
      return `• \`#${run.id.slice(0, 8)}\` **${run.title}** (${run.poolGroup}${runner})`;
    });
    if (activeRuns.length > 5) {
      runLines.push(`-# …and ${activeRuns.length - 5} more`);
    }
    embed.addFields({
      name: `Active Runs (${activeRuns.length})`,
      value: runLines.join('\n').slice(0, 1024),
      inline: false,
    });
  }

  if (forecast.live?.nextUp) {
    const { kind, title, detail } = forecast.live.nextUp;
    embed.addFields({
      name: 'Next Up',
      value: `**${kind}:** ${title} (${detail})`.slice(0, 1024),
      inline: false,
    });
  }

  return embed;
};

export const renderBacklogEmbed = (items: BacklogTaskRecord[], baseUrl?: string): EmbedBuilder => {
  const embed = new EmbedBuilder()
    .setTitle('[Backlog] Pending Items')
    .setColor(0x31748f)
    .setFooter({ text: `Agylity v${AGYLITY_VERSION}` })
    .setTimestamp(new Date());

  const url = dashboardLink(baseUrl, '/tasks?tab=backlog');
  if (url) embed.setURL(url);

  if (items.length === 0) {
    embed.setDescription('No pending backlog items.');
    return embed;
  }

  const lines = [
    `-# Showing ${items.length} pending item${items.length === 1 ? '' : 's'}`,
    ...items
      .slice(0, 10)
      .map((item) => `• \`#${item.taskNumber}\` \`${item.repositoryId}\` · **${item.title}**`),
  ];
  embed.setDescription(lines.join('\n').slice(0, 4096));
  return embed;
};
