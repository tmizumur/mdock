import { convertFileSrc, invoke } from "@tauri-apps/api/core";
import { normalizeUrl } from "./links";

export const remoteImageButton = "button.remote-image-load";

function remoteImageUrl(src: string): URL | undefined {
  const value = normalizeUrl(src);
  const networkPath = /^[\\/]{2}/.test(value);
  if (!networkPath && !/^https?:/i.test(value)) return;
  try {
    const url = new URL(networkPath ? `https:${value}` : value);
    if (url.hostname !== "asset.localhost") return url;
  } catch {
    // URL として読めない値は取得先にしない。
  }
}

function mapSrcset(srcset: string, map: (url: string) => string) {
  // URL の途中のカンマは区切りではない（data: やクエリ文字列に含まれる）。
  const nextUrl = /[^\t\n\f\r ,][^\t\n\f\r ]*/g;
  const descriptors = /(?:[^,(]|\([^)]*(?:\)|$))*/y;
  const parts: string[] = [];
  let end = 0;
  for (let match; (match = nextUrl.exec(srcset));) {
    const url = match[0].replace(/,+$/, "");
    parts.push(srcset.slice(end, match.index), map(url));
    end = match.index + url.length;
    if (url.length === match[0].length) {
      descriptors.lastIndex = nextUrl.lastIndex;
      descriptors.exec(srcset);
      nextUrl.lastIndex = descriptors.lastIndex;
    }
  }
  return parts.join("") + srcset.slice(end);
}

function mapRemoteSources(node: Element, map: (url: URL) => string | void) {
  const rewrite = (src: string) => {
    const url = remoteImageUrl(src);
    return (url && map(url)) ?? src;
  };
  for (const attr of ["src", "srcset"]) {
    const value = node.getAttribute(attr);
    if (value === null) continue;
    const next = attr === "src" ? rewrite(value) : mapSrcset(value, rewrite);
    if (next !== value) node.setAttribute(attr, next);
  }
}

/** 読み込みを許可するまで、画像と picture の候補は template の中に置く。 */
export function deferRemoteImages(html: string): string {
  if (!/<img\b/i.test(html)) return html;
  const template = document.createElement("template");
  template.innerHTML = html;
  const doc = template.content.ownerDocument;
  const groups = new Set(Array.from(template.content.querySelectorAll("img"), (img) =>
    img.parentElement?.localName === "picture" ? img.parentElement : img));
  for (const group of groups) {
    const hosts = new Set<string>();
    const sources = group.localName === "picture" ? Array.from(group.querySelectorAll("img, source")) : [group];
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
