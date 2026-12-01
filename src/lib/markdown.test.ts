import assert from "node:assert/strict";
import { test } from "node:test";
import { isWebUrl, parseInline, parseMarkdown } from "./markdown.ts";
import type { Block, Inline } from "./markdown.ts";

/** A tree written back out in a compact form, so a test reads as before → after. */
function show(nodes: Inline[]): string {
  return nodes
    .map((n) =>
      n.kind === "text" ? n.text
      : n.kind === "break" ? "⏎"
      : n.kind === "code" ? `<code:${n.text}>`
      : n.kind === "link" ? `<a ${n.url}:${show(n.children)}>`
      : `<${n.kind}:${show(n.children)}>`,
    )
    .join("");
}

function outline(blocks: Block[]): string {
  return blocks
    .map((b) =>
      b.kind === "heading" ? `h${b.level}(${show(b.children)})`
      : b.kind === "paragraph" ? `p(${show(b.children)})`
      : b.kind === "code" ? `pre(${b.text})`
      : b.kind === "quote" ? `quote[${outline(b.blocks)}]`
      : b.kind === "rule" ? "hr"
      : `${b.ordered ? `ol${b.start}` : "ul"}[${b.items.map(outline).join(" | ")}]`,
    )
    .join(" ");
}

const inline = (text: string) => show(parseInline(text));
const md = (text: string) => outline(parseMarkdown(text));

test("inline: emphasis, code and plain text", () => {
  assert.equal(inline("plain words"), "plain words");
  assert.equal(inline("a **bold** move"), "a <strong:bold> move");
  assert.equal(inline("an *italic* and an _italic_"), "an <em:italic> and an <em:italic>");
  assert.equal(inline("__bold__ and ~~gone~~"), "<strong:bold> and <del:gone>");
  assert.equal(inline("***both***"), "<strong:<em:both>>");
  assert.equal(inline("*a **b** c*"), "<em:a <strong:b> c>");
  assert.equal(inline("**a *b* c**"), "<strong:a <em:b> c>");
  assert.equal(inline("run `npm test` now"), "run <code:npm test> now");
  assert.equal(inline("``a ` b``"), "<code:a ` b>");
  assert.equal(inline("`**not bold**`"), "<code:**not bold**>");
  assert.equal(inline("**see `a ** b` here**"), "<strong:see <code:a ** b> here>");
});

test("inline: marks that are not emphasis are left as typed", () => {
  assert.equal(inline("2 * 3 * 4"), "2 * 3 * 4");
  assert.equal(inline("snake_case_name and file_name.ts"), "snake_case_name and file_name.ts");
  assert.equal(inline("an *unclosed mark"), "an *unclosed mark");
  assert.equal(inline("a ** b ** c"), "a ** b ** c");
  assert.equal(inline("\\*not italic\\*"), "*not italic*");
  assert.equal(inline("a lone ` tick"), "a lone ` tick");
  assert.equal(inline("~one tilde~"), "~one tilde~");
});

test("inline: links are web addresses only", () => {
  assert.equal(inline("[docs](https://example.com/a)"), "<a https://example.com/a:docs>");
  assert.equal(inline("[**bold** docs](http://example.com)"), "<a http://example.com:<strong:bold> docs>");
  assert.equal(inline("see https://example.com/a?b=1."), "see <a https://example.com/a?b=1:https://example.com/a?b=1>.");
  assert.equal(inline("(https://example.com/x)"), "(<a https://example.com/x:https://example.com/x>)");
  assert.equal(inline("https://en.wikipedia.org/wiki/A_(b)"), "<a https://en.wikipedia.org/wiki/A_(b):https://en.wikipedia.org/wiki/A_(b)>");
  assert.equal(inline("<https://example.com>"), "<a https://example.com:https://example.com>");
  // Anything that is not http(s) stays text: it is never handed to the system to open.
  assert.equal(inline("[x](javascript:alert(1))"), "[x](javascript:alert(1))");
  assert.equal(inline("[x](file:///etc/passwd)"), "[x](file:///etc/passwd)");
  assert.equal(inline("[x](/relative)"), "[x](/relative)");
  assert.equal(inline("xhttps://example.com"), "xhttps://example.com");
  assert.equal(inline("https://"), "https://");
});

test("isWebUrl", () => {
  assert.ok(isWebUrl("https://linear.app/x/issue/ENG-1"));
  assert.ok(isWebUrl("HTTP://example.com"));
  for (const bad of ["", "example.com", "ftp://example.com", "javascript:alert(1)", "https://a b", 'https://a"b', "https://" + "a".repeat(2050)]) {
    assert.ok(!isWebUrl(bad), bad);
  }
});

test("blocks: paragraphs keep their line breaks", () => {
  assert.equal(md(""), "");
  assert.equal(md("one\ntwo\n\nthree"), "p(one⏎two) p(three)");
  assert.equal(md("  indented\r\n  lines  "), "p(indented⏎lines)");
});

test("blocks: headings, rules and quotes", () => {
  assert.equal(md("# Title\ntext"), "h1(Title) p(text)");
  assert.equal(md("### Deep *one* ###"), "h3(Deep <em:one>)");
  assert.equal(md("#hashtag is not a heading"), "p(#hashtag is not a heading)");
  assert.equal(md("above\n\n---\nbelow\n***"), "p(above) hr p(below) hr");
  assert.equal(md("> quoted\n> more\n\nafter"), "quote[p(quoted⏎more)] p(after)");
  assert.equal(md("> - a\n> - b"), "quote[ul[p(a) | p(b)]]");
});

test("blocks: code fences keep their text as it is", () => {
  assert.equal(md("```js\nconst a = **1**;\n\n  b()\n```\nafter"), "pre(const a = **1**;\n\n  b()) p(after)");
  assert.equal(md("~~~\n```\n~~~"), "pre(```)");
  assert.equal(md("```\nnever closed"), "pre(never closed)");
});

test("blocks: lists", () => {
  assert.equal(md("- one\n- two\n* three"), "ul[p(one) | p(two) | p(three)]");
  assert.equal(md("1. one\n2. two"), "ol1[p(one) | p(two)]");
  assert.equal(md("3) three\n4) four"), "ol3[p(three) | p(four)]");
  assert.equal(md("text\n- one\n- two\nmore"), "p(text) ul[p(one) | p(two)] p(more)");
  assert.equal(md("- one\n\n- two"), "ul[p(one) | p(two)]", "spaced-out items are one list");
  assert.equal(md("- one\n  - inner\n  - other\n- two"), "ul[p(one) ul[p(inner) | p(other)] | p(two)]");
  assert.equal(md("- one\n  still one\n\n  second paragraph\n- two"), "ul[p(one⏎still one) p(second paragraph) | p(two)]");
  assert.equal(md("- a\n1. b"), "ul[p(a)] ol1[p(b)]", "a change of kind starts a new list");
  assert.equal(md("1. one\n   - inner"), "ol1[p(one) ul[p(inner)]]");
  assert.equal(md("-not a list\n2024 was a year."), "p(-not a list⏎2024 was a year.)");
});
