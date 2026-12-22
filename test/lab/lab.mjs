#!/usr/bin/env node
// The netem lab: a real daemon (mock engine) and a client in two containers on a private bridge, with
// tc netem on both veths. See README.md.
//
//   node test/lab/lab.mjs journeys [--gate merge|release] [--only J2,J3] [--jobs 4] [--out FILE]
//   node test/lab/lab.mjs bench [--profiles lan,mobile,bad3g] [--connect-runs 8] [--stream-runs 5] [--out FILE]
//
// journeys: TAP on stdout ("ok N - J3 bad3g ..."), exit 1 on any failure. Each journey and profile
//           runs in its own network + daemon + client, in parallel.
// bench:    connect and stream timings and wire bytes per profile -> results.json, then contract C3
//           (budgets.json) over them; exit 1 if a ceiling is broken.
// Needs Docker and the server build: (cd paseo && npm run build:server-deps && npm run build -w @getpaseo/server)
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { randomBytes } from "node:crypto";
import { checkBench, failed as c3Failed } from "./c3.mjs";

const LAB = import.meta.dirname;
const REPO = resolve(LAB, "../..");
const TREE = process.env.LAB_TREE ?? join(REPO, "paseo");
const IMAGE = "dinobot-lab:1";
const PORT = 7771;
const PASSWORD = "lab-password-0123456789";
const NODE_DIR = dirname(dirname(realpathSync(process.execPath)));
const PROFILES = JSON.parse(readFileSync(join(LAB, "profiles.json"), "utf8"));
const BUDGETS = JSON.parse(readFileSync(join(LAB, "budgets.json"), "utf8"));
const RUN = `${process.pid}-${randomBytes(3).toString("hex")}`;
const TMP = join(REPO, `.test-tmp-lab-${RUN}`);
const UIDGID = `${process.getuid()}:${process.getgid()}`;

