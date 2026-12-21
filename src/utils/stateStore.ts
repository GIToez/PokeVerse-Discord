import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { z } from "zod";

export const CHANNEL_PURPOSES = [
  "gameChat",
  "catches",
  "shinySpawns",
  "legendarySpawns",
  "announcements",
  "serverStatus",
  "botCommands",
  "playerActivity",
  "bugReports",
  "playerReports",
  "boosterRewards",
  "staffTutors",
  "staffGamemasters",
  "patchNotes",
  "patchNotesReview",
  "giveaways",
  "leaderboards",
] as const;

export type ChannelPurpose = (typeof CHANNEL_PURPOSES)[number];

export const CATCH_MODES = ["all", "rare_only", "shiny_legendary_only", "off"] as const;
export type CatchMode = (typeof CATCH_MODES)[number];

const legendaryEncounterSchema = z.object({
  channelId: z.string(),
  messageId: z.string(),
  threadId: z.string().optional(),
  species: z.string(),
  dexNumber: z.number().optional(),
  tier: z.number().optional(),
  area: z.string().optional(),
  location: z.string().optional(),
  endsAt: z.number().optional(),
  startedAt: z.number(),
  endedAt: z.number().optional(),
  /** A member of a set: the key of its post in `legendarySets`. */
  set: z.string().optional(),
  level: z.number().optional(),
  asleep: z.boolean().optional(),
  /** Mew, found hiding as another Pokemon. */
  revealed: z.boolean().optional(),
});

export type LegendaryEncounterRecord = z.infer<typeof legendaryEncounterSchema>;

const legendarySetSchema = z.object({
  channelId: z.string(),
  messageId: z.string(),
  threadId: z.string().optional(),
  name: z.string(),
  level: z.number().optional(),
  asleep: z.boolean().optional(),
  startedAt: z.number(),
  members: z.array(z.object({
    encounterId: z.number(),
    species: z.string(),
    dexNumber: z.number().optional(),
    area: z.string().optional(),
    /** How it ended, or "awake" for a woken Regi. */
    outcome: z.string().optional(),
    detail: z.string().optional(),
    ended: z.boolean().optional(),
  })),
});

export type LegendarySetRecord = z.infer<typeof legendarySetSchema>;

/** A Discord scheduled event the bot made for a game calendar occurrence. */
const calendarEventSchema = z.object({
  eventId: z.string(),
  name: z.string(),
  description: z.string(),
  /** Unix seconds, as the game has them (the Discord event may start a minute later when created late). */
  startsAt: z.number(),
  endsAt: z.number(),
  status: z.enum(["scheduled", "active"]),
  remindedAt: z.number().optional(),
});

export type CalendarEventRecord = z.infer<typeof calendarEventSchema>;

const reportPostSchema = z.object({
  kind: z.string(),
  channelId: z.string(),
  threadId: z.string(),
  messageId: z.string(),
  /** The status the post's tags show; a different status tag picked on Discord is a staff change. */
  status: z.string(),
  category: z.string().optional(),
  closed: z.boolean().optional(),
  createdAt: z.number(),
});

export type ReportPostRecord = z.infer<typeof reportPostSchema>;

const boosterSchema = z.object({
  /** premiumSince of the boost streak (ms); a different value is a new streak. */
  since: z.number(),
  /** Last week of this streak that was paid, skipped (before linking) or written off. */
  paidWeek: z.number().int().default(0),
  /** Soul Coins deposited in this streak. */
  total: z.number().int().default(0),
  linked: z.boolean().default(false),
  /** When the "link your account" reminder was posted (ms). */
  remindedAt: z.number().optional(),
  missedReminder: z.boolean().optional(),
});

export type BoosterRecord = z.infer<typeof boosterSchema>;

