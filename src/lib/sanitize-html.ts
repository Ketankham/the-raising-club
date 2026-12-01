/**
 * Dependency-free, isomorphic allowlist HTML sanitizer for rich text authored in
 * the course editor (Tiptap StarterKit + Link). Safe to call in client
 * components during SSR and in the browser (no DOM APIs).
 *
 * Security model: the output is REBUILT from scratch — text runs are escaped,
 * only allowlisted tags are re-emitted, and only allowlisted attributes are
 * re-serialized (with escaped values). Anything that isn't recognized as an
 * allowed tag ends up as escaped text, so malformed/hostile markup can't
 * survive as live HTML.
 */

const ALLOWED_TAGS = new Set([
  "p", "br", "hr",
  "h1", "h2", "h3", "h4",
  "strong", "b", "em", "i", "u", "s", "strike",
  "a",
  "ul", "ol", "li",
  "blockquote", "code", "pre",
]);
const VOID_TAGS = new Set(["br", "hr"]);
// Elements whose *content* must be dropped entirely, not just the tags.
const DROP_CONTENT_TAGS = new Set(["script", "style", "iframe", "object", "embed", "template", "noscript", "textarea", "title", "svg", "math"]);

const SAFE_URL = /^(https?:|mailto:)/i;

function escapeText(s: string): string {
  // Keep well-formed entities (Tiptap emits &amp; &nbsp; etc.); escape the rest.
  return s
    .replace(/&(?!(?:[a-zA-Z][a-zA-Z0-9]{1,31}|#[0-9]{1,7}|#x[0-9a-fA-F]{1,6});)/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function escapeAttr(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

const NAMED: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", colon: ":", tab: "\t", newline: "\n", nbsp: " " };

/** Decode entities so scheme checks can't be bypassed with `&#106;avascript:`. */
function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#[0-9]+|[a-z]+);?/gi, (m, body: string) => {
    if (body[0] === "#") {
      const code = body[1] === "x" || body[1] === "X" ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
      return Number.isFinite(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "";
    }
    return NAMED[body.toLowerCase()] ?? m;
  });
}

function safeHref(raw: string): string | null {
  // Strip whitespace + control chars browsers ignore inside schemes.
  const cleaned = decodeEntities(raw).replace(/[\u0000- \u007f-\u009f]/g, "");
  if (!cleaned) return null;
  if (SAFE_URL.test(cleaned)) return cleaned;
  // Relative links within the site (single leading slash) or in-page anchors.
  if (/^\/(?![/\\])/.test(cleaned) || cleaned.startsWith("#")) return cleaned;
  return null;
}

const ATTR_RE = /([a-zA-Z_:][-a-zA-Z0-9_:.]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;

function buildAnchorAttrs(attrSrc: string): string {
  let href: string | null = null;
  let newTab = false;
  for (const m of attrSrc.matchAll(ATTR_RE)) {
    const name = m[1].toLowerCase();
    const value = m[2] ?? m[3] ?? m[4] ?? "";
    if (name === "href") href = safeHref(value);
    else if (name === "target") newTab = value.trim() === "_blank";
  }
  let out = "";
  if (href) out += ` href="${escapeAttr(href)}"`;
  if (newTab) out += ` target="_blank"`;
  // Always neutralize opener access + referrer leakage on user-authored links.
  out += ` rel="noopener noreferrer nofollow"`;
  return out;
}

const TOKEN_RE = /<!--[\s\S]*?(?:-->|$)|<\/?([a-zA-Z][a-zA-Z0-9]*)\b([^>]*)>|<![^>]*>?|</g;

export function sanitizeRichHtml(html: string | null | undefined): string {
  if (!html) return "";
  let out = "";
  let last = 0;
  let dropUntil: string | null = null; // inside <script> etc.

  for (const m of html.matchAll(TOKEN_RE)) {
    const idx = m.index ?? 0;
    const text = html.slice(last, idx);
    if (!dropUntil && text) out += escapeText(text);
    last = idx + m[0].length;

    const tag = m[1]?.toLowerCase();
    if (!tag) {
      // A lone "<" is literal text; comments / <!doctype> are dropped.
      if (m[0] === "<" && !dropUntil) out += "&lt;";
      continue;
    }
    const closing = m[0].startsWith("</");

    if (dropUntil) {
      if (closing && tag === dropUntil) dropUntil = null;
      continue;
    }
    if (DROP_CONTENT_TAGS.has(tag)) {
      if (!closing && !/\/\s*$/.test(m[2] ?? "")) dropUntil = tag;
      continue;
    }
    if (!ALLOWED_TAGS.has(tag)) continue;

    if (closing) {
      if (!VOID_TAGS.has(tag)) out += `</${tag}>`;
      continue;
    }
    if (VOID_TAGS.has(tag)) {
      out += `<${tag}>`;
      continue;
    }
    out += tag === "a" ? `<a${buildAnchorAttrs(m[2] ?? "")}>` : `<${tag}>`;
  }
  if (!dropUntil) out += escapeText(html.slice(last));
  return out;
}
