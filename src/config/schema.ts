import { z } from "zod";
import { ANNOUNCEMENT_CATEGORIES } from "../integrations/pokeverse/protocol.js";
import { PING_KINDS, type PingKind } from "../services/pings/pingRoles.js";
import { CATCH_MODES } from "../utils/stateStore.js";

export const PROFILES = ["development", "production"] as const;
export type Profile = (typeof PROFILES)[number];

export const SPAWN_LOCATION_MODES = ["none", "town", "coordinates"] as const;
/** A shiny legendary is announced exactly once, in one of these channels. */
export const SHINY_LEGENDARY_ROUTES = ["legendary", "shiny"] as const;
// The game's spawn sources that can be announced. "staff" (a staff member's /m) is never one of them.
export const SPAWN_SOURCES = ["spawn", "script", "rare", "fishing", "headbutt"] as const;
/** How the private #player-activity channel shows IP addresses. */
export const ACTIVITY_IP_MODES = ["full", "masked", "hidden"] as const;

const snowflake = z.string().regex(/^\d{17,20}$/, "must be a Discord ID (17-20 digits)");

const bool = (fallback: boolean) =>
  z
    .string()
    .optional()
    .transform((value, ctx) => {
      if (value === undefined || value === "") {
        return fallback;
      }
      const normalized = value.trim().toLowerCase();
      if (["1", "true", "yes", "on"].includes(normalized)) {
        return true;
      }
      if (["0", "false", "no", "off"].includes(normalized)) {
        return false;
      }
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: "must be true or false" });
      return z.NEVER;
    });

const int = (fallback: number, min: number, max: number) =>
  z
    .string()
    .optional()
    .transform((value, ctx) => {
      if (value === undefined || value === "") {
        return fallback;
      }
      const parsed = Number(value);
      if (!Number.isInteger(parsed) || parsed < min || parsed > max) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: `must be an integer between ${min} and ${max}` });
        return z.NEVER;
      }
      return parsed;
    });

const list = z
  .string()
  .optional()
  .transform((value) =>
    (value ?? "")
      .split(",")
      .map((item) => item.trim())
      .filter((item) => item !== ""),
  );

const snowflakeList = list.pipe(z.array(snowflake));

/** A prize written as "<count> orbs" or "<count> <item name>" ("5x rare candy" too); "none" (or empty) for none. */
export interface PrizeSpec {
  kind: "orbs" | "item";
  amount: number;
  item?: string;
}

export function parsePrizeSpec(text: string): PrizeSpec | undefined {
  const match = /^(\d{1,4})\s*x?\s+(.{1,60})$/i.exec(text.trim());
  if (!match) {
    return undefined;
  }
  const amount = Number(match[1]);
  const what = match[2]!.trim();
  if (amount < 1) {
    return undefined;
  }
  return /^(verse\s+)?orbs?$/i.test(what) ? { kind: "orbs", amount } : { kind: "item", amount, item: what };
}

const prizeSpec = (fallback: string) =>
  z
    .string()
    .optional()
    .transform((value, ctx): PrizeSpec | undefined => {
      const text = value === undefined ? fallback : value.trim();
      if (text === "" || text.toLowerCase() === "none") {
        return undefined;
      }
      const prize = parsePrizeSpec(text);
      if (!prize) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: `expected "<count> orbs", "<count> <item name>" or none, got "${text}"` });
        return z.NEVER;
      }
      return prize;
    });

const optionalString = z
  .string()
  .optional()
  .transform((value) => (value === undefined || value.trim() === "" ? undefined : value.trim()));