/** A patch notes draft from a deployment, waiting for staff or already decided. */
const patchNotesSchema = z.object({
  title: z.string(),
  posts: z.array(z.string()),
  status: z.enum(["review", "posted", "discarded"]),
  channelId: z.string(),
  controlMessageId: z.string(),
  reviewMessageIds: z.array(z.string()).default([]),
  createdAt: z.number(),
  decidedBy: z.string().optional(),
  decidedAt: z.number().optional(),
  postedChannelId: z.string().optional(),
  postedMessageIds: z.array(z.string()).optional(),
});

export type PatchNotesRecord = z.infer<typeof patchNotesSchema>;

const giveawayEntrySchema = z.object({
  /** Tickets in the draw: 1, more for server boosters. */
  weight: z.number().int().min(1),
  accountKey: z.string().optional(),
  ipKey: z.string().optional(),
  at: z.number(),
});

const giveawayWinnerSchema = z.object({
  userId: z.string(),
  /** paid (Verse Orbs), delivered (item sent), pending (item waiting for /claim). */
  status: z.string(),
  character: z.string().optional(),
  text: z.string(),
  accountKey: z.string().optional(),
  ipKey: z.string().optional(),
  at: z.number(),
});

/** A giveaway the bot runs; the game checks entries and pays (110-discordGiveaways.lua). */
const giveawaySchema = z.object({
  id: z.string(),
  /** timed: a draw at `endsAt`; drop: the first `winners` eligible members to press Claim win. */
  kind: z.enum(["timed", "drop"]),
  /** Who started it: staff (/giveaway), a holiday or a member milestone. */
  source: z.enum(["staff", "holiday", "milestone"]),
  title: z.string(),
  prize: z.object({ kind: z.enum(["orbs", "item"]), amount: z.number().int(), item: z.string().optional(), text: z.string() }),
  winners: z.number().int().min(1),
  minLevel: z.number().int().optional(),
  minDays: z.number().int().optional(),
  createdBy: z.string(),
  createdAt: z.number(),
  endsAt: z.number(),
  channelId: z.string(),
  messageId: z.string().optional(),
  status: z.enum(["open", "ended", "cancelled"]),
  entries: z.record(giveawayEntrySchema).default({}),
  won: z.array(giveawayWinnerSchema).default([]),
  endedAt: z.number().optional(),
  /** When the game was told it ends soon (in-game notices). */
  remindedAt: z.number().optional(),
});

export type GiveawayRecord = z.infer<typeof giveawaySchema>;
export type GiveawayWinnerRecord = z.infer<typeof giveawayWinnerSchema>;

