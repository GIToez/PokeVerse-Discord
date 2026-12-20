import type { BotConfig } from "../config/load.js";
import type { GuildPort, OutgoingMessage } from "../bot/ports.js";
import { BridgeRequestError, BridgeUnavailableError } from "../integrations/pokeverse/bridgeClient.js";
import type { GameApi } from "../integrations/pokeverse/gameApi.js";
import { ANNOUNCEMENT_CATEGORIES, type AnnouncementCategory, type Announcer } from "../services/announcements/announcer.js";
import { COLORS } from "../services/embeds.js";
import type { ArtworkResolver } from "../services/pokemon/artwork.js";
import { lookupPokemon, type PokemonAutocomplete } from "../services/pokemon/pokemonLookup.js";
import type { StatusService } from "../services/status/statusService.js";
import { lookupTrainer } from "../services/trainers/trainerLookup.js";
import { formatSetupReport, type ChannelSetup } from "../setup/channelSetup.js";
import type { Logger } from "../utils/logger.js";
import type { Metrics } from "../utils/metrics.js";
import { KeyedRateLimiter } from "../utils/rateLimiter.js";
import { CATCH_MODES, CHANNEL_PURPOSES, type CatchMode, type ChannelPurpose, type StateStore } from "../utils/stateStore.js";
import type { ActivityLog } from "../services/activity/activityLog.js";
import type { LinkApi } from "../integrations/pokeverse/gameApi.js";
import type { BoosterRewards } from "../services/boosters/boosterRewards.js";
import type { LinkService } from "../services/linking/linkService.js";
import { LINK_COMMANDS, type LinkCommands } from "./linkCommands.js";
import { PING_COMMAND, type PingCommands } from "./pingCommands.js";
import { PATCH_NOTES_BUTTON, type PatchNotes } from "../services/patchNotes/patchNotes.js";
import { LEADERBOARD_BOARDS, type LeaderboardBoard } from "../integrations/pokeverse/protocol.js";
import type { Leaderboards } from "../services/leaderboards/leaderboards.js";
import { CLAIM_COMMAND, GIVEAWAY_BUTTON, GIVEAWAY_COMMAND, type GiveawayCommands } from "./giveawayCommands.js";

export interface CommandUser {
  id: string;
  displayName: string;
  roleIds: string[];
  /** Has the Manage Server permission. */
  manageGuild: boolean;
}

export interface CommandInput {
  commandName: string;
  subcommand?: string | undefined;
  options: Record<string, string | undefined>;
  user: CommandUser;
  guildId: string | null;
}

export interface CommandResponse {
  ephemeral: boolean;
  message: OutgoingMessage;
  /**
   * Buttons on channel posts (patch notes review): `message` replaces the post only when
   * `keepMessage` is not set, and `notice` goes privately to whoever clicked.
   */
  keepMessage?: boolean;
  notice?: string;
}

export interface ComponentInput {
  customId: string;
  user: CommandUser;
  guildId: string | null;
}

export interface CommandRouterOptions {
  config: BotConfig;
  game: GameApi;
  artwork: ArtworkResolver;
  autocomplete: PokemonAutocomplete;
  status: StatusService;
  setup: ChannelSetup;
  announcer: Announcer;
  store: StateStore;
  guild: () => GuildPort | undefined;
  /** Called after catch mode or channel assignments change. */
  onSettingsChanged?: () => void;
  queueSizes: () => Record<string, number>;
  logger: Logger;
  metrics: Metrics;
  /** Account linking (absent when LINKING_ENABLED=false). */
  linking?: { commands: LinkCommands; service: LinkService; api: LinkApi } | undefined;
  activity?: ActivityLog | undefined;
  /** Booster rewards (absent when BOOSTER_REWARDS_ENABLED=false). */
  boosters?: BoosterRewards | undefined;
  /** /pings (absent when ping roles are off). */
  pings?: PingCommands | undefined;
  /** Post and Discard on patch notes in #patch-notes-review. */
  patchNotes?: PatchNotes | undefined;
  /** /leaderboard (absent when leaderboards are off). */
  leaderboards?: Leaderboards | undefined;
  /** /giveaway, /claim and the giveaway buttons (absent when giveaways are off). */
  giveaways?: GiveawayCommands | undefined;
}