/** Raw environment -> typed config. Profile-dependent defaults are applied in load.ts. */
export const envSchema = z.object({
  POKEVERSE_PROFILE: z.enum(PROFILES),
  POKEVERSE_CONFIRM_PRODUCTION: optionalString,

  DISCORD_TOKEN: z
    .string()
    .min(1, "is required")
    .refine((value) => !/^(your|change|replace|paste)/i.test(value), "still contains the placeholder value"),
  DISCORD_APPLICATION_ID: optionalString.pipe(snowflake.optional()),
  DISCORD_GUILD_ID: snowflake,
  DISCORD_ADMIN_USER_IDS: snowflakeList,
  DISCORD_ADMIN_ROLE_IDS: snowflakeList,
  PRODUCTION_GUILD_ID: optionalString.pipe(snowflake.optional()),

  BRIDGE_HOST: z.string().default("127.0.0.1"),
  BRIDGE_PORT: int(7199, 1, 65535),
  BRIDGE_SECRET: z.string().min(16, "must be at least 16 characters (same value as discordBridgeSecret in the game)"),
  BRIDGE_REQUEST_TIMEOUT_MS: int(5000, 500, 60000),
  BRIDGE_ALLOW_REMOTE: bool(false),

  CHAT_ENABLED: bool(true),
  CHAT_MAX_LENGTH: int(200, 1, 255),
  CHAT_USER_MESSAGES: int(5, 1, 100),
  CHAT_USER_INTERVAL_SECONDS: int(10, 1, 3600),
  CHAT_GLOBAL_MESSAGES: int(20, 1, 1000),
  CHAT_GLOBAL_INTERVAL_SECONDS: int(10, 1, 3600),
  CHAT_MAX_EVENT_AGE_SECONDS: int(30, 1, 3600),

  CATCH_MODE: z.enum(CATCH_MODES).optional(),
  CATCH_RARE_SPECIES: list,
  CATCH_MAX_EVENT_AGE_SECONDS: int(600, 1, 86400),

  SPAWN_SHINY_ENABLED: bool(true),
  SPAWN_LEGENDARY_ENABLED: bool(true),
  SPAWN_LOCATION_MODE: z.enum(SPAWN_LOCATION_MODES).default("town"),
  SPAWN_SHINY_LEGENDARY_ROUTE: z.enum(SHINY_LEGENDARY_ROUTES).default("legendary"),
  SPAWN_ANNOUNCE_STARTUP: bool(false),
  SPAWN_SOURCES: list.pipe(z.array(z.enum(SPAWN_SOURCES))),
  SPAWN_MAX_EVENT_AGE_SECONDS: int(300, 1, 86400),

  ANNOUNCE_BROADCASTS: bool(true),
  /** Ignored: restart and save countdowns live in the #server-status embed. Still accepted so old .env files load. */
  ANNOUNCE_RESTART_WARNINGS: bool(true),
  /** Game announcements posted to #game-announcements ("none" for none). Legendaries have #legendary-spawns. */
  ANNOUNCE_CATEGORIES: z
    .string()
    .default("event,staff,milestone,news")
    .transform((value, context) => {
      const items = value.split(",").map((part) => part.trim().toLowerCase()).filter(Boolean);
      if (items.length === 1 && items[0] === "none") {
        return [];
      }
      const unknown = items.filter((item) => !(ANNOUNCEMENT_CATEGORIES as readonly string[]).includes(item));
      if (unknown.length > 0) {
        context.addIssue({ code: z.ZodIssueCode.custom, message: `unknown categories ${unknown.join(", ")} (use ${ANNOUNCEMENT_CATEGORIES.join(", ")} or none)` });
        return z.NEVER;
      }
      return [...new Set(items)];
    }),
  /**
   * The role each category pings on its own: "<category>=<role name or verified>" pairs. Events only ping for
   * holidays and the weekend events, never for bonus events staff start. A category with a ping role
   * (PING_ROLE_NAMES) pings that instead.
   */
  ANNOUNCE_PINGS: z
    .string()
    .default("")
    .transform((value, context) => {
      const pings: Record<string, string> = {};
      for (const item of value.split(",").map((part) => part.trim()).filter(Boolean)) {
        const match = /^([a-z]+)\s*=\s*(.{1,100})$/i.exec(item);
        const category = match?.[1]?.toLowerCase() ?? "";
        const role = match?.[2]?.trim() ?? "";
        if (!match || !(ANNOUNCEMENT_CATEGORIES as readonly string[]).includes(category) || /^@?(everyone|here)$/i.test(role)) {
          context.addIssue({ code: z.ZodIssueCode.custom, message: `expected "<category>=<role name>" pairs (never everyone or here), got "${item}"` });
          return z.NEVER;
        }
        pings[category] = role;
      }
      return pings;
    }),
  /** Opt-in ping roles members turn on and off themselves (Onboarding, Channels & Roles, /pings). */
  PING_ROLES_ENABLED: bool(true),
  /** "<kind>=<role name>" pairs; leave a kind out to never ping for it. */
  PING_ROLE_NAMES: z
    .string()
    .default("event=Event Pings,tournament=Tournament Pings,shiny=Shiny Pings,legendary=Legendary Pings,news=News Pings,server=Server Pings")
    .transform((value, context) => {
      const roles: Array<{ kind: PingKind; name: string }> = [];
      for (const item of value.split(",").map((part) => part.trim()).filter(Boolean)) {
        const match = /^([a-z]+)\s*=\s*(.{1,100})$/i.exec(item);
        const kind = (match?.[1]?.toLowerCase() ?? "") as PingKind;
        const name = match?.[2]?.trim() ?? "";
        if (
          !match || !PING_KINDS.includes(kind) || /^@?(everyone|here)$/i.test(name) ||
          roles.some((role) => role.kind === kind || role.name.toLowerCase() === name.toLowerCase())
        ) {
          context.addIssue({ code: z.ZodIssueCode.custom, message: `expected "<${PING_KINDS.join("|")}>=<role name>" pairs with unique kinds and names, got "${item}"` });
          return z.NEVER;
        }
        roles.push({ kind, name });
      }
      return roles;
    }),
  /** Staff broadcasts may ping the role they name (@everyone only from Gamemasters up; the game checks). */
  ANNOUNCE_STAFF_PINGS: bool(true),
  /** A short post an hour before a calendar event starts. */
  ANNOUNCE_EVENT_REMINDERS: bool(true),
  /** A Discord scheduled event for each game calendar event of the next 30 days. */
  CALENDAR_SYNC_ENABLED: bool(true),

  ACTIVITY_LOG_ENABLED: bool(true),
  ACTIVITY_LOG_VIEWER_ROLE_IDS: snowflakeList,
  ACTIVITY_LOG_VIEWER_USER_IDS: snowflakeList,
  ACTIVITY_LOG_IP: z.enum(ACTIVITY_IP_MODES).default("full"),
  ACTIVITY_RETENTION_DAYS: int(30, 1, 3650),
  ACTIVITY_FILE: optionalString,
  GEOIP_DATABASE: optionalString,

  BUG_REPORTS_ENABLED: bool(true),
  PLAYER_REPORTS_ENABLED: bool(true),
  REPORT_MENTION_REPORTER: bool(true),
  REPORT_TAG_SYNC: bool(true),

  /** Deployment patch notes: reviewed in #patch-notes-review, posted in #patch-notes. */
  PATCH_NOTES_ENABLED: bool(true),
  PATCH_NOTES_DIR: optionalString,

  BOOSTER_REWARDS_ENABLED: bool(true),
  BOOSTER_REMINDERS: bool(true),
  BOOSTER_MENTION: bool(true),

  /** #leaderboards and /leaderboard (the weekly prizes need giveaways on in the game). */
  LEADERBOARDS_ENABLED: bool(true),
  LEADERBOARD_REFRESH_MINUTES: int(30, 5, 1440),
  /** The role the weekly boards' #1s get for the week ("" for none). */
  LEADERBOARD_CHAMPION_ROLE: z.string().default("Weekly Champion"),
  /** Giveaways for linked members (#giveaways, /giveaway, /claim); needs account linking. */
  GIVEAWAYS_ENABLED: bool(true),
  /** Extra draw entries for server boosters. */
  GIVEAWAY_BOOSTER_ENTRIES: int(1, 0, 10),
  /** Item prizes go to the winner's main character (main) or wait for /claim (hold). */
  GIVEAWAY_ITEM_DELIVERY: z.enum(["main", "hold"]).default("main"),
  /** New giveaways ping the Verified Trainer role (staff can turn it off per giveaway). */
  GIVEAWAY_PING: bool(true),
  /** A giveaway when a holiday starts in the game calendar: "<count> orbs" or "<count> <item name>", "none" for none. */
  GIVEAWAY_HOLIDAY_PRIZE: prizeSpec("25 orbs"),
  GIVEAWAY_HOLIDAY_WINNERS: int(3, 1, 50),
  GIVEAWAY_HOLIDAY_HOURS: int(48, 1, 720),
  /** A giveaway every this many Discord members (0: never). */
  GIVEAWAY_MILESTONE_EVERY: int(100, 0, 1_000_000),
  GIVEAWAY_MILESTONE_PRIZE: prizeSpec("50 orbs"),
  GIVEAWAY_MILESTONE_WINNERS: int(5, 1, 50),
  GIVEAWAY_MILESTONE_HOURS: int(48, 1, 720),

  LINKING_ENABLED: bool(true),
  VERIFIED_ROLE_NAME: z.string().trim().min(1).max(100).default("Verified Trainer"),
  PREMIUM_ROLE_ENABLED: bool(true),
  PREMIUM_ROLE_NAME: z.string().trim().min(1).max(100).default("Ace Trainer"),
  NICKNAME_SYNC: bool(true),
  STAFF_ROLES_ENABLED: bool(true),
  /** Private staff rooms (#tutor-room, #gm-room) that the staff roles open. Needs staff roles. */
  STAFF_ROOMS_ENABLED: bool(true),
  /** Relays the staff rooms with the in-game Counselor and Staff channels (game feature staffChat). */
  STAFF_CHAT_ENABLED: bool(true),
  STAFF_ROLE_NAMES: z
    .string()
    .default("2=Tutor,3=Senior Tutor,4=Gamemaster,5=Community Manager,6=God")
    .transform((value, context) => {
      const roles: Array<{ groupId: number; name: string }> = [];
      for (const item of value.split(",").map((part) => part.trim()).filter(Boolean)) {
        const match = /^(\d{1,3})\s*=\s*(.{1,100})$/.exec(item);
        const groupId = match ? Number(match[1]) : NaN;
        if (!match || groupId < 2 || roles.some((role) => role.groupId === groupId || role.name === match[2]!.trim())) {
          context.addIssue({ code: z.ZodIssueCode.custom, message: `expected "<group id 2 or higher>=<role name>" pairs with unique ids and names, got "${item}"` });
          return z.NEVER;
        }
        roles.push({ groupId, name: match[2]!.trim() });
      }
      return roles.sort((a, b) => a.groupId - b.groupId);
    }),
  LINK_RESYNC_MINUTES: int(15, 0, 1440),
  DISCORD_MEMBERS_INTENT: bool(false),

  STATUS_REFRESH_SECONDS: int(60, 15, 3600),
  AUTO_SETUP: z.string().optional(),
  POKEMON_ARTWORK_DIR: optionalString,
  DELIVERY_QUEUE_SIZE: int(500, 10, 10000),

  STATE_FILE: optionalString,
  LOG_LEVEL: z.enum(["debug", "info", "warn", "error"]).default("info"),
  LOG_FORMAT: z.enum(["json", "pretty"]).optional(),
  LOG_FILE: optionalString,
});

export type RawEnv = z.input<typeof envSchema>;
export type ParsedEnv = z.output<typeof envSchema>;
