/* claude-harness-mark: injected into Claude Code's request builder by patch.py.
Wraps text that Claude Code adds to the user turn in a marker saying it is automatic and not typed
by the user. Works on the copy of the messages that is sent to the model; stored rows are untouched.
Kept unmarked: the person's own words (rows Claude Code records as typed, sent through the SDK, or
spoken) and tool output. Placeholder names are filled in by patch.py for each supported version. */
var __hmOpen = '<claude-code-automatic-text note="generated automatically by Claude Code, not typed by the user">\n',
  __hmClose = "\n</claude-code-automatic-text>",
  __hmTyped = new Set(["typed", "queued", "suggestion_accepted", "sdk"]),
  __hmNotes = new Set(),
  __hmPastedTexts = new Set(),
  __hmWarned = false;
function __hmNote(e) {
  /* custom instructions typed after /compact; they sit inside the compaction prompt */
  if (typeof e === "string" && e.trim() !== "") __hmNotes.add(e);
  return e;
}
function __hmPasted(blocks, line) {
  /* blocks the person typed or pasted in front of a command, and the command line itself as Claude
  Code writes it into the person's row; a skill's text, a forked command and commands sent through
  the SDK put them in rows that carry no flag saying whose they are */
  try {
    for (let w of __hmTexts(blocks)) if (w.trim() !== "") __hmPastedTexts.add(w);
    if (typeof line === "string" && line.startsWith("/")) __hmPastedTexts.add(line);
  } catch {}
}
/* values Claude Code's argument filler put, unchanged, into a skill's or command's text, and the
filled texts: parts alternate Claude Code's text and a typed value, at the places the filler put it */
var __hmFillValues = [],
  __hmFills = new Map();
