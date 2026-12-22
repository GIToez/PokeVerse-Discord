import type { BotConfig } from "../config/load.js";
import { CommandRouter } from "../commands/router.js";
import { BridgeClient, type ConnectedInfo } from "../integrations/pokeverse/bridgeClient.js";
import {
  createAdminApi,
  createAnnouncementApi,
  createBoosterApi,
  createGameApi,
  createGiveawayApi,
  createLeaderboardApi,
  createLinkApi,
  createReportApi,
  createStaffChatApi,
  type GameApi,
  type LinkApi,
} from "../integrations/pokeverse/gameApi.js";
import { FEATURES, type GameEventEnvelope } from "../integrations/pokeverse/protocol.js";
import { LinkCommands } from "../commands/linkCommands.js";
import { PingCommands } from "../commands/pingCommands.js";
import { ActivityLog } from "../services/activity/activityLog.js";
import { ActivityStore } from "../services/activity/activityStore.js";
import { GeoIp } from "../services/activity/geoip.js";
import { LinkService, type NicknameMode, type SyncResult } from "../services/linking/linkService.js";
import { Announcer } from "../services/announcements/announcer.js";
import { BoosterRewards } from "../services/boosters/boosterRewards.js";
import { CalendarSync } from "../services/calendar/calendarSync.js";
import { CatchAnnouncer } from "../services/catches/catchAnnouncer.js";
import { Giveaways } from "../services/giveaways/giveaways.js";
import { Leaderboards } from "../services/leaderboards/leaderboards.js";
import { GiveawayCommands } from "../commands/giveawayCommands.js";
import { ChatRelay } from "../services/chat/chatRelay.js";
import { StaffChatRelay } from "../services/chat/staffChatRelay.js";
import { PatchNotes } from "../services/patchNotes/patchNotes.js";
import { PingRoles } from "../services/pings/pingRoles.js";
import { ArtworkResolver } from "../services/pokemon/artwork.js";
import { PokemonAutocomplete } from "../services/pokemon/pokemonLookup.js";
import { LegendaryEncounters } from "../services/legendaries/legendaryEncounters.js";
import { ReportForums } from "../services/reports/reportForums.js";
import { SpawnAnnouncer } from "../services/spawns/spawnAnnouncer.js";
import { StatusService } from "../services/status/statusService.js";
import { ChannelSetup } from "../setup/channelSetup.js";
import { DeliveryQueue } from "../utils/deliveryQueue.js";
import type { Logger } from "../utils/logger.js";
import type { Metrics } from "../utils/metrics.js";
import type { StateStore } from "../utils/stateStore.js";
import type { ChannelDirectory, GuildPort } from "./ports.js";

export interface GameIntegrationOptions {
  config: BotConfig;
  store: StateStore;
  channels: ChannelDirectory;
  guild: () => GuildPort | undefined;
  logger: Logger;
  metrics: Metrics;
  /** Injected for tests; defaults to a BridgeClient built from the config. */
  bridge?: BridgeClient;
  now?: () => number;
  /** Delay after a bridge connect before reconciling sessions and resyncing links. */
  reconnectSyncDelayMs?: number;
}

/**
 * Everything between the game bridge and Discord, without a Discord connection:
 * services, queues and event routing. BotApp plugs discord.js into it.
 */
export class GameIntegration {
  readonly bridge: BridgeClient;
  readonly game: GameApi;
  readonly chat: ChatRelay;
  readonly staffChat: StaffChatRelay;
  readonly catches: CatchAnnouncer;
  readonly spawns: SpawnAnnouncer;
  readonly legendaries: LegendaryEncounters;
  readonly announcer: Announcer;
  readonly calendar: CalendarSync;
  readonly status: StatusService;
  readonly setup: ChannelSetup;
  readonly commands: CommandRouter;
  readonly artwork: ArtworkResolver;
  readonly links: LinkApi;
  readonly activity: ActivityLog | undefined;
  readonly linking: LinkService | undefined;
  readonly reports: ReportForums;
  readonly boosters: BoosterRewards | undefined;
  readonly pings: PingRoles;
  readonly patchNotes: PatchNotes;
  readonly giveaways: Giveaways | undefined;
  readonly leaderboards: Leaderboards | undefined;
  private readonly queues: Record<string, DeliveryQueue>;
  private resyncTimer: NodeJS.Timeout | undefined;
  private rolesTimer: NodeJS.Timeout | undefined;
  private rolesInterval: NodeJS.Timeout | undefined;