/** Commands whose replies are always private. */
export function isPrivateCommand(commandName: string): boolean {
  return commandName === "pokeverse" || commandName === "booster" || commandName === GIVEAWAY_COMMAND || commandName === CLAIM_COMMAND || commandName === "leaderboard" || commandName === PING_COMMAND || (LINK_COMMANDS as readonly string[]).includes(commandName);
}

/** A free GeoIP database is refreshed monthly; older than this, the refresh stopped working. */
const GEOIP_OUTDATED_DAYS = 60;
const OFFLINE_TEXT = "The PokeVerse game server is offline right now. Please try again later.";

function reply(text: string, ephemeral = true, color?: number): CommandResponse {
  return color === undefined
    ? { ephemeral, message: { content: text } }
    : { ephemeral, message: { embeds: [{ description: text, color }] } };
}

/**
 * Slash command logic, independent of discord.js. Lookups are read-only bridge
 * requests; nothing here touches the game database directly.
 */
export class CommandRouter {
  private readonly lookupLimiter = new KeyedRateLimiter(5, 10_000);
  private readonly boosterLimiter = new KeyedRateLimiter(3, 30_000);

  constructor(private readonly options: CommandRouterOptions) {}

  isAdmin(user: CommandUser): boolean {
    const { adminUserIds, adminRoleIds } = this.options.config.discord;
    if (adminUserIds.includes(user.id) || user.roleIds.some((role) => adminRoleIds.includes(role))) {
      return true;
    }
    return adminUserIds.length === 0 && adminRoleIds.length === 0 && user.manageGuild;
  }

  async handle(input: CommandInput): Promise<CommandResponse> {
    if (input.guildId !== this.options.config.discord.guildId) {
      return reply("This bot only works in its configured server.");
    }
    this.options.metrics.increment(`commands.${input.commandName}`);
    try {
      switch (input.commandName) {
        case "trainer":
          return await this.trainer(input);
        case "pokemon":
          return await this.pokemon(input);
        case "server":
          return await this.server();
        case "leaderboard": {
          if (!this.options.leaderboards) {
            return reply("Leaderboards are not enabled on this server.");
          }
          if (!this.allowLookup(input.user)) {
            return reply("You are using lookups too quickly. Please wait a few seconds.");
          }
          if (!this.options.game.connected) {
            return reply(OFFLINE_TEXT);
          }
          const board = input.options.board as LeaderboardBoard;
          if (!LEADERBOARD_BOARDS.includes(board)) {
            return reply("Pick a board from the list.");
          }
          return { ephemeral: true, message: await this.options.leaderboards.lookup(board, input.user.id) };
        }
        case "pokeverse":
          return await this.admin(input);
        case "booster":
          return await this.booster(input);
        case GIVEAWAY_COMMAND:
          if (!this.options.giveaways) {
            return reply("Giveaways are not enabled on this server.");
          }
          if (!this.isAdmin(input.user)) {
            this.options.logger.warn("Giveaway command denied", { user: input.user.id, subcommand: input.subcommand });
            return reply("You are not allowed to use this command.");
          }
          return await this.options.giveaways.handleAdmin(input);
        case CLAIM_COMMAND:
          return this.options.giveaways ? await this.options.giveaways.handleClaim(input) : reply("Giveaways are not enabled on this server.");
        case PING_COMMAND:
          return this.options.pings ? await this.options.pings.handle(input.user.id) : reply("Ping notifications are not enabled on this server.");
        default:
          if (this.options.linking && (LINK_COMMANDS as readonly string[]).includes(input.commandName)) {
            return await this.options.linking.commands.handle(input);
          }
          return reply("Unknown command.");
      }
    } catch (error) {
      if (error instanceof BridgeUnavailableError) {
        return reply(OFFLINE_TEXT);
      }
      if (error instanceof BridgeRequestError && error.code === "invalid_params") {
        return reply("That name is not valid.");
      }
      this.options.metrics.increment("commands.errors");
      this.options.logger.error("Command failed", { command: input.commandName, error });
      return reply("Something went wrong. The error was logged.");
    }
  }

