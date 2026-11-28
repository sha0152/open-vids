import { describe, expect, it } from "vitest";
import { parseSearch } from "./args";

describe("parseSearch", () => {
  it("carries the license status filter", () => {
    expect(
      parseSearch({
        query: "calm strings",
        mediaKind: "audio",
        licenseStatuses: ["clear", "attribution", "clear"],
      }),
    ).toEqual({
      query: "calm strings",
      mediaKind: "audio",
      licenseStatuses: ["clear", "attribution"],
    });
  });

  it("refuses an empty or unknown license status", () => {
    expect(() => parseSearch({ query: "music", mediaKind: "audio", licenseStatuses: [] })).toThrow(
      /non-empty/,
    );
    expect(() =>
      parseSearch({ query: "music", mediaKind: "audio", licenseStatuses: ["copyright"] }),
    ).toThrow(/licenseStatuses/);
  });
});
