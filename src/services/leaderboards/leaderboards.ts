import type { APIEmbed } from "discord.js";
import type { ChannelDirectory, GuildPort, OutgoingMessage } from "../../bot/ports.js";
import { BridgeRequestError, BridgeUnavailableError } from "../../integrations/pokeverse/bridgeClient.js";
import type { LeaderboardApi } from "../../integrations/pokeverse/gameApi.js";
import {
  LEADERBOARD_BOARDS,
  type LeaderboardBoard,
  type LeaderboardEntry,
  type LeaderboardPayout,
  type LeaderboardResult,
} from "../../integrations/pokeverse/protocol.js";
import { discordTimestamp } from "../../utils/format.js";
import type { Logger } from "../../utils/logger.js";
import type { Metrics } from "../../utils/metrics.js";
import type { StateStore } from "../../utils/stateStore.js";
import { capitalizeWords, plain } from "../embeds.js";

/** Each board's emoji and color, in the order the posts go up. */
export const BOARD_STYLES: Record<LeaderboardBoard, { emoji: string; color: number; label: string }> = {
  trainers: { emoji: "🏆", color: 0xf59e0b, label: "Top Trainers" },
  pokedex: { emoji: "📕", color: 0xdc2626, label: "Pokédex" },
  shiny: { emoji: "✨", color: 0xfacc15, label: "Shiny Hunters" },
  duels: { emoji: "⚔️", color: 0x6366f1, label: "Duelists" },
  tower: { emoji: "🗼", color: 0x0ea5e9, label: "Battle Tower" },
  week_catches: { emoji: "🎯", color: 0x22c55e, label: "Catches this week" },
  week_shiny: { emoji: "🌟", color: 0xeab308, label: "Shinies this week" },
  week_quests: { emoji: "📜", color: 0xa855f7, label: "Quests this week" },
};
const MEDALS = ["🥇", "🥈", "🥉"];

export interface LeaderboardsOptions {
  api: LeaderboardApi;
  guild: () => GuildPort | undefined;
  channels: ChannelDirectory;
  store: StateStore;
  logger: Logger;
  metrics: Metrics;
  refreshMinutes: number;
  now?: () => number;
}

function isWeekly(board: string): boolean {
  return board.startsWith("week_");
}

function valueText(result: { board: string; unit: string }, value: number | undefined): string {
  if (value === undefined) {
    return "";
  }
  if (result.board === "trainers") {
    return `Lv ${value}`;
  }
  return `${value.toLocaleString("en-US")} ${result.unit.toLowerCase()}`;
}

function entryLine(result: LeaderboardResult, entry: LeaderboardEntry, previous: Record<string, number> | undefined): string {
  const place = MEDALS[entry.rank - 1] ?? `\`${String(entry.rank).padStart(2)}\``;
  const who = `**${plain(entry.name)}**${entry.discordUserId ? ` (<@${entry.discordUserId}>)` : ""}`;
  const extra = entry.extra ? ` · ${plain(entry.extra)}` : "";
  let move = "";
  if (previous) {
    const before = previous[entry.name];
    if (before === undefined) {
      move = " 🆕";
    } else if (before > entry.rank) {
      move = ` ▲${before - entry.rank}`;
    } else if (before < entry.rank) {
      move = ` ▼${entry.rank - before}`;
    }
  }
  return `${place} ${who} — ${valueText(result, entry.value)}${extra}${move}`;
}

/** "You're #37 with 412 catches, 18 behind #36." */
export function youText(result: LeaderboardResult): string {
  const you = result.you;
  if (!you) {
    return "Link your PokeVerse account with `/link` to see your own place.";
  }
  if (you.rank <= 0) {
    return "You're not on this board yet.";
  }
  const gap = you.gap !== undefined && you.rank > 1 ? `, ${you.gap.toLocaleString("en-US")} behind #${you.rank - 1}` : "";
  return `You're **#${you.rank}** with ${valueText(result, you.value)} (${plain(you.name)})${gap}.`;
}

