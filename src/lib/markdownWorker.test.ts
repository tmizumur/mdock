import { expect, it, vi } from "vitest";
import { createMarkdownProcessor } from "./markdownWorker";

it("KaTeX をまだ読み込んでいない Worker でも空白から始まる数式を描画する", async () => {
  vi.resetModules();
  const { mathReady } = await import("./markdownParser");
  const { createMarkdownProcessor, LONG_MARKDOWN_MIN } = await import("./markdownWorker");
  expect(mathReady()).toBe(false);
  const process = createMarkdownProcessor();
  const source = `式は $ x + y $ です。\n\n${"本文".repeat(LONG_MARKDOWN_MIN / 2)}`;
  const response = await process({ id: 1, job: { kind: "preview", path: "/math.md", source } });
  if (response.kind !== "preview") throw new Error("プレビューの解析結果がありません");
  expect(response.math).toBe(true);
  expect(response.chunks[0].parts.map((part) => part.html).join("")).toContain('class="katex"');
});

it("DOM を使わずに数式や参照リンクを描き、追記時は変わった塊だけを返す", async () => {
  const process = createMarkdownProcessor();
  const path = "/note.md";
  const text = ["# 日本語の見出し", "$\\alpha^2$ と [参照][link]", "[link]: https://example.com/",
    "見出しの補足と本文の段落。\n\n".repeat(800),
  ].join("\n\n");
  const first = await process({ id: 1, job: { kind: "preview", path, source: text } });
  if (first.kind !== "preview") throw new Error("プレビューの解析結果がありません");
  expect(first.math).toBe(true);
  expect(first.chunks.length).toBeGreaterThan(1);
  const firstHtml = first.chunks[0].parts.map((part) => part.html).join("");
  expect(firstHtml).toContain('id="日本語の見出し"');
  expect(firstHtml).toContain('class="katex"');
  expect(firstHtml).toContain('href="https://example.com/"');

  const appended = await process({ id: 2, job: { kind: "preview", path, source: text + "\n## 追記" } });
  if (appended.kind !== "preview") throw new Error("追記の解析結果がありません");
  expect(appended.reuse).toBe(first.chunks.length - 1);
  expect(appended.chunks.flatMap((chunk) => chunk.parts).map((part) => part.html).join("")).toContain('data-heading-name="追記"');

  const changed = await process({ id: 3, job: { kind: "preview", path, source: text.replace("example.com", "example.org") } });
  expect(changed).toMatchObject({ kind: "preview", reuse: 0 });
});

it("編集用の見出しに、元の Markdown の行番号とテキストを返す", async () => {
  const process = createMarkdownProcessor();
  const source = "前書き\n\n## 編集 **モード**\n\n### 設定";
  await expect(process({ id: 1, job: { kind: "headings", source } })).resolves.toEqual({
    id: 1, kind: "headings", headings: [{ level: 2, text: "編集 モード", line: 2 }, { level: 3, text: "設定", line: 4 }],
  });
});