  constructor(private readonly options: GameIntegrationOptions) {
    const { config, logger, metrics, store, channels } = options;
    this.bridge = options.bridge ?? new BridgeClient({
      host: config.bridge.host,
      port: config.bridge.port,
      secret: config.bridge.secret,
      requestTimeoutMs: config.bridge.requestTimeoutMs,
      logger: logger.child({ component: "bridge" }),
      metrics,
    });
    this.bridge.setLastKnownBootId(store.get().lastBootId);
    this.game = createGameApi(this.bridge);
    this.artwork = new ArtworkResolver(config.artworkDir);

    const queue = (name: string, maxSize = config.deliveryQueueSize) =>
      new DeliveryQueue({ name, maxSize, maxAttempts: 4, retryDelayMs: 1000, logger: logger.child({ component: name }), metrics });
    this.queues = {
      chat: queue("chat", Math.min(config.deliveryQueueSize, 200)),
      catches: queue("catches"),
      spawns: queue("spawns"),
      announcements: queue("announcements"),
      activity: queue("activity"),
      linking: queue("linking", 1000),
      reports: queue("reports", 1000),
      boosters: queue("boosters", 1000),
    };
    this.links = createLinkApi(this.bridge);
    this.pings = new PingRoles({
      roles: config.pings.roles,
      store,
      guild: options.guild,
      logger: logger.child({ component: "pings" }),
      metrics,
    });

    this.chat = new ChatRelay({
      config: config.chat,
      guildId: config.discord.guildId,
      game: this.game,
      channels,
      queue: this.queues.chat!,
      logger: logger.child({ component: "chat" }),
      metrics,
      now: options.now,
    });
    this.catches = new CatchAnnouncer({
      mode: () => store.get().catchMode ?? config.catches.mode,
      rareSpecies: config.catches.rareSpecies,
      maxEventAgeSeconds: config.catches.maxEventAgeSeconds,
      channels,
      queue: this.queues.catches!,
      artwork: this.artwork,
      logger: logger.child({ component: "catches" }),
      metrics,
      now: options.now,
    });
    this.spawns = new SpawnAnnouncer({
      config: config.spawns,
      channels,
      queue: this.queues.spawns!,
      artwork: this.artwork,
      pings: this.pings,
      logger: logger.child({ component: "spawns" }),
      metrics,
      now: options.now,
    });
    this.legendaries = new LegendaryEncounters({
      config: config.spawns,
      channels,
      store,
      queue: this.queues.spawns!,
      artwork: this.artwork,
      pings: this.pings,
      logger: logger.child({ component: "legendaries" }),
      metrics,
      now: options.now,
    });
    const announcementApi = createAnnouncementApi(this.bridge);
    this.calendar = new CalendarSync({
      enabled: config.announcements.calendar,
      reminders: config.announcements.reminders,
      api: announcementApi,
      guild: options.guild,
      channels,
      store,
      queue: this.queues.announcements!,
      pings: this.pings,
      logger: logger.child({ component: "calendar" }),
      metrics,
      now: options.now,
    });
    this.announcer = new Announcer({
      broadcasts: config.announcements.broadcasts,
      categories: config.announcements.categories,
      pings: config.announcements.pings,
      pingRoles: this.pings,
      staffPings: config.announcements.staffPings,
      verifiedRoleName: config.linking.verifiedRoleName,
      guild: options.guild,
      api: announcementApi,
      calendarLink: (key) => this.calendar.link(key),
      maxEventAgeSeconds: 600,
      channels,
      queue: this.queues.announcements!,
      logger: logger.child({ component: "announcements" }),
      metrics,
      now: options.now,
    });
    this.status = new StatusService({
      game: this.game,
      channels,
      store,
      refreshSeconds: config.status.refreshSeconds,
      pings: this.pings,
      logger: logger.child({ component: "status" }),
      metrics,
      now: options.now,
    });
    this.setup = new ChannelSetup(store, logger.child({ component: "setup" }), {
      activity: { enabled: config.activity.enabled, viewerRoleIds: config.activity.viewerRoleIds, viewerUserIds: config.activity.viewerUserIds },
      adminRoleIds: config.discord.adminRoleIds,
      adminUserIds: config.discord.adminUserIds,
      linking: {
        enabled: config.linking.enabled,
        roles: [
          { key: "verified", name: config.linking.verifiedRoleName },
          ...(config.linking.premiumRoleEnabled ? [{ key: "premium" as const, name: config.linking.premiumRoleName }] : []),
          ...config.linking.staffRoles.map(({ groupId, name }) => ({ key: `staff:${groupId}` as const, name })),
        ],
      },
      reports: { bugs: config.reports.bugs, players: config.reports.players },
      boosters: config.boosters.enabled,
      pings: config.announcements.staffPings,
      calendar: config.announcements.calendar,
      staffRooms: config.linking.staffRooms,
      patchNotes: config.patchNotes.enabled,
      giveaways: config.giveaways.enabled,
      leaderboards: config.leaderboards.enabled,
      championRoleName: config.leaderboards.championRoleName || undefined,
      pingRoles: config.pings.roles.map(({ kind, name }) => ({ key: `ping:${kind}` as const, name })),
    });
    this.staffChat = new StaffChatRelay({
      enabled: config.linking.staffChat,
      config: config.chat,
      guildId: config.discord.guildId,
      api: createStaffChatApi(this.bridge),
      channels,
      privacy: (purpose, channelId) => {
        const guild = options.guild();
        return guild ? this.setup.staffRoomPrivacy(guild, purpose, channelId) : undefined;
      },
      queue: this.queues.chat!,
      logger: logger.child({ component: "staff-chat" }),
      metrics,
      now: options.now,
    });
    this.reports = new ReportForums({
      config: config.reports,
      channels,
      guild: options.guild,
      policy: (botUserId) => this.setup.privacyPolicy(botUserId),
      store,
      api: createReportApi(this.bridge),
      queue: this.queues.reports!,
      logger: logger.child({ component: "reports" }),
      metrics,
      now: options.now,
    });
    this.activity = config.activity.enabled
      ? new ActivityLog({
          config: { ipMode: config.activity.ipMode, retentionDays: config.activity.retentionDays },
          channels,
          guild: options.guild,
          policy: (botUserId) => this.setup.privacyPolicy(botUserId),
          store: new ActivityStore({ file: config.activity.file, logger: logger.child({ component: "activity" }) }),
          geo: GeoIp.open(config.activity.geoipDatabase, logger.child({ component: "geoip" })),
          admin: createAdminApi(this.bridge),
          sessionsAvailable: () => this.bridge.hasFeature(FEATURES.playerSessions),
          queue: this.queues.activity!,
          logger: logger.child({ component: "activity" }),
          metrics,
          now: options.now,
          reconcileDelayMs: options.reconnectSyncDelayMs,
        })
      : undefined;
    this.boosters = config.boosters.enabled
      ? new BoosterRewards({
          config: { reminders: config.boosters.reminders, mention: config.boosters.mention, checkMinutes: config.linking.resyncMinutes },
          api: createBoosterApi(this.bridge),
          links: this.links,
          guild: options.guild,
          channels,
          store,
          queue: this.queues.boosters!,
          logger: logger.child({ component: "boosters" }),
          metrics,
          onReward: (reward) => this.activity?.handleBoosterReward(reward),
          now: options.now,
        })
      : undefined;
    this.linking = config.linking.enabled
      ? new LinkService({
          config: config.linking,
          links: this.links,
          guild: options.guild,
          store,
          logger: logger.child({ component: "linking" }),
          metrics,
          onChange: (change) => this.activity?.handleLinkChange(change),
          onSynced: (discordUserId, member, link) => this.boosters?.observe(discordUserId, member, link),
        })
      : undefined;
    this.patchNotes = new PatchNotes({
      enabled: config.patchNotes.enabled,
      dir: config.patchNotes.dir,
      channels,
      store,
      logger: logger.child({ component: "patch-notes" }),
      metrics,
      pingRoles: this.pings,
      now: options.now,
    });
    this.giveaways = config.giveaways.enabled
      ? new Giveaways({
          config: config.giveaways,
          api: createGiveawayApi(this.bridge),
          guild: options.guild,
          channels,
          store,
          logger: logger.child({ component: "giveaways" }),
          metrics,
          onEnded: (giveaway) => this.activity?.handleGiveaway(giveaway),
          now: options.now,
        })
      : undefined;
    this.leaderboards = config.leaderboards.enabled
      ? new Leaderboards({
          api: createLeaderboardApi(this.bridge),
          guild: options.guild,
          channels,
          store,
          logger: logger.child({ component: "leaderboards" }),
          metrics,
          refreshMinutes: config.leaderboards.refreshMinutes,
          now: options.now,
        })
      : undefined;
    this.commands = new CommandRouter({
      config,
      game: this.game,
      artwork: this.artwork,
      autocomplete: new PokemonAutocomplete(this.game),
      status: this.status,
      setup: this.setup,
      announcer: this.announcer,
      store,
      guild: options.guild,
      onSettingsChanged: () => {
        void this.status.render();
        void this.boosters?.ensureInfoPost();
      },
      queueSizes: () => this.queueSizes(),
      logger: logger.child({ component: "commands" }),
      metrics,
      activity: this.activity,
      boosters: this.boosters,
      patchNotes: this.patchNotes,
      leaderboards: this.leaderboards,
      giveaways: this.giveaways
        ? new GiveawayCommands({ giveaways: this.giveaways, ping: config.giveaways.ping, logger: logger.child({ component: "giveaways" }), metrics })
        : undefined,
      pings: this.pings.enabled
        ? new PingCommands({ pings: this.pings, guild: options.guild, logger: logger.child({ component: "pings" }), metrics })
        : undefined,
      linking: this.linking
        ? {
            service: this.linking,
            api: this.links,
            commands: new LinkCommands({
              links: this.links,
              service: this.linking,
              roleNames: {
                verified: config.linking.verifiedRoleName,
                premium: config.linking.premiumRoleEnabled ? config.linking.premiumRoleName : undefined,
              },
              logger: logger.child({ component: "linking" }),
              metrics,
              now: options.now,
            }),
          }
        : undefined,
    });

    this.bridge.on("connected", (info) => this.onConnected(info));
    this.bridge.on("disconnected", (reason) => this.status.onDisconnected(reason));
    this.bridge.on("event", (envelope) => this.dispatch(envelope));
  }