  private async booster(input: CommandInput): Promise<CommandResponse> {
    const boosters = this.options.boosters;
    if (!boosters) {
      return reply("Booster rewards are not enabled on this server.");
    }
    if (!this.boosterLimiter.tryTake(input.user.id)) {
      return reply("You are using this command too quickly. Please wait a moment.");
    }
    return reply(await boosters.statusText(input.user.id), true, 0xf47fff);
  }

  async handleComponent(input: ComponentInput): Promise<CommandResponse> {
    if (input.guildId !== this.options.config.discord.guildId) {
      return reply("This bot only works in its configured server.");
    }
    try {
      if (input.customId.startsWith("unlink:") && this.options.linking) {
        return await this.options.linking.commands.handleComponent(input);
      }
      if (input.customId.startsWith(`${GIVEAWAY_BUTTON}:`) && this.options.giveaways) {
        return await this.options.giveaways.handleComponent(input);
      }
      if (input.customId.startsWith("pings:") && this.options.pings) {
        return await this.options.pings.handleComponent(input);
      }
      if (input.customId.startsWith(`${PATCH_NOTES_BUTTON}:`) && this.options.patchNotes) {
        const answer = await this.options.patchNotes.handleClick({
          customId: input.customId,
          userName: input.user.displayName,
          isAdmin: this.isAdmin(input.user),
        }).catch((error: unknown) => {
          // The review post stays as it is, buttons included, so it can be tried again.
          this.options.logger.error("Patch notes button failed", { error });
          return { update: undefined, notice: "Something went wrong; nothing was changed on this post. The error was logged." };
        });
        return { ephemeral: false, message: answer.update ?? {}, keepMessage: answer.update === undefined, notice: answer.notice };
      }
      return reply("This button is no longer active.");
    } catch (error) {
      if (error instanceof BridgeUnavailableError) {
        return reply(OFFLINE_TEXT);
      }
      this.options.metrics.increment("commands.errors");
      this.options.logger.error("Button failed", { customId: input.customId.split(":")[0], error });
      return reply("Something went wrong. The error was logged.");
    }
  }

  async autocomplete(commandName: string, optionName: string, value: string, userId = ""): Promise<Array<{ name: string; value: string }>> {
    if (commandName === GIVEAWAY_COMMAND && optionName === "id" && this.options.giveaways) {
      return this.options.giveaways.autocompleteId(value);
    }
    if ((commandName === "main" || commandName === CLAIM_COMMAND) && optionName === "character" && this.options.linking) {
      try {
        return await this.options.linking.commands.autocompleteMain(userId, value);
      } catch {
        return [];
      }
    }
    if (commandName !== "pokemon" || optionName !== "name") {
      return [];
    }
    try {
      const names = await this.options.autocomplete.suggest(value);
      return names.map((name) => ({ name, value: name }));
    } catch {
      return [];
    }
  }

  private allowLookup(user: CommandUser): boolean {
    if (this.lookupLimiter.tryTake(user.id)) {
      return true;
    }
    this.options.metrics.increment("commands.rate_limited");
    return false;
  }

  private async trainer(input: CommandInput): Promise<CommandResponse> {
    if (!this.allowLookup(input.user)) {
      return reply("You are using lookups too quickly. Please wait a few seconds.");
    }
    if (!this.options.game.connected) {
      return reply(OFFLINE_TEXT);
    }
    const result = await lookupTrainer(this.options.game, this.options.artwork, input.options.name ?? "");
    switch (result.kind) {
      case "invalid_name":
        return reply("Trainer names contain only letters, spaces, apostrophes and dashes (2-30 characters).");
      case "not_found":
        return reply(`No trainer named "${result.name}" was found.`, true, COLORS.neutral);
      case "found":
        return { ephemeral: false, message: result.message };
    }
  }

