#!/usr/bin/env python3
"""patch.py INPUT OUTPUT

Write a copy of a Claude Code binary (Bun standalone, linux) in which text that Claude Code adds to
the user turn on its own is marked as automatic, not typed by the user. The marking happens only on
the copy of the messages sent to the model; saved transcripts and the SDK stream are unchanged.

INPUT is never modified; OUTPUT must not exist. A build is patched when every anchor below is found
the expected number of times (once, unless stated) in one module; for anything else nothing is
written and the exit status is 1. Needs python3 only.
"""

import itertools
import mmap
import os
import re
import struct
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent

N = r"[\w$]+"  # a minified name

# The places in Claude Code's code the patch hooks into. Each anchor is a regular expression over a
# module's source. (?P<UPPER>...) captures a name that marking.js or a later anchor uses: the same
# name must capture the same text everywhere. (?P<lower>...) is local to its anchor. @NAME@ in a
# pattern stands for a name captured by an earlier anchor. In a replacement, @0@ is the whole match,
# @name@ a group of this match and @MARKING@ the source of marking.js.
# "main": the anchor must be in the module that receives marking.js (it uses its functions or names).
# "edit": the replacement; None means the anchor only proves that the code is still as expected.
ANCHORS = [
    {
        "why": "request builder: marking.js goes in front of it; OPTIONS are its request options",
        "key": b".bodyModel??",
        "pattern": (
            rf"function (?P<BUILDER>{N})\((?P<a>{N}),(?P<OPTIONS>{N}),(?P<c>{N})\)\{{"
            rf"let {N}=(?P=OPTIONS)\.bodyModel\?\?(?P=OPTIONS)\.model,"
            r"(?=.{0,9000}?return\{messagesPreNormalize:)"
        ),
        "main": True,
        "edit": "@MARKING@@0@",
    },
    {
        "why": "the builder's output and its three fallbacks: marked before they are sent",
        "key": b"return{messagesPreNormalize:",
        "pattern": (
            rf"return\{{messagesPreNormalize:(?P<rows>{N}),messagesForAPI:(?P<api>{N}),"
            r"(?P<mid>accountMemoryEpoch:[^{}]{0,300}?,)"
            rf"midConvFallback:(?P<m>{N}),toolChangeFallback:(?P<t>{N}),"
            rf"inlineToolsFallback:(?P<i>{N}),"
        ),
        "main": True,
        "edit": (
            "return{messagesPreNormalize:@rows@,messagesForAPI:__hmMark(@rows@,@api@,@OPTIONS@),"
            "@mid@midConvFallback:__hmLater(@rows@,@m@,@OPTIONS@),"
            "toolChangeFallback:__hmLater(@rows@,@t@,@OPTIONS@),"
            "inlineToolsFallback:__hmLater(@rows@,@i@,@OPTIONS@),"
        ),
    },
    {
        "why": "the builder's options: carry the one-shot helper flag (see the next anchor)",
        "key": b"bodyModel:",
        "pattern": (
            rf"(?P<v>{N})=\{{model:(?P<o>{N})\.model,bodyModel:(?P<b>{N}),"
            rf"(?=.{{0,4000}}?@BUILDER@\({N},(?P=v),)"
        ),
        "main": False,
        "edit": (
            "@v@={__hmHelper:@o@.__hmHelper===!0||@o@.isOneShotHelper===!0,"
            "model:@o@.model,bodyModel:@b@,"
        ),
    },
    {
        "why": (
            "single-request entry point of the one-shot helpers (title, summaries, hook and comment"
            " evaluators): their requests are left alone"
        ),
        "key": b",helperEffortFor:",
        "pattern": (
            rf"async function {N}\(\{{messages:{N},systemPrompt:{N},thinkingConfig:{N},"
            rf"tools:{N},signal:{N},options:(?P<o>{N}),helperEffortFor:(?P<f>{N})\}}\)\{{"
            rf"let (?P<m>{N})={N}\((?P=o)\.model\),{N}=\{{\.\.\.(?P=o),\.\.\.(?P=f)\?\.\((?P=m)\),"
            r"model:(?P=m)"
        ),
        "main": False,
        "edit": "@0@,__hmHelper:!0",
    },
    {
        "why": "forked requests: note the person's question in a side question (/btw)",
        "key": b"({promptMessages:",
        "pattern": (
            rf"async function {N}\(\{{promptMessages:(?P<p>{N}),cacheSafeParams:{N},"
            rf"ownPrefix:{N},canUseTool:{N},querySource:(?P<q>{N}),[^{{}}]*?toolCallRoutes:{N}\}}\)\{{"
        ),
        "main": True,
        "edit": (
            '@0@if(@q@==="side_question"||@q@==="app_side_question")@p@=__hmAsked(@p@);'
        ),
    },
    {
        "why": "message normalizer, used again by the compaction request",
        "key": b"?.prefixCache;",
        "pattern": (
            rf"function (?P<NORMALIZE>{N})\((?P<a>{N}),(?P<b>{N})=\[\],(?P<c>{N}),(?P<d>{N})\)\{{"
            rf"let (?P<h>{N})=(?P=d)\?\.prefixCache;if\((?P=h)===void 0\)return "
            rf"{N}\((?P=a),(?P=b),(?P=c),(?P=d),void 0\)"
        ),
        "main": True,
        "edit": None,
    },
    {
        "why": "the compaction request normalizes its messages itself: mark them too",
        "key": b"You are a helpful AI assistant tasked with summarizing conversations.",
        "pattern": (
            r"\(\{messages:@NORMALIZE@\("
            r'(?=[^;]{0,400}"You are a helpful AI assistant tasked with summarizing conversations\.")'
        ),
        "main": True,
        "edit": "({messages:__hmNormalize(",
    },
    {
        "why": "custom instructions typed after /compact sit inside the compaction prompt",
        "key": b"Additional Instructions:",
        "pattern": r"`\n\nAdditional Instructions:\n\$\{(?P<e>[\w$]+)\}`",
        "count": 2,
        "main": False,
        "edit": "`\n\nAdditional Instructions:\n${globalThis.__hmNote?.(@e@)??@e@}`",
    },
    {
        "why": "rejection prefixes followed by the person's reason",
        "key": b"To tell you how to proceed, the user said:\n`,",
        "pattern": (
            rf"var (?P<REJECT_PREFIX>{N})=`The user doesn't want to proceed with this tool use\. "
            r"The tool use was rejected \(eg\. if it was a file edit, the new_string was NOT "
            r"written to the file\)\. To tell you how to proceed, the user said:\n`,"
        ),
        "main": True,
        "edit": None,
    },
    {
        "why": "rejection prefix used when a denial carries the person's words",
        "key": b"The user said:\n`;",
        "pattern": (
            rf"(?P<DENIED_PREFIX>{N})=`Permission for this tool use was denied\. The tool use "
            r"was rejected \(eg\. if it was a file edit, the new_string was NOT written to the "
            r"file\)\. The user said:\n`;"
        ),
        "main": True,
        "edit": None,
    },
    {
        "why": "optional note appended after a rejection reason",
        "key": b'"tengu_amber_prism",!1))return ',
        "pattern": (
            rf"function {N}\((?P<a>{N})\)\{{if\({N}\(\)&&{N}\(\"tengu_amber_prism\",!1\)\)"
            rf"return (?P=a)\+(?P<MEMORY_NOTE>{N});return (?P=a)\}}"
        ),
        "main": True,
        "edit": None,
    },
    {
        "why": "frame around a message the person sent while a turn was running",
        "key": b"Address the message above as you continue this turn.`;function ",
        "pattern": (
            r"rather than as a separate conversation turn\. Address the message above as you "
            rf"continue this turn\.`;function {N}\((?P<a>{N})\)\{{return`\$\{{(?P<QUEUED_HEAD>{N})\}}"
            rf"\$\{{(?P=a)\}}\$\{{(?P<QUEUED_TAIL>{N})\}}`\}}"
        ),
        "main": True,
        "edit": None,
    },
    {
        "why": "test for a queued prompt Claude Code has verified as a human's: it goes beside the tool results",
        "key": b'.type==="queued_command"&&!',
        "pattern": (
            rf"function (?P<BESIDE>{N})\((?P<e>{N})\)\{{return (?P=e)\.type===\"queued_command\""
            rf"&&!{N}\((?P=e)\)&&{N}\((?P=e)\)\}}"
        ),
        "main": True,
        "edit": None,
    },
    {
        "why": (
            "message normalizer, per attachment row: the beside-the-tool-results flag, then the"
            " row's rendered messages and the role recorded for it"
        ),
        "key": b".messages,{isKnownType:",
        "pattern": (
            rf",(?P<SIDE>{N})=@BESIDE@\((?P<ROW>{N})\.attachment\),"
            rf"(?=.{{0,2000}}?,(?P<SAID>{N})=(?P<z>{N})\.messages,"
            rf"\{{isKnownType:{N},recordedRole:(?P<ROLE>{N})\}}=(?P=z)[,;])"
        ),
        "main": True,
        "edit": None,
    },
    {
        "why": (
            "a message the person sent while a turn was running: beside the tool results in the"
            " user message, not folded into a system message"
        ),
        "key": b'==="system"',
        "pattern": (
            rf",(?P<v>{N})=(?P<rest>@ROLE@===void 0\|\|{N}\(@ROW@\.attachment\)\?"
            rf'{N}&&!{N}\(@ROW@\.attachment\):@ROLE@==="system")'
        ),
        "main": True,
        "edit": ",@v@=__hmBeside(@ROW@,@SAID@)?(@SIDE@=!0,!1):(@rest@)",
    },
    {
        "why": "stand-in Claude Code writes over cleared old tool output",
        "key": b'="[Old tool result content cleared]",',
        "pattern": (
            rf'var (?P<CLEARED_RESULT>{N})="\[Old tool result content cleared\]",'
            rf'{N}="<persisted-output>"'
        ),
        "main": True,
        "edit": None,
    },
    {
        "why": "stand-in for tool output left out of a summary request (marking.js has the text)",
        "key": b'="[Tool result left out:",',
        "pattern": rf'{N}="\[Tool result left out:",',
        "main": False,
        "edit": None,
    },
    {
        "why": "the person's row for a command: note the command line and blocks in front of it",
        "key": b"precedingInputBlocks:",
        "pattern": (
            rf"function (?P<f>{N})\(\{{inputString:(?P<a>{N}),precedingInputBlocks:(?P<b>{N})\}}\)\{{"
            r"if\((?P=b)\.length===0\)return (?P=a);"
        ),
        "main": True,
        "edit": (
            "function @f@({inputString:@a@,precedingInputBlocks:@b@}){__hmPasted(@b@,@a@);"
            "if(@b@.length===0)return @a@;"
        ),
    },
    {
        "why": "blocks typed or pasted in front of a skill, put in front of its text: note them as the person's",
        "key": b".length>0?[...",
        "pattern": (
            rf"function (?P<f>{N})\((?P<a>{N}),(?P<b>{N}),(?P<c>{N})\)\{{return "
            r"(?P=a)\.length>0\|\|(?P=b)\.length>0\?\[\.\.\.(?P=a),\.\.\.(?P=b),\.\.\.(?P=c)\]:(?P=c)\}"
        ),
        "main": False,
        "edit": (
            "function @f@(@a@,@b@,@c@){globalThis.__hmPasted?.(@a@);globalThis.__hmPasted?.(@b@);"
            "return @a@.length>0||@b@.length>0?[...@a@,...@b@,...@c@]:@c@}"
        ),
    },
    {
        "why": (
            "each value the argument filler puts into a skill's or command's text: note it when"
            " Claude Code's escaping left it as typed (hook prompts, filled with no escaping, are not noted)"
        ),
        "key": b"Use shorter arguments or fewer placeholders such as $ARGUMENTS.`);return ",
        "pattern": (
            rf"=\((?P<m>{N})\)=>\{{let (?P<z>{N})=(?P=m)\?\?\"\",(?P<k>{N})=(?P<h>{N})\?"
            rf"(?P=h)\((?P=z)\):(?P=z);(?P<check>if\(.{{0,400}}?Use shorter arguments or fewer "
            rf"placeholders such as \$ARGUMENTS\.`\);)return (?P<w>{N})\((?P=k)\)\}}"
        ),
        "main": False,
        "edit": (
            '=(@m@)=>{let @z@=@m@??"",@k@=@h@?@h@(@z@):@z@;@check@'
            "return(@h@&&@k@===@z@&&globalThis.__hmArg?.(@k@),@w@(@k@))}"
        ),
    },
    {
        "why": (
            "the filler's result, split where it put the values (it wraps each in a mark it"
            " removes at the end): note the pieces"
        ),
        "key": b"`\n\nARGUMENTS: ${",
        "pattern": (
            rf"(?P<e>{N})=(?P=e)\+`\n\nARGUMENTS: \$\{{{N}\((?P<o>{N})\)\}}`;"
            rf"(?=(?:let {N}=|return )(?P=e)\.replaceAll\((?P<d>{N}),\"\$\"\)\."
            rf"(?:split|replaceAll)\((?P<f>{N})[,)])"
        ),
        "main": False,
        "edit": '@0@globalThis.__hmFilled?.(@e@.replaceAll(@d@,"$").split(@f@),@o@);',
    },
]

