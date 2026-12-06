import type { HighlighterGeneric } from "shiki";
import { convertFileSrc } from "@tauri-apps/api/core";
import { resolvePath, safeDecode } from "./api";
import { type MarkdownPart, loadParserMath, markdownParts, parseMarkdownChunks } from "./markdownParser";
import { sanitizeHtmlBlock, sanitizeMarkdown } from "./markdownSanitizer";
import { deferRemoteImages } from "./remoteImages";

/** よく使う言語だけ先に読み込む。それ以外はプレーン表示。 */
const LANGS = [
  "ts", "tsx", "js", "jsx", "json", "jsonc", "yaml", "toml", "bash", "shell",
  "python", "rust", "go", "java", "kotlin", "swift", "c", "cpp", "csharp",
  "html", "css", "scss", "sql", "markdown", "diff", "dockerfile", "ruby", "php",
];

let highlighter: HighlighterGeneric<string, string> | null = null;
let loading: Promise<HighlighterGeneric<string, string>> | null = null;

/** Shiki は起動を遅くしないよう、コードブロックが見えたときに初めて読み込む */
export function loadHighlighter(): Promise<HighlighterGeneric<string, string>> {
  if (!loading) {
    loading = import("shiki").then(async ({ createHighlighter, bundledThemes }) => {
      const { default: dark } = await bundledThemes["github-dark"]();
      highlighter = (await createHighlighter({
        themes: [{
          ...dark,
          name: "mdock-dark",
          // Shiki は CSS 変数を解決できないため、styles.css の --bg-code / --fg と同じ値を指定する。
          colors: { ...dark.colors, "editor.background": "#30343A", "editor.foreground": "#F5F6F8" },
          tokenColors: dark.tokenColors?.map((rule) => ({
            ...rule,
            settings: {
              ...rule.settings,
              foreground: ({
                "#F97583": "#DDC3FF", // --code-keyword
                "#B392F0": "#A2CAFF", // --code-function
                "#9ECBFF": "#B9E7BB", // --code-string
                "#6A737D": "#C1CAD6", // --code-comment
                "#79B8FF": "#A2CAFF", // --accent
                "#85E89D": "#A3E4B7", // --git-added
                "#FFAB70": "#F3CF8D", // --code-number
                "#FDAEB7": "#FFB9AA", // --danger
                "#E1E4E8": "#F5F6F8", // --fg
                "#DBEDFF": "#F5F6F8", // --fg
                "#D1D5DA": "#C8D0DB", // --fg-muted
              } as Record<string, string>)[rule.settings.foreground?.toUpperCase() ?? ""] ?? rule.settings.foreground,
              background: ({
                "#86181D": "#FFB9AA29", // --diff-del (--danger, 16%)
                "#C24E00": "#F3CF8D29", // --code-number, 16%
              } as Record<string, string>)[rule.settings.background?.toUpperCase() ?? ""] ?? rule.settings.background,
            },
          })),
        }],
        langs: LANGS,
      })) as HighlighterGeneric<string, string>;
      return highlighter;
    });
  }
  return loading;
}

/**
 * 色付け済みの HTML と Mermaid の SVG のキャッシュ。
 * 編集中にプレビューを作り直しても、一度描いたものはすぐ同じものを出す（ちらつかない・速い）。
 */
class Cache {
  private map = new Map<string, string>();
  constructor(private limit: number) {}
  get(k: string) {
    const v = this.map.get(k);
    if (v !== undefined) {
      this.map.delete(k);
      this.map.set(k, v);
    }
    return v;
  }
  set(k: string, v: string) {
    this.map.set(k, v);
    if (this.map.size > this.limit) this.map.delete(this.map.keys().next().value!);
  }
}
const hlCache = new Cache(3000);
const mermaidCache = new Cache(300);

const hlKey = (lang: string, code: string) => `${lang}\u0000${code}`;

export { hasMath, markdownHeadings, mathReady } from "./markdownParser";

export function loadMathStyles() {
  return import("katex/dist/katex.min.css");
}

export async function loadMath() {
  const color = getComputedStyle(document.documentElement).getPropertyValue("--danger").trim();
  await Promise.all([loadParserMath(color), loadMathStyles()]);
}