  private async pokemon(input: CommandInput): Promise<CommandResponse> {
    if (!this.allowLookup(input.user)) {
      return reply("You are using lookups too quickly. Please wait a few seconds.");
    }
    if (!this.options.game.connected) {
      return reply(OFFLINE_TEXT);
    }
    const result = await lookupPokemon(this.options.game, this.options.artwork, input.options.name ?? "");
    switch (result.kind) {
      case "invalid_name":
        return reply("Please enter a valid Pokemon name.");
      case "not_found": {
        const hint = result.suggestions.length > 0 ? ` Did you mean: ${result.suggestions.join(", ")}?` : "";
        return reply(`No Pokemon named "${result.name}" exists in PokeVerse.${hint}`, true, COLORS.neutral);
      }
      case "found":
        return { ephemeral: false, message: result.message };
    }
  }

  private async server(): Promise<CommandResponse> {
    await this.options.status.refresh();
    return { ephemeral: false, message: { embeds: [this.options.status.embed()] } };
  }

  private async admin(input: CommandInput): Promise<CommandResponse> {
    if (!this.isAdmin(input.user)) {
      this.options.logger.warn("Admin command denied", { user: input.user.id, subcommand: input.subcommand });
      return reply("You are not allowed to use this command.");
    }
    const guild = this.options.guild();
    switch (input.subcommand) {
      case "setup": {
        if (!guild) {
          return reply("The server is not available yet. Try again in a moment.");
        }
        const report = await this.options.setup.run(guild);
        this.options.onSettingsChanged?.();
        return reply(formatSetupReport(report), true, report.ok ? COLORS.success : COLORS.warning);
      }
      case "status":
        return this.diagnostics(guild);
      case "channel": {
        const purpose = input.options.purpose;
        const channelId = input.options.channel;
        if (!guild || !purpose || !channelId || !(CHANNEL_PURPOSES as readonly string[]).includes(purpose)) {
          return reply("Choose a feature and a text channel.");
        }
        const result = await this.options.setup.assign(guild, purpose as ChannelPurpose, channelId);
        if (result.action === "failed") {
          return reply(result.error ?? "That channel cannot be used.");
        }
        this.options.onSettingsChanged?.();
        const missing = result.missingPermissions.length > 0
          ? ` The bot is missing these permissions there: ${result.missingPermissions.join(", ")}.`
          : "";
        return reply(`${purpose} now uses <#${channelId}>.${missing}`, true, missing ? COLORS.warning : COLORS.success);
      }
      case "catches": {
        const mode = input.options.mode;
        if (!mode || !(CATCH_MODES as readonly string[]).includes(mode)) {
          return reply("Unknown catch mode.");
        }
        this.options.store.update((state) => {
          state.catchMode = mode as CatchMode;
        });
        this.options.onSettingsChanged?.();
        this.options.logger.info("Catch announcement mode changed", { mode, by: input.user.id });
        return reply(`Catch announcements: ${mode}.`, true, COLORS.success);
      }
      case "announce": {
        const category = input.options.category;
        const text = input.options.text?.trim();
        if (!category || !(ANNOUNCEMENT_CATEGORIES as readonly string[]).includes(category) || !text) {
          return reply("Choose a category and enter the announcement text.");
        }
        const ping = input.options.ping !== "false";
        await this.options.announcer.announce(category as AnnouncementCategory, input.options.title?.trim() || undefined, text, input.user.displayName, ping);
        this.options.logger.info("Manual announcement posted", { category, ping, by: input.user.id });
        return reply("Announcement posted.", true, COLORS.success);
      }
      case "unlink":
        return this.adminUnlink(input);
      default:
        return reply("Unknown subcommand.");
    }
  }