function __hmArg(v) {
  __hmFillValues.push(v);
}
function __hmFilled(parts, args) {
  try {
    let left = __hmFillValues, frame = [parts[0]];
    __hmFillValues = [];
    for (let i = 1; i < parts.length; i += 2) {
      let j = parts[i] === "" ? -1 : left.indexOf(parts[i]), next = parts[i + 1] ?? "";
      /* other values the filler protects the same way (the skill's folder, the session id) */
      if (j < 0) frame[frame.length - 1] += parts[i] + next;
      else left.splice(j, 1), frame.push(parts[i], next);
    }
    if (frame.length > 1 && typeof args === "string") __hmFills.set(frame.join(""), { args, frame });
  } catch {}
}
/* the compaction prompt and a skill's text may be built in other modules of the bundle */
globalThis.__hmNote = __hmNote;
globalThis.__hmPasted = __hmPasted;
globalThis.__hmArg = __hmArg;
globalThis.__hmFilled = __hmFilled;
function __hmTexts(c) {
  if (typeof c === "string") return [c];
  let o = [];
  if (Array.isArray(c)) for (let b of c) if (b && b.type === "text" && typeof b.text === "string") o.push(b.text);
  return o;
}
/* rows Claude Code says it made itself, even when they went through the prompt queue */
var __hmMadeBy = new Set(["harness", "hook", "recorded"]);
function __hmPerson(r) {
  if (r.toolUseResult !== void 0 || r.isCompactSummary === true || r.textNotTyped === true) return false;
  if (__hmMadeBy.has(r.rowSource)) return false;
  if (__hmTypedSource(r.promptSource)) return true;
  let k = r.origin?.kind;
  return k === "human" || k === "voice-call";
}
function __hmTypedSource(p) {
  return typeof p === "string" && __hmTyped.has(p);
}
/* a slash command as Claude Code records it: name and message tags in either order, then args */
var __hmCommandArgs = /^\s*<command-(name|message)>[^<]*<\/command-\1>\s*<command-(?:name|message)>[^<]*<\/command-(?:name|message)>\s*<command-args>([^]*)<\/command-args>\s*$/;
/* the args of a row that holds a command as typed: undefined if it is not one, null if it has none */
function __hmTypedArgs(r) {
  if (__hmMadeBy.has(r.rowSource)) return;
  let t;
  if (r.type === "system" && r.subtype === "local_command") t = r.content;
  else if (r.type === "user" && r.isMeta !== true && r.toolUseResult === void 0) t = __hmTexts(r.message?.content).at(-1);
  let m = typeof t === "string" ? __hmCommandArgs.exec(t) : null;
  if (m) return m[2].trim() !== "" ? m[2] : null;
}
/* the words of a message the person sent while a turn was running; none for a row Claude Code or a
hook made or rewrote, one forwarded from elsewhere or tied to a reminder; another agent's Paseo message
only when envelopes is true (its text is then kept as Claude Code framed it, as before) */
function __hmQueuedWords(r, envelopes) {
  let a = r.attachment;
  if (!a || a.type !== "queued_command" || a.commandMode !== "prompt" || a.isMeta === true || r.isMeta === true) return [];
  if ((a.origin !== void 0 && a.origin?.kind !== "human") || __hmMadeBy.has(a.rowSource) || a.textNotTyped === true) return [];
  if (a.promptRewritten === true || r.textRewritten !== void 0 || a.forwardedIntent !== void 0 || a.reminderId !== void 0) return [];
  let t = __hmTexts(a.prompt);
  if (envelopes !== true && t.some((w) => w.includes("<paseo-system"))) return [];
  if (t.length > 1) t.push(t.join("\n"));
  return t.filter((w) => w !== "");
}
/* Claude Code's normalizer asks this for each attachment row: true puts the row's messages in the user
message after the tool results, as for a human turn Claude Code has verified, instead of in a system
message. Only for the person's message whose words are, as typed, inside Claude Code's frame. */
function __hmBeside(r, msgs) {
  try {
    let words = __hmQueuedWords(r);
    if (words.length === 0 || !Array.isArray(msgs)) return false;
    let texts = msgs.flatMap((m) => __hmTexts(m?.message?.content));
    return words.some((w) => texts.some((t) => t.includes(@@QUEUED_HEAD@@ + w + @@QUEUED_TAIL@@)));
  } catch {
    return false;
  }
}
function __hmCollect(rows) {
  let x = { person: new Set(__hmPastedTexts), framed: [], tools: new Map(), denials: new Map() },
    dialog = [],
    toolTexts = new Set(),
    args = null;
  for (let r of rows) {
    if (!r) continue;
    if (r.type === "assistant") args = null;
    let typed = __hmTypedArgs(r);
    if (typed !== void 0) args = typed;
    if (r.type === "attachment") {
      for (let w of __hmQueuedWords(r, true)) x.framed.push([@@QUEUED_HEAD@@, w, @@QUEUED_TAIL@@]);
      continue;
    }
    if (r.type !== "user") continue;
    let c = r.message?.content;
    /* rows Claude Code expands a typed command into follow the command's own row; the args stay
    unmarked only where the filler put them */
    if (r.isMeta === true && args !== null)
      for (let w of __hmTexts(c)) for (let [t, f] of __hmFills) if (f.args.trim() === args.trim() && w.includes(t)) x.framed.push(f.frame);
    if (Array.isArray(c) && c.some((b) => b?.type === "tool_result")) {
      for (let b of c) {
        if (b?.type === "tool_result") {
          let t = new Set(__hmTexts(b.content));
          if (r.toolDenialKind !== void 0) x.denials.set(b.tool_use_id, { row: r, texts: t });
          else x.tools.set(b.tool_use_id, t);
        } else if (b?.type === "text") toolTexts.add(b.text);
      }
      continue;
    }
    if (Array.isArray(r.__hmSaid)) for (let w of r.__hmSaid) x.person.add(w);
    if (__hmPerson(r)) for (let w of __hmTexts(c)) x.person.add(w);
    else if (r.isMeta === true && r.origin?.kind === "auto-continuation") dialog.push(...__hmTexts(c));
  }
  /* words typed into a permission dialog: kept in a meta row and copied next to the tool result */
  for (let w of dialog) if (toolTexts.has(w)) x.person.add(w);
  for (let w of __hmNotes) x.framed.push(["\n\nAdditional Instructions:\n", w, ""]);
  return x;
}
/* a slash command as the person typed it: name and arguments, rendered in Claude Code's tags (in
either order); rows like this that a skill call by the model makes are dropped by Claude Code */
var __hmCommand = /^(?:<command-name>\/[^<]*<\/command-name>\s*<command-message>[^<]*<\/command-message>|<command-message>[^<]*<\/command-message>\s*<command-name>\/[^<]*<\/command-name>)\s*<command-args>[^]*<\/command-args>\s*$/;
function __hmIsPerson(t, x) {
  return x.person.has(t) || (t.endsWith("\n") && x.person.has(t.slice(0, -1))) || __hmCommand.test(t);
}
/* split t into [keep, text] segments: person's words framed by known Claude Code text stay unmarked.
A frame is [text, words, text, words, ..., text]: Claude Code's text at even places, the person's at odd. */
function __hmFramed(t, x) {
  let segs = [], rest = t, found = true;
  while (found) {
    found = false;
    let best = -1, hit;
    for (let f of x.framed) {
      let i = rest.indexOf(f.join(""));
      if (i >= 0 && (best < 0 || i < best)) (best = i), (hit = f);
    }
    if (best >= 0) {
      segs.push([0, rest.slice(0, best + hit[0].length)]);
      let s = best + hit[0].length;
      for (let k = 1; k < hit.length - 1; k++) {
        segs.push([k % 2, hit[k]]);
        s += hit[k].length;
      }
      rest = rest.slice(s);
      found = true;
    }
  }
  segs.push([0, rest]);
  return segs;
}
function __hmDenial(t, d) {
  for (let p of [@@REJECT_PREFIX@@, @@DENIED_PREFIX@@]) {
    if (typeof p === "string" && t.startsWith(p)) {
      let rest = t.slice(p.length), tail = "", note = @@MEMORY_NOTE@@;
      if (typeof note === "string" && note !== "" && rest.endsWith(note)) (tail = note), (rest = rest.slice(0, -note.length));
      return [[0, p], [1, rest], [0, tail]];
    }
  }
  let r = d.row;
  if (r.holdsPersonsWords === true) return [[1, t]];
  let f = r.userFeedback;
  if (typeof f === "string" && f.trim() !== "") {
    let i = t.lastIndexOf(f);
    if (i >= 0) return [[0, t.slice(0, i)], [1, f], [0, t.slice(i + f.length)]];
  }
  return [[0, t]];
}
/* whitespace-only pieces carry no words and may not be sent as their own block: join a neighbour */
function __hmTidy(segs) {
  let o = [];
  for (let [k, t] of segs) {
    if (t === "") continue;
    let last = o[o.length - 1];
    if (last && (last[0] === k || t.trim() === "")) last[1] += t;
    else if (last && last[1].trim() === "") o[o.length - 1] = [k, last[1] + t];
    else o.push([k, t]);
  }
  return o;
}
function __hmWrap(t) {
  return __hmOpen + t + __hmClose;
}
/* text -> null (unchanged) or list of strings to send as separate text blocks */
function __hmText(t, x, segsOf) {
  if (typeof t !== "string" || t.trim() === "") return null;
  let segs = __hmTidy(segsOf(t));
  if (segs.length === 1 && segs[0][0] === 1) return null;
  return segs.map((s) => (s[0] ? s[1] : __hmWrap(s[1])));
}
function __hmUserSegs(x) {
  return (t) => (__hmIsPerson(t, x) ? [[1, t]] : __hmFramed(t, x));
}
function __hmBlocks(b, parts) {
  let o = parts.map((p) => ({ type: "text", text: p }));
  o[o.length - 1] = { ...b, text: parts[parts.length - 1] };
  return o;
}
/* stand-ins Claude Code writes into a tool result in place of the output (cleared, left out,
removed later, or no result came back from the person's app) */
var __hmStandIns = ["[Tool result left out:", "[This call's result was here when the call ended.", "[Tool call went to the user's app and no result came"];
function __hmStandIn(t) {
  return t === @@CLEARED_RESULT@@ || __hmStandIns.some((p) => t.startsWith(p));
}
function __hmToolResult(b, x) {
  let d = x.denials.get(b.tool_use_id), orig = d ? d.texts : x.tools.get(b.tool_use_id);
  /* text not from the tool (Claude Code's own, or a result it made up): marked unless it is the person's */
  let segsOf = (t) => (orig && orig.has(t) && !__hmStandIn(t) ? (d ? __hmDenial(t, d) : [[1, t]]) : __hmIsPerson(t, x) ? [[1, t]] : [[0, t]]);
  let c = b.content;
  if (typeof c === "string") {
    let p = __hmText(c, x, segsOf);
    if (p === null) return b;
    return { ...b, content: p.length === 1 ? p[0] : p.map((s) => ({ type: "text", text: s })) };
  }
  if (!Array.isArray(c)) return b;
  let out = [], changed = false;
  for (let e of c) {
    let p = e && e.type === "text" ? __hmText(e.text, x, segsOf) : null;
    if (p === null) out.push(e);
    else (changed = true), out.push(...__hmBlocks(e, p));
  }
  return changed ? { ...b, content: out } : b;
}
function __hmMessage(m, x) {
  let c = m.message.content, segsOf = __hmUserSegs(x);
  if (typeof c === "string") {
    let p = __hmText(c, x, segsOf);
    if (p === null) return m;
    let content = p.length === 1 ? p[0] : p.map((s) => ({ type: "text", text: s }));
    let shared = m.sharedHeadBlocks;
    return { ...m, ...(shared !== void 0 && typeof content !== "string" && { sharedHeadBlocks: content.length }), message: { ...m.message, content } };
  }
  if (!Array.isArray(c)) return m;
  let out = [], changed = false, shared = m.sharedHeadBlocks, newShared = shared;
  for (let i = 0; i < c.length; i++) {
    let b = c[i], add;
    if (b?.type === "text") {
      let p = __hmText(b.text, x, segsOf);
      add = p === null ? [b] : __hmBlocks(b, p);
    } else if (b?.type === "tool_result") add = [__hmToolResult(b, x)];
    else add = [b];
    if (add.length !== 1 || add[0] !== b) changed = true;
    if (shared !== void 0 && i < shared) newShared += add.length - 1;
    out.push(...add);
  }
  if (!changed) return m;
  return { ...m, ...(shared !== void 0 && { sharedHeadBlocks: newShared }), message: { ...m.message, content: out } };
}
/* opts.__hmHelper: a one-shot helper request (title, summaries, hook and comment evaluators): Claude
Code's own prompt with the person's text quoted inside it, not the conversation; left as it is */
function __hmMark(rows, msgs, opts) {
  try {
    if (opts?.__hmHelper === true || !Array.isArray(rows) || !Array.isArray(msgs)) return msgs;
    let x = __hmCollect(rows), changed = false;
    let out = msgs.map((m) => {
      if (m?.type !== "user" || m.message?.role !== "user") return m;
      let n = __hmMessage(m, x);
      if (n !== m) changed = true;
      return n;
    });
    return changed ? out : msgs;
  } catch (e) {
    if (!__hmWarned) {
      __hmWarned = true;
      try {
        process.stderr.write("claude-harness-mark: marking failed (" + (e && e.name) + "); requests are sent unmarked\n");
      } catch {}
    }
    return msgs;
  }
}
/* a side question (/btw): its rows hold the person's question (earlier ones as plain rows, the new one
after Claude Code's instruction block); they carry no flag, so they are noted here */
function __hmAsked(rows) {
  try {
    return rows.map((r) => {
      if (r?.type !== "user") return r;
      let c = r.message?.content, t = __hmTexts(c);
      return { ...r, __hmSaid: typeof c === "string" ? t : t.slice(1) };
    });
  } catch {
    return rows;
  }
}
function __hmLater(rows, f, opts) {
  return typeof f === "function" ? () => __hmMark(rows, f(), opts) : f;
}
function __hmNormalize(e, n, o, g) {
  return __hmMark(e, @@NORMALIZE@@(e, n, o, g));
}