MARK = b"__hm"
RECORD = 52  # module record: name, source, sourcemap, bytecode, module_info, origin (u32 off/len) + 4 flags
TRAILER = b"\n---- Bun! ----\n"
PLACEHOLDER = re.compile(r"@(\w+)@")


class Refused(Exception):
    pass


class Image:
    """The ELF file and the Bun module graph in its .bun section."""

    def __init__(self, b):
        self.b = b
        u = self.u
        (shoff,) = u("Q", 0x28)
        shent, shnum, shstr = u("HHH", 0x3A)
        self.shoff, self.shent = shoff, shent
        self.sh = [list(u("IIQQQQIIQQ", shoff + i * shent)) for i in range(shnum)]
        st = self.sh[shstr][4]

        def name(s):
            return bytes(b[st + s[0] : b.find(b"\0", st + s[0])])

        bun = [i for i, s in enumerate(self.sh) if name(s) == b".bun"]
        if len(bun) != 1:
            raise Refused("no .bun section: not a Bun standalone binary")
        self.bi = bun[0]
        self.off, self.size = self.sh[self.bi][4], self.sh[self.bi][5]
        (blen,) = u("Q", self.off)
        self.base = self.off + 8
        tr = self.base + blen - 16
        if 8 + blen != self.size or b[tr : tr + 16] != TRAILER:
            raise Refused("unexpected .bun layout")
        self.count, self.mo, self.ml = u("QII", tr - 32)
        if self.count != blen - 48 or self.ml % RECORD:
            raise Refused("unexpected .bun layout")
        self.tail_at = tr - 32

    def u(self, fmt, at):
        return struct.unpack_from("<" + fmt, self.b, at)

    def modules(self):
        for i in range(self.ml // RECORD):
            yield (
                i,
                struct.unpack_from("<12I4B", self.b, self.base + self.mo + i * RECORD),
            )

    def source(self, rec):
        return self.b[self.base + rec[2] : self.base + rec[2] + rec[3]]


def fill(text, values):
    """Replace @NAME@ placeholders; a name with no value is an error in this table."""

    def one(m):
        if m.group(1) not in values:
            raise Refused(f"no value for @{m.group(1)}@")
        return values[m.group(1)]

    return PLACEHOLDER.sub(one, text)


def locate(sources, anchors):
    """Find every anchor: [(anchor, module index, [match, ...])] and the names they capture."""
    names, found = {}, []
    for a in anchors:
        pattern = fill(a["pattern"], {k: re.escape(v) for k, v in names.items()})
        rx = re.compile(pattern.encode(), re.DOTALL)
        hits = [
            (i, list(rx.finditer(src))) for i, src in sources.items() if a["key"] in src
        ]
        hits = [(i, ms) for i, ms in hits if ms]
        want = a.get("count", 1)
        if len(hits) != 1 or len(hits[0][1]) != want:
            total = sum(len(ms) for _, ms in hits)
            raise Refused(
                f"anchor found {total} times in {len(hits)} modules, expected {want} in one: "
                f"{a['why']}"
            )
        index, matches = hits[0]
        for m in matches:
            for k, v in m.groupdict().items():
                if k.isupper():
                    v = v.decode()
                    if names.setdefault(k, v) != v:
                        raise Refused(f"{k} is both {names[k]} and {v}")
        found.append((a, index, matches))
    return found, names


def marking_source(names):
    src = (HERE / "marking.js").read_text()
    for key, value in names.items():
        src = src.replace(f"@@{key}@@", value)
    if "@@" in src:
        raise Refused("marking.js has a placeholder this build does not define")
    return src


def edited_sources(sources, found, names):
    """New source for each module an anchor edits."""
    main = {index for a, index, _ in found if a["main"]}
    if len(main) != 1:
        raise Refused(
            "the anchors marking.js depends on are spread over several modules"
        )
    main = main.pop()
    marking = marking_source(names)
    edits = {}
    for a, index, matches in found:
        if a["edit"] is None:
            continue
        for m in matches:
            values = {**names, "MARKING": marking, "0": m.group(0).decode()}
            values.update(
                (k, v.decode()) for k, v in m.groupdict().items() if v is not None
            )
            new = fill(a["edit"], values)
            if not new.isascii():
                raise Refused("injected source must be ASCII")
            edits.setdefault(index, []).append((m.start(), m.end(), new.encode()))
    out = {}
    for index, spans in edits.items():
        src = bytes(sources[index])
        if MARK in src:
            raise Refused("input is already patched")
        spans.sort()
        if any(s[0] < p[1] for p, s in itertools.pairwise(spans)):
            raise Refused("two anchors overlap")
        for start, end, new in reversed(spans):
            src = src[:start] + new + src[end:]
        out[index] = src
    if main not in out:
        raise Refused("marking.js was not placed")
    return out, main


def write_patched(img, new_sources, out):
    """Append the new sources, point their modules at them, drop their bytecode, fix ELF sizes."""
    b = img.b
    data = bytearray(b[img.base : img.base + img.count])
    for index, new_src in sorted(new_sources.items()):
        rec_at = img.mo + index * RECORD
        struct.pack_into("<II", data, rec_at + 8, len(data), len(new_src))
        # stale bytecode would win over the new source
        struct.pack_into("<II", data, rec_at + 24, 0, 0)
        data += new_src + b"\0"
    tail = bytearray(b[img.tail_at : img.base + img.count + 48])
    struct.pack_into("<Q", tail, 0, len(data))
    payload = [struct.pack("<Q", len(data) + 48), data, tail]
    size = sum(len(p) for p in payload)

    u = img.u
    (phoff,) = u("Q", 0x20)
    phent, phnum = u("HH", 0x36)
    loads = [
        (phoff + i * phent, u("IIQQQQQQ", phoff + i * phent)) for i in range(phnum)
    ]
    last = [
        (o, p)
        for o, p in loads
        if p[0] == 1 and p[2] <= img.off and p[2] + p[5] >= img.off + img.size
    ]
    if len(last) != 1:
        raise Refused("no load segment holds the .bun section")
    lo, (_, _, po, _, _, fs, ms, align) = last[0]
    end = po + fs
    # padding after .bun fills the segment up to its alignment: 4 KiB on x64, 64 KiB on arm64
    if align < 1 or align & (align - 1):
        raise Refused(
            "the load segment holding the .bun section is not aligned to a power of two"
        )
    if (
        fs != ms
        or end - (img.off + img.size) >= align
        or any(p[2] > po for _, p in loads if p[0] == 1)
    ):
        raise Refused("the .bun section is not at the end of the last load segment")
    grow = size - (end - img.off)
    delta = (max(grow, 0) + align - 1) & ~(align - 1)
    newshoff = img.shoff + delta if img.shoff >= end else img.shoff

    head = bytearray(b[: img.off])
    struct.pack_into("<QQ", head, lo + 32, fs + delta, ms + delta)
    struct.pack_into("<Q", head, 0x28, newshoff)
    rest = bytearray(b[end:])
    for i, s in enumerate(img.sh):
        s = list(s)
        if i == img.bi:
            s[5] = size
        elif s[4] >= end:
            s[4] += delta
        at = newshoff + i * img.shent
        if at >= end + delta:
            struct.pack_into("<IIQQQQIIQQ", rest, at - end - delta, *s)
        else:
            struct.pack_into("<IIQQQQIIQQ", head, at, *s)
    f = open(out, "xb")  # noqa: SIM115 - the file is removed again if writing fails
    try:
        with f:
            f.write(head)
            f.writelines(payload)
            f.write(bytes(end - img.off + delta - size))
            f.write(rest)
        os.chmod(out, 0o755)
    except BaseException:
        out.unlink(missing_ok=True)
        raise


def patch(inp, out, anchors=ANCHORS):
    if out.exists():
        raise Refused(f"{out} exists; give a new path")
    with open(inp, "rb") as f, mmap.mmap(f.fileno(), 0, access=mmap.ACCESS_READ) as b:
        try:
            img = Image(b)
        except struct.error:
            raise Refused("not a Bun standalone binary") from None
        sources = {i: bytes(img.source(rec)) for i, rec in img.modules()}
        found, names = locate(sources, anchors)
        new_sources, main = edited_sources(sources, found, names)
        version = re.search(rb"\n// Version: ([\w.-]+)\n", sources[main][:2000])
        write_patched(img, new_sources, out)
    return (version.group(1).decode() if version else "unknown version"), sorted(
        new_sources
    )


def main():
    if len(sys.argv) != 3 or sys.argv[1] in ("-h", "--help"):
        sys.exit(__doc__.strip())
    inp, out = Path(sys.argv[1]), Path(sys.argv[2])
    try:
        version, modules = patch(inp, out)
    except (Refused, OSError) as err:
        sys.exit(f"patch.py: refused: {err}")
    print(
        f"patched Claude Code {version} (modules {', '.join(map(str, modules))}) -> {out}"
    )


if __name__ == "__main__":
    main()