  /** Recovery for members who lost their Discord account (or for abuse): removes the link. */
  private async adminUnlink(input: CommandInput): Promise<CommandResponse> {
    const linking = this.options.linking;
    if (!linking) {
      return reply("Account linking is disabled (LINKING_ENABLED=false).");
    }
    const target = input.options.user_id?.trim() ?? "";
    if (!/^\d{17,20}$/.test(target)) {
      return reply("Enter the Discord user ID (17-20 digits) of the linked account.");
    }
    if (!linking.service.available) {
      return reply(linking.api.connected ? "Account linking is not available on the game server yet." : OFFLINE_TEXT);
    }
    const result = await linking.api.unlink(target);
    const sync = await linking.service.sync(target, undefined);
    this.options.logger.info("Admin removed an account link", { target, by: input.user.id, unlinked: result.unlinked });
    if (!result.unlinked) {
      return reply(`<@${target}> has no linked game account.`, true, COLORS.neutral);
    }
    linking.service.notify({ action: "unlinked", discordUserId: target, source: "admin", by: input.user.id, sync });
    const note = sync.problems.length > 0 ? `\nNote: ${sync.problems.join(" ")}` : "";
    return reply(`The game account linked to <@${target}> is unlinked. The player can link again with \`!discord link\`.${note}`, true, COLORS.success);
  }

  private async diagnostics(guild: GuildPort | undefined): Promise<CommandResponse> {
    const { config, store, game } = this.options;
    const state = store.get();
    const lines = [
      `Profile: **${config.profile}**`,
      `Game bridge: **${game.connected ? "connected" : "disconnected"}** (${config.bridge.host}:${config.bridge.port})`,
      `Catch announcements: **${state.catchMode ?? config.catches.mode}**`,
      `Chat relay: **${config.chat.enabled ? "on" : "off"}**`,
      `Spawn alerts: shiny **${config.spawns.shinyEnabled ? "on" : "off"}**, legendary **${config.spawns.legendaryEnabled ? "on" : "off"}**, location **${config.spawns.locationMode}**`,
      `Delivery queues: ${Object.entries(this.options.queueSizes()).map(([name, size]) => `${name} ${size}`).join(", ")}`,
    ];
    if (this.options.activity) {
      lines.push(`Activity log: IP **${config.activity.ipMode}**, retention **${config.activity.retentionDays} days**, GeoIP **${this.geoStatus(this.options.activity)}**`);
    } else {
      lines.push("Activity log: **off**");
    }
    if (this.options.linking) {
      lines.push(`Account linking: **${this.options.linking.service.available ? "available" : game.connected ? "not supported by the game server" : "game offline"}**, nickname sync **${config.linking.nicknameSync ? "on" : "off"}**`);
    } else {
      lines.push("Account linking: **off**");
    }
    const boosters = this.options.boosters;
    lines.push(`Booster rewards: **${!boosters ? "off" : boosters.available ? "available" : game.connected ? "not supported by the game server" : "game offline"}**`);
    if (boosters && guild) {
      const { count, level } = guild.boosts();
      const perks = boosters.perksAvailable ? "applied in the game" : game.connected ? "not supported by the game server" : "game offline";
      lines.push(`Server boosts: **${count}** (Level ${level}); boost perks: **${perks}**`);
    }
    if (guild) {
      const report = await this.options.setup.inspect(guild);
      lines.push("", formatSetupReport(report));
    }
    const metrics = this.options.metrics.snapshot();
    const interesting = Object.entries(metrics)
      .filter(([name]) => /announced|to_game|to_discord|dropped|failed|rate_limited|disconnects|restarts|blocked|linked|unlinked|sync_problems/.test(name))
      .map(([name, value]) => `${name}=${value}`);
    if (interesting.length > 0) {
      lines.push("", `Counters: ${interesting.join(", ")}`);
    }
    return reply(lines.join("\n").slice(0, 4000), true, COLORS.info);
  }

  private geoStatus(activity: ActivityLog): string {
    const geo = activity.geo;
    if (!geo.enabled) {
      return this.options.config.activity.geoipDatabase ? "off (the database can't be read)" : "off";
    }
    const ageDays = geo.builtAt ? (Date.now() - geo.builtAt.getTime()) / 86_400_000 : 0;
    return ageDays > GEOIP_OUTDATED_DAYS ? `${geo.description}, outdated (over ${GEOIP_OUTDATED_DAYS} days old)` : geo.description;
  }
}
