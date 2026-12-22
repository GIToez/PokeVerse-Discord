import { randomBytes } from "node:crypto";
import type { APIEmbed } from "discord.js";
import type { ChannelDirectory, GuildPort, OutgoingMessage } from "../../bot/ports.js";
import type { PrizeSpec } from "../../config/schema.js";
import { BridgeRequestError, BridgeUnavailableError } from "../../integrations/pokeverse/bridgeClient.js";
import type { GiveawayApi, GiveawayNotice, GiveawayNoticeEvent, GiveawayPrizeSpec } from "../../integrations/pokeverse/gameApi.js";
import type { AnnouncementEvent, GiveawayCheckResult } from "../../integrations/pokeverse/protocol.js";
import { discordTimestamp, truncate } from "../../utils/format.js";
import type { Logger } from "../../utils/logger.js";
import type { Metrics } from "../../utils/metrics.js";
import type { GiveawayRecord, GiveawayWinnerRecord, StateStore } from "../../utils/stateStore.js";
import { plain } from "../embeds.js";

export const GIVEAWAY_BUTTON = "giveaway";
const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
/** Ended and cancelled giveaways are kept this long (rerolls, the staff list), then forgotten. */
const KEEP_MS = 30 * DAY_MS;
const POST_REFRESH_MS = 5000;
const MAX_WINNERS = 50;
const MAX_DURATION_MS = 30 * DAY_MS;
const MIN_DURATION_MS = 60_000;
const MAX_HOLIDAY_KEYS = 50;
/** In-game reminder: this long before the end, for giveaways that run at least REMINDER_MIN_MS. */
const REMINDER_BEFORE_MS = HOUR_MS;
const REMINDER_MIN_MS = 3 * HOUR_MS;
/** Giveaway gold. */
const NOT_SUPPORTED = "The game server doesn't support giveaways yet; it needs an update first.";
const OPEN_COLOR = 0xf5b041;
const ENDED_COLOR = 0x64748b;

export type GiveawayKind = GiveawayRecord["kind"];
export type GiveawaySource = GiveawayRecord["source"];

export interface GiveawaysConfig {
  boosterEntries: number;
  itemDelivery: "main" | "hold";
  ping: boolean;
  holiday: { prize: PrizeSpec; winners: number; hours: number } | undefined;
  milestone: { every: number; prize: PrizeSpec; winners: number; hours: number } | undefined;
}

export interface GiveawaysOptions {
  config: GiveawaysConfig;
  api: GiveawayApi;
  guild: () => GuildPort | undefined;
  channels: ChannelDirectory;
  store: StateStore;
  logger: Logger;
  metrics: Metrics;
  /** Told when a giveaway ends (staff activity log). */
  onEnded?: (giveaway: GiveawayRecord) => void;
  now?: () => number;
  random?: () => number;
  tickMs?: number;
  milestoneMinutes?: number;
  /** Wait before the post shows a new entry count, so a rush of entries is one edit. */
  postRefreshMs?: number;
}

export interface NewGiveaway {
  kind: GiveawayKind;
  source: GiveawaySource;
  title: string;
  prize: PrizeSpec;
  winners: number;
  durationMs: number;
  minLevel?: number | undefined;
  minDays?: number | undefined;
  ping: boolean;
  createdBy: string;
}

export type CreateResult = { ok: true; giveaway: GiveawayRecord } | { ok: false; error: string };

/** "30m", "12h", "3d", "1d12h" -> milliseconds; undefined when it can't be read. */
export function parseDuration(text: string): number | undefined {
  const value = text.trim().toLowerCase().replace(/\s+/g, "");
  if (!/^(\d+[mhdw])+$/.test(value)) {
    return undefined;
  }
  const unit: Record<string, number> = { m: 60_000, h: HOUR_MS, d: DAY_MS, w: 7 * DAY_MS };
  let total = 0;
  for (const [, count, letter] of value.matchAll(/(\d+)([mhdw])/g)) {
    total += Number(count) * unit[letter!]!;
  }
  return total;
}

function newId(now: number): string {
  return `g${now.toString(36)}${randomBytes(2).toString("hex")}`;
}