function docker(args, { allowFail = false, timeout = 0 } = {}) {
  return new Promise((res, rej) => {
    execFile("docker", args, { encoding: "utf8", maxBuffer: 64 << 20, timeout }, (err, stdout, stderr) => {
      if (err && !allowFail) rej(new Error(`docker ${args.slice(0, 3).join(" ")}: ${stderr || err.message}`));
      else res({ ok: !err, stdout, stderr });
    });
  });
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function ensureImage() {
  if ((await docker(["image", "inspect", IMAGE], { allowFail: true })).ok) return;
  await docker(["build", "-q", "-t", IMAGE, join(LAB, "docker")]);
}

function preflight() {
  const entry = join(TREE, "packages/server/dist/scripts/supervisor-entrypoint.js");
  const client = join(TREE, "packages/client/dist/daemon-client.js");
  for (const f of [entry, client])
    if (!existsSync(f)) throw new Error(`missing ${f}: build it first: (cd paseo && npm run build:server-deps && npm run build -w @getpaseo/server)`);
}

// The tc commands that shape a container's eth0 for a profile, and the netem line they leave on the
// root qdisc (link.mjs restores that line after a blackout).
// deterministicLoss (journey option): the profile's random `loss P%` becomes a drop of every
// (100/P)th arriving data packet. Same rate, but every window of a stream loses the same share, so
// two windows of one stream can be compared. With random loss, how many TCP retransmit stalls land
// in a window of 60-140 words is luck, and it decides that window's p90. The drop runs on ingress
// (clsact) on purpose: a drop on the sender's own egress is reported to its TCP stack, which resends
// at once, so it would not behave as loss on the path. Packets of DATA_MIN_IP_BYTES or less are bare
// ACKs (20 B IP + up to 60 B TCP with SACK blocks) and are not counted.
const DATA_MIN_IP_BYTES = 100;
export function shaping(profile, { deterministicLoss = false } = {}) {
  const full = PROFILES[profile].netem;
  const loss = /\bloss (\d+(?:\.\d+)?)%/.exec(full);
  if (!deterministicLoss || !loss) return { netem: full, cmd: `tc qdisc add dev eth0 root netem ${full} limit 10000` };
  const netem = full.replace(loss[0], "").replace(/\s+/g, " ").trim();
  const every = Math.round(100 / Number(loss[1]));
  return {
    netem,
    cmd: `tc qdisc add dev eth0 root netem ${netem} limit 10000 && tc qdisc add dev eth0 clsact && tc filter add dev eth0 ingress basic match "cmp(u16 at 2 layer network gt ${DATA_MIN_IP_BYTES})" action gact pass random determ drop ${every}`,
  };
}

// `docker network create` arguments for one lab's bridge. --internal: the containers reach each other
// and nothing else, so no download (a fresh home's speech models, an update check) can share the
// shaped link with what a journey measures.
export function labNetworkArgs(id, subnet, label = []) {
  return ["network", "create", "--internal", ...label, "--subnet", `${subnet}.0/24`, id];
}

// One isolated lab: its own bridge network, daemon container and (per run) client container.
async function startLab(name, profile, shapeOpts = {}) {
  const id = `dinolab-${RUN}-${name}`.toLowerCase().replace(/[^a-z0-9-]/g, "-");
  const home = join(TMP, name);
  mkdirSync(join(home, ".paseo"), { recursive: true });
  const label = ["--label", `dinolab.run=${RUN}`];
  let subnet = null;
  for (let i = 0; i < 20 && !subnet; i += 1) {
    const s = `10.213.${Math.floor(Math.random() * 250) + 1}`;
    if ((await docker(labNetworkArgs(id, s, label), { allowFail: true })).ok) subnet = s;
  }
  if (!subnet) throw new Error("could not create a lab network");
  const srvIp = `${subnet}.10`;
  const { netem, cmd: shapeCmd } = shaping(profile, shapeOpts);
  await docker([
    "run", "-d", ...label, "--name", `${id}-srv`, "--network", id, "--ip", srvIp, "--cap-add", "NET_ADMIN", "--user", UIDGID,
    "-v", `${NODE_DIR}:/opt/node:ro`, "-v", `${TREE}:${TREE}:ro`, "-v", `${home}:/work/home`,
    "-e", "HOME=/work/home", "-e", "TZ=UTC", "-w", "/work/home",
    "-e", "PASEO_HOME=/work/home/.paseo", "-e", `PASEO_LISTEN=0.0.0.0:${PORT}`, "-e", `PASEO_PASSWORD=${PASSWORD}`,
    "-e", "PASEO_RELAY_ENABLED=false", "-e", "PASEO_MOCK_PROVIDERS=1",
    // A fresh home would start downloading the local speech models (hundreds of MB from GitHub) in
    // the background: their ACKs queue in the daemon's shaped egress ahead of the chat, and the
    // download and unpacking take CPU from the daemon. The network is internal now, but a failing
    // download attempt still costs the daemon work. No journey uses speech.
    "-e", "PASEO_DICTATION_ENABLED=false", "-e", "PASEO_VOICE_MODE_ENABLED=false",
    "-e", "PASEO_DIRECT_E2EE=required", "-e", `PASEO_DIRECT_ENDPOINTS=${srvIp}:${PORT}`,
    // R11: daemon env for rollback runs, e.g. LAB_SRV_ENV=PASEO_UPLOAD_ACKS=0,PASEO_CONSTRAINED_LANES=0
    ...(process.env.LAB_SRV_ENV ?? "").split(",").filter(Boolean).flatMap((kv) => ["-e", kv]),
    IMAGE, "node", join(TREE, "packages/server/dist/scripts/supervisor-entrypoint.js"),
  ]);
  const lab = {
    id, profile, home, srvIp,
    async stop() {
      await docker(["rm", "-f", "-v", `${id}-srv`, `${id}-cli`], { allowFail: true });
      await docker(["network", "rm", id], { allowFail: true });
    },
    // Runs agent/run.mjs in a fresh client container; resolves with its JSON line.
    async client(argv, timeoutMs = 180_000) {
      const r = await docker([
        "run", "--rm", ...label, "--name", `${id}-cli`, "--network", id, "--cap-add", "NET_ADMIN",
        "-v", `${NODE_DIR}:/opt/node:ro`, "-v", `${TREE}:${TREE}:ro`, "-v", `${LAB}:/lab:ro`, "-v", `${home}:/srvhome:ro`,
        "-e", `TREE=${TREE}`, "-e", `SRV=${srvIp}`, "-e", `PORT=${PORT}`, "-e", `PASSWORD=${PASSWORD}`,
        "-e", "DAEMON_KEY_FILE=/srvhome/.paseo/daemon-keypair.json", "-e", `NETEM=${netem}`, "-e", `RUN_ID=${RUN}`,
        // R11: DaemonClient config overrides (JSON) for rollback runs, e.g. {"uploadAcks":false}
        "-e", `LAB_CLIENT_CFG=${process.env.LAB_CLIENT_CFG ?? "{}"}`,
        IMAGE, "bash", "-c", `${shapeCmd} && cd /tmp && exec node /lab/agent/run.mjs "$@"`, "run", ...argv,
      ], { allowFail: true, timeout: timeoutMs });
      const line = r.stdout.trim().split("\n").filter(Boolean).pop();
      try {
        return JSON.parse(line);
      } catch {
        return { ok: false, error: `no result line (exit ${r.ok ? 0 : "non-zero"}): ${(r.stderr || r.stdout).slice(-2000)}` };
      }
    },
  };
  // Ready = the port answers and the daemon key exists.
  const t0 = Date.now();
  for (;;) {
    const probe = await docker(["exec", `${id}-srv`, "bash", "-c", `exec 3<>/dev/tcp/127.0.0.1/${PORT}`], { allowFail: true });
    if (probe.ok && existsSync(join(home, ".paseo/daemon-keypair.json"))) break;
    if (Date.now() - t0 > 60_000) {
      const logs = await docker(["logs", "--tail", "40", `${id}-srv`], { allowFail: true });
      await lab.stop();
      throw new Error(`daemon did not come up in 60 s:\n${logs.stdout}${logs.stderr}`);
    }
    await sleep(250);
  }
  await docker(["exec", "-u", "0", `${id}-srv`, "bash", "-c", shapeCmd]);
  return lab;
}

async function pool(items, jobs, fn) {
  const results = Array.from({ length: items.length });
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(jobs, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        results[i] = await fn(items[i], i);
      }
    }),
  );
  return results;
}

