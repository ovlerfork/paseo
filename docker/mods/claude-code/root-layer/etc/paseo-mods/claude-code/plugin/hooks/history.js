/**
 * The texts that Claude Code has put in the main conversation on its own, from the session file: there each has a row of
 * its own, with its type and its words as sent. The messages have them too, but without a type, and inside a tool result
 * where nothing tells them from what the tool gave.
 */
// the most that can be read at once
const PIECE = 4_000_000;
const MOST_MESSAGES = 4096;
const BOUNDARY = '"subtype":"compact_boundary"';
// those that are not among the messages: notices, and what Claude Code says in the person's place
const ROW = /"type":"(?:attachment|system)"|"isMeta":true/;

const row = (line) => {
  try {
    return JSON.parse(line);
  } catch {
    return {}; // part of a row longer than can be read at once: a message with pictures
  }
};
/** The rows since the last compaction that are no messages, and those of the messages that it kept. */
async function rowsNow($) {
  const { transcriptPath } = await $.session.info();
  const { size } = await $.fs.stat(transcriptPath);
  const rows = [];
  let boundary;
  let first; // the first message that the compaction kept
  for (let end = size; end > 0; ) {
    const offset = Math.max(0, end - PIECE);
    let piece = await $.fs.read(transcriptPath, { offset, length: end - offset });
    // the row it begins in comes with the next piece, unless no row begins here
    if (offset > 0 && piece.includes("\n")) piece = piece.slice(piece.indexOf("\n") + 1);
    end = piece === "" || !piece.includes("\n") ? offset : end - new TextEncoder().encode(piece).length;
    const lines = piece.split("\n");
    for (let i = lines.length - 1; i >= 0; i--) {
      if (!boundary && lines[i].includes(BOUNDARY)) {
        const found = row(lines[i]);
        if (found.subtype === "compact_boundary") {
          boundary = found;
          first = found.compactMetadata?.preservedSegment?.headUuid;
          rows.unshift(found);
          if (!first) return { rows, boundary };
          continue;
        }
      }
      if (first && lines[i].includes(`"uuid":"${first}"`)) return { rows, boundary };
      if (ROW.test(lines[i])) rows.unshift(row(lines[i]));
    }
  }
  return { rows, boundary };
}

const REMINDER = /^<system-reminder>\n([\s\S]*)\n<\/system-reminder>\s*$/;
const textOf = ([{ content }]) => {
  const text = typeof content === "string" ? content : content.map((b) => b.text ?? "").join("");
  return text.match(REMINDER)?.[1] ?? text;
};
/** Claude Code's texts in the conversation as [{ type, text, attachment }], in the order in which it has them. A text that
 * was left out is null. Throws when they cannot all be told. */
export async function textsSent($) {
  const messages = await $.session.messages({ last: MOST_MESSAGES });
  if (messages.length >= MOST_MESSAGES) throw new Error("not all messages were given");
  const places = new Map(messages.map(({ uuid }, i) => [uuid, i]));
  const { rows, boundary } = await rowsNow($);
  if (boundary) places.set(boundary.uuid, -1);
  const byId = new Map(rows.map((r) => [r.uuid, r]));
  // what Claude Code sends for a row since it asked again
  const answers = new Map(rows.filter((r) => r.attachment?.type === "attachment_answer").map(({ attachment }) => [attachment.rowUuid, attachment]));
  /** The place of the message that a row stands behind; none for a row that was left behind, as by a rewind. */
  const placeOf = (r) => {
    while (r && !places.has(r.uuid)) {
      if (places.has(r.parentUuid)) return places.get(r.parentUuid);
      r = byId.get(r.parentUuid);
    }
    return r && places.get(r.uuid);
  };
  // the messages that a compaction kept stand between its summary and what hangs on the summary
  const { anchorUuid, tailUuid } = boundary?.compactMetadata?.preservedSegment ?? {};
  const tail = places.get(tailUuid) ?? placeOf(byId.get(tailUuid));
  if (tail !== undefined) places.set(anchorUuid, tail);
  return rows
    .filter((r) => r.type === "attachment" && !r.isSidechain)
    .map((r) => {
      const { rendered, leftOut } = answers.get(r.uuid) ?? { rendered: r.rendered, leftOut: r.textRewritten?.leftOut };
      return { place: placeOf(r), type: r.attachment.type, attachment: r.attachment, text: rendered ? textOf(rendered) : null, isSent: !!rendered || !!leftOut };
    })
    .filter(({ place, isSent }) => place !== undefined && isSent)
    .sort((a, b) => a.place - b.place);
}
