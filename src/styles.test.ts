// @vitest-environment jsdom

import { expect, it } from "vitest";
import styles from "./styles.css?raw";

it("高さを縮めたアウトラインは、ヘッダーを残して見出し一覧をスクロールできる", () => {
  const element = document.head.appendChild(document.createElement("style"));
  element.textContent = styles;
  try {
    const rules = Array.from(element.sheet!.cssRules).filter((rule): rule is CSSStyleRule => rule instanceof CSSStyleRule);
    const styleOf = (selector: string) => rules.find((rule) => rule.selectorText === selector)?.style;
    expect(styleOf(".outline")?.height).toBe("100%");
    expect(styleOf(".outline-head")?.flexShrink).toBe("0");
    expect(styleOf(".outline-list")?.minHeight).toBe("0px");
    expect(styleOf(".outline-list")?.overflow).toBe("auto");
  } finally {
    element.remove();
  }
});

it("macOS の視差効果を減らす設定でアニメーションと画面遷移の動きを止める", () => {
  const element = document.head.appendChild(document.createElement("style"));
  element.textContent = styles;
  try {
    const reducedMotion = Array.from(element.sheet!.cssRules).find((rule): rule is CSSMediaRule =>
      rule instanceof CSSMediaRule && rule.conditionText === "(prefers-reduced-motion: reduce)",
    );
    expect(reducedMotion).toBeDefined();
    const rule = reducedMotion!.cssRules[0] as CSSStyleRule;
    expect(rule.selectorText.split(",").map((selector) => selector.trim())).toContain("*");
    expect(rule.style.getPropertyValue("animation")).toBe("none");
    expect(rule.style.getPropertyPriority("animation")).toBe("important");
    expect(rule.style.getPropertyValue("transition")).toBe("none");
    expect(rule.style.getPropertyPriority("transition")).toBe("important");
    expect(rule.style.getPropertyValue("scroll-behavior")).toBe("auto");
  } finally {
    element.remove();
  }
});

it("外部変更の帯は手動の動きオフと視差効果を減らす設定の両方で静止する", () => {
  const element = document.head.appendChild(document.createElement("style"));
  element.textContent = styles;
  try {
    const rules = [...element.sheet!.cssRules];
    const ruleOf = (selector: string, list = rules) => list.find((rule): rule is CSSStyleRule =>
      rule instanceof CSSStyleRule && rule.selectorText === selector,
    );
    const screen = rules.find((rule): rule is CSSMediaRule => rule instanceof CSSMediaRule && rule.conditionText === "screen")!;
    expect(ruleOf(".markdown-body .live-change", [...screen.cssRules])?.style.animation).toContain("live-change-block");
    expect(ruleOf(".ruler-change")?.style.animation).toContain("live-change-mark");
    const manual = rules.find((rule): rule is CSSStyleRule =>
      rule instanceof CSSStyleRule && rule.selectorText.split(",").map((selector) => selector.trim()).includes("html.no-motion *"),
    );
    expect(manual?.style.getPropertyValue("animation")).toBe("none");
    expect(manual?.style.getPropertyPriority("animation")).toBe("important");
  } finally {
    element.remove();
  }
});
