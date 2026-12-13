// asc.mjs (on the Mac, after upload.sh): App Store Connect steps for the build this checkout
// makes (packages/app/dinobot-version.js DINOBOT_IOS_BUILD). Uses the team API key named in
// ~/.config/codesigning/config.json (key_id, issuer_id, p8_path); never prints it.
//   node asc.mjs find                      the build's ASC id, processing state, encryption
//   node asc.mjs comply <id>               set usesNonExemptEncryption=false when still unset
//   node asc.mjs internal <id>             add to the internal group when it has no automatic access
//   node asc.mjs external <id> <wtt.txt>   add to the external group, set What to Test (en-GB) from
//                                          the file, submit beta review; removes nothing
//   node asc.mjs read <id>                 read back build, review, What to Test and every group
// Machine values ($TF_SIM/env.sh): DINOBOT_TF_ASC_APP_ID, DINOBOT_TF_INTERNAL_GROUP (name),
// DINOBOT_TF_EXTERNAL_GROUP_ID.
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { createPrivateKey, sign } from "node:crypto";
import { homedir } from "node:os";

const { DINOBOT_IOS_BUILD: BUILD } = createRequire(import.meta.url)(
  "../../packages/app/dinobot-version.js",
);
const env = (name) => {
  const v = (process.env[name] || "").trim();
  if (!v) throw new Error(`${name} is not set (env.sh on the Mac, see README.md)`);
  return v;
};
const cfg = JSON.parse(readFileSync(homedir() + "/.config/codesigning/config.json", "utf8"));
const key = createPrivateKey(readFileSync(cfg.p8_path.replace(/^~/, homedir()), "utf8"));
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");

function token() {
  const now = Math.floor(Date.now() / 1000);
  const h = b64({ alg: "ES256", kid: cfg.key_id, typ: "JWT" });
  const p = b64({ iss: cfg.issuer_id, iat: now, exp: now + 900, aud: "appstoreconnect-v1" });
  const s = sign("sha256", Buffer.from(`${h}.${p}`), { key, dsaEncoding: "ieee-p1363" });
  return `${h}.${p}.${s.toString("base64url")}`;
}

async function api(method, path, body) {
  const init = { method, headers: { Authorization: "Bearer " + token() } };
  if (body) {
    init.headers["Content-Type"] = "application/json";
    init.body = JSON.stringify(body);
  }
  const r = await fetch("https://api.appstoreconnect.apple.com" + path, init);
  const t = await r.text();
  const j = t ? JSON.parse(t) : null;
  if (!r.ok) {
    const detail = (j?.errors ?? []).map((e) => e.code + ": " + (e.detail ?? e.title)).join(" | ");
    const e = new Error(
      `HTTP ${r.status} ${method} ${path.split("?")[0]}: ${detail.slice(0, 400)}`,
    );
    e.status = r.status;
    throw e;
  }
  return j;
}

const groupBuilds = async (g) => (await api("GET", `/v1/betaGroups/${g}/builds?limit=50`)).data;

async function addToGroup(g, name, id) {
  if ((await groupBuilds(g)).some((b) => b.id === id))
    console.log(`build ${BUILD} already in ${name}`);
  else {
    await api("POST", `/v1/betaGroups/${g}/relationships/builds`, {
      data: [{ type: "builds", id }],
    });
    console.log(`added build ${BUILD} to ${name}`);
  }
}