  start(): void {
    this.bridge.start();
    this.status.start();
    this.activity?.start();
    this.linking?.start();
    this.boosters?.start();
    this.calendar.start();
    this.patchNotes.start();
    this.giveaways?.start();
    this.leaderboards?.start();
    this.rolesInterval = setInterval(() => this.syncRoles(), 15 * 60_000);
    this.rolesInterval.unref();
  }

  /** The Admin window's "Ping on Discord" list. */
  syncRoles(): void {
    this.announcer.syncRoles().catch((error: unknown) => {
      this.options.metrics.increment("announcements.roles_failed");
      this.options.logger.warn("Could not send the pingable roles to the game", { error });
    });
  }

  async stop(): Promise<void> {
    this.status.stop();
    clearTimeout(this.resyncTimer);
    clearTimeout(this.rolesTimer);
    clearInterval(this.rolesInterval);
    this.calendar.stop();
    this.patchNotes.stop();
    this.giveaways?.stop();
    this.leaderboards?.stop();
    this.activity?.stop();
    this.linking?.stop();
    this.boosters?.stop();
    this.bridge.stop();
    await Promise.race([
      Promise.all(Object.values(this.queues).map((queue) => queue.idle())),
      new Promise((resolve) => setTimeout(resolve, 5000).unref()),
    ]);
  }