async function cleanupAll() {
  const ids = (await docker(["ps", "-aq", "--filter", `label=dinolab.run=${RUN}`], { allowFail: true })).stdout.trim().split("\n").filter(Boolean);
  if (ids.length) await docker(["rm", "-f", "-v", ...ids], { allowFail: true });
  const nets = (await docker(["network", "ls", "-q", "--filter", `label=dinolab.run=${RUN}`], { allowFail: true })).stdout.trim().split("\n").filter(Boolean);
  for (const n of nets) await docker(["network", "rm", n], { allowFail: true });
  rmSync(TMP, { recursive: true, force: true });
}

function opt(argv, name, dflt) {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? argv[i + 1] : dflt;
}

export async function loadJourneys() {
  const dir = join(LAB, "journeys");
  const files = readdirSync(dir).filter((f) => /^j\d+-.*\.mjs$/.test(f)).sort((a, b) => parseInt(a.slice(1)) - parseInt(b.slice(1)));
  const out = [];
  for (const file of files) out.push({ file, ...(await import(pathToFileURL(join(dir, file)).href)).default });
  return out;
}

async function journeys(argv) {
  const gate = opt(argv, "gate", "merge");
  const only = opt(argv, "only", "")?.split(",").filter(Boolean);
  const jobs = Number(opt(argv, "jobs", process.env.LAB_JOBS ?? 4));
  const all = await loadJourneys();
  const picked = all.filter((j) => (only.length ? only.includes(j.id) : gate === "release" || j.gate === "merge"));
  const cases = picked.flatMap((j) => j.profiles.map((profile) => ({ j, profile })));
  const t0 = Date.now();
  console.log(`TAP version 13\n1..${cases.length}`);
  const toRun = cases.filter((c) => !c.j.skip);
  if (toRun.length) {
    preflight();
    await ensureImage();
  }
  let n = 0;
  let bad = 0;
  const results = [];
  const report = (c, r) => {
    n += 1;
    const name = `${c.j.id} ${c.profile} - ${c.j.title}`;
    if (c.j.skip) console.log(`ok ${n} - ${name} # SKIP ${c.j.skip}`);
    else if (r.ok) console.log(`ok ${n} - ${name} # ${r.ms} ms ${JSON.stringify(r.metrics)}`);
    else {
      bad += 1;
      console.log(`not ok ${n} - ${name}`);
      for (const f of r.failures ?? [r.error]) console.log(`  # ${String(f).split("\n").join("\n  # ")}`);
      if (r.metrics) console.log(`  # metrics ${JSON.stringify(r.metrics)}`);
    }
    results.push({ id: c.j.id, profile: c.profile, skip: c.j.skip ?? null, ...r });
  };
  for (const c of cases.filter((c) => c.j.skip)) report(c, {});
  await pool(toRun, jobs, async (c) => {
    let lab = null;
    let r;
    try {
      lab = await startLab(`${c.j.id}-${c.profile}`, c.profile, { deterministicLoss: c.j.deterministicLoss === true });
      if (c.j.trials) {
        // A journey with `trials` runs that many client runs on this lab and gates on its verdict().
        const trials = [];
        for (let i = 0; i < c.j.trials; i++) trials.push(await lab.client(["journey", c.j.file, c.profile]));
        r = { ...c.j.verdict(trials, c.profile), ms: trials.reduce((t, x) => t + (x.ms ?? 0), 0) };
      } else {
        r = await lab.client(["journey", c.j.file, c.profile]);
      }
    } catch (e) {
      r = { ok: false, error: String(e?.message ?? e) };
    } finally {
      await lab?.stop();
    }
    report(c, r);
  });
  const wall = Date.now() - t0;
  console.log(`# ${n - bad}/${n} ok, wall ${(wall / 1000).toFixed(1)} s`);
  const outFile = opt(argv, "out", null);
  if (outFile) writeFileSync(outFile, JSON.stringify({ kind: "journeys", gate, wallMs: wall, results }, null, 2) + "\n");
  return bad ? 1 : 0;
}

