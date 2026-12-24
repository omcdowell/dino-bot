import { createHash, generateKeyPairSync, verify } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
// The publish script is plain Node (no build step); its functions are exported for this test.
import {
  buildManifest,
  idForReplacing,
  publishUpdate,
  republishUpdate,
  signManifest,
  updateIdFor,
} from "../../scripts/ota-publish.mjs";
import { otaRuntimeVersion, resolveOta } from "../../ota-config.js";

const TMP = path.resolve(__dirname, "../../.test-tmp-ota-publish");
rmSync(TMP, { recursive: true, force: true });
afterAll(() => rmSync(TMP, { recursive: true, force: true }));
const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const privateKeyPem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();

function fakeExport(name: string, bundleText: string): string {
  const dist = path.join(TMP, name);
  mkdirSync(path.join(dist, "_expo/static/js/ios"), { recursive: true });
  mkdirSync(path.join(dist, "assets"), { recursive: true });
  writeFileSync(path.join(dist, "_expo/static/js/ios/entry-abc.hbc"), bundleText);
  writeFileSync(path.join(dist, "assets/0123abcd"), "PNGDATA");
  writeFileSync(
    path.join(dist, "metadata.json"),
    JSON.stringify({
      version: 0,
      bundler: "metro",
      fileMetadata: {
        ios: {
          bundle: "_expo/static/js/ios/entry-abc.hbc",
          assets: [{ path: "assets/0123abcd", ext: "png" }],
        },
      },
    }),
  );
  return dist;
}