function reasonText(check: GiveawayCheckResult, giveaway: GiveawayRecord): string {
  switch (check.reason) {
    case "not_linked":
      return "You need a linked PokeVerse account to enter: type `!discord link` in the game, then use `/link` here.";
    case "linked_late":
      return "Your account was linked after this giveaway started, so it can't enter this one. You're all set for the next giveaway!";
    case "staff":
      return "Staff accounts can't enter giveaways.";
    case "level":
      return `You need a character at level ${giveaway.minLevel ?? 0} or higher to enter (your highest is ${check.level ?? 0}).`;
    case "days":
      return `You need to have played on ${giveaway.minDays ?? 0} different days to enter (so far: ${check.days ?? 0}). Keep playing!`;
    default:
      return "You can't enter this giveaway right now.";
  }
}

function deliveryText(winner: GiveawayWinnerRecord): string {
  if (winner.status === "paid") {
    return "added to the account's Verse Orb balance";
  }
  if (winner.status === "delivered") {
    return winner.character ? `sent to ${plain(winner.character)}'s PC inbox` : "sent to the PC inbox";
  }
  if (winner.character) {
    return `waiting for ${plain(winner.character)}'s next login (or use \`/claim\`)`;
  }
  return "waiting: use `/claim` here or `!claim` in game";
}

/**
 * Giveaways for linked members. The bot keeps the giveaway, its post and entries, and draws the
 * winners; the game (giveaway.* requests) decides who may enter and pays, once per giveaway and
 * winner, so a retried draw never pays twice.
 *
 * - timed: members press Enter; at `endsAt` the winners are drawn (boosters get extra entries).
 *   Each drawn member is checked again; one game account and one IP address win once.
 * - drop: the first `winners` eligible members to press Claim win at once.
 * Holiday giveaways start when the game calendar starts a holiday; milestone giveaways when the
 * Discord server reaches every `milestone.every` members. Everything runs one step at a time.
 */
export class Giveaways {
  private chain: Promise<unknown> = Promise.resolve();
  private timer: NodeJS.Timeout | undefined;
  private milestoneTimer: NodeJS.Timeout | undefined;
  private readonly refreshTimers = new Map<string, NodeJS.Timeout>();

  constructor(private readonly options: GiveawaysOptions) {}

  private get now(): number {
    return (this.options.now ?? Date.now)();
  }

  private random(): number {
    return (this.options.random ?? Math.random)();
  }

  start(): void {
    this.timer = setInterval(() => void this.tick(), this.options.tickMs ?? 30_000);
    this.timer.unref();
    if (this.options.config.milestone) {
      this.milestoneTimer = setInterval(() => void this.checkMilestone(), (this.options.milestoneMinutes ?? 10) * 60_000);
      this.milestoneTimer.unref();
      void this.checkMilestone();
    }
  }

  stop(): void {
    clearInterval(this.timer);
    clearInterval(this.milestoneTimer);
    for (const timer of this.refreshTimers.values()) {
      clearTimeout(timer);
    }
    this.refreshTimers.clear();
  }

  /** Resolves when queued work is done (tests). */
  async idle(): Promise<void> {
    let last: Promise<unknown>;
    do {
      last = this.chain;
      await last.catch(() => undefined);
    } while (last !== this.chain);
  }

  private run<T>(work: () => Promise<T>): Promise<T> {
    const next = this.chain.then(work, work);
    this.chain = next.catch(() => undefined);
    return next;
  }

  get(id: string): GiveawayRecord | undefined {
    return this.options.store.get().giveaways[id];
  }

  /** Open giveaways first, newest first. */
  list(): GiveawayRecord[] {
    return Object.values(this.options.store.get().giveaways).sort((a, b) =>
      (a.status === "open" ? 0 : 1) - (b.status === "open" ? 0 : 1) || b.createdAt - a.createdAt);
  }

  // Starting -----------------------------------------------------------------------------------

  create(input: NewGiveaway): Promise<CreateResult> {
    return this.run(() => this.createNow(input));
  }