/** 相対パス（./img.png, ../a b.png, 日本語.png など）か */
export const isRelative = (src: string) => !!src && !/^([a-z][a-z0-9+.-]*:|\/\/|#|\/)/i.test(src);

/** md ファイルからの相対パス（または絶対パス）を、WebView から読める asset:// の URL にする */
export function localSrc(base: string, src: string): string {
  const [path] = src.split(/[?#]/);
  return convertFileSrc(resolvePath(base, safeDecode(path)));
}

const imageSource = (base: string | undefined) => base
  ? (src: string) => isRelative(src) || /^\/(?!\/)/.test(src) ? localSrc(base, src) : undefined
  : undefined;

/** 生 HTML は、Worker の結果でも DOM に入れる前にここで無害化する。 */
export function markdownHtml(parts: MarkdownPart[]) {
  let html = "";
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    if (!part.raw) {
      html += part.html;
      continue;
    }
    const clean = sanitizeHtmlBlock(part.html);
    // HTML が後ろのブロックまで続いているときは、残りをまとめて無害化する。
    if (clean === null) {
      html += sanitizeMarkdown(parts.slice(i).map((part) => part.html).join(""));
      break;
    }
    html += clean;
  }
  return deferRemoteImages(html);
}

export function renderMarkdown(src: string, base?: string) {
  return markdownHtml(markdownParts(src, imageSource(base)));
}

export type MarkdownChunk = { key: string; html: () => string };

export function markdownChunks(src: string, base?: string, chunkTokens?: number): MarkdownChunk[] {
  const localImageSource = imageSource(base);
  return parseMarkdownChunks(src, base, chunkTokens).map(({ key, parts }) => {
    let html: string | undefined;
    return { key, html: () => (html ??= markdownHtml(parts(localImageSource))) };
  });
}

// ---- 見えた部分から順に描画（Shiki・Mermaid） ----

export function restoreRenderedBlock(block: HTMLElement): boolean {
  if (block.classList.contains("mermaid-block")) {
    const code = block.querySelector("pre.mermaid")?.textContent;
    const svg = code != null ? mermaidCache.get(code) : undefined;
    if (!svg) return false;
    block.dataset.processed = "1";
    block.innerHTML = svg;
    return true;
  }
  const lang = block.dataset.lang;
  const html = lang && hlCache.get(hlKey(lang, block.textContent ?? ""));
  if (!html) return false;
  block.outerHTML = html;
  return true;
}

/** プレーン表示のコードブロックを Shiki で色付けする。色付けできない言語なら何もしない。 */
export async function highlightBlock(pre: HTMLElement): Promise<void> {
  const lang = pre.dataset.lang;
  if (!lang || pre.dataset.hl) return;
  pre.dataset.hl = "1";
  const hl = highlighter ?? (await loadHighlighter());
  if (!hl.getLoadedLanguages().includes(lang)) return;
  const code = pre.textContent ?? "";
  const key = hlKey(lang, code);
  let html = hlCache.get(key);
  if (!html) {
    html = hl.codeToHtml(code, { lang, theme: "mdock-dark" });
    hlCache.set(key, html);
  }
  if (pre.isConnected) pre.outerHTML = html;
}

let mermaidLoaded: Promise<typeof import("mermaid").default> | null = null;
let mermaidSeq = 0;

/** Mermaid 図を描画する（初めて図が見えたときにライブラリを読み込む） */
export async function renderMermaidBlock(block: HTMLElement): Promise<void> {
  if (block.dataset.processed) return;
  block.dataset.processed = "1";
  const pre = block.querySelector("pre.mermaid");
  if (!pre) return;
  const code = pre.textContent ?? "";
  if (!mermaidLoaded) {
    mermaidLoaded = import("mermaid").then(({ default: mermaid }) => {
      const styles = getComputedStyle(document.documentElement);
      const cssValue = (name: string) => styles.getPropertyValue(name).trim();
      const bg = cssValue("--bg");
      const bgSide = cssValue("--bg-side");
      const bgElev = cssValue("--bg-elev");
      const bgHover = cssValue("--bg-hover");
      const fg = cssValue("--fg");
      const fgFaint = cssValue("--fg-faint");
      const accent = cssValue("--accent");
      const danger = cssValue("--danger");
      mermaid.initialize({
        startOnLoad: false,
        securityLevel: "strict",
        theme: "base",
        themeVariables: {
          darkMode: true,
          background: bg,
          primaryColor: bgElev,
          primaryTextColor: fg,
          primaryBorderColor: fgFaint,
          lineColor: fgFaint,
          arrowheadColor: fgFaint,
          secondaryColor: bgHover,
          secondaryTextColor: fg,
          tertiaryColor: bgSide,
          tertiaryTextColor: fg,
          noteBkgColor: bgSide,
          noteTextColor: fg,
          textColor: fg,
          fontFamily: cssValue("--font-ui"),
          // Gantt
          sectionBkgColor: bgHover,
          altSectionBkgColor: bgSide,
          sectionBkgColor2: bgElev,
          excludeBkgColor: bgSide,
          taskBkgColor: bgElev,
          activeTaskBkgColor: bgHover,
          activeTaskBorderColor: accent,
          doneTaskBkgColor: bgSide,
          doneTaskBorderColor: fgFaint,
          critBkgColor: bgHover,
          critBorderColor: danger,
          todayLineColor: danger,
          vertLineColor: fgFaint,
          taskTextColor: fg,
          taskTextOutsideColor: fg,
          taskTextLightColor: fg,
          taskTextDarkColor: fg,
          taskTextClickableColor: accent,
          gridColor: fgFaint,
          xyChart: {
            backgroundColor: bg,
            xAxisTickColor: fgFaint,
            xAxisLineColor: fgFaint,
            yAxisTickColor: fgFaint,
            yAxisLineColor: fgFaint,
            plotColorPalette: [accent, cssValue("--git-added"), cssValue("--git-modified"), danger, fgFaint].join(","),
          },
        },
        secure: [...(mermaid.mermaidAPI.defaultConfig.secure ?? []), "theme", "themeVariables", "themeCSS", "dompurifyConfig"],
      });
      return mermaid;
    });
  }
  const mermaid = await mermaidLoaded;
  const id = `mermaid-${++mermaidSeq}`;
  try {
    let svg = mermaidCache.get(code);
    if (!svg) {
      // strict モードで無害化された SVG を保存する。
      svg = (await mermaid.render(id, code)).svg;
      mermaidCache.set(code, svg);
    }
    if (block.isConnected) block.innerHTML = svg;
  } catch (e) {
    console.warn("mermaid", e);
    block.classList.add("mermaid-error");
    // 描画に失敗したとき mermaid が body に残すエラー表示を片付ける
    const leftover = document.getElementById(`d${id}`);
    leftover?.parentNode?.removeChild(leftover);
  }
}

export const RENDER_ALL = "mdock:render-all";

/** 印刷の前に、まだ描いていないコードの色付け・図・画像をすべて描いておく */
export async function renderAllPending(root: HTMLElement): Promise<void> {
  if (root.dataset.parsing || root.dataset.rendering) {
    await new Promise<void>((resolve) => {
      const done = () => {
        observer.disconnect();
        window.clearTimeout(timer);
        resolve();
      };
      const observer = new MutationObserver(() => {
        if (!root.dataset.parsing && !root.dataset.rendering) done();
      });
      observer.observe(root, { attributes: true, attributeFilter: ["data-parsing", "data-rendering"] });
      const timer = window.setTimeout(done, 16_000);
    });
  }
  const jobs: Promise<unknown>[] = [];
  root.querySelectorAll<HTMLElement>("pre[data-lang]:not([data-hl])").forEach((el) => jobs.push(highlightBlock(el)));
  root.querySelectorAll<HTMLElement>(".mermaid-block:not([data-processed])").forEach((el) => jobs.push(renderMermaidBlock(el)));
  root.querySelectorAll<HTMLImageElement>("img").forEach((img) => {
    img.loading = "eager";
    if (!img.complete) jobs.push(new Promise((r) => ((img.onload = r), (img.onerror = r))));
  });
  await Promise.race([Promise.all(jobs), new Promise((r) => setTimeout(r, 5000))]);
}
