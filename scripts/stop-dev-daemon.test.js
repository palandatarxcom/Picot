// @vitest-environment node

// ABOUTME: Pins which processes the dev-daemon stopper treats as this checkout's daemon.
// ABOUTME: Proves the unix `ps` selection stays narrow: only images under src-tauri/target.

import { describe, expect, it } from "vitest";
import {
  escalationSignal,
  parsePsListing,
  parseWindowsListing,
  selectWindowsDaemons,
} from "./stop-dev-daemon.js";

const TARGET = "/Users/dev/picot/src-tauri/target";

/** Render rows the way `ps -Axo pid=,command=` does: right-aligned pid, then argv. */
function psListing(rows) {
  return rows.map(([pid, command]) => `${String(pid).padStart(6)} ${command}`).join("\n");
}

describe("parsePsListing", () => {
  it("selects this checkout's debug and release daemons", () => {
    const listing = psListing([
      [900, `${TARGET}/debug/picot-daemon --data-dir /Users/dev/Library/Application Support/x`],
      [901, `${TARGET}/release/picot-daemon --data-dir /Users/dev/Library/Application Support/x`],
    ]);

    expect(parsePsListing(listing, { targetDir: TARGET })).toEqual([
      { pid: 900, path: `${TARGET}/debug/picot-daemon` },
      { pid: 901, path: `${TARGET}/release/picot-daemon` },
    ]);
  });

  it("leaves a packaged Picot's daemon alone", () => {
    const listing = psListing([
      [100, "/Applications/Picot.app/Contents/MacOS/picot-daemon --data-dir /Users/dev/Library/x"],
      [101, `${TARGET}/debug/picot-daemon`],
    ]);

    expect(parsePsListing(listing, { targetDir: TARGET })).toEqual([
      { pid: 101, path: `${TARGET}/debug/picot-daemon` },
    ]);
  });

  it("leaves another checkout's daemon alone", () => {
    const listing = psListing([
      [200, "/Users/dev/other-checkout/src-tauri/target/debug/picot-daemon"],
      // A sibling directory that merely shares the target prefix is not inside it.
      [201, `${TARGET}-backup/debug/picot-daemon`],
    ]);

    expect(parsePsListing(listing, { targetDir: TARGET })).toEqual([]);
  });

  it("ignores the app image, the stopper itself and unrelated processes", () => {
    const listing = psListing([
      [300, `${TARGET}/debug/picot`],
      [301, "bun run scripts/stop-dev-daemon.js"],
      [302, "/usr/bin/ps -Axo pid=,command="],
      [303, "picot-daemon --data-dir /tmp/x"],
    ]);

    expect(parsePsListing(listing, { targetDir: TARGET })).toEqual([]);
  });

  it("skips empty and malformed lines instead of guessing", () => {
    const listing = [
      "",
      "   ",
      "      PID COMMAND",
      "defunct   picot-daemon",
      `${String(400).padStart(6)} ${TARGET}/debug/picot-daemon`,
    ].join("\n");

    expect(parsePsListing(listing, { targetDir: TARGET })).toEqual([
      { pid: 400, path: `${TARGET}/debug/picot-daemon` },
    ]);
  });
});

describe("parseWindowsListing", () => {
  it("reads the pid and image path WMI prints", () => {
    const listing = [
      "1234 C:\\repo\\src-tauri\\target\\debug\\picot-daemon.exe",
      "",
      "1235 C:\\repo\\src-tauri\\target\\release\\picot-daemon.exe",
    ].join("\r\n");

    expect(parseWindowsListing(listing)).toEqual([
      { pid: 1234, path: "C:\\repo\\src-tauri\\target\\debug\\picot-daemon.exe" },
      { pid: 1235, path: "C:\\repo\\src-tauri\\target\\release\\picot-daemon.exe" },
    ]);
  });

  it("drops lines without a usable pid", () => {
    expect(parseWindowsListing("could not enumerate\r\n")).toEqual([]);
  });
});

describe("escalationSignal", () => {
  it("asks politely through the grace polls", () => {
    expect([1, 2, 3].map(escalationSignal)).toEqual(["SIGTERM", "SIGTERM", "SIGTERM"]);
  });

  it("escalates only once the grace polls are spent", () => {
    expect(escalationSignal(4)).toBe("SIGKILL");
    expect(escalationSignal(30)).toBe("SIGKILL");
  });
});

describe("parsePsListing: checkout paths with spaces", () => {
  it("selects a daemon under a checkout path containing spaces", () => {
    const spaced = "/Users/dev/my repo/src-tauri/target";
    const listing = psListing([
      [500, `${spaced}/debug/picot-daemon --data-dir /Users/dev/Library/x`],
      [501, `${spaced}/release/picot-daemon`],
    ]);

    expect(parsePsListing(listing, { targetDir: spaced })).toEqual([
      { pid: 500, path: `${spaced}/debug/picot-daemon` },
      { pid: 501, path: `${spaced}/release/picot-daemon` },
    ]);
  });

  it("still rejects helper binaries and argument mentions after a space", () => {
    const listing = psListing([
      [510, `${TARGET}/debug/picot-daemon-helper --flag`],
      [511, `${TARGET}/debug/cargo-test picot-daemon some-arg`],
      [512, `${TARGET}/debug/deps/relay_e2e-abc123 /tmp/picot-daemon`],
    ]);

    expect(parsePsListing(listing, { targetDir: TARGET })).toEqual([]);
  });
});

describe("selectWindowsDaemons", () => {
  const WIN_TARGET = "C:\\dev\\my checkout\\src-tauri\\target";

  it("keeps debug and release daemons under the target, case-insensitively", () => {
    const entries = [
      { pid: 700, path: "c:\\dev\\my checkout\\src-tauri\\target\\debug\\picot-daemon.exe" },
      { pid: 701, path: "C:\\DEV\\MY CHECKOUT\\Src-Tauri\\Target\\release\\picot-daemon.exe" },
    ];

    expect(selectWindowsDaemons(entries, { targetDir: WIN_TARGET })).toEqual(entries);
  });

  it("rejects a sibling directory that merely shares the target prefix", () => {
    const entries = [
      { pid: 710, path: "C:\\dev\\my checkout\\src-tauri\\target-backup\\debug\\picot-daemon.exe" },
      { pid: 711, path: "C:\\dev\\other\\src-tauri\\target\\debug\\picot-daemon.exe" },
    ];

    expect(selectWindowsDaemons(entries, { targetDir: WIN_TARGET })).toEqual([]);
  });

  it("rejects executables that are not the daemon image", () => {
    const entries = [
      { pid: 720, path: "C:\\dev\\my checkout\\src-tauri\\target\\debug\\picot-daemon-helper.exe" },
      { pid: 721, path: "C:\\dev\\my checkout\\src-tauri\\target\\debug\\picot.exe" },
    ];

    expect(selectWindowsDaemons(entries, { targetDir: WIN_TARGET })).toEqual([]);
  });
});
