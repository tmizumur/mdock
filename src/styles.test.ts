// @vitest-environment jsdom

import { expect, it } from "vitest";
import styles from "./styles.css?raw";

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