describe("ota-publish", () => {
  it("builds a protocol-1 manifest with hashes the phone checks", () => {
    const dist = fakeExport("a", "bundle-v1");
    const { manifest, copies } = buildManifest({
      dist,
      platform: "ios",
      runtimeVersion: "public-22",
      assetBaseUrl: "http://daemon.invalid/api/ota/assets/ios/public-22/",
      expoClient: { name: "DinoBot", extra: { flavour: "public" } },
      createdAt: "2026-12-09T00:00:00.000Z",
    });
    const bundleHash = createHash("sha256").update("bundle-v1").digest("base64url");
    expect(manifest.runtimeVersion).toBe("public-22");
    expect(manifest.launchAsset.hash).toBe(bundleHash);
    expect(manifest.launchAsset.contentType).toBe("application/javascript");
    expect(manifest.launchAsset.url).toMatch(
      /^http:\/\/daemon\.invalid\/api\/ota\/assets\/ios\/public-22\/[0-9a-f]{32}\.hbc$/,
    );
    expect(manifest.assets[0]).toMatchObject({ contentType: "image/png", fileExtension: ".png" });
    expect(manifest.extra.expoClient.extra.flavour).toBe("public");
    expect(manifest.id).toBe(updateIdFor(bundleHash, "public-22"));
    expect(manifest.id).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
    expect(copies.size).toBe(2);
  });

  it("the same bundle on another native build is a different update", () => {
    expect(updateIdFor("h", "public-22")).not.toBe(updateIdFor("h", "public-23"));
  });

  it("a bundle that comes back after another update gets a new id; the same one again does not", () => {
    const build = (name: string, createdAt: string, preview?: string) =>
      buildManifest({
        dist: fakeExport(name, name),
        platform: "ios",
        runtimeVersion: "public-25",
        assetBaseUrl: "http://d.invalid/a",
        expoClient: {},
        createdAt,
        preview,
      }).manifest;
    const a = build("normal", "2026-12-24T00:00:00.000Z");
    expect(idForReplacing(a, null).id).toBe(a.id);
    const b = idForReplacing(build("other", "2026-12-24T01:00:00.000Z", "fix/x"), a);
    expect(b.metadata).toEqual({ preview: "fix/x" });
    const back = idForReplacing(build("normal", "2026-12-24T02:00:00.000Z"), b);
    expect(back.id).not.toBe(a.id);
    const again = idForReplacing(build("normal", "2026-12-24T03:00:00.000Z"), back);
    expect(again.id).toBe(back.id);
    // The same JS with and without a preview name are two updates: the label must change.
    const labelled = build("normal", "2026-12-24T04:00:00.000Z", "fix/y");
    expect(idForReplacing(labelled, a).id).not.toBe(a.id);
  });

  it("serves an earlier update again under a new id and date, and refuses damaged files", () => {
    const out = path.join(TMP, "republish");
    const options = { platform: "ios", runtimeVersion: "public-25", privateKeyPem };
    const { manifest, copies } = buildManifest({
      ...options,
      dist: fakeExport("again", "again"),
      assetBaseUrl: "http://d.invalid/a",
      expoClient: { name: "x" },
      createdAt: "2026-12-24T00:00:00.000Z",
    });
    const from = path.join(TMP, "kept");
    publishUpdate({ ...options, out: from, manifest, copies });
    const folder = path.join(from, "ios", "public-25");
    const next = republishUpdate({ ...options, from: folder, out });
    expect(next.id).not.toBe(manifest.id);
    expect(next.createdAt > manifest.createdAt).toBe(true);
    expect({ ...next, id: 0, createdAt: 0 }).toEqual({ ...manifest, id: 0, createdAt: 0 });
    const file = path.posix.basename(manifest.launchAsset.url);
    expect(existsSync(path.join(out, "ios/public-25/assets", file))).toBe(true);
    writeFileSync(path.join(folder, "assets", file), "damaged");
    expect(() => republishUpdate({ ...options, from: folder, out })).toThrow(/damaged/);
  });

  it("refuses a runtime version that is not a plain name", () => {
    const dist = fakeExport("b", "x");
    expect(() =>
      buildManifest({
        dist,
        platform: "ios",
        runtimeVersion: "../x",
        assetBaseUrl: "http://a",
        expoClient: {},
      }),
    ).toThrow(/runtime version/);
  });

  it("writes a manifest whose signature verifies, and replaces the previous update whole", () => {
    const out = path.join(TMP, "ota");
    for (const text of ["bundle-v1", "bundle-v2"]) {
      const { manifest, copies } = buildManifest({
        dist: fakeExport(text, text),
        platform: "ios",
        runtimeVersion: "public-22",
        assetBaseUrl: "http://daemon.invalid/a",
        expoClient: {},
      });
      publishUpdate({
        out,
        platform: "ios",
        runtimeVersion: "public-22",
        manifest,
        copies,
        privateKeyPem,
      });
    }
    const dir = path.join(out, "ios", "public-22");
    const bytes = readFileSync(path.join(dir, "manifest.json"));
    const header = readFileSync(path.join(dir, "manifest.sig"), "utf8").trim();
    expect(header).toMatch(/^sig="[A-Za-z0-9+/=]+", keyid="main"$/);
    const sig = Buffer.from(/sig="([^"]+)"/.exec(header)![1], "base64");
    expect(verify("sha256", bytes, publicKey, sig)).toBe(true);
    const manifest = JSON.parse(bytes.toString());
    const v2 = createHash("sha256").update("bundle-v2").digest("base64url");
    expect(manifest.launchAsset.hash).toBe(v2);
    const bundleFile = path.join(dir, "assets", `${manifest.launchAsset.key}.hbc`);
    expect(readFileSync(bundleFile, "utf8")).toBe("bundle-v2");
    const v1Key = createHash("md5").update("bundle-v1").digest("hex");
    expect(existsSync(path.join(dir, "assets", `${v1Key}.hbc`))).toBe(false);
  });

  it("a signature over other bytes does not verify (what the phone refuses)", () => {
    const header = signManifest(Buffer.from('{"id":"a"}'), privateKeyPem);
    const sig = Buffer.from(/sig="([^"]+)"/.exec(header)![1], "base64");
    expect(verify("sha256", Buffer.from('{"id":"b"}'), publicKey, sig)).toBe(false);
  });
});

describe("ota-config", () => {
  it("is off without a certificate: the embedded bundle always runs", () => {
    expect(resolveOta({}, "public").updates).toEqual({ enabled: false });
  });

  it("with a certificate: signed, never checks on its own, runtime = flavour + iOS build", () => {
    const ota = resolveOta({ PASEO_OTA_CERT: "/build/certs/ota.pem" }, "public", "/build/app");
    expect(ota.runtimeVersion).toBe(otaRuntimeVersion("public"));
    expect(ota.updates).toMatchObject({
      enabled: true,
      checkAutomatically: "NEVER",
      codeSigningCertificate: "../certs/ota.pem",
      codeSigningMetadata: { keyid: "main", alg: "rsa-v1_5-sha256" },
      disableAntiBrickingMeasures: true,
    });
    expect(otaRuntimeVersion("public", "22")).toBe("public-22");
  });
});
