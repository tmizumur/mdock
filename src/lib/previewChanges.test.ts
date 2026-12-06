import { expect, it, vi } from "vitest";
import { lineAfterChanges, previewLineChanges } from "./previewChanges";

it("離れた削除と追加の位置を返し、変更をまたぐ行番号を変換する", () => {
  const changes = previewLineChanges("先頭\r\n削除\r\n読む段落\r\n末尾\r\n", "先頭\n読む段落\n追記\n末尾\n");
  expect(changes).toEqual([
    { beforeStart: 1, beforeEnd: 2, start: 1, end: 1 },
    { beforeStart: 3, beforeEnd: 3, start: 2, end: 3 },
  ]);
  expect(lineAfterChanges(2, changes)).toBe(1);
  expect(lineAfterChanges(3, changes)).toBe(3);
});

it("大きな文書の前に追加しても、変更していない残りの行は差分に含めない", () => {
  const before = `${"同".repeat(1_000_000)}\n読む段落\n`;
  const changes = previewLineChanges(before, `追記\n${before}`);
  expect(changes).toEqual([{ beforeStart: 0, beforeEnd: 0, start: 0, end: 1 }]);
  expect(lineAfterChanges(1, changes)).toBe(2);
});

it("200万文字を超える差分でも先頭と末尾の間にある同じ段落を保つ", () => {
  const paragraph = "同じ段落".repeat(160_000);
  const middle = `先頭の段落\n\n${paragraph}\n\n読んでいる段落\n\n${paragraph}\n\n`;
  const before = `${middle}元の末尾`;
  const after = `先頭の追記\n\n${middle}新しい末尾`;

  const changes = previewLineChanges(before, after);
  expect(changes).toEqual([
    { beforeStart: 0, beforeEnd: 0, start: 0, end: 2 },
    { beforeStart: 8, beforeEnd: 9, start: 10, end: 11 },
  ]);
  expect(lineAfterChanges(4, changes)).toBe(6);
});

it("通常の差分が時間切れでも、一致する中間の行と前後の同じ行を保つ", () => {
  let time = 0;
  const now = vi.spyOn(Date, "now").mockImplementation(() => time += 31);
  try {
    const before = "繰り返し\n\n読む段落\n\n繰り返し\n\n元の末尾\n";
    const changes = previewLineChanges(before, `追記\n\n${before.replace("元の末尾", "新しい末尾")}`);
    expect(changes).toEqual([
      { beforeStart: 0, beforeEnd: 0, start: 0, end: 2 },
      { beforeStart: 6, beforeEnd: 7, start: 8, end: 9 },
    ]);
    expect(lineAfterChanges(4, changes)).toBe(6);
  } finally {
    now.mockRestore();
  }
});
