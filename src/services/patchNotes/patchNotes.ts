import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { ChannelDirectory, OutgoingMessage } from "../../bot/ports.js";
import type { Logger } from "../../utils/logger.js";
import type { PingMention } from "../pings/pingRoles.js";
import type { Metrics } from "../../utils/metrics.js";
import type { StateStore } from "../../utils/stateStore.js";

/**
 * Patch notes for players, reviewed by staff before they go out.
 *
 * The game's deployment (PokeVerse scripts/live/patch-notes.py) writes one JSON draft per
 * deployed release into `<dir>/inbox`. The bot posts each new draft in the private
 * #patch-notes-review channel, followed by a message with Post and Discard buttons. Post
 * (bot admins only) publishes the draft's messages in #patch-notes; nothing is ever posted
 * to players without that click. Handled drafts move to `<dir>/done`.
 */

export const PATCH_NOTES_BUTTON = "patchnotes";
const MAX_POSTS = 10;

export const patchNotesDraftSchema = z.object({
  /** The deployed release, e.g. 20261204-211500-e3bab81. */
  id: z.string().regex(/^[A-Za-z0-9._-]{1,80}$/),
  /** Shown above the draft in the review channel, e.g. "December 4, 2026". */
  title: z.string().trim().min(1).max(100),
  /** The messages players will see, each within Discord's 2,000 characters. */
  posts: z.array(z.string().trim().min(1).max(2000)).min(1).max(MAX_POSTS),
});

export type PatchNotesDraft = z.infer<typeof patchNotesDraftSchema>;

export interface PatchNotesOptions {
  enabled: boolean;
  /** Holds `inbox/` (new drafts) and `done/`. */
  dir: string;
  channels: ChannelDirectory;
  store: StateStore;
  logger: Logger;
  metrics: Metrics;
  /** Pings the News Pings role with the first posted message (PingRoles); absent or off: no ping. */
  pingRoles?: { mention(kinds: ["news"]): Promise<PingMention | undefined> };
  pollMs?: number;
  now?: () => number;
}

export interface PatchNotesClick {
  customId: string;
  userName: string;
  isAdmin: boolean;
}

export interface PatchNotesAnswer {
  /** The review message's new text and buttons; undefined leaves it as it is. */
  update?: OutgoingMessage;
  /** A private reply to whoever clicked. */
  notice?: string;
}

export function reviewControls(draft: Pick<PatchNotesDraft, "id" | "title" | "posts">): OutgoingMessage {
  const count = draft.posts.length;
  return {
    content:
      `📝 **Patch notes ready for review: ${draft.title}**\n` +
      `The ${count === 1 ? "message" : `${count} messages`} above ${count === 1 ? "is" : "are"} what players will see. ` +
      "**Post** publishes them in #patch-notes and pings News Pings; **Discard** drops them. Only bot admins can press these.",
    buttons: [
      { customId: `${PATCH_NOTES_BUTTON}:post:${draft.id}`, label: "Post", style: "primary" },
      { customId: `${PATCH_NOTES_BUTTON}:discard:${draft.id}`, label: "Discard", style: "danger" },
    ],
  };
}

export class PatchNotes {
  private timer: NodeJS.Timeout | undefined;
  private scanning = false;
  private warnedNoChannel = false;
  /** Drafts being posted right now, so a double click posts once. */
  private readonly busy = new Set<string>();

  constructor(private readonly options: PatchNotesOptions) {}

  get enabled(): boolean {
    return this.options.enabled;
  }

  start(): void {
    if (!this.options.enabled) {
      return;
    }
    mkdirSync(join(this.options.dir, "inbox"), { recursive: true });
    const tick = () => void this.scan();
    setTimeout(tick, 5000).unref();
    this.timer = setInterval(tick, this.options.pollMs ?? 60_000);
    this.timer.unref();
  }

  stop(): void {
    clearInterval(this.timer);
  }

  /** Sends every new draft in the inbox to the review channel. */
  async scan(): Promise<void> {
    if (!this.options.enabled || this.scanning) {
      return;
    }
    this.scanning = true;
    try {
      const inbox = join(this.options.dir, "inbox");
      if (!existsSync(inbox)) {
        return;
      }
      for (const name of readdirSync(inbox).filter((file) => file.endsWith(".json")).sort()) {
        await this.review(join(inbox, name), name);
      }
    } catch (error) {
      this.options.logger.warn("Could not read the patch notes inbox", { error });
    } finally {
      this.scanning = false;
    }
  }

