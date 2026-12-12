import type { EmbedBuilder } from 'discord.js';

export const MAX_EMBEDS_PER_MESSAGE = 10;
export const MAX_EMBED_TEXT_PER_MESSAGE = 6000;

export function createEmbedBatches(embeds: EmbedBuilder[]): EmbedBuilder[][] {
  const batches: EmbedBuilder[][] = [];
  let batch: EmbedBuilder[] = [];
  let batchTextLength = 0;

  for (const embed of embeds) {
    const embedTextLength = embed.length;
    if (embedTextLength > MAX_EMBED_TEXT_PER_MESSAGE) {
      throw new Error(
        `Embed text length ${embedTextLength} exceeds Discord's ${MAX_EMBED_TEXT_PER_MESSAGE}-character message limit`
      );
    }

    if (
      batch.length > 0 &&
      (batch.length === MAX_EMBEDS_PER_MESSAGE ||
        batchTextLength + embedTextLength > MAX_EMBED_TEXT_PER_MESSAGE)
    ) {
      batches.push(batch);
      batch = [];
      batchTextLength = 0;
    }

    batch.push(embed);
    batchTextLength += embedTextLength;
  }

  if (batch.length > 0) {
    batches.push(batch);
  }

  return batches;
}
