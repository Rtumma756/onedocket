// @vitest-environment jsdom
// OneDocket avatar fallback — component-level checks (Dec 7, 2026;
// reworked in the avatarUrl recovery round: avatars are computed from
// the name, never stored, so there is no avatarUrl prop at all).
// Renders the real <Avatar> in jsdom and drives the <img> error path:
//   - name → DiceBear <img> with the correctly encoded seed
//   - img onError → the <img> is removed and the initials circle shows,
//     and the failed URL is never retried (no error loop, no blank circle)
//   - missing name → initials derived from the email; nothing at all → "?"
// No DB, no network: jsdom never loads the image, so the error is
// dispatched manually — exactly the event a failed load produces.
import { describe, it, expect, afterEach } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Avatar } from "../src/components/ui/avatar";

// Tell React 19 the test environment supports act(...).
(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let container: HTMLDivElement | null = null;

function renderAvatar(props: { name?: string | null; email?: string | null; size?: number }) {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root!.render(<Avatar {...props} />);
  });
  return container;
}

function fireImgError() {
  const img = container!.querySelector("img");
  expect(img).not.toBeNull();
  act(() => {
    img!.dispatchEvent(new Event("error"));
  });
}

afterEach(() => {
  act(() => {
    root?.unmount();
  });
  container?.remove();
  root = null;
  container = null;
});

describe("Avatar component — computed DiceBear default + no-blank-circle fallback", () => {
  it("name → DiceBear <img> with the correctly encoded seed", () => {
    const el = renderAvatar({ name: "A. Whitfield" });
    const img = el.querySelector("img");
    expect(img).not.toBeNull();
    expect(img!.getAttribute("src")).toBe("https://api.dicebear.com/9.x/avataaars/svg?seed=A.%20Whitfield");
    expect(img!.getAttribute("alt")).toBe("Profile photo of A. Whitfield");
    expect(el.querySelector("span")).toBeNull();
  });

  it("img onError → initials circle shows and the <img> is gone (no blank circle, no retry)", () => {
    const el = renderAvatar({ name: "A. Whitfield" });
    fireImgError();
    expect(el.querySelector("img")).toBeNull();
    const circle = el.querySelector("span");
    expect(circle).not.toBeNull();
    expect(circle!.textContent).toBe("AW");
    expect(circle!.textContent!.trim()).not.toBe("");
    // No <img> remains in the DOM, so no error can fire again: the
    // failed URL is never retried and no error loop is possible.
    expect(el.querySelectorAll("img")).toHaveLength(0);
  });

  it("missing name → DiceBear seed and initials both derive from the email", () => {
    const el = renderAvatar({ name: null, email: "p.nair@harbourlaw.example" });
    const img = el.querySelector("img");
    expect(img!.getAttribute("src")).toBe("https://api.dicebear.com/9.x/avataaars/svg?seed=p.nair");
    fireImgError();
    expect(el.querySelector("span")!.textContent).toBe("PN");
  });

  it("no name and no email → '?' initials circle, never a blank circle", () => {
    const el = renderAvatar({ name: null, email: null });
    expect(el.querySelector("img")).toBeNull();
    const circle = el.querySelector("span");
    expect(circle).not.toBeNull();
    expect(circle!.textContent).toBe("?");
  });

  it("a different person after a failure still gets its own image attempt", () => {
    const el = renderAvatar({ name: "A. Whitfield" });
    fireImgError();
    expect(el.querySelector("span")!.textContent).toBe("AW");
    // Same slot, new person: the new URL has not failed, so it renders.
    act(() => {
      root!.render(<Avatar name="M. Roy" />);
    });
    const img = el.querySelector("img");
    expect(img).not.toBeNull();
    expect(img!.getAttribute("src")).toBe("https://api.dicebear.com/9.x/avataaars/svg?seed=M.%20Roy");
  });
});
