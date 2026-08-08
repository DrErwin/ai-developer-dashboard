import { describe, expect, it } from "vitest";
import { checkMacOSFullDiskAccess, resolveMacPermissionAction } from "./macosPermissions.js";

// macOS-only module (Full Disk Access probing); the path expectations assume
// POSIX semantics, so the whole suite is skipped on other platforms.
const describeMac = process.platform === "darwin" ? describe : describe.skip;

describeMac("checkMacOSFullDiskAccess", () => {
  it("returns granted when the protected probe can be read", () => {
    const result = checkMacOSFullDiskAccess({ probe: () => undefined });

    expect(result.status).toBe("granted");
  });

  it("returns denied on the TCC errors emitted without Full Disk Access", () => {
    const probed: string[] = [];
    const result = checkMacOSFullDiskAccess({
      probe: () => {
        probed.push("probe");
        const error = new Error("operation not permitted") as NodeJS.ErrnoException;
        error.code = "EPERM";
        throw error;
      },
    });

    expect(result.status).toBe("denied");
    expect(probed).toHaveLength(1);
  });

  it("does not treat a fallback probe as FDA when the protected probe is denied", () => {
    const probed: string[] = [];
    const result = checkMacOSFullDiskAccess({
      probe: (probePath) => {
        probed.push(probePath);
        if (probed.length === 1) {
          const error = new Error("operation not permitted") as NodeJS.ErrnoException;
          error.code = "EPERM";
          throw error;
        }
      },
    });

    expect(result.status).toBe("denied");
    expect(probed).toHaveLength(1);
  });

  it("falls back when the system probe path is absent", () => {
    const probed: string[] = [];
    const result = checkMacOSFullDiskAccess({
      homeDir: "/Users/test",
      probe: (probePath) => {
        probed.push(probePath);
        if (probed.length === 1) {
          const error = new Error("missing") as NodeJS.ErrnoException;
          error.code = "ENOENT";
          throw error;
        }
      },
    });

    expect(result.status).toBe("granted");
    expect(probed).toEqual([
      "/Library/Application Support/com.apple.TCC/TCC.db",
      "/Users/test/Library/Mail",
    ]);
  });
});

describe("resolveMacPermissionAction", () => {
  it("starts immediately when access is granted", () => {
    expect(resolveMacPermissionAction("granted", "open-settings")).toBe("start");
  });

  it("keeps the settings and quit choices distinct", () => {
    expect(resolveMacPermissionAction("denied", "open-settings")).toBe("open-settings");
    expect(resolveMacPermissionAction("unknown", "quit")).toBe("quit");
  });

  it("allows a denied or unknown probe to continue in trial mode", () => {
    expect(resolveMacPermissionAction("denied", "continue")).toBe("start");
    expect(resolveMacPermissionAction("unknown", "continue")).toBe("start");
  });
});