/** A board as an embed: the top 10 with medals, movement since yesterday, and for weekly boards the prizes and the end. */
export function renderBoard(result: LeaderboardResult, options: { previous?: Record<string, number>; lastWinner?: string; now: number }): APIEmbed {
  const style = BOARD_STYLES[result.board as LeaderboardBoard] ?? { emoji: "🏆", color: 0xf59e0b, label: result.title };
  const lines: string[] = [];
  if (isWeekly(result.board)) {
    if (result.weekEnd) {
      lines.push(`Ends ${discordTimestamp(result.weekEnd)} (${discordTimestamp(result.weekEnd, "f")})`);
    }
    (result.prizes ?? []).forEach((prize, i) => {
      lines.push(`${MEDALS[i] ?? `#${i + 1}`} ${capitalizeWords(prize)}`);
    });
    lines.push("");
  }
  if (result.entries.length === 0) {
    lines.push(isWeekly(result.board) ? "Nobody yet this week. Be the first!" : "Nobody on this board yet.");
  } else {
    for (const entry of result.entries) {
      lines.push(entryLine(result, entry, options.previous));
    }
  }
  const footer = [
    isWeekly(result.board) && options.lastWinner ? `Last week's champion: ${options.lastWinner}` : undefined,
    "/leaderboard shows your place",
  ].filter(Boolean).join(" · ");
  return {
    title: `${style.emoji} ${style.label}`,
    description: lines.join("\n").slice(0, 4000),
    color: style.color,
    footer: { text: footer },
    timestamp: new Date(options.now).toISOString(),
  };
}

/** The Monday post: each weekly board's winners and what they got. */
export function renderPayout(payout: LeaderboardPayout): OutgoingMessage | undefined {
  const sections: string[] = [];
  const users = new Set<string>();
  let held = false;
  for (const board of payout.boards) {
    if (board.winners.length === 0) {
      continue;
    }
    const style = BOARD_STYLES[board.board as LeaderboardBoard];
    const rows = board.winners.map((winner) => {
      users.add(winner.discordUserId);
      held ||= winner.prizes.some((prize) => prize.status === "pending");
      const prizes = winner.prizes.map((prize) => plain(capitalizeWords(prize.text))).join(", ");
      return `${MEDALS[winner.place - 1] ?? `#${winner.place}`} <@${winner.discordUserId}> **${plain(winner.name)}** — ` +
        `${valueText(board, winner.value)}${prizes ? `: ${prizes}` : ""}`;
    });
    sections.push(`${style?.emoji ?? "🏆"} **${style?.label ?? board.title}**\n${rows.join("\n")}`);
  }
  if (sections.length === 0) {
    return undefined;
  }
  const week = new Date(payout.weekStart * 1000).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
  const delivery = held
    ? "Verse Orbs are on your account. Items go to your main character's PC inbox (at their next login if they're offline), or use `/claim` to pick a character."
    : "Verse Orbs are on your account and items are in your main character's PC inbox.";
  return {
    content: [`🎉 **Weekly leaderboard winners** (week of ${week})`, "", sections.join("\n\n"), "", delivery,
      "The 🥇 of each board is this week's **Weekly Champion**. The new week has started: good luck!"].join("\n"),
    mentionUserIds: [...users],
  };
}

/**
 * #leaderboards: a post per board, edited in place every `refreshMinutes`, and the Monday winners
 * post. The game ranks (leaderboard.get) and pays the weekly prizes once (leaderboard.payout); the
 * bot only shows them, remembers yesterday's ranks for the arrows and moves the Weekly Champion role.
 */
export class Leaderboards {
  private timer: NodeJS.Timeout | undefined;
  private running: Promise<void> | undefined;

  constructor(private readonly options: LeaderboardsOptions) {}

  private get now(): number {
    return (this.options.now ?? Date.now)();
  }

  start(): void {
    this.timer = setInterval(() => void this.tick(), this.options.refreshMinutes * 60_000);
    this.timer.unref();
    setTimeout(() => void this.tick(), 15_000).unref();
  }

  stop(): void {
    clearInterval(this.timer);
  }

  /** Refreshes every post and pays a finished week; one at a time. */
  tick(): Promise<void> {
    if (!this.running) {
      this.running = this.run().finally(() => {
        this.running = undefined;
      });
    }
    return this.running;
  }

  private async run(): Promise<void> {
    if (!this.options.api.connected || !this.options.channels.get("leaderboards")) {
      return;
    }
    // the prizes need giveaways on in the game; the boards don't
    await this.payWeek().catch((error: unknown) => this.failed("payout", error));
    await this.refresh().catch((error: unknown) => this.failed("refresh", error));
  }

  private failed(step: string, error: unknown): void {
    if (error instanceof BridgeUnavailableError) {
      return;
    }
    if (error instanceof BridgeRequestError && (error.code === "unknown_method" || error.code === "disabled")) {
      this.options.logger.info("Leaderboards are not available in the game", { step, code: error.code });
      return;
    }
    this.options.metrics.increment(`leaderboards.${step}_failed`);
    this.options.logger.error("Leaderboard update failed", { step, error });
  }

  private async refresh(): Promise<void> {
    const sink = this.options.channels.get("leaderboards")!;
    const results: LeaderboardResult[] = [];
    for (const board of LEADERBOARD_BOARDS) {
      results.push(await this.options.api.get(board));
    }
    this.rollSnapshot(results);
    const state = this.options.store.get().leaderboards;
    for (const result of results) {
      const message: OutgoingMessage = {
        embeds: [renderBoard(result, { previous: state.previous[result.board], lastWinner: state.lastWinners[result.board], now: this.now })],
      };
      const messageId = state.posts[result.board];
      if (messageId) {
        const edited = await sink.edit(messageId, message).catch(() => false);
        if (edited) {
          continue;
        }
      }
      const id = await sink.send(message);
      this.options.store.update((next) => {
        next.leaderboards.posts[result.board] = id;
      });
    }
    this.options.metrics.increment("leaderboards.refreshed");
  }

  /** The first refresh of a day keeps the day before's ranks for the ▲▼ arrows. */
  private rollSnapshot(results: LeaderboardResult[]): void {
    const day = new Date(this.now).toISOString().slice(0, 10);
    const ranks: Record<string, Record<string, number>> = {};
    for (const result of results) {
      ranks[result.board] = Object.fromEntries(result.entries.map((entry) => [entry.name, entry.rank]));
    }
    const snapshot = this.options.store.get().leaderboards.snapshot;
    if (snapshot?.day === day) {
      return;
    }
    this.options.store.update((next) => {
      next.leaderboards.previous = snapshot?.ranks ?? {};
      next.leaderboards.snapshot = { day, ranks };
    });
  }

  private async payWeek(): Promise<void> {
    const payout = await this.options.api.payout();
    const state = this.options.store.get().leaderboards;
    if (state.lastPaidWeek !== undefined && payout.weekStart <= state.lastPaidWeek) {
      return;
    }
    const message = renderPayout(payout);
    if (message) {
      await this.options.channels.get("leaderboards")!.send(message);
      this.options.logger.info("Weekly leaderboard winners posted", { week: payout.weekStart });
    }
    const firsts = [...new Set(payout.boards.flatMap((board) => board.winners.filter((w) => w.place === 1).map((w) => w.discordUserId)))];
    await this.moveChampionRole(firsts);
    this.options.store.update((next) => {
      next.leaderboards.lastPaidWeek = payout.weekStart;
      next.leaderboards.lastWinners = Object.fromEntries(
        payout.boards.flatMap((board) => board.winners.filter((w) => w.place === 1).map((w) => [board.board, w.name] as const)));
    });
    this.options.metrics.increment("leaderboards.weeks_paid");
  }

  private async moveChampionRole(firsts: string[]): Promise<void> {
    const roleId = this.options.store.get().roles.champion;
    const guild = this.options.guild();
    const before = this.options.store.get().leaderboards.champions;
    if (roleId && guild) {
      for (const userId of before.filter((id) => !firsts.includes(id))) {
        await guild.removeRole(userId, roleId, "Weekly Champion: a new week").catch(() => undefined);
      }
      for (const userId of firsts) {
        await guild.addRole(userId, roleId, "Weekly Champion: 1st on a weekly leaderboard").catch((error: unknown) => {
          this.options.logger.warn("Could not give the Weekly Champion role", { userId, error });
        });
      }
    }
    this.options.store.update((next) => {
      next.leaderboards.champions = firsts;
    });
  }

  /** /leaderboard: a board with the asker's own place. */
  async lookup(board: LeaderboardBoard, userId: string): Promise<OutgoingMessage> {
    const result = await this.options.api.get(board, userId);
    const state = this.options.store.get().leaderboards;
    const embed = renderBoard(result, { previous: state.previous[board], lastWinner: state.lastWinners[board], now: this.now });
    embed.description = `${embed.description}\n\n${youText(result)}`.slice(0, 4096);
    return { embeds: [embed] };
  }
}
