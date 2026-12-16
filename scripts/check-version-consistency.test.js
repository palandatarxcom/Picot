// ABOUTME: Tests the release version-consistency parser and mismatch guard.
// ABOUTME: Covers manifests, lockfile packages, and explicit expected-version validation.

import { describe, expect, it } from "vitest";
import {
  collectVersionEntries,
  compareVersions,
  lockPackageVersion,
  packageSectionVersion,
} from "./check-version-consistency.js";

const expected = "0.7.0-rc.1";

function matchingFiles(version = expected) {
  return (path) => {
    if (path.endsWith("Cargo.lock")) {
      return [
        "[[package]]",
        'name = "picot"',
        `version = "${version}"`,
        "",
        "[[package]]",
        'name = "picot-daemon"',
        `version = "${version}"`,
        "",
        "[[package]]",
        'name = "picot-host"',
        `version = "${version}"`,
      ].join("\n");
    }
    if (path.endsWith(".json")) return JSON.stringify({ version });
    return `[package]\nname = "x"\nversion = "${version}"\n`;
  };
}

describe("check-version-consistency", () => {
  it("reads only the [package] version, not dependency versions", () => {
    const manifest =
      '[package]\nname = "x"\nversion = "1.2.3"\n\n[dependencies]\ntokio = { version = "1" }\n';
    expect(packageSectionVersion(manifest)).toBe("1.2.3");
  });

  it("reads the requested package version from Cargo.lock", () => {
    const lock =
      '[[package]]\nname = "other"\nversion = "9.9.9"\n\n[[package]]\nname = "picot-daemon"\nversion = "1.2.3"\n';
    expect(lockPackageVersion(lock, "picot-daemon")).toBe("1.2.3");
    expect(lockPackageVersion(lock, "picot-host")).toBeNull();
  });

  it("accepts every app, crate, and lockfile version when they agree", () => {
    const entries = collectVersionEntries(matchingFiles());
    expect(compareVersions(entries, expected).errors).toEqual([]);
  });

  it("rejects a stale daemon crate and lockfile mismatch", () => {
    const files = (path) => {
      const text = matchingFiles(expected)(path);
      if (path === "src-tauri/crates/picot-daemon/Cargo.toml") {
        return text.replace(expected, "0.6.5");
      }
      return text;
    };
    const entries = collectVersionEntries(files);
    const { errors } = compareVersions(entries, expected);
    expect(errors.some((line) => line.includes("picot-daemon/Cargo.toml"))).toBe(true);
  });

  it("rejects a stale Cargo.lock package entry", () => {
    const files = (path) => {
      const text = matchingFiles(expected)(path);
      if (path === "src-tauri/Cargo.lock") {
        return text.replace(
          /(name = "picot-host"\nversion = ")[^"]+/,
          (_match, prefix) => `${prefix}0.6.5`,
        );
      }
      return text;
    };
    const entries = collectVersionEntries(files);
    const { errors } = compareVersions(entries);
    expect(errors.some((line) => line.includes("Cargo.lock:picot-host"))).toBe(true);
  });
});