  private async review(file: string, name: string): Promise<void> {
    const { store, channels, logger, metrics } = this.options;
    let draft: PatchNotesDraft;
    try {
      draft = patchNotesDraftSchema.parse(JSON.parse(readFileSync(file, "utf8")));
    } catch (error) {
      logger.warn("Ignoring an invalid patch notes draft", { file: name, error: (error as Error).message });
      this.done(file, name, "invalid");
      return;
    }
    if (store.get().patchNotes[draft.id]) {
      this.done(file, name);
      return;
    }
    const channel = channels.get("patchNotesReview");
    if (!channel) {
      if (!this.warnedNoChannel) {
        logger.warn("Patch notes are waiting, but #patch-notes-review is not set up. Run the setup command.");
        this.warnedNoChannel = true;
      }
      return;
    }
    const reviewMessageIds: string[] = [];
    for (const post of draft.posts) {
      reviewMessageIds.push(await channel.send({ content: post }));
    }
    const controlMessageId = await channel.send(reviewControls(draft));
    store.update((state) => {
      state.patchNotes[draft.id] = {
        title: draft.title,
        posts: draft.posts,
        status: "review",
        channelId: channel.id,
        controlMessageId,
        reviewMessageIds,
        createdAt: this.now(),
      };
    });
    metrics.increment("patch_notes.drafts");
    logger.info("Patch notes sent for review", { id: draft.id, posts: draft.posts.length });
    this.done(file, name);
  }

  /** Moves a handled draft out of the inbox. */
  private done(file: string, name: string, suffix = ""): void {
    try {
      const dir = join(this.options.dir, "done");
      mkdirSync(dir, { recursive: true });
      renameSync(file, join(dir, suffix ? `${name}.${suffix}` : name));
    } catch (error) {
      this.options.logger.warn("Could not move a patch notes draft out of the inbox", { file: name, error });
    }
  }

  /** The Post and Discard buttons. */
  async handleClick(click: PatchNotesClick): Promise<PatchNotesAnswer> {
    const [, action, id = ""] = click.customId.split(":");
    const record = this.options.store.get().patchNotes[id];
    if (!record) {
      return { notice: "These patch notes are no longer here.", update: { content: "These patch notes are no longer here.", buttons: [] } };
    }
    if (record.status !== "review") {
      return { notice: record.status === "posted" ? "These patch notes were already posted." : "These patch notes were discarded." };
    }
    if (!click.isAdmin) {
      return { notice: "Only bot admins can post or discard patch notes." };
    }
    if (action === "discard") {
      this.options.store.update((state) => {
        const item = state.patchNotes[id];
        if (item) {
          item.status = "discarded";
          item.decidedBy = click.userName;
          item.decidedAt = this.now();
        }
      });
      this.options.logger.info("Patch notes discarded", { id, by: click.userName });
      return { update: { content: `🗑️ **${record.title}** patch notes discarded by ${click.userName}. Nothing was posted.`, buttons: [] } };
    }
    if (action !== "post") {
      return { notice: "This button is no longer active." };
    }
    if (this.busy.has(id)) {
      return { notice: "These patch notes are being posted." };
    }
    const target = this.options.channels.get("patchNotes") ?? this.options.channels.get("announcements");
    if (!target) {
      return { notice: "There is no #patch-notes channel. Run /pokeverse setup first." };
    }
    this.busy.add(id);
    try {
      const postedMessageIds: string[] = [];
      // News Pings members hear about it: the role's mention leads the first message, or goes on
      // its own when the first message has no room left for it
      const mention = await this.options.pingRoles?.mention(["news"]);
      for (const [index, post] of record.posts.entries()) {
        if (index === 0 && mention?.content) {
          const content = `${mention.content}\n${post}`;
          if (content.length <= 2000) {
            postedMessageIds.push(await target.send({ content, mentionRoleIds: mention.mentionRoleIds }));
            continue;
          }
          postedMessageIds.push(await target.send(mention));
        }
        postedMessageIds.push(await target.send({ content: post }));
      }
      this.options.store.update((state) => {
        const item = state.patchNotes[id];
        if (item) {
          item.status = "posted";
          item.decidedBy = click.userName;
          item.decidedAt = this.now();
          item.postedChannelId = target.id;
          item.postedMessageIds = postedMessageIds;
        }
      });
    } finally {
      this.busy.delete(id);
    }
    this.options.metrics.increment("patch_notes.posted");
    this.options.logger.info("Patch notes posted", { id, by: click.userName, channel: target.id });
    return { update: { content: `✅ **${record.title}** patch notes posted in <#${target.id}> by ${click.userName}.`, buttons: [] } };
  }

  private now(): number {
    return this.options.now ? this.options.now() : Date.now();
  }
}