const [mode, id, wttFile] = process.argv.slice(2);
try {
  const APP = env("DINOBOT_TF_ASC_APP_ID");
  if (mode === "find") {
    const bs = (await api("GET", `/v1/builds?filter[app]=${APP}&filter[version]=${BUILD}&limit=5`))
      .data;
    for (const b of bs) {
      const a = b.attributes;
      console.log(
        "build",
        b.id,
        "v" + a.version,
        a.uploadedDate,
        a.processingState,
        "encryption=" + a.usesNonExemptEncryption,
      );
    }
    if (!bs.length) console.log(`build ${BUILD}: not in App Store Connect yet`);
  } else if (!id) {
    throw new Error(
      "usage: node asc.mjs find | comply|internal|external|read <build id> [what-to-test.txt]",
    );
  } else if (mode === "comply") {
    const a = (await api("GET", `/v1/builds/${id}`)).data.attributes;
    if (a.usesNonExemptEncryption == null) {
      await api("PATCH", `/v1/builds/${id}`, {
        data: { type: "builds", id, attributes: { usesNonExemptEncryption: false } },
      });
      console.log("encryption: null -> false");
    } else console.log("encryption already", a.usesNonExemptEncryption);
  } else if (mode === "internal") {
    const name = env("DINOBOT_TF_INTERNAL_GROUP");
    const g = (await api("GET", `/v1/apps/${APP}/betaGroups`)).data.find(
      (x) => x.attributes.name === name,
    );
    if (!g) throw new Error(`no beta group named ${name}`);
    console.log(
      name,
      g.id,
      "internal=" + g.attributes.isInternalGroup,
      "auto=" + g.attributes.hasAccessToAllBuilds,
    );
    // A group with access to all builds gets every build itself; ASC answers 404 to an explicit add.
    if (g.attributes.hasAccessToAllBuilds) {
      const listed = (await groupBuilds(g.id)).some((b) => b.id === id);
      console.log(
        `${name} has access to all builds: build ${BUILD} ${listed ? "listed" : "not listed yet (re-run read)"}`,
      );
    } else await addToGroup(g.id, name, id);
  } else if (mode === "external") {
    const G = env("DINOBOT_TF_EXTERNAL_GROUP_ID");
    if (!wttFile) throw new Error("external needs the What to Test file");
    const wtt = readFileSync(wttFile, "utf8").trim();
    if (!wtt || wtt.length > 4000)
      throw new Error(`What to Test is ${wtt.length} characters (1-4000)`);
    await addToGroup(G, "the external group", id);
    const locs = (await api("GET", `/v1/builds/${id}/betaBuildLocalizations`)).data;
    for (const l of locs) {
      await api("PATCH", `/v1/betaBuildLocalizations/${l.id}`, {
        data: { type: "betaBuildLocalizations", id: l.id, attributes: { whatsNew: wtt } },
      });
      console.log("set What to Test", l.attributes.locale);
    }
    if (!locs.length) {
      await api("POST", "/v1/betaBuildLocalizations", {
        data: {
          type: "betaBuildLocalizations",
          attributes: { locale: "en-GB", whatsNew: wtt },
          relationships: { build: { data: { type: "builds", id } } },
        },
      });
      console.log("created What to Test en-GB");
    }
    const d = (await api("GET", `/v1/builds/${id}/buildBetaDetail`)).data.attributes;
    const subs = (await api("GET", `/v1/betaAppReviewSubmissions?filter[build]=${id}`)).data;
    if (subs.length)
      console.log(
        "existing submission",
        subs.map((s) => s.id + "/" + s.attributes.betaReviewState).join(","),
      );
    else if (d.externalBuildState === "READY_FOR_BETA_SUBMISSION") {
      const s = (
        await api("POST", "/v1/betaAppReviewSubmissions", {
          data: {
            type: "betaAppReviewSubmissions",
            relationships: { build: { data: { type: "builds", id } } },
          },
        })
      ).data;
      console.log("submitted beta review", s.id, s.attributes.betaReviewState);
    } else console.log("no submission made: external=" + d.externalBuildState);
  } else if (mode === "read") {
    const b = (await api("GET", `/v1/builds/${id}`)).data.attributes;
    console.log(
      `build ${b.version}`,
      b.processingState,
      "encryption=" + b.usesNonExemptEncryption,
      "expired=" + b.expired,
    );
    const d = (await api("GET", `/v1/builds/${id}/buildBetaDetail`)).data.attributes;
    console.log("beta internal=" + d.internalBuildState, "external=" + d.externalBuildState);
    const subs = (await api("GET", `/v1/betaAppReviewSubmissions?filter[build]=${id}`)).data;
    console.log(
      "beta review:",
      subs.map((s) => s.id + "/" + s.attributes.betaReviewState).join(",") || "none",
    );
    const locs = (await api("GET", `/v1/builds/${id}/betaBuildLocalizations`)).data;
    console.log(
      "What to Test:",
      JSON.stringify(locs.map((l) => [l.attributes.locale, l.attributes.whatsNew])),
    );
    for (const g of (await api("GET", `/v1/apps/${APP}/betaGroups`)).data) {
      const a = g.attributes;
      const bs = (await groupBuilds(g.id)).map((x) => x.attributes.version);
      console.log(
        "group",
        g.id,
        a.name,
        "internal=" + a.isInternalGroup,
        "auto=" + a.hasAccessToAllBuilds,
        "public=" + a.publicLinkEnabled,
        a.publicLink,
        "limit=" + (a.publicLinkLimitEnabled ? a.publicLinkLimit : "off"),
        "builds:",
        bs.join(","),
      );
    }
  } else throw new Error(`unknown mode ${mode}`);
} catch (e) {
  console.log("ERROR", e.message);
  process.exitCode = e.status === 403 ? 3 : 1;
}
