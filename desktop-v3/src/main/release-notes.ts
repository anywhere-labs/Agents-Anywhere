/**
 * Normalizes Desktop release notes into clean Markdown.
 *
 * `electron-updater`'s GitHub provider and GitHub's `releases.atom` feed both return rendered HTML
 * (`<h2>`, `<p>`, `<ul><li>`, `<pre><code>`, `<a href="...">`), while Control Plane `/healthz` or
 * custom feeds may already supply Markdown. Converting HTML into clean Markdown lets the update
 * dialog render headings, bullet lists, inline code, fenced code blocks, and links properly instead
 * of showing raw HTML tags or flattened plain text.
 */

const NAMED_HTML_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
};

export function decodeHtmlEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (match, body: string) => {
    const lower = body.toLowerCase();
    if (lower in NAMED_HTML_ENTITIES) return NAMED_HTML_ENTITIES[lower]!;
    if (lower.startsWith("#x")) {
      const code = Number.parseInt(lower.slice(2), 16);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match;
    }
    if (lower.startsWith("#")) {
      const code = Number.parseInt(lower.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match;
    }
    return match;
  });
}

const LIKELY_HTML_RE =
  /<\/?(?:p|div|h[1-6]|ul|ol|li|pre|code|a|strong|b|em|i|br|hr|blockquote|details|summary|table|tr|td|th|span)\b[^>]*>/i;