  queueSizes(): Record<string, number> {
    return Object.fromEntries(Object.entries(this.queues).map(([name, queue]) => [name, queue.size]));
  }

  /** Resolves when every delivery queue is empty (used by tests). */
  async idle(): Promise<void> {
    await Promise.all(Object.values(this.queues).map((queue) => queue.idle()));
  }

  dispatch(envelope: GameEventEnvelope): void {
    try {
      const event = envelope.event;
      switch (event.kind) {
        case "chat":
          this.chat.handleGameChat({ ...envelope, event });
          break;
        case "staff_chat":
          this.staffChat.handleGameChat({ ...envelope, event });
          break;
        case "catch":
          this.catches.handle({ ...envelope, event });
          break;
        case "spawn":
          this.spawns.handle({ ...envelope, event });
          break;
        case "legendary":
          this.legendaries.handle({ ...envelope, event });
          break;
        case "announcement":
          this.announcer.handleAnnouncement({ ...envelope, event });
          this.giveaways?.onAnnouncement(event);
          break;
        case "broadcast":
          this.announcer.handleBroadcast({ ...envelope, event });
          break;
        case "restart_warning":
          this.status.onRestartWarning(event, envelope.time);
          break;
        case "server_state":
          this.status.onServerState({ ...envelope, event });
          break;
        case "player_login":
          this.activity?.handleLogin({ ...envelope, event });
          break;
        case "player_logout":
          this.activity?.handleLogout({ ...envelope, event });
          break;
        case "account_link":
          this.syncMember(event.discordUserId, "if_changed", event.action === "unlinked" ? "game" : undefined);
          break;
        case "account_characters":
          this.syncMember(event.discordUserId, "if_changed");
          break;
        case "report":
          this.reports.handle({ ...envelope, event });
          break;
      }
    } catch (error) {
      this.options.metrics.increment("events.errors");
      this.options.logger.error("Failed to handle game event", { id: envelope.id, kind: envelope.event.kind, error });
    }
  }

