import { describe, expect, it } from "vitest";
import { samePage, siteAddress } from "./page-url.js";

describe("siteAddress", () => {
  it("shows a web page by its site", () => {
    expect(siteAddress("https://en.wikipedia.org/wiki/Catamorphism")).toBe(
      "en.wikipedia.org",
    );
    expect(siteAddress("https://www.github.com/opencx-labs?tab=1")).toBe(
      "github.com",
    );
    expect(siteAddress("http://localhost:5173/app")).toBe("localhost:5173");
  });

  it("shows anything else whole", () => {
    expect(siteAddress("file:///Users/me/notes.md")).toBe(
      "file:///Users/me/notes.md",
    );
    expect(siteAddress("")).toBe("");
  });
});

describe("samePage", () => {
  it("ignores the fragment and a trailing slash", () => {
    expect(samePage("https://a.dev/x/#top", "https://a.dev/x")).toBe(true);
  });
});
