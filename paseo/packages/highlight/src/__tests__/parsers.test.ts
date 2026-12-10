import { describe, it, expect } from "vitest";
import { isLanguageSupported, getSupportedExtensions, getGrammarForFile } from "../parsers.js";
import { getLanguageForFile } from "../codemirror.js";

describe("isLanguageSupported", () => {
  it("returns true for supported file extensions", () => {
    expect(isLanguageSupported("test.js")).toBe(true);
    expect(isLanguageSupported("test.ts")).toBe(true);
    expect(isLanguageSupported("test.tsx")).toBe(true);
    expect(isLanguageSupported("test.py")).toBe(true);
    expect(isLanguageSupported("test.go")).toBe(true);
    expect(isLanguageSupported("test.rs")).toBe(true);
    expect(isLanguageSupported("test.json")).toBe(true);
    expect(isLanguageSupported("test.css")).toBe(true);
    expect(isLanguageSupported("test.html")).toBe(true);
    expect(isLanguageSupported("test.java")).toBe(true);
    expect(isLanguageSupported("test.swift")).toBe(true);
    expect(isLanguageSupported("test.dart")).toBe(true);
    expect(isLanguageSupported("test.cs")).toBe(true);
    expect(isLanguageSupported("test.nix")).toBe(true);
    expect(isLanguageSupported("test.ex")).toBe(true);
    expect(isLanguageSupported("Counter.svelte")).toBe(true);
    expect(isLanguageSupported("Page.astro")).toBe(true);
    expect(isLanguageSupported("App.vue")).toBe(true);
  });

  it("returns false for unsupported file extensions", () => {
    expect(isLanguageSupported("test.xyz")).toBe(false);
    expect(isLanguageSupported("test.txt")).toBe(false);
    expect(isLanguageSupported("test.csv")).toBe(false);
  });

  it("returns false for files without extensions", () => {
    expect(isLanguageSupported("Makefile")).toBe(false);
  });

  it("handles nested paths", () => {
    expect(isLanguageSupported("src/utils/test.ts")).toBe(true);
    expect(isLanguageSupported("deep/nested/path/file.py")).toBe(true);
  });
});

describe("getSupportedExtensions", () => {
  it("returns an array of extension strings", () => {
    const extensions = getSupportedExtensions();

    expect(Array.isArray(extensions)).toBe(true);
    expect(extensions.length).toBeGreaterThan(0);
  });

  it("includes common extensions", () => {
    const extensions = getSupportedExtensions();

    expect(extensions).toContain("js");
    expect(extensions).toContain("ts");
    expect(extensions).toContain("tsx");
    expect(extensions).toContain("py");
    expect(extensions).toContain("go");
    expect(extensions).toContain("rs");
    expect(extensions).toContain("swift");
    expect(extensions).toContain("dart");
    expect(extensions).toContain("cs");
    expect(extensions).toContain("nix");
    expect(extensions).toContain("json");
    expect(extensions).toContain("svelte");
    expect(extensions).toContain("astro");
    expect(extensions).toContain("vue");
  });
});

describe("getLanguageForFile", () => {
  it("gives the editor a language for every highlighted extension, the same one each time", () => {
    for (const extension of getSupportedExtensions()) {
      const filename = `source.${extension}`;
      const language = getLanguageForFile(filename);
      expect(language, extension).not.toBeNull();
      expect(getLanguageForFile(filename)).toBe(language);
    }
    expect(getLanguageForFile("test.xyz")).toBeNull();
  });
});

describe("getGrammarForFile", () => {
  it("returns a parser for supported files", () => {
    expect(getGrammarForFile("test.js")).not.toBeNull();
    expect(getGrammarForFile("test.py")).not.toBeNull();
  });

  it("returns null for unsupported files", () => {
    expect(getGrammarForFile("test.xyz")).toBeNull();
  });

  it("returns null for files without extension", () => {
    expect(getGrammarForFile("noext")).toBeNull();
  });

  it("is case-insensitive for extensions", () => {
    expect(getGrammarForFile("test.JS")).not.toBeNull();
    expect(getGrammarForFile("test.Py")).not.toBeNull();
  });
});
