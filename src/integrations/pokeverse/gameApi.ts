import type { BridgeClient } from "./bridgeClient.js";
import {
  adminSessionsResultSchema,
  announcementRolesResultSchema,
  calendarRangeResultSchema,
  boostLevelResultSchema,
  boosterRulesResultSchema,
  boosterWeekResultSchema,
  bridgeConfigResultSchema,
  chatSendResultSchema,
  giveawayAnnounceResultSchema,
  giveawayAwardResultSchema,
  giveawayCheckResultSchema,
  giveawayClaimResultSchema,
  giveawayPendingResultSchema,
  giveawayPrizeResultSchema,
  giveawayRulesResultSchema,
  leaderboardPayoutSchema,
  leaderboardResultSchema,
  linkAccountResultSchema,
  linkCharactersResultSchema,
  linkListResultSchema,
  linkSummarySchema,
  pokemonResultSchema,
  pokemonSearchResultSchema,
  reportGetResultSchema,
  reportScreenshotResultSchema,
  reportSetStatusResultSchema,
  serverStatusResultSchema,
  trainerResultSchema,
  unlinkResultSchema,
  type AdminSessionsResult,
  type BoostLevelResult,
  type BoosterRules,
  type BoosterWeekResult,
  type BridgeConfigResult,
  type CalendarRangeResult,
  type GiveawayAnnounceResult,
  type GiveawayAwardResult,
  type GiveawayCheckResult,
  type GiveawayClaimResult,
  type GiveawayPendingResult,
  type GiveawayPrizeKind,
  type GiveawayPrizeResult,
  type GiveawayRules,
  type LeaderboardBoard,
  type LeaderboardPayout,
  type LeaderboardResult,
  type StaffRoom,
  type LinkAccountResult,
  type LinkCharactersResult,
  type LinkListResult,
  type LinkSummary,
  type PokemonResult,
  type ReportGetResult,
  type ReportScreenshotResult,
  type ReportSetStatusResult,
  type ServerStatusResult,
  type TrainerResult,
} from "./protocol.js";

/** Read-only game lookups plus chat delivery, all through the authenticated bridge. */
export interface GameApi {
  readonly connected: boolean;
  lookupTrainer(name: string): Promise<TrainerResult>;
  lookupPokemon(name: string): Promise<PokemonResult>;
  searchPokemon(query: string, limit: number): Promise<string[]>;
  serverStatus(): Promise<ServerStatusResult>;
  sendChat(author: string, text: string): Promise<{ delivered: number; text: string }>;
  bridgeConfig(): Promise<BridgeConfigResult>;
}

/**
 * Account linking requests. Each one acts for exactly one Discord user: the user who ran
 * the command, or the target of an admin-only command.
 */
export interface LinkApi {
  readonly connected: boolean;
  hasFeature(feature: string): boolean;
  redeem(discordUserId: string, code: string): Promise<LinkSummary>;
  account(discordUserId: string): Promise<LinkAccountResult>;
  characters(discordUserId: string): Promise<LinkCharactersResult>;
  setMain(discordUserId: string, character: string): Promise<LinkSummary>;
  unlink(discordUserId: string): Promise<{ unlinked: boolean }>;
  list(offset: number, limit: number): Promise<LinkListResult>;
}

/** The in-game staff channels (feature `staffChat`). */
export interface StaffChatApi {
  readonly connected: boolean;
  hasFeature(feature: string): boolean;
  send(room: StaffRoom, author: string, text: string): Promise<{ delivered: number; text: string }>;
}

export interface AdminApi {
  readonly connected: boolean;
  sessions(): Promise<AdminSessionsResult>;
}

/** Announcements and the calendar. */
export interface AnnouncementApi {
  readonly connected: boolean;
  hasFeature(feature: string): boolean;
  /** Tells the game which Discord roles staff can ping from the Admin window. Resolves with how many it kept. */
  roles(roles: string[], everyone: boolean): Promise<number>;
  /** The calendar's events overlapping [from, to] (unix seconds). */
  calendarRange(from: number, to: number): Promise<CalendarRangeResult>;
}