  private async createNow(input: NewGiveaway): Promise<CreateResult> {
    const sink = this.options.channels.get("giveaways");
    if (!sink) {
      return { ok: false, error: "The #giveaways channel is not set up. Run `/pokeverse setup` first." };
    }
    if (!this.options.api.connected) {
      return { ok: false, error: "The game server is offline, so the prize can't be checked. Try again when it's back." };
    }
    if (input.winners < 1 || input.winners > MAX_WINNERS) {
      return { ok: false, error: `Winners must be from 1 to ${MAX_WINNERS}.` };
    }
    if (input.durationMs < MIN_DURATION_MS || input.durationMs > MAX_DURATION_MS) {
      return { ok: false, error: "A giveaway runs from 1 minute to 30 days." };
    }
    const title = input.title.trim().replace(/\s+/g, " ").slice(0, 100);
    if (!title) {
      return { ok: false, error: "Give the giveaway a title." };
    }

    let prizeText: string;
    let rules: { minLevel: number; minDays: number };
    try {
      const prize = await this.options.api.prize(toApiPrize(input.prize));
      prizeText = prize.text;
      rules = await this.options.api.rules();
    } catch (error) {
      if (error instanceof BridgeRequestError && error.code === "unknown_method") {
        return { ok: false, error: NOT_SUPPORTED };
      }
      if (error instanceof BridgeRequestError && (error.code === "invalid_prize" || error.code === "disabled")) {
        return { ok: false, error: error.code === "disabled" ? "Giveaways are turned off in the game." : `The game refused the prize: ${error.message}.` };
      }
      throw error;
    }

    const now = this.now;
    const giveaway: GiveawayRecord = {
      id: newId(now),
      kind: input.kind,
      source: input.source,
      title,
      prize: { kind: input.prize.kind, amount: input.prize.amount, item: input.prize.item, text: prizeText },
      winners: input.winners,
      minLevel: input.minLevel ?? rules.minLevel,
      minDays: input.minDays ?? rules.minDays,
      createdBy: input.createdBy,
      createdAt: now,
      endsAt: now + input.durationMs,
      channelId: sink.id,
      status: "open",
      entries: {},
      won: [],
    };
    const verified = this.options.store.get().roles.verified;
    const ping = input.ping && verified ? verified : undefined;
    const message = this.render(giveaway);
    const messageId = await sink.send({
      ...message,
      ...(ping ? { content: `<@&${ping}> a new giveaway!`, mentionRoleIds: [ping] } : {}),
    });
    giveaway.messageId = messageId;
    this.options.store.update((state) => {
      state.giveaways[giveaway.id] = giveaway;
    });
    await this.notify("start", giveaway);
    this.options.metrics.increment(`giveaways.started_${input.source}`);
    this.options.logger.info("Giveaway started", { id: giveaway.id, kind: giveaway.kind, source: giveaway.source, prize: prizeText, by: input.createdBy });
    return { ok: true, giveaway };
  }

  // Entering -----------------------------------------------------------------------------------

  /** Enter (timed) or Claim (drop) was pressed. Returns the private answer for the member. */
  enter(giveawayId: string, userId: string): Promise<string> {
    return this.run(() => this.enterNow(giveawayId, userId));
  }

  private async enterNow(giveawayId: string, userId: string): Promise<string> {
    const giveaway = this.get(giveawayId);
    if (!giveaway || giveaway.status !== "open" || this.now >= giveaway.endsAt) {
      return "This giveaway has ended.";
    }
    if (giveaway.won.some((winner) => winner.userId === userId)) {
      return `You already won this one: **${plain(giveaway.prize.text)}**!`;
    }
    const entered = giveaway.entries[userId];
    if (entered && giveaway.kind === "timed") {
      return `You're already in, with ${entries(entered.weight)}. Winners are drawn ${discordTimestamp(giveaway.endsAt / 1000)}.`;
    }
    if (!this.options.api.connected) {
      return "The game server is offline right now, so entries can't be checked. Please try again later.";
    }

    let check: GiveawayCheckResult;
    try {
      check = await this.options.api.check(userId, this.entryRules(giveaway));
    } catch (error) {
      if (error instanceof BridgeRequestError && (error.code === "unknown_method" || error.code === "disabled")) {
        return "Giveaways are not available in the game right now. Please try again later.";
      }
      throw error;
    }
    if (!check.eligible) {
      this.options.metrics.increment(`giveaways.refused_${check.reason ?? "other"}`);
      return reasonText(check, giveaway);
    }
    const sameAccount = Object.entries(giveaway.entries).find(([other, entry]) =>
      other !== userId && check.accountKey && entry.accountKey === check.accountKey);
    if (sameAccount) {
      return "Your game account already entered this giveaway with another Discord account.";
    }

    if (giveaway.kind === "drop") {
      return this.claimDrop(giveaway, userId, check);
    }

    const weight = 1 + (await this.boosterBonus(userId));
    this.update(giveaway.id, (record) => {
      record.entries[userId] = { weight, accountKey: check.accountKey, ipKey: check.ipKey, at: this.now };
    });
    this.options.metrics.increment("giveaways.entries");
    this.refreshSoon(giveaway.id);
    const bonus = weight > 1 ? ` (${entries(weight)}, thanks for boosting!)` : "";
    return `You're in${bonus}! Winners are drawn ${discordTimestamp(giveaway.endsAt / 1000)}. Good luck!`;
  }

