// A small Markdown reader for descriptions: the everyday subset, parsed into a
// tree that the UI turns into elements. Nothing here produces HTML, so nothing
// typed into a description can ever run as markup.
//
// Understood: # headings, paragraphs (a line break stays a line break), **bold**,
// *italic*, ~~struck~~, `code`, fenced code blocks, - and 1. lists (nested by
// indenting), > quotes, --- rules, [links](https://…) and bare https:// addresses.

export type Inline =
  | { kind: "text"; text: string }
  | { kind: "code"; text: string }
  | { kind: "break" }
  | { kind: "strong" | "em" | "del"; children: Inline[] }
  | { kind: "link"; url: string; children: Inline[] };

export type Block =
  | { kind: "heading"; level: number; children: Inline[] }
  | { kind: "paragraph"; children: Inline[] }
  | { kind: "code"; text: string }
  | { kind: "quote"; blocks: Block[] }
  | { kind: "list"; ordered: boolean; start: number; items: Block[][] }
  | { kind: "rule" };

const FENCE = /^ {0,3}(`{3,}|~{3,})/;
const HEADING = /^ {0,3}(#{1,6})[ \t]+(.*?)(?:[ \t]+#+)?[ \t]*$/;
const RULE = /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/;
const QUOTE = /^ {0,3}>[ \t]?/;
const ITEM = /^( *)([-*+]|\d{1,9}[.)])([ \t]+)(.*)$/;

const blank = (line: string) => line.trim() === "";
const indentOf = (line: string) => line.length - line.trimStart().length;

/** Whether a line begins something other than more of the paragraph before it. */
const startsBlock = (line: string) => FENCE.test(line) || HEADING.test(line) || RULE.test(line) || QUOTE.test(line) || ITEM.test(line);

export function parseMarkdown(text: string): Block[] {
  return blocks(text.replace(/\r\n?/g, "\n").replace(/\t/g, "    ").split("\n"));
}

function blocks(lines: string[]): Block[] {
  const out: Block[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (blank(line)) {
      i++;
      continue;
    }

    const fence = FENCE.exec(line);
    if (fence) {
      // Runs to a closing fence of the same kind, or to the end if it is never closed.
      const close = new RegExp(`^ {0,3}${fence[1][0]}{${fence[1].length},}[ \\t]*$`);
      const body: string[] = [];
      for (i++; i < lines.length && !close.test(lines[i]); i++) body.push(lines[i]);
      i++;
      out.push({ kind: "code", text: body.join("\n") });
      continue;
    }

    const heading = HEADING.exec(line);
    if (heading) {
      out.push({ kind: "heading", level: heading[1].length, children: parseInline(heading[2]) });
      i++;
      continue;
    }

    if (RULE.test(line)) {
      out.push({ kind: "rule" });
      i++;
      continue;
    }

    if (QUOTE.test(line)) {
      const body: string[] = [];
      for (; i < lines.length && QUOTE.test(lines[i]); i++) body.push(lines[i].replace(QUOTE, ""));
      out.push({ kind: "quote", blocks: blocks(body) });
      continue;
    }

    const first = ITEM.exec(line);
    if (first) {
      const ordered = /\d/.test(first[2]);
      const at = first[1].length;
      const items: Block[][] = [];
      while (i < lines.length) {
        const item = ITEM.exec(lines[i]);
        if (!item || item[1].length !== at || /\d/.test(item[2]) !== ordered) break;
        // What belongs to the item: its first line, then everything indented under it.
        const body = [item[4]];
        for (i++; i < lines.length; i++) {
          if (blank(lines[i])) {
            // A blank line stays in the item only if the item goes on after it.
            const next = lines.slice(i + 1).find((l) => !blank(l));
            if (next === undefined || indentOf(next) <= at) break;
            body.push("");
          } else if (indentOf(lines[i]) > at) {
            body.push(lines[i].slice(Math.min(indentOf(lines[i]), at + item[2].length + item[3].length)));
          } else break;
        }
        while (i < lines.length && blank(lines[i])) i++; // items may be spaced out
        items.push(blocks(body));
      }
      out.push({ kind: "list", ordered, start: ordered ? Number.parseInt(first[2], 10) : 1, items });
      continue;
    }

    const body = [line.trim()];
    for (i++; i < lines.length && !blank(lines[i]) && !startsBlock(lines[i]); i++) body.push(lines[i].trim());
    out.push({ kind: "paragraph", children: parseInline(body.join("\n")) });
  }
  return out;
}

/** Only web addresses become links: nothing else is ever handed to the system to open. */
export const isWebUrl = (url: string) => /^https?:\/\/[^\s<>"\\]+$/i.test(url) && url.length <= 2048;

const WORD = /[\p{L}\p{N}]/u;

export function parseInline(text: string): Inline[] {
  const out: Inline[] = [];
  const say = (piece: string) => {
    const last = out[out.length - 1];
    if (last?.kind === "text") last.text += piece;
    else if (piece) out.push({ kind: "text", text: piece });
  };

  let i = 0;
  while (i < text.length) {
    const rest = text.slice(i);
    const ch = text[i];

    if (ch === "\n") {
      out.push({ kind: "break" });
      i++;
      continue;
    }
    // A backslash takes the meaning out of the punctuation after it.
    if (ch === "\\" && /[!-/:-@[-`{-~]/.test(text[i + 1] ?? "")) {
      say(text[i + 1]);
      i += 2;
      continue;
    }
    if (ch === "`") {
      const ticks = /^`+/.exec(rest)![0];
      const end = text.indexOf(ticks, i + ticks.length);
      if (end >= 0) {
        out.push({ kind: "code", text: text.slice(i + ticks.length, end).replace(/\n/g, " ").trim() });
        i = end + ticks.length;
        continue;
      }
    }
    if (ch === "[") {
      const link = /^\[((?:[^\]\\\n]|\\.)+)\]\((\S+?)\)/.exec(rest);
      if (link && isWebUrl(link[2])) {
        out.push({ kind: "link", url: link[2], children: parseInline(link[1]) });
        i += link[0].length;
        continue;
      }
    }
    if (ch === "<") {
      const link = /^<(https?:\/\/[^\s<>]+)>/i.exec(rest);
      if (link && isWebUrl(link[1])) {
        out.push({ kind: "link", url: link[1], children: [{ kind: "text", text: link[1] }] });
        i += link[0].length;
        continue;
      }
    }
    if ((ch === "h" || ch === "H") && !WORD.test(text[i - 1] ?? "")) {
      const found = /^https?:\/\/[^\s<>]+/i.exec(rest);
      // The full stop or bracket that ends the sentence is not part of the address.
      let url = found?.[0].replace(/[.,;:!?'"]+$/, "") ?? "";
      while (url.endsWith(")") && url.split("(").length <= url.split(")").length - 1) url = url.slice(0, -1);
      if (isWebUrl(url) && url.length > 8) {
        out.push({ kind: "link", url, children: [{ kind: "text", text: url }] });
        i += url.length;
        continue;
      }
    }
    if (ch === "*" || ch === "_" || ch === "~") {
      const made = emphasis(text, i);
      if (made) {
        out.push(made.node);
        i = made.end;
        continue;
      }
    }
    say(ch);
    i++;
  }
  return out;
}

/** **strong**, *em* or ~~del~~ starting at `at`, if it is opened and closed properly there. */
function emphasis(text: string, at: number): { node: Inline; end: number } | null {
  const ch = text[at];
  const double = text[at + 1] === ch;
  for (const mark of ch === "~" ? ["~~"] : double ? [ch + ch, ch] : [ch]) {
    if (!text.startsWith(mark, at)) continue;
    const from = at + mark.length;
    // Opens only against a word: "2 * 3" and "a ** b" are left alone, and so is snake_case.
    if (!/\S/.test(text[from] ?? " ") || (mark.length === 1 && text[from] === ch)) continue;
    if (ch === "_" && WORD.test(text[at - 1] ?? "")) continue;
    const close = closing(text, from, mark);
    if (close < 0) continue;
    const kind = mark === "~~" ? "del" : mark.length === 2 ? "strong" : "em";
    return { node: { kind, children: parseInline(text.slice(from, close)) }, end: close + mark.length };
  }
  return null;
}

function closing(text: string, from: number, mark: string): number {
  const ch = mark[0];
  for (let i = from + 1; i < text.length; i++) {
    if (text[i] === "\\") {
      i++;
      continue;
    }
    if (text[i] === "`") {
      // Marks inside code are code.
      const ticks = /^`+/.exec(text.slice(i))![0];
      const end = text.indexOf(ticks, i + ticks.length);
      if (end >= 0) i = end + ticks.length - 1;
      continue;
    }
    if (!text.startsWith(mark, i)) continue;
    let run = 1;
    while (text[i + run] === ch) run++;
    if (mark.length === 1 && run >= 2) {
      // A ** inside *italic* opens bold: step over it to where that bold ends.
      const inner = run === 2 ? text.indexOf(mark + mark, i + 2) : -1;
      if (inner >= 0) {
        i = inner + 1;
        continue;
      }
    }
    const at = i + run - mark.length; // of a longer run, the last marks are the ones that close
    const closes = /\S/.test(text[at - 1]) && !(ch === "_" && WORD.test(text[at + mark.length] ?? ""));
    if (closes) return at;
    i += run - 1;
  }
  return -1;
}