const median = (a) => {
  const s = [...a].sort((x, y) => x - y);
  return s.length ? (s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2) : null;
};
const summ = (rows, key) => {
  const v = rows.map((r) => r[key]).filter((x) => typeof x === "number");
  return v.length ? { median: Math.round(median(v)), min: Math.round(Math.min(...v)), max: Math.round(Math.max(...v)) } : null;
};

async function bench(argv) {
  const profiles = opt(argv, "profiles", "lan,mobile,bad3g").split(",");
  const connectRuns = Number(opt(argv, "connect-runs", 8));
  const streamRuns = Number(opt(argv, "stream-runs", 5));
  const outFile = opt(argv, "out", join(process.cwd(), "results.json"));
  preflight();
  await ensureImage();
  const t0 = Date.now();
  const per = await pool(profiles, profiles.length, async (profile) => {
    const lab = await startLab(`bench-${profile}`, profile);
    try {
      const connect = [];
      const stream = [];
      for (let i = 0; i < connectRuns; i += 1) connect.push(await lab.client(["bench", "connect", profile]));
      for (let i = 0; i < streamRuns; i += 1) stream.push(await lab.client(["bench", "stream", profile], 200_000));
      console.error(`[lab] ${profile}: ${connect.filter((r) => r.ok).length}/${connectRuns} connect, ${stream.filter((r) => r.ok).length}/${streamRuns} stream ok`);
      return { profile, connect, stream };
    } finally {
      await lab.stop();
    }
  });
  const results = {
    kind: "bench",
    version: 1,
    commit: await gitHead(),
    startedAt: new Date(t0).toISOString(),
    wallMs: Date.now() - t0,
    profiles: {},
  };
  for (const { profile, connect, stream } of per) {
    const okC = connect.filter((r) => r.ok);
    const okS = stream.filter((r) => r.ok);
    results.profiles[profile] = {
      netem: PROFILES[profile].netem,
      connect: { runs: connect.length, ok: okC.length, ms: summ(okC, "connectMs"), rxBytes: summ(okC, "rx"), txBytes: summ(okC, "tx") },
      stream: { runs: stream.length, ok: okS.length, firstTokenMs: summ(okS, "firstDeltaMs"), doneMs: summ(okS, "doneMs"), deltaEvents: summ(okS, "deltaEvents"), rxBytes: summ(okS, "rx"), txBytes: summ(okS, "tx") },
      errors: [...connect, ...stream].filter((r) => !r.ok).map((r) => r.error?.slice(0, 500)),
      raw: { connect, stream },
    };
  }
  results.c3 = checkBench(results, BUDGETS);
  writeFileSync(outFile, JSON.stringify(results, null, 2) + "\n");
  printBench(results);
  console.log(`results: ${outFile}`);
  const failed = c3Failed(results.c3).length + Object.values(results.profiles).reduce((a, p) => a + p.errors.length, 0);
  return failed ? 1 : 0;
}

function printBench(r) {
  console.log("| profile | connect median ms (min-max) | rx/tx B | first token ms | done ms | stream rx/tx B |");
  console.log("|---|---|---|---|---|---|");
  for (const [p, v] of Object.entries(r.profiles)) {
    const c = v.connect, s = v.stream;
    console.log(`| ${p} | ${c.ms?.median} (${c.ms?.min}-${c.ms?.max}) | ${c.rxBytes?.median} / ${c.txBytes?.median} | ${s.firstTokenMs?.median} (${s.firstTokenMs?.min}-${s.firstTokenMs?.max}) | ${s.doneMs?.median} | ${s.rxBytes?.median} / ${s.txBytes?.median} |`);
  }
  console.log("\nC3:");
  for (const c of r.c3) console.log(`  ${c.status.padEnd(6)} ${c.key}: ${c.value} (ceiling ${c.ceiling}${c.target != null ? `, target ${c.target}` : ""})`);
}

function gitHead() {
  return new Promise((res) => execFile("git", ["-C", REPO, "rev-parse", "--short=10", "HEAD"], (e, o) => res(e ? null : o.trim())));
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [cmd, ...argv] = process.argv.slice(2);
  const onSig = () => cleanupAll().finally(() => process.exit(130));
  process.on("SIGINT", onSig);
  process.on("SIGTERM", onSig);
  let code = 2;
  try {
    if (cmd === "journeys") code = await journeys(argv);
    else if (cmd === "bench") code = await bench(argv);
    else console.error("usage: lab.mjs journeys|bench [options] (see the header of this file)");
  } catch (e) {
    console.error(String(e?.stack ?? e));
    code = 1;
  } finally {
    await cleanupAll();
  }
  process.exit(code);
}