  private async boosterBonus(userId: string): Promise<number> {
    if (this.options.config.boosterEntries <= 0) {
      return 0;
    }
    const member = await this.options.guild()?.fetchMember(userId).catch(() => undefined);
    return member?.premiumSince ? this.options.config.boosterEntries : 0;
  }

  private entryRules(giveaway: GiveawayRecord) {
    return { linkedBefore: Math.floor(giveaway.createdAt / 1000), minLevel: giveaway.minLevel, minDays: giveaway.minDays };
  }

  private async claimDrop(giveaway: GiveawayRecord, userId: string, check: GiveawayCheckResult): Promise<string> {
    if (giveaway.won.length >= giveaway.winners) {
      return "Too late, every prize of this drop is taken!";
    }
    if (this.sharesKeys(giveaway, check)) {
      return "Someone playing from the same place already won this drop. One prize per household!";
    }
    this.update(giveaway.id, (record) => {
      record.entries[userId] = { weight: 1, accountKey: check.accountKey, ipKey: check.ipKey, at: this.now };
    });
    const winner = await this.award(giveaway, userId, check);
    if (!winner) {
      return "Your game account already won this giveaway.";
    }
    const record = this.get(giveaway.id)!;
    if (record.won.length >= record.winners) {
      await this.finish(record);
    } else {
      this.refreshSoon(record.id);
    }
    return `You won **${plain(winner.text)}**! It was ${deliveryText(winner)}.`;
  }

  private sharesKeys(giveaway: GiveawayRecord, check: { accountKey?: string | undefined; ipKey?: string | undefined }): boolean {
    return giveaway.won.some((winner) =>
      (check.accountKey && winner.accountKey === check.accountKey) || (check.ipKey && winner.ipKey === check.ipKey));
  }

  /** Pays one winner and records them. Undefined when the game says this account already won. */
  private async award(giveaway: GiveawayRecord, userId: string, check: GiveawayCheckResult): Promise<GiveawayWinnerRecord | undefined> {
    let result;
    try {
      result = await this.options.api.award(giveaway.id, userId, toApiPrize(giveaway.prize), giveaway.title, this.options.config.itemDelivery);
    } catch (error) {
      if (error instanceof BridgeRequestError && (error.code === "already_won" || error.code === "not_linked")) {
        return undefined;
      }
      throw error;
    }
    const winner: GiveawayWinnerRecord = {
      userId,
      status: result.status,
      character: result.character,
      text: result.text,
      accountKey: check.accountKey,
      ipKey: check.ipKey,
      at: this.now,
    };
    this.update(giveaway.id, (record) => {
      if (!record.won.some((item) => item.userId === userId)) {
        record.won.push(winner);
      }
    });
    this.options.metrics.increment("giveaways.winners");
    this.options.logger.info("Giveaway winner paid", { id: giveaway.id, user: userId, status: result.status, awarded: result.awarded });
    return winner;
  }

  // Drawing ------------------------------------------------------------------------------------

  /** Draws every timed giveaway that is due, ends expired drops and forgets old ones. */
  tick(): Promise<void> {
    return this.run(async () => {
      for (const giveaway of this.list()) {
        if (giveaway.status === "open" && this.now >= giveaway.endsAt) {
          await this.closeNow(giveaway.id).catch((error: unknown) => this.drawFailed(giveaway.id, error));
        } else if (giveaway.status === "open" && this.reminderDue(giveaway)) {
          this.update(giveaway.id, (record) => {
            record.remindedAt = this.now;
          });
          await this.notify("reminder", giveaway);
        }
      }
      this.forgetOld();
    });
  }

