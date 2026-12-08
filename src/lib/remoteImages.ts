import { convertFileSrc, invoke } from "@tauri-apps/api/core";
import { normalizeUrl } from "./links";

export const remoteImageButton = "button.remote-image-load";

function remoteImageUrl(src: string): URL | undefined {
  const value = normalizeUrl(src);
  const networkPath = /^[\\/]{2}/.test(value);
  if (!networkPath && !/^https?:/i.test(value)) return;
  try {
    const url = new URL(networkPath ? `https:${value}` : value);
    if (url.origin !== "http://asset.localhost") return url;
  } catch {
    // URL として読めない値は取得先にしない。
  }
}

function mapSrcset(srcset: string, map: (url: string) => string | null) {
  // URL の途中のカンマは区切りではない（data: やクエリ文字列に含まれる）。
  const nextUrl = /[^\t\n\f\r ,][^\t\n\f\r ]*/g;
  const descriptors = /(?:[^,(]|\([^)]*(?:\)|$))*/y;
  const parts: string[] = [];
  let changed = false;
  for (let match; (match = nextUrl.exec(srcset));) {
    const url = match[0].replace(/,+$/, "");
    let suffix = "";
    if (url.length === match[0].length) {
      descriptors.lastIndex = nextUrl.lastIndex;
      suffix = descriptors.exec(srcset)?.[0].trimEnd() ?? "";
      nextUrl.lastIndex = descriptors.lastIndex;
    }
    const next = map(url);
    changed ||= next !== url;
    if (next !== null) parts.push(next + suffix);
  }
  return changed ? parts.join(", ") : srcset;
}

function mapRemoteSources(node: Element, map: (url: URL) => string | null | void) {
  const rewrite = (src: string) => {
    const url = remoteImageUrl(src);
    const next = url && map(url);
    return next === undefined ? src : next;
  };
  for (const attr of ["src", "srcset"]) {
    const value = node.getAttribute(attr);
    if (value === null) continue;
    const next = attr === "src" ? rewrite(value) : mapSrcset(value, rewrite);
    if (next === value) continue;
    if (next) node.setAttribute(attr, next);
    else node.removeAttribute(attr);
  }
}

const imageSources = (group: Element) => group.localName === "picture" ? [...group.querySelectorAll("img, source")] : [group];

/** 読み込みを許可するまで、外部画像を含む候補は template の中に置く。 */
export function deferRemoteImages(html: string): string {
  if (!/<img\b/i.test(html)) return html;
  const template = document.createElement("template");
  template.innerHTML = html;
  const doc = template.content.ownerDocument;
  const groups = new Set(Array.from(template.content.querySelectorAll("img"), (img) =>
    img.parentElement?.localName === "picture" ? img.parentElement : img));
  for (const group of groups) {
    const hosts = new Set<string>();
    const sources = imageSources(group);
    for (const source of sources) mapRemoteSources(source, (url) => { hosts.add(url.hostname); });
    if (!hosts.size) continue;

    const alt = sources.find((source) => source.localName === "img")?.getAttribute("alt")?.trim();
    const button = doc.createElement("button");
    button.type = "button";
    button.className = "btn remote-image-load";
    button.textContent = `画像を読み込む（${[alt, ...hosts].filter(Boolean).join("・")}）`;
    const saved = doc.createElement("template");
    group.before(button, saved);
    saved.content.append(group);

    const fallback = group.cloneNode(true) as Element;
    const localSources = imageSources(fallback);
    for (const source of localSources) mapRemoteSources(source, () => null);
    if (localSources.some((source) => source.getAttribute("srcset") ||
      (source.localName === "img" && source.getAttribute("src")))) {
      saved.dataset.localFallback = "1";
      button.before(fallback);
    }
  }
  return template.innerHTML;
}

let imageProtocol: Promise<string> | undefined;
function remoteImageBase() {
  if (!imageProtocol) {
    const key = Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, "0")).join("");
    imageProtocol = invoke<void>("register_remote_image_key", { key })
      .then(() => convertFileSrc(key, "mdock-image"))
      .catch((error) => {
        imageProtocol = undefined;
        throw error;
      });
  }
  return imageProtocol;
}

export async function loadRemoteImage(button: HTMLButtonElement, eager: boolean, prepare?: (content: DocumentFragment) => void) {
  const saved = button.nextElementSibling;
  if (!(saved instanceof HTMLTemplateElement) || button.disabled) return;
  const focused = document.activeElement === button;
  button.disabled = true;
  try {
    const base = await remoteImageBase();
    if (!button.isConnected) return;
    for (const node of saved.content.querySelectorAll("img, source")) {
      mapRemoteSources(node, (url) => `${base}?${new URLSearchParams({ url: url.href })}`);
    }
    const img = saved.content.querySelector("img");
    if (img && eager) img.loading = "eager";
    prepare?.(saved.content);
    if (saved.dataset.localFallback === "1") button.previousElementSibling?.remove();
    saved.replaceWith(saved.content);
    button.remove();
    if (focused && img && document.activeElement === document.body) {
      const target = img.closest("a") ?? img;
      if (target === img) target.tabIndex = 0;
      target.focus({ preventScroll: true });
    }
    return img;
  } catch (e) {
    console.warn("remote image", e);
    button.disabled = false;
    button.title = "画像を読み込めませんでした";
  }
}
