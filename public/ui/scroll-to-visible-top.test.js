// ABOUTME: Unit tests for the shared transcript top-alignment scroll helper.
import { describe, expect, test, vi } from "vitest";
import { scrollElementToVisibleTop } from "./scroll-to-visible-top.js";

function rect(top) {
  return { top, bottom: top + 100, left: 0, right: 0, width: 0, height: 100 };
}

function makeContainer({
  top = 0,
  scrollTop = 0,
  scrollHeight = 2000,
  clientHeight = 500,
  withScrollTo = true,
} = {}) {
  const container = {
    scrollTop,
    scrollHeight,
    clientHeight,
    getBoundingClientRect: () => rect(top),
  };
  if (withScrollTo) {
    container.scrollTo = vi.fn(({ top: target } = {}) => {
      if (typeof target === "number") container.scrollTop = target;
    });
  }
  return container;
}

describe("scrollElementToVisibleTop", () => {
  test("aligns the element top with the visible container top", () => {
    const container = makeContainer({ top: 10, scrollTop: 200 });
    const element = { getBoundingClientRect: () => rect(310) };
    const scrollOwner = { scrollTo: vi.fn() };
    const target = scrollElementToVisibleTop({ container, scrollOwner, element });
    expect(target).toBe(500);
    expect(scrollOwner.scrollTo).toHaveBeenCalledWith(500, { smooth: true });
  });

  test("treats a floating header bottom as the visible top", () => {
    const container = makeContainer({ top: 0, scrollTop: 100 });
    const headerEl = { getBoundingClientRect: () => ({ top: 0, bottom: 48 }) };
    const element = { getBoundingClientRect: () => rect(548) };
    const target = scrollElementToVisibleTop({ container, headerEl, element });
    expect(target).toBe(600);
  });

  test("clamps at the top and bottom scroll boundaries", () => {
    const topContainer = makeContainer({ scrollTop: 30 });
    const headerEl = { getBoundingClientRect: () => ({ top: 0, bottom: 60 }) };
    const topElement = { getBoundingClientRect: () => rect(20) };
    expect(
      scrollElementToVisibleTop({ container: topContainer, headerEl, element: topElement }),
    ).toBe(0);

    const bottomContainer = makeContainer({ scrollHeight: 1000, clientHeight: 500 });
    const bottomElement = { getBoundingClientRect: () => rect(1500) };
    expect(scrollElementToVisibleTop({ container: bottomContainer, element: bottomElement })).toBe(
      500,
    );
  });

  test("falls back to container.scrollTo with the requested behavior", () => {
    const container = makeContainer({ scrollTop: 0 });
    const element = { getBoundingClientRect: () => rect(200) };
    scrollElementToVisibleTop({ container, element, smooth: false });
    expect(container.scrollTo).toHaveBeenCalledWith({ top: 200, behavior: "auto" });
    scrollElementToVisibleTop({ container, element });
    // The mock applied the first write (scrollTop 200), so the same element
    // now needs another +200 to sit at the visible top.
    expect(container.scrollTo).toHaveBeenLastCalledWith({ top: 400, behavior: "smooth" });
  });

  test("falls back to scrollTop when the container has no scrollTo", () => {
    const container = makeContainer({ scrollTop: 0, withScrollTo: false });
    const element = { getBoundingClientRect: () => rect(200) };
    expect(scrollElementToVisibleTop({ container, element })).toBe(200);
    expect(container.scrollTop).toBe(200);
  });

  test("does nothing when the container has no layout (hidden)", () => {
    const container = makeContainer({ scrollHeight: 0, clientHeight: 0 });
    const element = { getBoundingClientRect: () => rect(0) };
    const scrollOwner = { scrollTo: vi.fn() };
    expect(scrollElementToVisibleTop({ container, scrollOwner, element })).toBeNull();
    expect(scrollOwner.scrollTo).not.toHaveBeenCalled();
  });
});