  private drawFailed(id: string, error: unknown): void {
    if (error instanceof BridgeUnavailableError) {
      this.options.logger.info("Giveaway draw waits for the game server", { id });
      return;
    }
    this.options.metrics.increment("giveaways.draw_failed");
    this.options.logger.error("Giveaway draw failed", { id, error });
  }

  /** Ends a giveaway now (staff): a timed one draws its winners. */
  end(id: string): Promise<GiveawayRecord | undefined> {
    return this.run(async () => {
      const giveaway = this.get(id);
      if (!giveaway || giveaway.status !== "open") {
        return undefined;
      }
      await this.closeNow(id);
      return this.get(id);
    });
  }

  private async closeNow(id: string): Promise<void> {
    const giveaway = this.get(id)!;
    if (giveaway.kind === "timed") {
      if (!this.options.api.connected) {
        throw new BridgeUnavailableError();
      }
      await this.draw(giveaway, giveaway.winners - giveaway.won.length);
    }
    await this.finish(this.get(id)!);
  }

  /** Draws up to `count` more winners among the entries; returns the new winners. */
  private async draw(giveaway: GiveawayRecord, count: number): Promise<GiveawayWinnerRecord[]> {
    const fresh: GiveawayWinnerRecord[] = [];
    const pool = Object.entries(giveaway.entries).filter(([userId]) => !giveaway.won.some((winner) => winner.userId === userId));
    while (fresh.length < count && pool.length > 0) {
      const total = pool.reduce((sum, [, entry]) => sum + entry.weight, 0);
      let pick = this.random() * total;
      let index = pool.findIndex(([, entry]) => (pick -= entry.weight) < 0);
      if (index < 0) {
        index = pool.length - 1;
      }
      const [userId] = pool.splice(index, 1)[0]!;
      const check = await this.options.api.check(userId, this.entryRules(giveaway));
      const current = this.get(giveaway.id)!;
      if (!check.eligible || this.sharesKeys(current, check)) {
        continue;
      }
      const winner = await this.award(current, userId, check);
      if (winner) {
        fresh.push(winner);
      }
    }
    return fresh;
  }

  /** Staff: draws `count` more winners of an ended timed giveaway. */
  reroll(id: string, count: number): Promise<{ ok: true; winners: GiveawayWinnerRecord[] } | { ok: false; error: string }> {
    return this.run(async () => {
      const giveaway = this.get(id);
      if (!giveaway || giveaway.status !== "ended" || giveaway.kind !== "timed") {
        return { ok: false as const, error: "Only an ended giveaway with a draw can be rerolled." };
      }
      if (!this.options.api.connected) {
        return { ok: false as const, error: "The game server is offline. Try again when it's back." };
      }
      const winners = await this.draw(giveaway, Math.max(1, Math.min(MAX_WINNERS, count)));
      const record = this.get(id)!;
      await this.editPost(record);
      if (winners.length > 0) {
        await this.announce(record, winners, "rerolled");
      }
      this.options.onEnded?.(record);
      return { ok: true as const, winners };
    });
  }

  /** Staff: stops a giveaway without a draw (prizes already won in a drop stay won). */
  cancel(id: string, by: string): Promise<GiveawayRecord | undefined> {
    return this.run(async () => {
      const giveaway = this.get(id);
      if (!giveaway || giveaway.status !== "open") {
        return undefined;
      }
      this.update(id, (record) => {
        record.status = "cancelled";
        record.endedAt = this.now;
      });
      const record = this.get(id)!;
      await this.editPost(record);
      await this.notify("cancel", record);
      this.options.logger.info("Giveaway cancelled", { id, by });
      return record;
    });
  }

  private async finish(giveaway: GiveawayRecord): Promise<void> {
    this.update(giveaway.id, (record) => {
      record.status = "ended";
      record.endedAt = this.now;
    });
    const record = this.get(giveaway.id)!;
    await this.editPost(record);
    await this.announce(record, record.won, "ended");
    await this.notify("end", record);
    this.options.metrics.increment("giveaways.ended");
    this.options.onEnded?.(record);
  }

