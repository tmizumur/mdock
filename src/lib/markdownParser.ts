import MarkdownIt, { type Token } from "markdown-it";
import anchor from "markdown-it-anchor";
import footnote from "markdown-it-footnote";
import GithubSlugger from "github-slugger";
import { isBlockedLink } from "./links";

const escapeHtml = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

const COPY_BTN = `<button class="copy-btn" type="button" title="コードをコピー">コピー</button>`;
const sourceLineAttrs = ([start, end]: [number, number]) => ` data-line="${start}" data-line-end="${end}"`;

type ImageSource = (src: string) => string | undefined;
type Env = { imageSource?: ImageSource; slugger?: GithubSlugger };

const md = new MarkdownIt({ html: true, linkify: true, typographer: false });

md.renderer.rules.link_open = (tokens, idx, options, _env, self) => {
  const token = tokens[idx];
  if (isBlockedLink(String(token.attrGet("href") ?? ""))) token.attrs?.splice(token.attrIndex("href"), 1);
  return self.renderToken(tokens, idx, options);
};

// ---- 数式（KaTeX）: 数式を含むファイルを開いたときだけ読み込む ----

let mathPlugin = false;
let mathLoading: Promise<void> | null = null;

/** $...$ / $$...$$ / math フェンスを含みそうか（誤検出しても読み込むだけ） */
export const hasMath = (src: string) => /\$[^$]*\$|(?:```|~~~)[ \t]*math\b/i.test(src);

export const mathReady = () => mathPlugin;

export function loadParserMath(errorColor: string): Promise<void> {
  if (!mathLoading) {
    mathLoading = import("@vscode/markdown-it-katex").then(({ default: exported }) => {
      const plugin = typeof exported === "function" ? exported : (exported as { default: typeof exported }).default;
      md.use(plugin, {
        throwOnError: false,
        trust: false,
        errorColor,
        enableMathBlockInHtml: true,
        enableMathInlineInHtml: true,
        enableFencedBlocks: true,
      });
      for (const name of ["math_block", "fence"]) {
        const render = md.renderer.rules[name]!;
        md.renderer.rules[name] = (tokens, idx, options, env, self) => {
          const html = render(tokens, idx, options, env, self);
          const token = tokens[idx];
          return token.map
            ? html.replace(/^<p(?= class="katex-block\b)/, `<p${sourceLineAttrs(token.map)}`)
            : html;
        };
      }
      mathPlugin = true;
    });
  }
  return mathLoading;
}

// コードブロック: 色付けは見えたときに行う（大きなファイルでも固まらないように）
md.renderer.rules.fence = (tokens, idx) => {
  const token = tokens[idx];
  const lang = token.info.trim().split(/\s+/)[0] ?? "";
  const code = token.content;
  const line = token.map ? sourceLineAttrs(token.map) : "";
  if (lang === "mermaid") {
    return `<div class="mermaid-block"${line}><pre class="mermaid">${escapeHtml(code)}</pre></div>`;
  }
  // （```math は KaTeX プラグインが先に処理する）
  const inner = `<pre class="plain"${lang ? ` data-lang="${escapeHtml(lang)}"` : ""}><code>${escapeHtml(code)}</code></pre>`;
  return `<div class="code-block"${line}>${COPY_BTN}${inner}</div>`;
};

md.use(footnote);
md.use(anchor, {
  slugifyWithState: (title, state) => {
    const env = state.env as Env;
    return (env.slugger ??= new GithubSlugger()).slug(title);
  },
  callback: (token, { slug, title }) => {
    const legacy = title.trim().toLowerCase().replace(/\s+/g, "-");
    if (legacy !== slug) token.attrSet("data-legacy-anchor", legacy);
  },
});

