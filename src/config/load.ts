import { existsSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import type { ZodError } from "zod";
import type { CatchMode } from "../utils/stateStore.js";
import type { LogFormat, LogLevel } from "../utils/logger.js";
import type { PingKind } from "../services/pings/pingRoles.js";
import { readEnvFile } from "./envFile.js";
import { envSchema, PROFILES, SPAWN_SOURCES, type ACTIVITY_IP_MODES, type PrizeSpec, type Profile } from "./schema.js";

export interface BotConfig {
  profile: Profile;
  envFile: string;
  discord: {
    token: string;
    applicationId: string | undefined;
    guildId: string;
    adminUserIds: string[];
    adminRoleIds: string[];
  };
  bridge: {
    host: string;
    port: number;
    secret: string;
    requestTimeoutMs: number;
  };
  chat: {
    enabled: boolean;
    maxLength: number;
    userMessages: number;
    userIntervalMs: number;
    globalMessages: number;
    globalIntervalMs: number;
    maxEventAgeSeconds: number;
  };
  catches: {
    mode: CatchMode;
    rareSpecies: Set<string>;
    maxEventAgeSeconds: number;
  };
  spawns: {
    shinyEnabled: boolean;
    legendaryEnabled: boolean;
    locationMode: "none" | "town" | "coordinates";
    shinyLegendaryRoute: "legendary" | "shiny";
    announceStartup: boolean;
    sources: Set<string>;
    maxEventAgeSeconds: number;
  };
  announcements: {
    broadcasts: boolean;
    categories: Set<string>;
    /** Category -> role name ("verified" is the Verified Trainer role). */
    pings: Record<string, string>;
    staffPings: boolean;
    reminders: boolean;
    calendar: boolean;
  };
  pings: {
    /** Opt-in ping roles; empty when PING_ROLES_ENABLED=false. */
    roles: Array<{ kind: PingKind; name: string }>;
  };
  activity: {
    enabled: boolean;
    /** Roles and users allowed to see #player-activity (falls back to the admin lists). */
    viewerRoleIds: string[];
    viewerUserIds: string[];
    ipMode: (typeof ACTIVITY_IP_MODES)[number];
    retentionDays: number;
    file: string;
    geoipDatabase: string | undefined;
  };
  reports: {
    /** Bug reports as posts in the public #bug-reports forum. */
    bugs: boolean;
    /** Player reports as posts in the private #player-reports forum (Admin Logs). */
    players: boolean;
    /** Ping the linked reporter on their bug report's post and its updates. */
    mentionReporter: boolean;
    /** A status tag picked on Discord changes the report in the game. */
    tagSync: boolean;
  };
  patchNotes: {
    enabled: boolean;
    /** Drafts arrive in `<dir>/inbox` (written by the game's deployment); handled ones move to `<dir>/done`. */
    dir: string;
  };
  boosters: {
    /** Soul Coins for server boosters (needs account linking and the game's boosterRewards feature). */
    enabled: boolean;
    /** Ask boosters who are not linked to link their account. */
    reminders: boolean;
    /** Ping the booster on their reward and reminder posts. */
    mention: boolean;
  };
  leaderboards: { enabled: boolean; refreshMinutes: number; championRoleName: string };
  giveaways: {
    /** Needs account linking. */
    enabled: boolean;
    boosterEntries: number;
    itemDelivery: "main" | "hold";
    ping: boolean;
    /** Automatic giveaways; undefined when off. */
    holiday: { prize: PrizeSpec; winners: number; hours: number } | undefined;
    milestone: { every: number; prize: PrizeSpec; winners: number; hours: number } | undefined;
  };
  linking: {
    enabled: boolean;
    verifiedRoleName: string;
    premiumRoleEnabled: boolean;
    premiumRoleName: string;
    /** In-game staff group id -> Discord role name; empty when staff roles are off. */
    staffRoles: Array<{ groupId: number; name: string }>;
    /** #tutor-room and #gm-room, opened by the staff roles. Off without staff roles. */
    staffRooms: boolean;
    /** #tutor-room <-> Counselor and #gm-room <-> Staff in game. Off without staff rooms. */
    staffChat: boolean;
    nicknameSync: boolean;
    resyncMinutes: number;
    membersIntent: boolean;
  };
  status: { refreshSeconds: number };
  autoSetup: boolean;
  artworkDir: string | undefined;
  deliveryQueueSize: number;
  stateFile: string;
  log: { level: LogLevel; format: LogFormat; file: string | undefined };
}

export class ConfigError extends Error {
  constructor(
    message: string,
    readonly problems: string[],
  ) {
    super(message);
    this.name = "ConfigError";
  }
}

export interface LoadOptions {
  /** Profile from the command line; falls back to POKEVERSE_PROFILE, then "development". */
  profile?: string | undefined;
  /** Folder that contains .env.development / .env.production. */
  configDir: string;
  /** Process environment (overrides values from the file). */
  env?: NodeJS.ProcessEnv;
}

const LOOPBACK = new Set(["127.0.0.1", "::1", "localhost"]);

export function isLoopbackHost(host: string): boolean {
  return LOOPBACK.has(host.trim().toLowerCase()) || /^127\.\d+\.\d+\.\d+$/.test(host.trim());
}

export function envFileFor(configDir: string, profile: Profile): string {
  return resolve(configDir, `.env.${profile}`);
}

export function selectProfile(cliProfile: string | undefined, env: NodeJS.ProcessEnv): Profile {
  const value = (cliProfile ?? env.POKEVERSE_PROFILE ?? "development").trim().toLowerCase();
  if (!(PROFILES as readonly string[]).includes(value)) {
    throw new ConfigError(`Unknown profile "${value}"`, [`Profile must be one of: ${PROFILES.join(", ")}`]);
  }
  return value as Profile;
}

function formatZodError(error: ZodError): string[] {
  return error.issues.map((issue) => `${issue.path.join(".") || "config"}: ${issue.message}`);
}

export function loadConfig(options: LoadOptions): BotConfig {
  const env = options.env ?? process.env;
  const profile = selectProfile(options.profile, env);
  const envFile = envFileFor(options.configDir, profile);
  if (!existsSync(envFile)) {
    throw new ConfigError(`Configuration file not found: ${envFile}`, [
      `Create ${envFile} (copy .env.${profile}.example or run the configure script).`,
    ]);
  }

  let fileValues: Record<string, string>;
  try {
    fileValues = readEnvFile(envFile);
  } catch (error) {
    throw new ConfigError(`Cannot read ${envFile}`, [(error as Error).message]);
  }

  const problems: string[] = [];
  if (fileValues.POKEVERSE_PROFILE !== profile) {
    problems.push(
      `POKEVERSE_PROFILE in ${envFile} is "${fileValues.POKEVERSE_PROFILE ?? ""}" but the selected profile is ` +
        `"${profile}". Each profile must have its own file.`,
    );
  }

  const keys = Object.keys(envSchema.shape);
  const merged: Record<string, string> = { ...fileValues };
  for (const key of keys) {
    const value = env[key];
    if (value !== undefined && key !== "POKEVERSE_PROFILE") {
      merged[key] = value;
    }
  }
  merged.POKEVERSE_PROFILE = profile;

  const parsed = envSchema.safeParse(merged);
  if (!parsed.success) {
    throw new ConfigError(`Invalid configuration in ${envFile}`, [...problems, ...formatZodError(parsed.error)]);
  }
  const raw = parsed.data;

  if (profile === "development") {
    if (!isLoopbackHost(raw.BRIDGE_HOST)) {
      problems.push(`BRIDGE_HOST must be a loopback address in development (got "${raw.BRIDGE_HOST}").`);
    }
    if (raw.BRIDGE_ALLOW_REMOTE) {
      problems.push("BRIDGE_ALLOW_REMOTE is not allowed in development.");
    }
    if (raw.PRODUCTION_GUILD_ID && raw.PRODUCTION_GUILD_ID === raw.DISCORD_GUILD_ID) {
      problems.push("DISCORD_GUILD_ID is the production guild. Development must use a separate development guild.");
    }
  } else {
    if (raw.POKEVERSE_CONFIRM_PRODUCTION !== "yes") {
      problems.push("Production requires POKEVERSE_CONFIRM_PRODUCTION=yes in .env.production.");
    }
    if (!isLoopbackHost(raw.BRIDGE_HOST) && !raw.BRIDGE_ALLOW_REMOTE) {
      problems.push("BRIDGE_HOST is not a loopback address; set BRIDGE_ALLOW_REMOTE=true only for a private network or tunnel.");
    }
  }
  if (raw.PING_ROLES_ENABLED) {
    const otherRoles = [
      ...(raw.LINKING_ENABLED ? [raw.VERIFIED_ROLE_NAME, ...(raw.PREMIUM_ROLE_ENABLED ? [raw.PREMIUM_ROLE_NAME] : [])] : []),
      ...(raw.LINKING_ENABLED && raw.STAFF_ROLES_ENABLED ? raw.STAFF_ROLE_NAMES.map((role) => role.name) : []),
    ].map((name) => name.trim().toLowerCase());
    for (const role of raw.PING_ROLE_NAMES) {
      if (otherRoles.includes(role.name.toLowerCase())) {
        problems.push(`PING_ROLE_NAMES: "${role.name}" is also an account linking role; members could hand it to themselves. Use another name.`);
      }
    }
  }
  if (problems.length > 0) {
    throw new ConfigError(`Invalid configuration in ${envFile}`, problems);
  }

  const fromConfigDir = (path: string) => (isAbsolute(path) ? path : resolve(options.configDir, path));
  const autoSetupRaw = raw.AUTO_SETUP?.trim().toLowerCase();
  const autoSetup = autoSetupRaw === undefined || autoSetupRaw === ""
    ? profile === "development"
    : ["1", "true", "yes", "on"].includes(autoSetupRaw);

  return {
    profile,
    envFile,
    discord: {
      token: raw.DISCORD_TOKEN,
      applicationId: raw.DISCORD_APPLICATION_ID,
      guildId: raw.DISCORD_GUILD_ID,
      adminUserIds: raw.DISCORD_ADMIN_USER_IDS,
      adminRoleIds: raw.DISCORD_ADMIN_ROLE_IDS,
    },
    bridge: {
      host: raw.BRIDGE_HOST,
      port: raw.BRIDGE_PORT,
      secret: raw.BRIDGE_SECRET,
      requestTimeoutMs: raw.BRIDGE_REQUEST_TIMEOUT_MS,
    },
    chat: {
      enabled: raw.CHAT_ENABLED,
      maxLength: raw.CHAT_MAX_LENGTH,
      userMessages: raw.CHAT_USER_MESSAGES,
      userIntervalMs: raw.CHAT_USER_INTERVAL_SECONDS * 1000,
      globalMessages: raw.CHAT_GLOBAL_MESSAGES,
      globalIntervalMs: raw.CHAT_GLOBAL_INTERVAL_SECONDS * 1000,
      maxEventAgeSeconds: raw.CHAT_MAX_EVENT_AGE_SECONDS,
    },
    catches: {
      mode: raw.CATCH_MODE ?? (profile === "development" ? "all" : "rare_only"),
      rareSpecies: new Set(raw.CATCH_RARE_SPECIES.map((name) => name.toLowerCase())),
      maxEventAgeSeconds: raw.CATCH_MAX_EVENT_AGE_SECONDS,
    },
    spawns: {
      shinyEnabled: raw.SPAWN_SHINY_ENABLED,
      legendaryEnabled: raw.SPAWN_LEGENDARY_ENABLED,
      locationMode: raw.SPAWN_LOCATION_MODE,
      shinyLegendaryRoute: raw.SPAWN_SHINY_LEGENDARY_ROUTE,
      announceStartup: raw.SPAWN_ANNOUNCE_STARTUP,
      sources: new Set(raw.SPAWN_SOURCES.length > 0 ? raw.SPAWN_SOURCES : SPAWN_SOURCES),
      maxEventAgeSeconds: raw.SPAWN_MAX_EVENT_AGE_SECONDS,
    },
    announcements: {
      broadcasts: raw.ANNOUNCE_BROADCASTS,
      categories: new Set(raw.ANNOUNCE_CATEGORIES),
      pings: raw.ANNOUNCE_PINGS,
      staffPings: raw.ANNOUNCE_STAFF_PINGS,
      reminders: raw.ANNOUNCE_EVENT_REMINDERS,
      calendar: raw.CALENDAR_SYNC_ENABLED,
    },
    pings: { roles: raw.PING_ROLES_ENABLED ? raw.PING_ROLE_NAMES : [] },
    activity: {
      enabled: raw.ACTIVITY_LOG_ENABLED,
      viewerRoleIds: raw.ACTIVITY_LOG_VIEWER_ROLE_IDS.length > 0 || raw.ACTIVITY_LOG_VIEWER_USER_IDS.length > 0
        ? raw.ACTIVITY_LOG_VIEWER_ROLE_IDS
        : raw.DISCORD_ADMIN_ROLE_IDS,
      viewerUserIds: raw.ACTIVITY_LOG_VIEWER_ROLE_IDS.length > 0 || raw.ACTIVITY_LOG_VIEWER_USER_IDS.length > 0
        ? raw.ACTIVITY_LOG_VIEWER_USER_IDS
        : raw.DISCORD_ADMIN_USER_IDS,
      ipMode: raw.ACTIVITY_LOG_IP,
      retentionDays: raw.ACTIVITY_RETENTION_DAYS,
      file: fromConfigDir(raw.ACTIVITY_FILE ?? `data/activity.${profile}.json`),
      geoipDatabase: raw.GEOIP_DATABASE ? fromConfigDir(raw.GEOIP_DATABASE) : undefined,
    },
    reports: {
      bugs: raw.BUG_REPORTS_ENABLED,
      players: raw.PLAYER_REPORTS_ENABLED,
      mentionReporter: raw.REPORT_MENTION_REPORTER,
      tagSync: raw.REPORT_TAG_SYNC,
    },
    patchNotes: {
      enabled: raw.PATCH_NOTES_ENABLED,
      dir: fromConfigDir(raw.PATCH_NOTES_DIR ?? "data/patch-notes"),
    },
    boosters: {
      enabled: raw.BOOSTER_REWARDS_ENABLED && raw.LINKING_ENABLED,
      reminders: raw.BOOSTER_REMINDERS,
      mention: raw.BOOSTER_MENTION,
    },
    leaderboards: {
      enabled: raw.LEADERBOARDS_ENABLED,
      refreshMinutes: raw.LEADERBOARD_REFRESH_MINUTES,
      championRoleName: raw.LEADERBOARD_CHAMPION_ROLE.trim(),
    },
    giveaways: {
      enabled: raw.GIVEAWAYS_ENABLED && raw.LINKING_ENABLED,
      boosterEntries: raw.GIVEAWAY_BOOSTER_ENTRIES,
      itemDelivery: raw.GIVEAWAY_ITEM_DELIVERY,
      ping: raw.GIVEAWAY_PING,
      holiday: raw.GIVEAWAY_HOLIDAY_PRIZE
        ? { prize: raw.GIVEAWAY_HOLIDAY_PRIZE, winners: raw.GIVEAWAY_HOLIDAY_WINNERS, hours: raw.GIVEAWAY_HOLIDAY_HOURS }
        : undefined,
      milestone: raw.GIVEAWAY_MILESTONE_PRIZE && raw.GIVEAWAY_MILESTONE_EVERY > 0
        ? { every: raw.GIVEAWAY_MILESTONE_EVERY, prize: raw.GIVEAWAY_MILESTONE_PRIZE, winners: raw.GIVEAWAY_MILESTONE_WINNERS, hours: raw.GIVEAWAY_MILESTONE_HOURS }
        : undefined,
    },
    linking: {
      enabled: raw.LINKING_ENABLED,
      verifiedRoleName: raw.VERIFIED_ROLE_NAME,
      premiumRoleEnabled: raw.PREMIUM_ROLE_ENABLED,
      premiumRoleName: raw.PREMIUM_ROLE_NAME,
      staffRoles: raw.STAFF_ROLES_ENABLED ? raw.STAFF_ROLE_NAMES : [],
      staffRooms: raw.LINKING_ENABLED && raw.STAFF_ROLES_ENABLED && raw.STAFF_ROOMS_ENABLED && raw.STAFF_ROLE_NAMES.length > 0,
      staffChat: raw.LINKING_ENABLED && raw.STAFF_ROLES_ENABLED && raw.STAFF_ROOMS_ENABLED && raw.STAFF_ROLE_NAMES.length > 0 && raw.STAFF_CHAT_ENABLED,
      nicknameSync: raw.NICKNAME_SYNC,
      resyncMinutes: raw.LINK_RESYNC_MINUTES,
      membersIntent: raw.DISCORD_MEMBERS_INTENT,
    },
    status: { refreshSeconds: raw.STATUS_REFRESH_SECONDS },
    autoSetup,
    artworkDir: raw.POKEMON_ARTWORK_DIR ? fromConfigDir(raw.POKEMON_ARTWORK_DIR) : undefined,
    deliveryQueueSize: raw.DELIVERY_QUEUE_SIZE,
    stateFile: fromConfigDir(raw.STATE_FILE ?? `data/state.${profile}.json`),
    log: {
      level: raw.LOG_LEVEL,
      format: raw.LOG_FORMAT ?? (profile === "development" ? "pretty" : "json"),
      file: raw.LOG_FILE ? fromConfigDir(raw.LOG_FILE) : undefined,
    },
  };
}

/** Human-readable summary for startup logs and check-config (never includes secrets). */
export function describeConfig(config: BotConfig): Record<string, unknown> {
  return {
    profile: config.profile,
    envFile: config.envFile,
    guildId: config.discord.guildId,
    bridge: `${config.bridge.host}:${config.bridge.port}`,
    chat: config.chat.enabled,
    catchMode: config.catches.mode,
    spawns: {
      shiny: config.spawns.shinyEnabled,
      legendary: config.spawns.legendaryEnabled,
      location: config.spawns.locationMode,
    },
    activityLog: config.activity.enabled
      ? { ip: config.activity.ipMode, retentionDays: config.activity.retentionDays, geoip: config.activity.geoipDatabase !== undefined }
      : false,
    reports: { bugs: config.reports.bugs, players: config.reports.players, tagSync: config.reports.tagSync },
    patchNotes: config.patchNotes.enabled ? config.patchNotes.dir : false,
    boosterRewards: config.boosters.enabled ? { reminders: config.boosters.reminders, mention: config.boosters.mention } : false,
    linking: config.linking.enabled
      ? {
          roles: [
            config.linking.verifiedRoleName,
            ...(config.linking.premiumRoleEnabled ? [config.linking.premiumRoleName] : []),
            ...config.linking.staffRoles.map((role) => `${role.name} (game group ${role.groupId})`),
          ],
          nicknameSync: config.linking.nicknameSync,
        }
      : false,
    pingRoles: config.pings.roles.length > 0 ? config.pings.roles.map((role) => role.name) : false,
    autoSetup: config.autoSetup,
    artworkDir: config.artworkDir ?? null,
    stateFile: config.stateFile,
  };
}
