// @vitest-environment jsdom

import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { markdownHeadings } from "../lib/markdown";
import Outline from "./Outline";

it("前に見出しが増えても同じ章を閉じたままにする", () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div");
  const root = createRoot(host);
  const show = (source: string) => act(() => root.render(
    <Outline tabKey="doc" outline={{ headings: markdownHeadings(source), current: 0, jump: () => {} }} />,
  ));
  const rows = () => [...host.querySelectorAll(".outline-item")].map((item) => item.textContent);
  const source = "# 章\n\n## 子見出し\n\n# 付録";
  try {
    show(source);
    act(() => host.querySelector<HTMLButtonElement>('.outline-toggle[aria-label="折りたたむ"]')!.click());
    expect(rows()).toEqual(["章", "付録"]);

    show("");
    show(`# 新しい章\n\n## 新しい子見出し\n\n${source}`);
    expect(rows()).toEqual(["新しい章", "新しい子見出し", "章", "付録"]);
    const folded = host.querySelector('button[aria-expanded="false"]');
    expect(folded?.nextElementSibling?.textContent).toBe("章");
  } finally {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});