  /** Re-reads a member's link from the game and syncs roles and nickname (queued, one at a time). */
  syncMember(discordUserId: string, mode: NicknameMode, unlinkedIn?: "game"): void {
    const linking = this.linking;
    if (!linking) {
      return;
    }
    this.queues.linking!.enqueue("link sync", async () => {
      let sync: SyncResult | undefined;
      try {
        if (linking.available) {
          sync = await linking.refresh(discordUserId, mode);
        }
      } finally {
        if (unlinkedIn) {
          linking.notify({ action: "unlinked", discordUserId, source: unlinkedIn, sync });
        }
      }
    });
  }

  /** A member joined (or rejoined) the guild: restore their roles and nickname. */
  onMemberJoin(discordUserId: string): void {
    this.syncMember(discordUserId, "always");
  }

  private onConnected(info: ConnectedInfo): void {
    this.status.onConnected(info).catch((error: unknown) => {
      this.options.logger.warn("Status update after connect failed", { error });
    });
    this.activity?.onConnected(info);
    this.boosters?.onConnected();
    this.calendar.onConnected(this.options.reconnectSyncDelayMs ?? 5000);
    const giveaways = this.giveaways;
    if (giveaways) {
      setTimeout(() => void giveaways.syncGame(), this.options.reconnectSyncDelayMs ?? 5000).unref();
    }
    clearTimeout(this.rolesTimer);
    this.rolesTimer = setTimeout(() => this.syncRoles(), this.options.reconnectSyncDelayMs ?? 5000);
    this.rolesTimer.unref();
    const linking = this.linking;
    if (linking) {
      clearTimeout(this.resyncTimer);
      this.resyncTimer = setTimeout(() => void linking.resyncAll(), this.options.reconnectSyncDelayMs ?? 5000);
      this.resyncTimer.unref();
    }
  }
}