const frontMatterField = /^(?:(?:"((?:[^"\\]|\\.)*)"|'((?:[^']|'')*)')[ \t]*|((?!-[ \t])[^\s:#"'][^:]*)):(?:[ \t]+|$)(.*)$/;
const blockScalar = /^[|>](?:[1-9][+-]?|[+-][1-9]?)?(?:[ \t]+#.*)?$/;
type FrontMatterRow = [key: string, lines: string[]];

// 先頭のフロントマターを元の行番号のまま取り込む。
md.block.ruler.before("table", "front_matter", (state, start, end, silent) => {
  const lineAt = (i: number) => state.src.slice(state.bMarks[i], state.eMarks[i]);
  if (start !== 0 || state.level !== 0 || !/^\uFEFF?---[ \t]*$/.test(lineAt(0))) return false;
  const rows: FrontMatterRow[] = [];
  let row: FrontMatterRow | undefined;
  let inScalar = false;
  for (let i = 1; i < end; i++) {
    const line = lineAt(i);
    if (/^(?:---|\.\.\.)[ \t]*$/.test(line)) {
      if (!row) return false;
      if (silent) return true;
      const token = state.push("front_matter", "details", 0);
      token.map = [0, i + 1];
      token.meta = { rows };
      state.line = i + 1;
      return true;
    }
    if (!line.trim()) {
      if (inScalar) row?.[1].push(line);
      continue;
    }
    const field = frontMatterField.exec(line);
    if (field) {
      const [, doubleQuoted, singleQuoted, plain, value] = field;
      const key = doubleQuoted?.replace(/\\(["\\])/g, "$1") ?? singleQuoted?.replace(/''/g, "'") ?? plain.trimEnd();
      inScalar = blockScalar.test(value.trimEnd());
      row = [key, inScalar || !value ? [] : [value]];
      rows.push(row);
    } else if (!row) {
      return false;
    } else if (/^[ \t]/.test(line)) {
      row[1].push(line);
    } else if (/^-[ \t]/.test(line)) {
      inScalar = false;
      row[1].push(line);
    } else if (line.startsWith("#")) {
      inScalar = false;
    } else {
      return false;
    }
  }
  return false;
});

md.renderer.rules.front_matter = (tokens, idx) => {
  const token = tokens[idx];
  const rows = token.meta!.rows as FrontMatterRow[];
  const body = rows.map(([key, lines]) => `<tr><th scope="row">${escapeHtml(key)}</th><td>${escapeHtml(lines.join("\n"))}</td></tr>`).join("");
  return `<details class="front-matter"${sourceLineAttrs(token.map!)}><summary>フロントマター</summary><table><tbody>${body}</tbody></table></details>\n`;
};

const alertIcons = {
  note: "ⓘ",
  tip: "✦",
  important: "‼",
  warning: "⚠︎",
  caution: "⛔︎",
};

// 注記の記号だけを取り除き、本文は通常どおりインライン解析する。
md.core.ruler.before("inline", "markdown-alert", ({ tokens }) => {
  const levels = new Set<number>();
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (token.type === "blockquote_close" && levels.delete(token.level)) {
      token.tag = "div";
    }
    if (token.type !== "blockquote_open" || token.level !== 0 || tokens[i + 1]?.type !== "paragraph_open") continue;
    const inline = tokens[i + 2];
    const match = /^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\][ \t]*(?:\n|$)/i.exec(inline.content);
    if (!match) continue;
    const kind = match[1].toLowerCase() as keyof typeof alertIcons;
    levels.add(token.level);
    token.type = "alert_open";
    token.tag = "div";
    token.content = kind;
    token.attrSet("class", `markdown-alert markdown-alert-${kind}`);
    inline.content = inline.content.slice(match[0].length);
    if (!inline.content) tokens.splice(i + 1, 3);
  }
});

md.renderer.rules.alert_open = (tokens, idx, options, _env, self) => {
  const kind = tokens[idx].content as keyof typeof alertIcons;
  const title = kind[0].toUpperCase() + kind.slice(1);
  return self.renderToken(tokens, idx, options) +
    `<p class="markdown-alert-title"><span aria-hidden="true">${alertIcons[kind]}</span> ${title}</p>\n`;
};

const defaultImage = md.renderer.rules.image!;
md.renderer.rules.image = (tokens, idx, options, env, self) => {
  const token = tokens[idx];
  const src = String(token.attrGet("src") ?? "");
  const local = (env as Env | undefined)?.imageSource?.(src);
  if (local) {
    token.attrSet("src", local);
    token.attrSet("data-local", "1");
  }
  token.attrSet("loading", "lazy");
  return defaultImage(tokens, idx, options, env, self);
};

function headingText(inline: Token) {
  const text = inline.children?.filter((t) => t.type === "text" || t.type === "code_inline").map((t) => t.content).join("").trim();
  return text || inline.content;
}

// ブロック要素に元の Markdown の行番号を付ける（スクロール同期用）
for (const name of ["paragraph_open", "heading_open", "bullet_list_open", "ordered_list_open", "list_item_open", "table_open", "blockquote_open", "alert_open", "hr", "html_block", "code_block"]) {
  const orig = md.renderer.rules[name];
  md.renderer.rules[name] = (tokens, idx, options, env, self) => {
    const t = tokens[idx];
    if (t.map && name === "heading_open") {
      t.attrSet("data-heading-name", headingText(tokens[idx + 1]));
      if (t.level !== 0) t.attrSet("data-heading-line", String(t.map[0]));
    }
    if (t.map) {
      if (name === "html_block") {
        const html = orig ? orig(tokens, idx, options, env, self) : t.content;
        return t.level === 0 ? `<div${sourceLineAttrs(t.map)}>${html}</div>` : html;
      }
      t.attrSet("data-line", String(t.map[0]));
      t.attrSet("data-line-end", String(t.map[1]));
    }
    return orig ? orig(tokens, idx, options, env, self) : self.renderToken(tokens, idx, options);
  };
}

// GFM のチェックボックス（- [ ] / - [x]）を表示用に変換
md.renderer.rules.task_checkbox = (tokens, idx) =>
  `<input type="checkbox" disabled ${tokens[idx].content ? "checked" : ""}> `;

md.core.ruler.after("inline", "task-list", (state) => {
  for (let i = 0; i < state.tokens.length; i++) {
    if (state.tokens[i].type !== "list_item_open" || state.tokens[i + 1]?.type !== "paragraph_open") continue;
    const token = state.tokens[i + 2];
    if (!token.children?.length) continue;
    const first = token.children[0];
    const m = first.type === "text" ? /^\[([ xX])\]\s/.exec(first.content) : null;
    if (!m) continue;
    first.content = first.content.slice(m[0].length);
    const box = new state.Token("task_checkbox", "", 0);
    box.content = m[1].trim();
    token.children.unshift(box);
  }
  return true;
});

export type MarkdownPart = { html: string; raw?: true };

/** 生 HTML を含む最上位のブロックに印を付け、DOM に入れる前の無害化に渡す。 */
function renderRange(tokens: Token[], from: number, to: number, imageSource?: ImageSource): MarkdownPart[] {
  const render = (a: number, b: number) => md.renderer.render(tokens.slice(a, b), md.options, { imageSource } satisfies Env);
  const parts: MarkdownPart[] = [];
  let start = from;
  let blockStart = from;
  let depth = 0;
  let hasRawHtml = false;
  for (let i = from; i < to; i++) {
    const token = tokens[i];
    hasRawHtml ||= token.type === "html_block" ||
      (token.children?.some((child) => child.type === "html_inline") ?? false);
    depth += token.nesting;
    if (depth !== 0) continue;
    const end = i + 1;
    if (hasRawHtml) {
      if (start < blockStart) parts.push({ html: render(start, blockStart) });
      parts.push({ html: render(blockStart, end), raw: true });
      start = end;
      hasRawHtml = false;
    }
    blockStart = end;
  }
  if (start < to) parts.push({ html: render(start, to) });
  return parts;
}

export function markdownParts(src: string, imageSource?: ImageSource) {
  const tokens = md.parse(src, {});
  return renderRange(tokens, 0, tokens.length, imageSource);
}

/** 全文を 1 回解析し、最上位ブロックの区切りで分ける。参照先と元の行番号も比較に使う。 */
export function parseMarkdownChunks(src: string, base?: string, chunkTokens = 1500) {
  const env: Record<string, unknown> = {};
  const tokens = md.parse(src, env);
  const normalized = src.replace(/\r\n?/g, "\n");
  const lineStarts = [0];
  for (let i = normalized.indexOf("\n"); i >= 0; i = normalized.indexOf("\n", i + 1)) lineStarts.push(i + 1);
  const offset = (line: number) => lineStarts[line] ?? normalized.length;
  // 参照リンクの定義や脚注は文書のどこにあっても前の部分の表示に効くので、その一覧も目印に含める
  const refs = JSON.stringify(env.references ?? {});
  const notes = JSON.stringify((env.footnotes as { refs?: object } | undefined)?.refs ?? {});
  const prefix = `${mathPlugin ? 1 : 0}|${base ?? ""}|${refs}|${notes}|`;
  const ranges: [number, number][] = [];
  let chunkStart = 0;
  let depth = 0;
  for (let i = 0; i < tokens.length; i++) {
    depth += tokens[i].nesting;
    if (depth === 0 && i + 1 - chunkStart >= chunkTokens) {
      ranges.push([chunkStart, i + 1]);
      chunkStart = i + 1;
    }
  }
  if (chunkStart < tokens.length || !ranges.length) ranges.push([chunkStart, tokens.length]);
  const firstLine = (a: number, b: number) => {
    for (let i = a; i < b; i++) if (tokens[i].map) return tokens[i].map![0];
    return undefined;
  };
  return ranges.map(([a, b], k) => {
    const last = k === ranges.length - 1;
    const from = firstLine(a, b);
    const to = last ? undefined : firstLine(ranges[k + 1][0], ranges[k + 1][1]);
    const key = last || from === undefined || to === undefined
      ? `${prefix}last:${Math.random()}`
      : `${prefix}${from}:${normalized.slice(offset(from), offset(to))}`;
    return { key, parts: (imageSource?: ImageSource) => renderRange(tokens, a, b, imageSource) };
  });
}

/** Markdown の見出しと元の行番号（編集モードのアウトライン用）。 */
export function markdownHeadings(src: string) {
  const tokens = md.parse(src, {});
  return tokens.flatMap((token, i) => {
    if (token.type !== "heading_open" || !token.map) return [];
    return [{ level: Number(token.tag[1]), text: headingText(tokens[i + 1]), line: token.map[0] }];
  });
}

