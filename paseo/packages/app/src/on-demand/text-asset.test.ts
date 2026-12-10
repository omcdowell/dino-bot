import { createRequire } from "node:module";
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

// In a Release build an on-demand asset is a file inside the app bundle, which expo-file-system
// grants read permission only. expo-file-system 19 guarded File#text and File#bytes on iOS with
// *write* permission, so readTextAsset threw in Release (Mermaid never drew, Lucide plugin icons,
// locales and the thinking tone never loaded) while Debug, which reads a downloaded copy in the
// caches folder, worked. patches/expo-file-system+*.patch fixes it; this fails if the patch is lost
// on an upgrade or the reader moves to a File method that still asks for write.

const require = createRequire(import.meta.url);
const fileSystemRoot = path.dirname(require.resolve("expo-file-system/package.json"));
const iosFileSource = fs.readFileSync(
  path.join(fileSystemRoot, "ios/FileSystemFile.swift"),
  "utf8",
);
const readerSource = fs.readFileSync(path.join(__dirname, "text-asset.ts"), "utf8");

function iosPermissionOf(method: string): string | null {
  const match = new RegExp(
    `func ${method}\\(\\)[^{]*\\{\\s*return try withCorrectTypeAndScopedAccess\\(permission: \\.(\\w+)\\)`,
  ).exec(iosFileSource);
  return match?.[1] ?? null;
}

describe("on-demand text assets on iOS", () => {
  const readMethods = [...readerSource.matchAll(/\)\.(text|bytes|base64)\(\)/g)].map((m) => m[1]);

  it("are read through a File method", () => {
    expect(readMethods.length).toBeGreaterThan(0);
  });

  it("need only read permission, as a file inside the app bundle has", () => {
    for (const method of readMethods) {
      expect({ method, permission: iosPermissionOf(method) }).toEqual({
        method,
        permission: "read",
      });
    }
  });
});
