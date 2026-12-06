// @vitest-environment jsdom

import { expect, it } from "vitest";
import { renderMarkdown } from "./markdown";
import { previewTopLine, scrollPreviewToLine } from "./scrollSync";

it("末尾の長いコードブロックの中でプレビューと元の行を相互に対応させる", () => {
  const scroller = document.createElement("div");
  const code = "const x = 1;\n".repeat(100);
  scroller.innerHTML = renderMarkdown(`# 見出し\n\n\`\`\`js\n${code}\`\`\`\n`);
  scroller.querySelector("h1")!.getBoundingClientRect = () => new DOMRect(0, 32 - scroller.scrollTop, 100, 32);
  scroller.querySelector(".code-block")!.getBoundingClientRect = () => new DOMRect(0, 80 - scroller.scrollTop, 100, 2040);

  scrollPreviewToLine(scroller, 2);
  expect(scroller.scrollTop).toBe(72);
  scrollPreviewToLine(scroller, 53);
  expect(scroller.scrollTop).toBe(1092);
  scroller.scrollTop = 1602;
  expect(previewTopLine(scroller)).toBe(78.5);
});
