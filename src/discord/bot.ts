import {
  Client,
  GatewayIntentBits,
  PermissionFlagsBits,
  REST,
  Routes,
  SlashCommandBuilder,
  type Interaction,
} from "discord.js";

import { handleControlCommand, type MonitoringController } from "../commands/control.js";
import { buildStatusResponse, type StatusPauseInfo } from "../commands/status.js";
import type { Target } from "../config/schema.js";
import type { StateStore } from "../monitoring/state-store.js";
import { redactSensitiveText } from "../security/redaction.js";

export interface DiscordBotReadyInfo {
  botTag: string;
  guilds: Array<{ id: string; name: string }>;
}

export interface DiscordBotOptions {
  token: string;
  clientId: string;
  guildId?: string;
  monitorName: string;
  getMonitorName?: () => string;
  targets?: Target[];
  getTargets?: () => Target[];
  stateStore: StateStore;
  controller?: MonitoringController;
  getPauseInfo?: () => StatusPauseInfo;
  onReady?: (info: DiscordBotReadyInfo) => void;
  onClientError?: (message: string) => void;
}

const STATUS_COMMAND = new SlashCommandBuilder()
  .setName("status")
  .setDescription("Show the current known status of every monitored target")
  .setDMPermission(false)
  .toJSON();

const PAUSE_COMMAND = new SlashCommandBuilder()
  .setName("pause")
  .setDescription("Pause monitoring checks and alerts (Manage Server permission required)")
  .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
  .setDMPermission(false)
  .addStringOption((option) =>
    option
      .setName("target")
      .setDescription("Optional target ID to pause (omit to pause all)")
      .setMaxLength(128)
      .setRequired(false)
  )
  .toJSON();

const RESUME_COMMAND = new SlashCommandBuilder()
  .setName("resume")
  .setDescription("Resume monitoring checks and alerts (Manage Server permission required)")
  .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
  .setDMPermission(false)
  .addStringOption((option) =>
    option
      .setName("target")
      .setDescription("Optional target ID to resume (omit to resume all)")
      .setMaxLength(128)
      .setRequired(false)
  )
  .toJSON();

function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export async function registerSlashCommands(rest: REST, clientId: string, guildId: string | undefined): Promise<void> {
  const route = guildId ? Routes.applicationGuildCommands(clientId, guildId) : Routes.applicationCommands(clientId);
  await rest.put(route, { body: [STATUS_COMMAND, PAUSE_COMMAND, RESUME_COMMAND] });
}

async function handleBotInteraction(interaction: Interaction, options: DiscordBotOptions): Promise<void> {
  if (!interaction.isChatInputCommand()) {
    return;
  }

  try {
    if (interaction.commandName === "status") {
      if (!interaction.inGuild() || (options.guildId && interaction.guildId !== options.guildId)) {
        await interaction.reply({
          content: "This command can only be used inside the authorized server.",
          ephemeral: true,
          allowedMentions: { parse: [] },
        });
        return;
      }
      const targets = options.getTargets ? options.getTargets() : (options.targets ?? []);
      const monitorName = options.getMonitorName ? options.getMonitorName() : options.monitorName;
      const response = buildStatusResponse(
        monitorName,
        targets,
        options.stateStore,
        new Date(),
        options.getPauseInfo?.()
      );
      await interaction.reply({ content: response.slice(0, 2000), allowedMentions: { parse: [] } });
      return;
    }

    if ((interaction.commandName === "pause" || interaction.commandName === "resume") && options.controller) {
      const targetId = interaction.options.getString("target") ?? undefined;
      const hasManageGuildPermission = Boolean(
        interaction.inGuild() &&
          (interaction.memberPermissions?.has(PermissionFlagsBits.ManageGuild) ||
            interaction.memberPermissions?.has(PermissionFlagsBits.Administrator))
      );

      const result = handleControlCommand(
        interaction.commandName,
        targetId,
        {
          inGuild: interaction.inGuild(),
          guildId: interaction.guildId ?? undefined,
          configuredGuildId: options.guildId,
          hasManageGuildPermission,
          userId: interaction.user.id,
        },
        options.controller
      );

      console.log(
        `[audit] command=/${interaction.commandName} user=${interaction.user.id} guild=${interaction.guildId ?? "dm"} target=${targetId ?? "all"} allowed=${result.allowed}`
      );

      await interaction.reply({
        content: result.content.slice(0, 2000),
        ephemeral: result.ephemeral,
        allowedMentions: { parse: [] },
      });
    }
  } catch (error) {
    console.error(`failed to handle /${interaction.commandName} interaction: ${redactSensitiveText(getErrorMessage(error))}`);
    if (!interaction.replied && !interaction.deferred) {
      await interaction
        .reply({
          content: "Something went wrong while processing the command.",
          ephemeral: true,
          allowedMentions: { parse: [] },
        })
        .catch(() => {});
    }
  }
}

function logConnectedGuilds(
  client: Client,
  guildIdConfigured: boolean,
  onReady?: (info: DiscordBotReadyInfo) => void
): void {
  client.once("ready", (readyClient) => {
    const guildList = [...readyClient.guilds.cache.values()].map((guild) => ({
      id: guild.id,
      name: guild.name,
    }));
    const guilds = guildList.map((guild) => `${guild.name} (${guild.id})`);
    console.log(`Discord bot ready as ${readyClient.user.tag}`);
    console.log(`Connected to ${guilds.length} guild(s): ${guilds.join(", ") || "none"}`);

    if (!guildIdConfigured) {
      console.log(
        "DISCORD_GUILD_ID is not set: commands were registered globally and can take up to 1h to appear in Discord. " +
          "Set DISCORD_GUILD_ID to one of the guild IDs above to register them instantly instead."
      );
    }

    onReady?.({
      botTag: readyClient.user.tag,
      guilds: guildList,
    });
  });
}

export async function startDiscordBot(options: DiscordBotOptions): Promise<Client> {
  const rest = new REST().setToken(options.token);
  await registerSlashCommands(rest, options.clientId, options.guildId);

  const client = new Client({ intents: [GatewayIntentBits.Guilds] });
  client.on("error", (error) => {
    const sanitized = redactSensitiveText(getErrorMessage(error));
    console.error(`Discord client error: ${sanitized}`);
    options.onClientError?.(sanitized);
  });
  client.on("interactionCreate", (interaction) => void handleBotInteraction(interaction, options));
  logConnectedGuilds(client, options.guildId !== undefined, options.onReady);

  try {
    await client.login(options.token);
  } catch (error) {
    await client.destroy().catch(() => {});
    throw error;
  }

  return client;
}
