import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import WindowBar from "./WindowBar";

vi.mock("./UpdateButton", () => ({ default: () => null }));

it("フォルダを開くボタンで ⌘⇧O を案内する", () => {
  const noop = () => {};
  const html = renderToStaticMarkup(
    <WindowBar root={null} branch={null} error={null} layout={{ type: "pane", id: "p0" }}
      sidebarOpen ready onToggleSidebar={noop} onPickFolder={noop} onOpenFolder={noop}
      onLayout={noop} onToggleSplit={noop} onSettings={noop} />,
  );
  expect(html).toContain('title="フォルダを開く (⌘⇧O)"');
});