function isSafeHttpUrl(url: string): boolean {
  return /^https?:\/\/[^\s<>"]+$/i.test(url.trim());
}

/**
 * Converts HTML fragments (including entity-escaped Atom `<content type="html">` bodies) into
 * clean Markdown while preserving headings, lists, links, emphasis, inline code, and fenced blocks.
 */
export function htmlToMarkdown(raw: string): string | null {
  let input = raw.trim();
  if (!input) return null;

  // GitHub `releases.atom` wraps HTML inside entity-escaped `<content type="html">&lt;h2&gt;...`.
  if (!LIKELY_HTML_RE.test(input) && /&lt;\/?(?:p|div|h[1-6]|ul|ol|li|pre|code|a|br)\b/i.test(input)) {
    input = decodeHtmlEntities(input);
  }

  // Already plain Markdown (not HTML): return cleanly trimmed without mangling angle brackets in code.
  if (!LIKELY_HTML_RE.test(input)) {
    const cleaned = input.replace(/\r\n?/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
    return cleaned && cleaned !== "No content." ? cleaned : null;
  }

  // Protect fenced code blocks first so inner tags/newlines survive intact.
  const codeBlocks: string[] = [];
  const stashCodeBlock = (block: string) => {
    const token = `@@AA_CODE_BLOCK_${codeBlocks.length}@@`;
    codeBlocks.push(block);
    return `\n\n${token}\n\n`;
  };

  let md = input.replace(/\r\n?/g, "\n");

  // Drop scripts/styles/comments defensively.
  md = md
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, "");

  // GitHub syntax-highlighted `<div class="highlight highlight-source-bash"><pre>...</pre></div>`
  md = md.replace(
    /<div\b[^>]*class=["'][^"']*highlight-source-([a-z0-9_+-]+)[^"']*["'][^>]*>\s*<pre\b[^>]*>([\s\S]*?)<\/pre>\s*<\/div>/gi,
    (_m, lang: string, body: string) => {
      const code = decodeHtmlEntities(body.replace(/<[^>]+>/g, "")).replace(/^\n+|\n+$/g, "");
      return stashCodeBlock(`\`\`\`${lang.toLowerCase()}\n${code}\n\`\`\``);
    },
  );

  // Standard `<pre><code class="language-bash">...</code></pre>` or `<pre>...</pre>`
  md = md.replace(
    /<pre\b[^>]*>\s*(?:<code\b([^>]*)>([\s\S]*?)<\/code>|([\s\S]*?))\s*<\/pre>/gi,
    (_m, attrs: string | undefined, codeInner: string | undefined, preInner: string | undefined) => {
      const langMatch = attrs ? /language-([a-z0-9_+-]+)/i.exec(attrs) : null;
      const lang = langMatch?.[1]?.toLowerCase() ?? "";
      const rawBody = codeInner ?? preInner ?? "";
      const code = decodeHtmlEntities(rawBody.replace(/<[^>]+>/g, "")).replace(/^\n+|\n+$/g, "");
      return stashCodeBlock(`\`\`\`${lang}\n${code}\n\`\`\``);
    },
  );

  // Inline `<code>...</code>`
  const inlineCodes: string[] = [];
  md = md.replace(/<code\b[^>]*>([\s\S]*?)<\/code>/gi, (_m, inner: string) => {
    const text = decodeHtmlEntities(inner.replace(/<[^>]+>/g, "")).replace(/\s*\n\s*/g, " ");
    const fence = text.includes("`") ? "``" : "`";
    const padded = text.startsWith("`") || text.endsWith("`") ? ` ${text} ` : text;
    const token = `@@AA_INLINE_CODE_${inlineCodes.length}@@`;
    inlineCodes.push(`${fence}${padded}${fence}`);
    return token;
  });

  // Headings `<h1>`..`<h6>` (strip GitHub anchor `<a class="anchor" ...></a>` inside headings)
  md = md.replace(/<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1>/gi, (_m, levelStr: string, inner: string) => {
    const level = Math.max(1, Math.min(6, Number(levelStr)));
    const cleaned = inner.replace(/<a\b[^>]*class=["'][^"']*anchor[^"']*["'][^>]*>[\s\S]*?<\/a>/gi, "");
    const title = convertInlineHtml(cleaned).trim();
    return title ? `\n\n${"#".repeat(level)} ${title}\n\n` : "\n\n";
  });

  // Blockquotes
  md = md.replace(/<blockquote\b[^>]*>([\s\S]*?)<\/blockquote>/gi, (_m, inner: string) => {
    const text = convertInlineHtml(inner.replace(/<\/?p\b[^>]*>/gi, "\n")).trim();
    if (!text) return "\n\n";
    return `\n\n${text
      .split("\n")
      .map((line) => `> ${line}`)
      .join("\n")}\n\n`;
  });

  // Horizontal rules
  md = md.replace(/<hr\b[^>]*\/?>/gi, "\n\n---\n\n");

  // HTML tables -> GFM Markdown tables
  md = md.replace(/<table\b[^>]*>([\s\S]*?)<\/table>/gi, (_m, tableInner: string) => {
    const rows: string[][] = [];
    const trRe = /<tr\b[^>]*>([\s\S]*?)<\/tr>/gi;
    let trMatch: RegExpExecArray | null;
    while ((trMatch = trRe.exec(tableInner)) !== null) {
      const cells: string[] = [];
      const cellRe = /<(?:th|td)\b[^>]*>([\s\S]*?)<\/(?:th|td)>/gi;
      let cellMatch: RegExpExecArray | null;
      while ((cellMatch = cellRe.exec(trMatch[1] ?? "")) !== null) {
        const cellText = convertInlineHtml(cellMatch[1] ?? "")
          .replace(/\s*\n+\s*/g, " ")
          .replace(/\|/g, "\\|")
          .trim();
        cells.push(cellText);
      }
      if (cells.length > 0) rows.push(cells);
    }
    if (rows.length === 0) return "\n\n";
    const colCount = Math.max(...rows.map((r) => r.length));
    const padRow = (r: string[]) => {
      const padded = [...r];
      while (padded.length < colCount) padded.push("");
      return `| ${padded.join(" | ")} |`;
    };
    const [header, ...body] = rows;
    const sep = `| ${Array.from({ length: colCount }, () => "---").join(" | ")} |`;
    return `\n\n${[padRow(header!), sep, ...body.map(padRow)].join("\n")}\n\n`;
  });

  // List items (preserve fenced code blocks as indented continuation lines so GFM parses them cleanly)
  md = md.replace(/<li\b[^>]*>([\s\S]*?)<\/li>/gi, (_m, inner: string) => {
    const parts = inner.split(/(@@AA_CODE_BLOCK_\d+@@)/g);
    const rebuilt: string[] = [];
    for (const part of parts) {
      if (/^@@AA_CODE_BLOCK_\d+@@$/.test(part)) {
        rebuilt.push(`\n\n${part}\n\n`);
      } else {
        const text = convertInlineHtml(part).replace(/\s*\n+\s*/g, " ").trim();
        if (text) rebuilt.push(text);
      }
    }
    const joined = rebuilt.join("").replace(/\n{3,}/g, "\n\n").trim();
    if (!joined) return "";
    const lines = joined.split("\n");
    const [first, ...rest] = lines;
    if (rest.length === 0) return `\n- ${first}`;
    const indentedRest = rest.map((l) => (l.trim() ? `  ${l}` : "")).join("\n");
    return `\n- ${first}\n${indentedRest}`;
  });
  md = md.replace(/<\/?(?:ul|ol)\b[^>]*>/gi, "\n\n");

  // Paragraphs, breaks, divs
  md = md.replace(/<br\s*\/?>/gi, "\n");
  md = md.replace(/<\/(?:p|div|tr|section|article|header|summary|details)>/gi, "\n\n");
  md = md.replace(/<(?:p|div|tr|section|article|header|summary|details)\b[^>]*>/gi, "");

  // Remaining inline formatting & links
  md = convertInlineHtml(md);

  // Restore inline code and fenced code blocks (preserving indentation inside list items)
  md = md.replace(/@@AA_INLINE_CODE_(\d+)@@/g, (_m, idx: string) => inlineCodes[Number(idx)] ?? "");
  md = md.replace(/(^[ \t]*)?@@AA_CODE_BLOCK_(\d+)@@/gm, (_m, indent: string | undefined, idx: string) => {
    const block = codeBlocks[Number(idx)] ?? "";
    if (!indent) return block;
    return block
      .split("\n")
      .map((line) => `${indent}${line}`)
      .join("\n");
  });

  // Normalize whitespace & blank lines
  md = md
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  if (!md || md === "No content.") return null;
  return md;
}

function convertInlineHtml(fragment: string): string {
  let out = fragment;
  // Links `<a href="...">label</a>`
  out = out.replace(/<a\b[^>]*\bhref=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi, (_m, rawHref: string, inner: string) => {
    const href = decodeHtmlEntities(rawHref).trim();
    const label = decodeHtmlEntities(inner.replace(/<[^>]+>/g, "")).replace(/\s+/g, " ").trim();
    if (!label) return isSafeHttpUrl(href) ? href : "";
    if (!isSafeHttpUrl(href)) return label;
    if (label === href) return href;
    // Escape brackets in label so Markdown links stay well-formed
    const safeLabel = label.replace(/\[/g, "\\[").replace(/\]/g, "\\]");
    return `[${safeLabel}](${href})`;
  });
  // Strong / bold
  out = out.replace(/<(?:strong|b)\b[^>]*>([\s\S]*?)<\/(?:strong|b)>/gi, (_m, inner: string) => {
    const text = decodeHtmlEntities(inner.replace(/<[^>]+>/g, "")).trim();
    return text ? `**${text}**` : "";
  });
  // Emphasis / italic
  out = out.replace(/<(?:em|i)\b[^>]*>([\s\S]*?)<\/(?:em|i)>/gi, (_m, inner: string) => {
    const text = decodeHtmlEntities(inner.replace(/<[^>]+>/g, "")).trim();
    return text ? `*${text}*` : "";
  });
  // Strip any remaining HTML tags
  out = out.replace(/<[^>]+>/g, "");
  return decodeHtmlEntities(out);
}
