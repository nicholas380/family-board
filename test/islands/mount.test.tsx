/** @jsxImportSource preact */
// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from "vitest";
import { mount, unmount } from "../../src/board/islands/main.js";

function Hello(props: { name: string }) {
  return <p class="hello">Hello {props.name}</p>;
}
function Broken(): never {
  throw new Error("boom");
}
const registry = { hello: Hello, broken: Broken };

const page = (island: string, props: string | null) =>
  `<div data-island="${island}"><form class="server">server HTML</form></div>` +
  (props === null ? "" : `<script type="application/json">${props}</script>`);

beforeEach(() => {
  document.body.innerHTML = "";
});

describe("mounting islands", () => {
  it("replaces the server HTML with the component, using the JSON props", () => {
    document.body.innerHTML = page("hello", '{"name":"\\u003cJo>"}');
    expect(mount(document, registry)).toBe(1);
    expect(document.querySelector(".server")).toBeNull();
    expect(document.querySelector(".hello")!.textContent).toBe("Hello <Jo>");
  });

  it("mounts each island once", () => {
    document.body.innerHTML = page("hello", '{"name":"A"}');
    mount(document, registry);
    expect(mount(document, registry)).toBe(0);
    expect(document.querySelectorAll(".hello")).toHaveLength(1);
  });

  it("leaves the server HTML when the component throws", () => {
    const errors = console.error;
    console.error = () => {};
    try {
      document.body.innerHTML = page("broken", "{}");
      expect(mount(document, registry)).toBe(0);
    } finally {
      console.error = errors;
    }
    expect(document.querySelector(".server")!.textContent).toBe("server HTML");
  });

  it("leaves the server HTML when the props are missing or broken, or the island is unknown", () => {
    const errors = console.error;
    console.error = () => {};
    try {
      document.body.innerHTML = page("hello", null) + page("hello", "{nope") + page("nobody", "{}");
      expect(mount(document, registry)).toBe(0);
    } finally {
      console.error = errors;
    }
    expect(document.querySelectorAll(".server")).toHaveLength(3);
  });

  it("unmounts, so a swapped-in page can mount afresh", () => {
    document.body.innerHTML = page("hello", '{"name":"A"}');
    mount(document, registry);
    unmount(document);
    expect(document.querySelector(".hello")).toBeNull();
  });
});