/** In-game reports: a status tag picked on a forum post answers the report; screenshots are read in slices. */
export interface ReportApi {
  readonly connected: boolean;
  setStatus(id: number, status: string, by: string, note?: string): Promise<ReportSetStatusResult>;
  get(id: number): Promise<ReportGetResult>;
  /** Up to `length` base64 characters of the screenshot from `offset` (the game caps a slice). */
  screenshot(id: number, offset: number, length: number): Promise<ReportScreenshotResult>;
}

/** Server boost rewards: Soul Coins for every 7 days of continuous boosting (linked accounts only). */
export interface BoosterApi {
  readonly connected: boolean;
  hasFeature(feature: string): boolean;
  rules(): Promise<BoosterRules>;
  /**
   * Deposits week `week` of the boost that started at `boostSince` (unix seconds); idempotent.
   * `serverBoosts`: the server's boost count now, for the community bonus.
   */
  week(discordUserId: string, boostSince: number, week: number, serverBoosts: number): Promise<BoosterWeekResult>;
  /** Tells the game the server boost level (0-3) for its server-wide perks (`boostPerks`). */
  level(level: number, boosts: number): Promise<BoostLevelResult>;
}

/** A prize as staff enter it; the game checks and names it. */
export interface GiveawayPrizeSpec {
  kind: GiveawayPrizeKind;
  amount: number;
  /** Item name or id (items only). */
  item?: string;
}

export interface GiveawayEntryRules {
  /** Unix seconds: the link must be older than the giveaway. */
  linkedBefore?: number;
  minLevel?: number;
  minDays?: number;
}

/** A giveaway as the in-game notices tell it (giveaway.announce). */
export interface GiveawayNotice {
  id: string;
  title: string;
  /** The prize as text: "1 Verse Orb". */
  prize: string;
  kind: "timed" | "drop";
  /** Unix seconds. */
  endsAt: number;
  minLevel: number;
}

export type GiveawayNoticeEvent = "start" | "reminder" | "end" | "cancel";

/** Discord giveaways: the game checks who may enter and pays the prizes (linked accounts only). */
export interface GiveawayApi {
  readonly connected: boolean;
  rules(): Promise<GiveawayRules>;
  prize(prize: GiveawayPrizeSpec): Promise<GiveawayPrizeResult>;
  check(discordUserId: string, rules: GiveawayEntryRules): Promise<GiveawayCheckResult>;
  /** Idempotent per giveaway and winner. `deliver: "hold"` keeps an item prize for /claim. */
  award(giveawayId: string, discordUserId: string, prize: GiveawayPrizeSpec, title: string, deliver: "main" | "hold"): Promise<GiveawayAwardResult>;
  pending(discordUserId: string): Promise<GiveawayPendingResult>;
  claim(discordUserId: string, character: string): Promise<GiveawayClaimResult>;
  /** Tells the trainers in the game (start, reminder, end with the winners' names, cancel). */
  announce(event: GiveawayNoticeEvent, giveaway: GiveawayNotice): Promise<GiveawayAnnounceResult>;
  /** The open giveaways, without a notice: the game tells trainers of them at login. */
  syncNotices(open: GiveawayNotice[]): Promise<GiveawayAnnounceResult>;
}

export function createGameApi(client: BridgeClient): GameApi {
  return {
    get connected() {
      return client.connected;
    },
    lookupTrainer: (name) => client.request("trainer.lookup", { name }, trainerResultSchema),
    lookupPokemon: (name) => client.request("pokemon.lookup", { name }, pokemonResultSchema),
    searchPokemon: async (query, limit) =>
      (await client.request("pokemon.search", { query, limit }, pokemonSearchResultSchema)).names,
    serverStatus: () => client.request("server.status", {}, serverStatusResultSchema),
    sendChat: (author, text) => client.request("chat.send", { author, text }, chatSendResultSchema),
    bridgeConfig: () => client.request("bridge.config", {}, bridgeConfigResultSchema),
  };
}

export function createLinkApi(client: BridgeClient): LinkApi {
  return {
    get connected() {
      return client.connected;
    },
    hasFeature: (feature) => client.hasFeature(feature),
    redeem: (discordUserId, code) => client.request("link.redeem", { discordUserId, code }, linkSummarySchema),
    account: (discordUserId) => client.request("link.account", { discordUserId }, linkAccountResultSchema),
    characters: (discordUserId) => client.request("link.characters", { discordUserId }, linkCharactersResultSchema),
    setMain: (discordUserId, character) => client.request("link.setMain", { discordUserId, character }, linkSummarySchema),
    unlink: (discordUserId) => client.request("link.unlink", { discordUserId }, unlinkResultSchema),
    list: (offset, limit) => client.request("link.list", { offset, limit }, linkListResultSchema),
  };
}