  private async announce(giveaway: GiveawayRecord, winners: GiveawayWinnerRecord[], how: "ended" | "rerolled"): Promise<void> {
    const sink = this.options.channels.get("giveaways");
    if (!sink) {
      return;
    }
    const title = `**${plain(giveaway.title)}**`;
    if (winners.length === 0) {
      await sink.send({ content: `${title} has ended: nobody could win this time. Link your account with \`/link\` so you can enter the next one!` });
      return;
    }
    const mentions = winners.map((winner) => `<@${winner.userId}>`).join(", ");
    const lines = [
      how === "rerolled"
        ? `🎉 New winner${winners.length === 1 ? "" : "s"} for ${title}: ${mentions}! You won **${plain(giveaway.prize.text)}**.`
        : `🎉 Congratulations ${mentions}! You won **${plain(giveaway.prize.text)}** in ${title}.`,
    ];
    if (giveaway.prize.kind === "orbs") {
      lines.push("The Verse Orbs are already on your account: spend them in the Store.");
    } else if (winners.some((winner) => winner.status === "pending" && !winner.character)) {
      lines.push("Your prize is waiting: use `/claim` here to pick the character that gets it, or type `!claim` in game.");
    } else if (winners.some((winner) => winner.status === "pending")) {
      lines.push("Your prize goes to your main character's PC inbox at their next login (or pick another with `/claim`).");
    } else {
      lines.push("Your prize is in your main character's PC inbox.");
    }
    await sink.send({ content: lines.join("\n"), mentionUserIds: winners.map((winner) => winner.userId) });
  }

  // In-game notices ---------------------------------------------------------------------------

  private reminderDue(giveaway: GiveawayRecord): boolean {
    return giveaway.remindedAt === undefined && giveaway.endsAt - giveaway.createdAt >= REMINDER_MIN_MS
      && giveaway.endsAt - this.now <= REMINDER_BEFORE_MS;
  }

  private notice(giveaway: GiveawayRecord): GiveawayNotice {
    return {
      id: giveaway.id,
      title: giveaway.title,
      prize: giveaway.prize.text,
      kind: giveaway.kind,
      endsAt: Math.floor(giveaway.endsAt / 1000),
      minLevel: giveaway.minLevel ?? 0,
    };
  }

  /** Tells the trainers in the game. Never fails the giveaway: a game without notices or offline is skipped. */
  private async notify(event: GiveawayNoticeEvent, giveaway: GiveawayRecord): Promise<void> {
    if (!this.options.api.connected) {
      return;
    }
    try {
      const result = await this.options.api.announce(event, this.notice(giveaway));
      this.options.metrics.increment(`giveaways.notice_${event}`);
      this.options.logger.info("Giveaway notice in game", { id: giveaway.id, event, told: result.told });
    } catch (error) {
      if (error instanceof BridgeRequestError && (error.code === "unknown_method" || error.code === "disabled")) {
        return;
      }
      this.options.logger.warn("Giveaway notice in game failed", { id: giveaway.id, event, error });
    }
  }

  /** After the bot connects: the game learns the open giveaways again (for its notice at login). */
  syncGame(): Promise<void> {
    return this.run(async () => {
      if (!this.options.api.connected) {
        return;
      }
      const open = this.list().filter((giveaway) => giveaway.status === "open" && giveaway.endsAt > this.now);
      try {
        await this.options.api.syncNotices(open.map((giveaway) => this.notice(giveaway)));
      } catch (error) {
        if (error instanceof BridgeRequestError && (error.code === "unknown_method" || error.code === "disabled")) {
          return;
        }
        this.options.logger.warn("Giveaway notices could not be synced", { error });
      }
    });
  }

  // Automatic giveaways ------------------------------------------------------------------------

  /** A calendar holiday started in the game: one giveaway per occurrence. */
  onAnnouncement(event: AnnouncementEvent): void {
    const holiday = this.options.config.holiday;
    const calendar = event.calendar;
    if (!holiday || !calendar || calendar.state !== "started" || calendar.type !== "holiday") {
      return;
    }
    if (this.options.store.get().giveawayAuto.holidays.includes(calendar.key)) {
      return;
    }
    this.options.store.update((state) => {
      state.giveawayAuto.holidays = [...state.giveawayAuto.holidays, calendar.key].slice(-MAX_HOLIDAY_KEYS);
    });
    const name = event.title?.trim() || "Holiday";
    void this.startAutomatic("holiday", `${name} giveaway`, holiday);
  }

