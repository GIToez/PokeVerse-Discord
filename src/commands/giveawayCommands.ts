import { parsePrizeSpec } from "../config/schema.js";
import { COLORS, plain } from "../services/embeds.js";
import { GIVEAWAY_BUTTON, parseDuration, type Giveaways } from "../services/giveaways/giveaways.js";
import type { Logger } from "../utils/logger.js";
import type { Metrics } from "../utils/metrics.js";
import { KeyedRateLimiter } from "../utils/rateLimiter.js";
import { discordTimestamp } from "../utils/format.js";
import type { GiveawayRecord } from "../utils/stateStore.js";
import type { CommandInput, CommandResponse, ComponentInput } from "./router.js";

export const GIVEAWAY_COMMAND = "giveaway";
export const CLAIM_COMMAND = "claim";
const DEFAULT_DURATION = "24h";

function reply(text: string, color: number = COLORS.warning): CommandResponse {
  return { ephemeral: true, message: { embeds: [{ description: text, color }] } };
}

function notice(text: string): CommandResponse {
  return { ephemeral: false, message: {}, keepMessage: true, notice: text };
}

function describe(giveaway: GiveawayRecord): string {
  const state = giveaway.status === "open"
    ? `${giveaway.kind === "drop" ? "closes" : "draws"} ${discordTimestamp(giveaway.endsAt / 1000)}`
    : giveaway.status;
  const count = giveaway.kind === "drop" ? `${giveaway.won.length}/${giveaway.winners} claimed` : `${Object.keys(giveaway.entries).length} entries`;
  return `\`${giveaway.id}\` **${plain(giveaway.title)}**: ${plain(giveaway.prize.text)}, ${count}, ${state}`;
}

/** /giveaway (staff), /claim (members) and the Enter/Claim button on giveaway posts. */
export class GiveawayCommands {
  private readonly limiter = new KeyedRateLimiter(4, 10_000);

  constructor(
    private readonly options: {
      giveaways: Giveaways;
      ping: boolean;
      logger: Logger;
      metrics: Metrics;
    },
  ) {}

  /** /giveaway; the router already checked that the user is a bot admin. */
  async handleAdmin(input: CommandInput): Promise<CommandResponse> {
    const giveaways = this.options.giveaways;
    const id = input.options.id?.trim() ?? "";
    switch (input.subcommand) {
      case "start":
      case "drop":
        return this.start(input, input.subcommand === "drop" ? "drop" : "timed");
      case "end": {
        const giveaway = await giveaways.end(id);
        if (!giveaway) {
          return reply("No open giveaway has that id. `/giveaway list` shows them.");
        }
        return reply(`Ended **${plain(giveaway.title)}** with ${giveaway.won.length} winner${giveaway.won.length === 1 ? "" : "s"}.`, COLORS.success);
      }
      case "reroll": {
        const count = Number(input.options.count ?? "1");
        const result = await giveaways.reroll(id, Number.isInteger(count) ? count : 1);
        if (!result.ok) {
          return reply(result.error);
        }
        if (result.winners.length === 0) {
          return reply("Nobody else among the entries can win.", COLORS.neutral);
        }
        return reply(`New winner${result.winners.length === 1 ? "" : "s"}: ${result.winners.map((winner) => `<@${winner.userId}>`).join(", ")}.`, COLORS.success);
      }
      case "cancel": {
        const giveaway = await giveaways.cancel(id, input.user.id);
        return giveaway
          ? reply(`Cancelled **${plain(giveaway.title)}**. Nobody else wins it.`, COLORS.success)
          : reply("No open giveaway has that id. `/giveaway list` shows them.");
      }
      case "list": {
        const list = giveaways.list().slice(0, 15);
        return list.length === 0
          ? reply("No giveaways yet. Start one with `/giveaway start` or `/giveaway drop`.", COLORS.neutral)
          : reply(list.map(describe).join("\n").slice(0, 4000), COLORS.info);
      }
      default:
        return reply("Unknown subcommand.");
    }
  }

  private async start(input: CommandInput, kind: "timed" | "drop"): Promise<CommandResponse> {
    const prize = parsePrizeSpec(input.options.prize ?? "");
    if (!prize) {
      return reply("Write the prize as `<count> orbs` (Verse Orbs) or `<count> <item name>`, for example `25 orbs` or `3 rare candy`.");
    }
    const durationMs = parseDuration(input.options.duration ?? DEFAULT_DURATION);
    if (durationMs === undefined) {
      return reply("Write the duration like `30m`, `12h`, `3d` or `1d12h`.");
    }
    const number = (name: string) => (input.options[name] === undefined ? undefined : Number(input.options[name]));
    const result = await this.options.giveaways.create({
      kind,
      source: "staff",
      title: input.options.title ?? "",
      prize,
      winners: number("winners") ?? 1,
      durationMs,
      minLevel: number("min_level"),
      minDays: number("min_days"),
      ping: input.options.ping === undefined ? this.options.ping : input.options.ping === "true",
      createdBy: input.user.id,
    });
    if (!result.ok) {
      return reply(result.error);
    }
    const giveaway = result.giveaway;
    return reply(
      `Started **${plain(giveaway.title)}** (\`${giveaway.id}\`) in <#${giveaway.channelId}>: ${plain(giveaway.prize.text)}, ` +
        `${giveaway.winners} winner${giveaway.winners === 1 ? "" : "s"}, ${kind === "drop" ? "closes" : "draws"} ${discordTimestamp(giveaway.endsAt / 1000)}.`,
      COLORS.success,
    );
  }

  /** /claim [character] */
  async handleClaim(input: CommandInput): Promise<CommandResponse> {
    if (!this.limiter.tryTake(input.user.id)) {
      this.options.metrics.increment("commands.rate_limited");
      return reply("You are using this command too quickly. Please wait a moment.");
    }
    const text = await this.options.giveaways.claim(input.user.id, input.options.character?.trim() || undefined);
    return reply(text, COLORS.info);
  }

  /** `giveaway:enter:<id>` on a giveaway post. */
  async handleComponent(input: ComponentInput): Promise<CommandResponse> {
    const [, action, id] = input.customId.split(":");
    if (action !== "enter" || !id) {
      return notice("This button is no longer active.");
    }
    if (!this.limiter.tryTake(input.user.id)) {
      this.options.metrics.increment("commands.rate_limited");
      return notice("You are pressing that too quickly. Please wait a moment.");
    }
    return notice(await this.options.giveaways.enter(id, input.user.id));
  }

  /** Open giveaways for the id option. */
  autocompleteId(value: string): Array<{ name: string; value: string }> {
    const query = value.trim().toLowerCase();
    return this.options.giveaways.list()
      .filter((giveaway) => `${giveaway.id} ${giveaway.title}`.toLowerCase().includes(query))
      .slice(0, 25)
      .map((giveaway) => ({ name: `${giveaway.title} (${giveaway.status}, ${giveaway.id})`.slice(0, 100), value: giveaway.id }));
  }
}

export { GIVEAWAY_BUTTON };