export function createAdminApi(client: BridgeClient): AdminApi {
  return {
    get connected() {
      return client.connected;
    },
    sessions: () => client.request("admin.sessions", {}, adminSessionsResultSchema),
  };
}

export function createStaffChatApi(client: BridgeClient): StaffChatApi {
  return {
    get connected() {
      return client.connected;
    },
    hasFeature: (feature) => client.hasFeature(feature),
    send: (room, author, text) => client.request("chat.staff", { room, author, text }, chatSendResultSchema),
  };
}

export function createBoosterApi(client: BridgeClient): BoosterApi {
  return {
    get connected() {
      return client.connected;
    },
    hasFeature: (feature) => client.hasFeature(feature),
    rules: () => client.request("booster.rules", {}, boosterRulesResultSchema),
    week: (discordUserId, boostSince, week, serverBoosts) =>
      client.request("booster.week", { discordUserId, boostSince, week, serverBoosts }, boosterWeekResultSchema),
    level: (level, boosts) => client.request("boost.level", { level, boosts }, boostLevelResultSchema),
  };
}

export function createReportApi(client: BridgeClient): ReportApi {
  return {
    get connected() {
      return client.connected;
    },
    setStatus: (id, status, by, note) =>
      client.request("report.setStatus", { id, status, by, ...(note ? { note } : {}) }, reportSetStatusResultSchema),
    get: (id) => client.request("report.get", { id }, reportGetResultSchema),
    screenshot: (id, offset, length) => client.request("report.screenshot", { id, offset, length }, reportScreenshotResultSchema),
  };
}

export function createAnnouncementApi(client: BridgeClient): AnnouncementApi {
  return {
    get connected() {
      return client.connected;
    },
    hasFeature: (feature) => client.hasFeature(feature),
    roles: async (roles, everyone) =>
      (await client.request("announcements.roles", { roles, everyone }, announcementRolesResultSchema)).roles,
    calendarRange: (from, to) => client.request("calendar.range", { from, to }, calendarRangeResultSchema),
  };
}

export function createGiveawayApi(client: BridgeClient): GiveawayApi {
  return {
    get connected() {
      return client.connected;
    },
    rules: () => client.request("giveaway.rules", {}, giveawayRulesResultSchema),
    prize: (prize) => client.request("giveaway.prize", { ...prize }, giveawayPrizeResultSchema),
    check: (discordUserId, rules) => client.request("giveaway.check", { discordUserId, ...rules }, giveawayCheckResultSchema),
    award: (giveawayId, discordUserId, prize, title, deliver) =>
      client.request("giveaway.award", { giveawayId, discordUserId, prize: { ...prize }, title, deliver }, giveawayAwardResultSchema),
    pending: (discordUserId) => client.request("giveaway.pending", { discordUserId }, giveawayPendingResultSchema),
    claim: (discordUserId, character) => client.request("giveaway.claim", { discordUserId, character }, giveawayClaimResultSchema),
    announce: (event, giveaway) => client.request("giveaway.announce", { event, giveaway: { ...giveaway } }, giveawayAnnounceResultSchema),
    syncNotices: (open) => client.request("giveaway.announce", { event: "sync", open: open.map((giveaway) => ({ ...giveaway })) }, giveawayAnnounceResultSchema),
  };
}

/** Discord leaderboards: the game ranks and pays the weekly prizes. */
export interface LeaderboardApi {
  readonly connected: boolean;
  get(board: LeaderboardBoard, discordUserId?: string): Promise<LeaderboardResult>;
  /** The last finished week's winners, paid the first time (repeat calls pay nothing new). */
  payout(): Promise<LeaderboardPayout>;
}

export function createLeaderboardApi(client: BridgeClient): LeaderboardApi {
  return {
    get connected() {
      return client.connected;
    },
    get: (board, discordUserId) =>
      client.request("leaderboard.get", discordUserId ? { board, discordUserId } : { board }, leaderboardResultSchema),
    payout: () => client.request("leaderboard.payout", {}, leaderboardPayoutSchema),
  };
}