  /** Every `milestone.every` Discord members: a celebration giveaway. The first check only remembers the count. */
  checkMilestone(): Promise<void> {
    return this.run(async () => {
      const milestone = this.options.config.milestone;
      const guild = this.options.guild();
      if (!milestone || !guild) {
        return;
      }
      const count = await guild.memberCount();
      const reached = Math.floor(count / milestone.every) * milestone.every;
      const last = this.options.store.get().giveawayAuto.milestone;
      if (last !== undefined && reached <= last) {
        return;
      }
      if (last === undefined || reached === 0) {
        this.options.store.update((state) => {
          state.giveawayAuto.milestone = reached;
        });
        return;
      }
      const result = await this.createNow({
        kind: "timed", source: "milestone", title: `${reached.toLocaleString("en-US")} members celebration`, prize: milestone.prize,
        winners: milestone.winners, durationMs: milestone.hours * HOUR_MS, ping: this.options.config.ping, createdBy: "milestone",
      });
      if (result.ok) {
        this.options.store.update((state) => {
          state.giveawayAuto.milestone = reached;
        });
      } else {
        this.options.logger.warn("Milestone giveaway not started", { reached, error: result.error });
      }
    });
  }

  private async startAutomatic(source: "holiday", title: string, spec: { prize: PrizeSpec; winners: number; hours: number }): Promise<void> {
    try {
      const result = await this.create({
        kind: "timed", source, title, prize: spec.prize, winners: spec.winners, durationMs: spec.hours * HOUR_MS,
        ping: this.options.config.ping, createdBy: source,
      });
      if (!result.ok) {
        this.options.logger.warn("Automatic giveaway not started", { source, title, error: result.error });
      }
    } catch (error) {
      this.options.logger.error("Automatic giveaway failed", { source, title, error });
    }
  }

  // The post -----------------------------------------------------------------------------------

  render(giveaway: GiveawayRecord): OutgoingMessage {
    const open = giveaway.status === "open";
    const endsAt = giveaway.endsAt / 1000;
    const lines = [`**Prize:** ${plain(giveaway.prize.text)}${giveaway.winners > 1 ? ` (${giveaway.winners} winners)` : ""}`];
    if (giveaway.kind === "drop") {
      lines.push(open
        ? `**First come, first served:** the first ${giveaway.winners} eligible trainer${giveaway.winners === 1 ? "" : "s"} to press **Claim** win. ${giveaway.winners - giveaway.won.length} left!`
        : "**Drop:** first come, first served.");
    } else {
      const count = Object.keys(giveaway.entries).length;
      lines.push(`**Entries:** ${count}`);
    }
    if (open) {
      lines.push(`**${giveaway.kind === "drop" ? "Closes" : "Ends"}:** ${discordTimestamp(endsAt)} (${discordTimestamp(endsAt, "f")})`);
      const requirements = [
        "a PokeVerse account linked with `/link` before this giveaway started",
        ...(giveaway.minLevel ? [`a character at level ${giveaway.minLevel}+`] : []),
        ...(giveaway.minDays ? [`played on ${giveaway.minDays}+ different days`] : []),
      ];
      lines.push("", `**Who can enter:** ${requirements.join(", ")}. Staff can't win; one prize per account and household.`);
      if (giveaway.kind === "timed" && this.options.config.boosterEntries > 0) {
        lines.push(`Server boosters get ${entries(1 + this.options.config.boosterEntries)}.`);
      }
      lines.push(giveaway.prize.kind === "orbs"
        ? "Verse Orbs go straight to your account."
        : this.options.config.itemDelivery === "main"
          ? "Items go to your main character's PC inbox."
          : "Pick the character for your item with `/claim` (or `!claim` in game).");
    } else {
      const winners = giveaway.won.length > 0 ? giveaway.won.map((winner) => `<@${winner.userId}>`).join(", ") : "nobody this time";
      lines.push(`**${giveaway.status === "cancelled" ? "Cancelled" : "Ended"}:** ${discordTimestamp((giveaway.endedAt ?? giveaway.endsAt) / 1000, "f")}`);
      lines.push(`**Winner${giveaway.won.length === 1 ? "" : "s"}:** ${winners}`);
    }
    const embed: APIEmbed = {
      title: truncate(`🎁 ${giveaway.title}`, 256),
      description: lines.join("\n"),
      color: open ? OPEN_COLOR : ENDED_COLOR,
      footer: { text: `Giveaway ${giveaway.id}` },
    };
    return {
      embeds: [embed],
      buttons: open ? [{ customId: `${GIVEAWAY_BUTTON}:enter:${giveaway.id}`, label: giveaway.kind === "drop" ? "Claim" : "Enter", style: "primary" }] : [],
    };
  }