const stateSchema = z.object({
  version: z.literal(1),
  profile: z.string(),
  guildId: z.string().optional(),
  categoryId: z.string().optional(),
  channels: z.record(z.string()).default({}),
  statusMessageId: z.string().optional(),
  catchMode: z.enum(CATCH_MODES).optional(),
  lastBootId: z.string().optional(),
  lastRestartAt: z.number().optional(),
  /** A restart or save the game warned about (unix seconds), shown in #server-status until it happened. */
  pendingRestart: z.object({ at: z.number(), kind: z.enum(["restart", "save"]), bootId: z.string().optional() }).optional(),
  /** The Server Pings post in #server-status for a restart or maintenance; deleted when it's over. */
  serverNotice: z.object({ messageId: z.string(), reason: z.enum(["restart", "maintenance"]) }).optional(),
  adminCategoryId: z.string().optional(),
  staffCategoryId: z.string().optional(),
  /** Roles created or adopted by setup: `verified`, `premium`, `staff:<group id>`, `ping:<kind>`. */
  roles: z.record(z.string()).default({}),
  /**
   * Members the bot gave a linking role or nickname, so they can be cleaned up after an
   * unlink without the privileged members intent. Value: the nickname the bot set, or "".
   */
  linkedMembers: z.record(z.string()).default({}),
  /** Wild legendary encounters with a Discord post, by the game's encounter id. */
  legendaryEncounters: z.record(legendaryEncounterSchema).default({}),
  /** One post for a set of legendaries that appeared together, by "<set id>:<first encounter id>". */
  legendarySets: z.record(legendarySetSchema).default({}),
  /** Discord scheduled events for the game's calendar, by the occurrence's key. */
  calendarEvents: z.record(calendarEventSchema).default({}),
  /** Forum posts of in-game reports, by the game's report id. */
  reportPosts: z.record(reportPostSchema).default({}),
  /** Members seen boosting the server, by Discord user id (booster rewards). */
  boosters: z.record(boosterSchema).default({}),
  /** The "how booster rewards work" post in #booster-rewards; `text` is what it shows now. */
  /** The server boost level and count last seen, to announce level changes. */
  boostLevel: z.object({ level: z.number().int(), boosts: z.number().int() }).optional(),
  boosterInfo: z.object({ channelId: z.string(), messageId: z.string(), text: z.string() }).optional(),
  /** Patch notes drafts from deployments, by release id. */
  patchNotes: z.record(patchNotesSchema).default({}),
  /** Giveaways by id; ended ones are kept a while for rerolls. */
  giveaways: z.record(giveawaySchema).default({}),
  /** #leaderboards: the post of each board, rank snapshots for the arrows, the weeks paid. */
  leaderboards: z.object({
    posts: z.record(z.string()).default({}),
    /** Ranks (by character name) of each board as first seen today, and the day before's. */
    snapshot: z.object({ day: z.string(), ranks: z.record(z.record(z.number())) }).optional(),
    previous: z.record(z.record(z.number())).default({}),
    /** weekStart of the last week whose winners were posted. */
    lastPaidWeek: z.number().optional(),
    /** Who holds the Weekly Champion role, and last week's 1st place name per weekly board. */
    champions: z.array(z.string()).default([]),
    lastWinners: z.record(z.string()).default({}),
  }).default({ posts: {}, previous: {}, champions: [], lastWinners: {} }),
  /** Calendar occurrences (keys) and member milestones that already got their giveaway. */
  giveawayAuto: z.object({ holidays: z.array(z.string()).default([]), milestone: z.number().int().optional() }).default({ holidays: [] }),
});

export type BotState = z.infer<typeof stateSchema>;

/**
 * Small JSON state file (channel IDs, status message, admin overrides).
 * Writes are atomic (temp file + rename). One file per profile.
 */
export class StateStore {
  private state: BotState;

  constructor(
    private readonly file: string,
    private readonly profile: string,
  ) {
    this.state = this.load();
  }

  private load(): BotState {
    if (!existsSync(this.file)) {
      return { version: 1, profile: this.profile, channels: {}, roles: {}, linkedMembers: {}, legendaryEncounters: {}, legendarySets: {}, calendarEvents: {}, reportPosts: {}, boosters: {}, patchNotes: {}, giveaways: {}, giveawayAuto: { holidays: [] }, leaderboards: { posts: {}, previous: {}, champions: [], lastWinners: {} } };
    }
    const parsed = stateSchema.parse(JSON.parse(readFileSync(this.file, "utf8")));
    if (parsed.profile !== this.profile) {
      throw new Error(
        `State file ${this.file} belongs to profile "${parsed.profile}", not "${this.profile}". ` +
          "Each profile must use its own state file.",
      );
    }
    return parsed;
  }

  get(): Readonly<BotState> {
    return this.state;
  }

  getChannelId(purpose: ChannelPurpose): string | undefined {
    return this.state.channels[purpose];
  }

  update(change: (state: BotState) => void): void {
    const next: BotState = structuredClone(this.state);
    change(next);
    this.state = stateSchema.parse(next);
    mkdirSync(dirname(this.file), { recursive: true });
    const temp = `${this.file}.tmp`;
    writeFileSync(temp, JSON.stringify(this.state, null, 2) + "\n");
    renameSync(temp, this.file);
  }
}