  private refreshSoon(id: string): void {
    if (this.refreshTimers.has(id)) {
      return;
    }
    const timer = setTimeout(() => {
      this.refreshTimers.delete(id);
      void this.run(async () => {
        const giveaway = this.get(id);
        if (giveaway?.status === "open") {
          await this.editPost(giveaway);
        }
      });
    }, this.options.postRefreshMs ?? POST_REFRESH_MS);
    timer.unref();
    this.refreshTimers.set(id, timer);
  }

  private async editPost(giveaway: GiveawayRecord): Promise<void> {
    const sink = this.options.channels.get("giveaways");
    if (!sink || !giveaway.messageId || sink.id !== giveaway.channelId) {
      return;
    }
    await sink.edit(giveaway.messageId, this.render(giveaway)).catch((error: unknown) => {
      this.options.logger.warn("Could not update the giveaway post", { id: giveaway.id, error });
    });
  }

  private update(id: string, change: (record: GiveawayRecord) => void): void {
    this.options.store.update((state) => {
      const record = state.giveaways[id];
      if (record) {
        change(record);
      }
    });
  }

  private forgetOld(): void {
    const old = this.list().filter((giveaway) => giveaway.status !== "open" && (giveaway.endedAt ?? giveaway.endsAt) < this.now - KEEP_MS);
    if (old.length > 0) {
      this.options.store.update((state) => {
        for (const giveaway of old) {
          delete state.giveaways[giveaway.id];
        }
      });
    }
  }

  // Claims -------------------------------------------------------------------------------------

  /** /claim: sends waiting item prizes to a character, or lists them without one. */
  async claim(userId: string, character: string | undefined): Promise<string> {
    if (!this.options.api.connected) {
      return "The game server is offline right now. Please try again later.";
    }
    try {
      if (!character) {
        const { prizes } = await this.options.api.pending(userId);
        if (prizes.length === 0) {
          return "You have no giveaway prizes waiting. Verse Orbs are paid at once and items go to your main character.";
        }
        const list = prizes.map((prize) => `- ${plain(prize.text)}${prize.title ? ` (${plain(prize.title)})` : ""}`).join("\n");
        return `Waiting for you:\n${list}\nUse \`/claim character:<name>\` to send them to one of your characters.`;
      }
      const result = await this.options.api.claim(userId, character);
      if (result.atLogin && result.atLogin.length > 0) {
        return `${plain(result.character)} isn't in the game right now: ${result.atLogin.map(plain).join(", ")} will be in their PC inbox when they log in.`;
      }
      if (result.delivered.length === 0 && result.waiting === 0) {
        return "You have no giveaway prizes waiting.";
      }
      const sent = result.delivered.length > 0
        ? `Sent to ${plain(result.character)}'s PC inbox: ${result.delivered.map(plain).join(", ")}.`
        : "";
      const waiting = result.waiting > 0 ? ` ${result.waiting} prize${result.waiting === 1 ? "" : "s"} could not be sent right now; try again later.` : "";
      return (sent + waiting).trim();
    } catch (error) {
      if (error instanceof BridgeRequestError) {
        if (error.code === "not_linked") {
          return "You need a linked PokeVerse account: type `!discord link` in game, then use `/link` here.";
        }
        if (error.code === "not_found") {
          return "That isn't one of the characters on your linked account.";
        }
        if (error.code === "unknown_method" || error.code === "disabled") {
          return "Giveaways are not available in the game right now.";
        }
      }
      throw error;
    }
  }
}

function entries(count: number): string {
  return `${count} entr${count === 1 ? "y" : "ies"}`;
}

function toApiPrize(prize: PrizeSpec | GiveawayRecord["prize"]): GiveawayPrizeSpec {
  return prize.kind === "orbs" ? { kind: "orbs", amount: prize.amount } : { kind: "item", amount: prize.amount, item: prize.item ?? "" };
}
