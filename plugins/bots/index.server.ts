import { homedir } from "node:os";
import { dataDeleteRpc, dataExportRpc, dataSummaryRpc } from "./shared/data-rpc";
import { DataHost } from "./server/data-host";
import { join } from "node:path";
import { botsRoot } from "./server/data-root.mjs";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { BotsService, DaemonLists, LIST_CHANGE_EVENTS, setClaudeCodeReady, setDefaultChatModel, type BotsPaseo } from "./server/bots";
import { DmsService, type DmsPaseo } from "./server/dms";
import { WorkersService, defaultRegistryPath, defaultWorkersRoot, herdrCli } from "./server/workers";
import { herdrErrorReader } from "./server/worker-errors";
import {
  HerdrEventWatch,
  NOTIFY_SENDER,
  WorkerNotifier,
  WorkerNotifyService,
  defaultNoticesPath,
  herdrPaneReader,
  herdrSocketPath,
  legacyStallsPath,
  mtimeOf,
} from "./server/worker-notify";
import { botDmSender } from "./server/bot-dm-send";
import { Extensions } from "./server/extensions";
import { HerdrInstance } from "./server/herdr-instance";
import { CcHost } from "./server/cc/engine";
import { CcModels } from "./server/cc/models";
import { CLAUDE_CODE_ENV, HOST_SETTINGS_ENV } from "pi-optchat/api";
import { LatestSonnet, useLatestSonnet } from "./server/cc/latest-sonnet";
import { ClaudeHelper } from "./server/cc/claude-helper";
import { ViewCacheShim } from "./server/cc/view-cache";
import { CcLauncher, ccModsDir, claudeLogin, claudePlanReady, claudeSignedIn, resetClaudeAuthCache } from "./server/cc/launch";
import { setWorkerDefault, workerDefault } from "./server/worker-default";
import { pluginSkillsDirFor } from "./server/cc/skills";
import { CC_PROVIDER, createCcProvider } from "./server/cc/provider";
import { CcRuntimes } from "./server/cc/runtime";
import { SdkRuntime } from "./server/cc/sdk-runtime";
import { createCcUsageSource } from "./server/cc/usage-source";
import { AgyHost } from "./server/agy/engine";
import { engineIdleMs, IdleStop } from "./server/engine/idle";
import { createAgyProvider } from "./server/agy/provider";
import { createAgyUsageSource } from "./server/agy/usage-source";
import { findAgy } from "./server/agy/cli";
import { CodexHost } from "./server/codex/engine";
import { createCodexProvider } from "./server/codex/provider";
import { createCodexUsageSource } from "./server/codex/usage-source";
import { findCodex } from "./server/codex/cli";
import { BotPrompts, onPath } from "./server/bot-prompt";
import { stripProfiles } from "./server/bot-dm-block";
import { botEnv, loadSettings, readSettingsAt, settingsPath, writeRoomFullTools } from "./server/settings";
import { isUserParty, setUserName } from "./shared/party";
import { PushSlotNotifier, SLOT_SENDER, TICK_MS } from "./server/push-slot-notify";
import { httpPush } from "./server/apns-push";
import { dmsReplyRpc, dmsSendNowRpc, dmsSummaryRpc, dmsThreadRpc, dmsThreadsRpc } from "./shared/dm-rpc";
import { DmTurnsService, TIMELINE_TAIL } from "./server/dm-turns";
import { botsListRpc, botsNewChatRpc, botsOpenRpc, botsQuietRpc } from "./shared/rpc";
import { botsWorkersRpc, workersSettingsRpc, workersSettingsSetRpc } from "./shared/workers-rpc";
import { botsAvatarRpc, botsPreviewsRpc } from "./shared/home-rpc";
import { dmPreview, latestPreview, newestTime, PreviewsService } from "./server/previews";
import { AvatarsService, avatarAnswer, withAvatarHashes } from "./server/avatars";
import { avatarJsonHash, packGzip } from "./server/avatar-store";
import { AVATAR_PACK_JSON, AVATAR_PACK_VERSION } from "./shared/avatar";
import { botsAvatarJsonRpc, botsAvatarPackRpc, botsAvatarPackVersionRpc, botsAvatarSaveRpc } from "./shared/avatar-rpc";
import { quotaRpc } from "./shared/quota-rpc";
import { botsTimersRpc, botsTimersSetRpc } from "./shared/timers-rpc";
import { setTimerPaused, timersAnswer } from "./server/systemd-timers";
import { ScheduleFiles } from "./server/schedules/store";
import { BotScheduler } from "./server/schedules/scheduler";
import { schedulerRefusal } from "./server/schedules/owner";
import { importBots, importHeld, ImportOwner, importProvider, importStarter } from "./server/import-owner";
import { SYSTEM_LINE_KIND, SYSTEM_LINE_VERSION } from "./shared/system-line";
import { schedulerMode } from "./server/schedules/cli";
import { setPaused as setSchedulePaused, withScheduleRows } from "./server/schedules/rows";
import { ulid } from "./server/bot-dm-send";
import { INTRO_PROMPT } from "./shared/templates";
import { botsRevRpc, type PushKind } from "./shared/push-rpc";
import { BotsPush, type Emit } from "./server/push";
import { BusyFeed, WeeklyGate } from "./server/live-activity";
import { GroupsFile } from "./server/rooms/groups";
import { roomsRoot } from "./server/rooms/ledger";
import { ledgerPath, readRecords } from "./server/ledger-write";
import type { DmMessage, DmStatus } from "./shared/dm-schema";
import { CHECK_MS as ROOMS_CHECK_MS, procMemAvailable, RoomSessions, type RoomsPaseo } from "./server/rooms/sessions";
import { RoomsService } from "./server/rooms/service";
import { BotFiles, HomeStateFile, defaultPiAgentDir, piSignIns } from "./server/manage";
import { createGroup, renameGroup } from "./server/rooms/groups";
import { groupIdFor } from "./shared/manage";
import {
  botsAgentsMdRpc,
  botsCompactorRpc,
  botsCreateRpc,
  botsDeleteRpc,
  botsSetCompactorRpc,
  botsUpdateRpc,
  botsChatRpc,
  botsSetChatRpc,
  homeArchiveRpc,
  homePinRpc,
  homeStateRpc,
  roomsCreateRpc,
  roomsRenameRpc,
} from "./shared/manage-rpc";
import { Onboarding } from "./server/onboarding";
import { engineChanges } from "./shared/engine-menu";
import {
  setupApplyRpc,
  setupImportScanRpc,
  setupModelsRpc,
  signinCancelRpc,
  signinOptionsRpc,
  signinStartRpc,
  signinStatusRpc,
  signinSubmitRpc,
} from "./shared/onboarding-rpc";
import { enginesClaudeLogoutRpc, enginesPiSignOutRpc, enginesStatusRpc } from "./shared/engines-rpc";
import { providerInstallRpc, providerInstallStatusRpc, providerListRpc, providerRemoveRpc } from "./shared/provider-rpc";
import {
  ROOMS_EVENT,
  roomsBotPostRpc,
  roomsBotReadRpc,
  roomsListRpc,
  roomsPostRpc,
  roomsSendNowRpc,
  roomsSetMembersRpc,
  roomsSettingsRpc,
  roomsSettingsSetRpc,
  roomsThreadRpc,
} from "./shared/rooms/rpc";
import { isOptChatProvider, PI_PROVIDER } from "./shared/engines";
import { createLimitsHost } from "./server/limits-host";
import { syncPiFollow } from "./server/pi-follow";

export default function contribute(server: PluginServerContext) {
  // DINOBOT_HOME/data/bots (server/data-root.mjs: the one place that resolves data paths).
  const root = botsRoot(process.env);
  // Host settings (<root>/.settings.json): user name and aliases, escalation bot, default model,
  // herdr instance, add-ons. Read once; a plugin reload picks up changes.
  const settings = loadSettings(process.env);
  setUserName(settings.user.name);
  setDefaultChatModel(
    settings.models.bots ? `${settings.models.bots.provider}/${settings.models.bots.model}` : settings.defaultModel,
    settings.models.bots?.thinking ?? null,
  );
  // "Use my pi's models" (engines.pi.useMyModels): DinoBot's pi dir follows the user's pi (server/pi-follow.ts).
  void syncPiFollow(process.env, (line) => console.warn(line));
  // Private or optional add-ons (usage source, stall watcher, …): none in the public build.
  const extensions = new Extensions({ settings, server });
  extensions.load();
  // Workers run in the plugin's own herdr instance unless the settings pick the user's server.
  const herdr = HerdrInstance.fromSettings(settings);
  void herdr.ready();
  // Rate-limit auto-resume (server/limits.ts): bots and workers a 429 stopped are resumed when the limit resets.
  // Rollback: DINOBOT_AUTO_RESUME=0 and a restart (nothing recorded, resumed or shown).
  let ccUsage: ReturnType<typeof createCcUsageSource> | null = null;
  let codexUsage: ReturnType<typeof createCodexUsageSource> | null = null;
  const limitsHost = createLimitsHost({
    env: process.env,
    botsRoot: root,
    herdrEnv: () => herdr.env,
    registryPath: defaultRegistryPath(),
    proxyReport: extensions.hasQuota() ? () => extensions.report() : undefined,
    ccReport: (bot) => (ccUsage ? ccUsage.fetch({ bot }) : Promise.reject(new Error("no usage source"))),
    codexReport: (bot) => (codexUsage ? codexUsage.fetch({ bot }) : Promise.reject(new Error("no usage source"))),
    log: (line) => console.warn(`[bots] ${line}`),
  });
  limitsHost?.limits.start();

  // Bots on Claude Code (provider optchat-cc): OptChat memory here, the TUI in herdr (server/cc/). A host with no pi
  // model chosen and a Claude plan login starts new bot chats there.
  setClaudeCodeReady(() => claudePlanReady(process.env));
  // A bot's profile has one holder: an engine switch (Claude Code <-> Antigravity <-> Codex) lets the other hosts' idle engines go.
  let agyHost: AgyHost | null = null;
  let codexHost: CodexHost | null = null;
  const ccHost = new CcHost(join(root, ".cc"), async (bot) => {
    await agyHost?.releaseIdle(bot);
    await codexHost?.releaseIdle(bot);
  });
  // Engine idle-stop (server/engine/idle.ts): an idle bot's Claude Code, agy or codex stops after DINOBOT_ENGINE_IDLE_MINUTES
  // (default 15) and starts again with its next message. Rollback: DINOBOT_ENGINE_IDLE_MINUTES=never and a restart.
  const idle = new IdleStop({ idleMs: engineIdleMs(process.env), note: (line) => console.warn(line) });
  agyHost = new AgyHost(
    join(root, ".agy"),
    async (bot) => {
      await ccHost.releaseIdle(bot);
      await codexHost?.releaseIdle(bot);
    },
    idle,
  );
  codexHost = new CodexHost(
    join(root, ".codex"),
    async (bot) => {
      await ccHost.releaseIdle(bot);
      await agyHost?.releaseIdle(bot);
    },
    idle,
  );
  // Cache marks in the view for bots that ask (cc.viewCache / DINOBOT_CC_VIEW_CACHE=1): started on the first one; off by default.
  const viewCache = new ViewCacheShim({ stateDir: join(root, ".cc"), warn: (line) => console.warn(line) });
  const ccMods = ccModsDir(process.env);
  // "The newest Sonnet" as an exact id (server/cc/latest-sonnet.ts), asked for when a summary or a settings screen needs it.
  const latest = new LatestSonnet({ file: join(root, ".claude-models.json"), warn: (line) => console.warn(`[bots] ${line}`) });
  useLatestSonnet(latest);
  // Where pi chats read the host's compaction model, for a profile that names none.
  const hostSettings = settingsPath({ ...process.env, PASEO_BOTS_ROOT: root });
  // pi bots' Claude summaries run on Claude Code too: pi-optchat asks for them on this socket (server/cc/claude-helper.ts).
  const claudeHelper = new ClaudeHelper({
    botsRoot: root,
    optchatHome: process.env.OPTCHAT_HOME ?? join(homedir(), ".optchat"),
    env: () => process.env,
    warn: (line) => console.warn(line),
  });
  // Each bot's Claude Code runs on the Claude Agent SDK in this daemon (the default) or as the TUI in herdr: cc.runtime
  // in its .bot.json, else DINOBOT_CC_RUNTIME (server/cc/runtime.ts). Rollback: DINOBOT_CC_RUNTIME=tui and a restart.
  const ccRuntimes = new CcRuntimes(
    new CcLauncher({
      herdrEnv: () => herdr.env,
      herdrBin: process.env.PASEO_BOTS_HERDR,
      script: join(ccMods, "start-bot.sh"),
      viewCache,
    }),
    new SdkRuntime({ script: join(ccMods, "start-bot.sh"), viewCache, warn: (line) => console.warn(line) }),
  );
  server.registerProvider(
    createCcProvider({
      host: ccHost,
      launcher: ccRuntimes,
      idle,
      skillsDir: pluginSkillsDirFor(ccMods),
      botsRoot: root,
      optchatHome: process.env.OPTCHAT_HOME ?? join(homedir(), ".optchat"),
      warn: (message) => console.warn(message),
      onTurnEnd: limitsHost ? (bot, e) => limitsHost.engineTurnEnd("claude-code", bot, e) : undefined,
    }),
  );
  // Plan usage cards (5-hour, weekly) for those bots, from the windows their Claude Code reports (server/cc/usage-source.ts).
  // Paseo finds them through the plugin session's usage scope (daemon: PluginAgentSession.usageSession()).
  ccUsage = createCcUsageSource({ botsRoot: root, botDir: (bot) => ccHost.botDir(bot), provider: CC_PROVIDER });
  server.registerUsageSource(ccUsage);
  // Bots on Antigravity (provider optchat-agy): OptChat memory here, turns through `agy acp` (server/agy/), the owner's
  // own agy sign-in. The quota card refreshes only on the owner's refresh (server/agy/usage-source.ts).
  server.registerProvider(
    createAgyProvider({
      host: agyHost,
      skillsDir: pluginSkillsDirFor(ccMods),
      botsRoot: root,
      optchatHome: process.env.OPTCHAT_HOME ?? join(homedir(), ".optchat"),
      warn: (message) => console.warn(message),
      onTurnEnd: limitsHost ? (bot, e) => limitsHost.engineTurnEnd("agy", bot, e) : undefined,
    }),
  );
  server.registerUsageSource(createAgyUsageSource({ botsRoot: root }));
  // Bots on OpenAI Codex (provider optchat-codex): OptChat memory here, one persistent thread per bot through
  // `codex app-server --stdio` (server/codex/), using the owner's own Codex sign-in.
  server.registerProvider(
    createCodexProvider({
      host: codexHost,
      skillsDir: pluginSkillsDirFor(ccMods),
      botsRoot: root,
      optchatHome: process.env.OPTCHAT_HOME ?? join(homedir(), ".optchat"),
      warn: (message) => console.warn(message),
      onTurnEnd: limitsHost ? (bot, e) => limitsHost.engineTurnEnd("codex", bot, e) : undefined,
    }),
  );
  codexUsage = createCodexUsageSource({ botsRoot: root, botDir: (bot) => codexHost!.botDir(bot) });
  server.registerUsageSource(codexUsage);
  // Project and agent lists: listed once, then followed through the daemon's lifecycle hooks with a
  // full resync every LISTS_RESYNC_MS (server/bots.ts DaemonLists). Without hooks every read lists.
  const lists = new DaemonLists();
  const service = new BotsService(root, lists);
  // PaseoApi is structurally wider than the slices the services need.
  const sdk = (paseo: unknown) => paseo as BotsPaseo;

  // Bots-home data is pushed when it changes on hosts that can (server.emit, Paseo plugin events);
  // apps then stop polling it. The plugin process has one Paseo API: the watch loop borrows the
  // one the last call came with. Older hosts have no emit: the apps keep polling.
  const emit: Emit | undefined = server.emit?.bind(server);
  let lastApi: BotsPaseo | null = null;
  const push = new BotsPush(emit, {
    previews: () => withApi(previewsFor),
    workers: () => withApi(workersFor),
    quiet: () => withApi(quietFor),
    // Local ledger reads only, no Paseo API needed.
    dms: () => dms.summaryWithStamp(),
  });
  const withApi = <T>(compute: (api: BotsPaseo) => Promise<T>): Promise<T> => {
    if (!lastApi) return Promise.reject(new Error("no Paseo API yet"));
    return compute(lastApi);
  };
  const answer = async <T>(kind: PushKind, paseo: unknown, compute: (api: BotsPaseo) => Promise<T>) => {
    lastApi = sdk(paseo);
    push.touch();
    busyFeed.touch(lastApi);
    const result = await compute(lastApi);
    push.publish(kind, result);
    return result;
  };
  server.handle(botsRevRpc, (_input, { paseo }) => {
    lastApi = sdk(paseo);
    push.touch();
    busyFeed.touch(lastApi);
    return { push: push.pushes, revs: push.revisions() };
  });
  const avatars = new AvatarsService();
  server.handle(botsListRpc, async (_input, { paseo }) => ({
    bots: (await withAvatarHashes(await service.list(sdk(paseo)), avatars)).map((bot) => {
      const pausedUntil = limitsHost?.pausedBot(bot.id);
      return pausedUntil ? { ...bot, pausedUntil } : bot;
    }),
    avatarPackVersion: AVATAR_PACK_VERSION,
  }));
  // Keep-live labels (chat-prefetch): backfilled on the first call after start, then at most once
  // a minute from the home poll and right after a chat changes.
  let keepLiveAt = 0;
  const syncKeepLive = (paseo: unknown, force = false) => {
    if (!force && Date.now() - keepLiveAt < 60_000) return;
    keepLiveAt = Date.now();
    void service.syncKeepLive(sdk(paseo)).catch(() => {});
  };
  server.handle(botsOpenRpc, async ({ botId }, { paseo }) => {
    const result = await service.open(botId, sdk(paseo));
    syncKeepLive(paseo, result.created);
    return result;
  });
  server.handle(botsNewChatRpc, async ({ botId }, { paseo }) => {
    const result = await service.newChat(botId, sdk(paseo));
    syncKeepLive(paseo, true);
    return result;
  });

  // Herdr workers each bot is waiting on: launch registry (bot-worker add) + `herdr agent list`.
  const workers = new WorkersService({ env: herdr.env });
  const workersFor = async (api: BotsPaseo) => {
    const { bots, ownerOf } = await service.listWithOwners(api);
    const result = await workers.byBot(bots, ownerOf);
    if (limitsHost) {
      for (const row of result.bots)
        row.workers = row.workers.map((w) => {
          const pausedUntil = limitsHost.pausedWorker(w.worker);
          return pausedUntil ? { ...w, pausedUntil } : w;
        });
    }
    // Add-ons see each read (e.g. a stall watcher that DMs a bot about a stalled worker).
    extensions.workers(result.bots);
    return result;
  };
  server.handle(botsWorkersRpc, (_input, { paseo }) => answer("workers", paseo, workersFor));

  // iPhone Live Activity of busy bots (server/live-activity.ts), sent by the paseo-apns add-on. Runs
  // with no app connected: a turn start (daemon lifecycle hook) brings the Paseo API and a check.
  // Workers are read without the add-ons' listeners, so no app-less stall DMs start from here.
  // Own WorkersService: herdr read on every check, not through the bots home's 4 s cache.
  const busyWorkers = new WorkersService({ cacheMs: 0, env: herdr.env });
  // Stalled bots drop off when the usage source's weekly window is used up (read only while one is
  // stalled, 60 s cache). Only with an add-on that reads usage; otherwise they always show.
  const weekly = new WeeklyGate(() => extensions.report());
  const busyFeed = new BusyFeed({
    weeklyFull: extensions.hasQuota() ? () => weekly.full() : undefined,
    read: async (api) => {
      const { bots, chats, ownerOf } = await service.snapshot(api);
      const result = await busyWorkers.byBot(bots, ownerOf);
      return { bots, chats, workers: result.bots };
    },
    onError: () => {},
  });
  const on = server.on.bind(server);
  try {
    for (const name of LIST_CHANGE_EVENTS) on(name, () => lists.changed());
    lists.watch();
  } catch {
    // A daemon that does not know one of these events: keep listing on every read.
  }
  on("agent.turn_started", (event, { paseo }) => busyFeed.turnStarted(sdk(paseo), event.agent.id));

  // Rows: hide "New reply" when only bot DMs started the turns behind it (decision 2026-10-08).
  const dmTurns = new DmTurnsService();
  const quietFor = async (api: BotsPaseo) => {
    const chats = await service.chats(api);
    const agentIds = await dmTurns.quiet(chats, async (id) => {
      const timeline = api.agents.ref(id).timeline;
      if (!timeline) throw new Error("timeline not available");
      return timeline.refetch({ direction: "tail", limit: TIMELINE_TAIL, projection: "projected" });
    });
    return { agentIds };
  };
  server.handle(botsQuietRpc, (_input, { paseo }) => answer("quiet", paseo, quietFor));

  // DMs: reads ~/bots/<bot>/dm/*.jsonl (written by bot-dm); writes only the user's replies. A plain
  // read-only view: no read state, no unread counts (the DMs are not addressed to the user).
  // Pushed as the `dms` kind: the summary with a stamp of every thread view, so apps refetch an open
  // thread only when it changed instead of polling it. Any DM call keeps the watch loop's lease.
  const dms = new DmsService({
    root,
    openChat: (botId, paseo) => service.open(botId, sdk(paseo)),
  });
  const publishDms = async () => {
    const result = await dms.summaryWithStamp();
    push.publish("dms", result);
    return result;
  };
  server.handle(dmsSummaryRpc, () => {
    push.touch();
    return publishDms();
  });
  server.handle(dmsThreadsRpc, ({ botId }) => {
    push.touch();
    return dms.threads(botId);
  });
  server.handle(dmsThreadRpc, ({ botId, threadId, messageId }) => {
    push.touch();
    return dms.thread(botId, { threadId, messageId });
  });
  server.handle(dmsReplyRpc, async ({ botId, threadId, text, now }, { paseo }) => {
    const result = await dms.reply(botId, threadId, text, paseo as unknown as DmsPaseo, { now });
    // Other devices see the reply now rather than at the next watch tick.
    void publishDms().catch(() => {});
    return result;
  });
  server.handle(dmsSendNowRpc, ({ botId, messageId }, { paseo }) => dms.sendNow(botId, messageId, paseo as unknown as DmsPaseo));

  // Phone home (layout A): one-line previews (last reply or sent DM) and the latest turn's start.
  const previews = new PreviewsService();
  const previewsFor = async (api: BotsPaseo) => {
    syncKeepLive(api);
    const rows = await service.botChats(api);
    const names = new Map(rows.map(({ bot }) => [bot.id, bot.name]));
    const nameOf = (party: string) =>
      isUserParty(party)
        ? "You"
        : party.startsWith("worker:schedule.")
          ? `schedule ${party.slice("worker:schedule.".length)}`
          : party.startsWith("worker:")
            ? `worker ${party.slice(7)}`
            : (names.get(party) ?? party);
    const out = await Promise.all(
      rows.map(async ({ bot, chat }) => {
        const fromChat = chat
          ? await previews.forChat(chat, async (id, limit) => {
              const timeline = api.agents.ref(id).timeline;
              if (!timeline) throw new Error("timeline not available");
              return timeline.refetch({ direction: "tail", limit, projection: "projected" });
            })
          : { preview: null, turnStartedAt: null, messageAt: null };
        let dm = null;
        let dmAt: string | null = null;
        try {
          const sent = await dms.latestOutgoing(bot.id);
          dm = sent ? dmPreview(sent, nameOf) : null;
          dmAt = await dms.latestAt(bot.id);
        } catch {
          dm = null;
        }
        const preview = latestPreview(fromChat.preview, dm);
        return {
          botId: bot.id,
          preview,
          turnStartedAt: fromChat.turnStartedAt,
          activityAt: newestTime(fromChat.messageAt, dmAt, preview?.ts),
        };
      }),
    );
    previews.retain(rows.flatMap(({ chat }) => (chat ? [chat.id] : [])));
    return { bots: out };
  };
  server.handle(botsPreviewsRpc, (_input, { paseo }) => answer("previews", paseo, previewsFor));

  // A designed avatar (avatar.json) sends the render of the size asked for; a plain avatar.png as before.
  // format "json" (AV4): the avatar.json itself (~300 B) when the phone can draw it; else the PNG as asked.
  server.handle(botsAvatarRpc, async ({ botId, size, format }, { paseo }) => {
    const bot = (await service.list(sdk(paseo))).find((candidate) => candidate.id === botId);
    return avatarAnswer(avatars, bot, { size, format });
  });
  // Rate-limit card's "Resets …": the add-on's usage source, if any (none in the public build).
  server.handle(quotaRpc, () => extensions.quota());
  // Bot schedules (L11): run in the daemon by server/schedules, not by systemd timers, so they work
  // the same on Linux and macOS. DINOBOT_SCHEDULER=systemd (one release, rollback) leaves them
  // unrun and the Schedules screen shows systemd timers only, as before; `bot-schedule migrate
  // --undo` gives migrated timers back to systemd.
  // SO2: a lab or test daemon (own PASEO_HOME, no DINOBOT_HOME) would fall back to the real
  // ~/.dinobot and run its schedules with the lab's environment; it runs none (said once). Among
  // daemons that may run them, BotScheduler's owner lock lets only one do it. A refused daemon
  // also leaves those schedules off its Schedules screen (no pausing the real ones from a lab).
  const scheduleFiles = new ScheduleFiles(process.env);
  const refused = schedulerMode(process.env) === "in-service" ? schedulerRefusal(process.env) : null;
  if (refused) console.warn(`[bots] [schedules] not running schedules: ${refused}`);
  const inService = schedulerMode(process.env) === "in-service" && !refused;
  const scheduler = inService
    ? new BotScheduler({
        files: scheduleFiles,
        notify: ({ to, from, text }) => botDmSender(process.env, { from, kind: "info" })({ to, id: ulid(), text }),
        fallbackNotify: settings.escalation,
        log: (line) => console.warn(`[bots] ${line}`),
      })
    : null;
  scheduler?.start();
  // No systemd on macOS: the list is the in-service schedules alone, with no error line.
  const systemdTimers = (includeAll?: boolean) =>
    process.platform === "linux" ? timersAnswer(undefined, { includeAll }) : Promise.resolve({ timers: [], error: null });
  // Schedules screen: in-service schedules plus the host's systemd user timers (system ones only
  // with includeAll, the app's "Show all"); pause/resume either (unit name; systemctl --user).
  server.handle(botsTimersRpc, async ({ includeAll }) => {
    const answer = await systemdTimers(includeAll);
    return inService ? withScheduleRows(answer, scheduleFiles) : answer;
  });
  server.handle(botsTimersSetRpc, async ({ unit, paused, includeAll }) => {
    if (inService && setSchedulePaused(scheduleFiles, unit, paused)) {
      scheduler?.poke();
      return withScheduleRows(await systemdTimers(includeAll), scheduleFiles);
    }
    const answer = await setTimerPaused(unit, paused, undefined, { includeAll });
    return inService ? withScheduleRows(answer, scheduleFiles) : answer;
  });

  // Onboarding on the phone (DinoBot): sign-in, models, optional import. pi does the work.
  // "Choose models" lists Claude Code's models too when it is signed in (v0.1.12: the Claude-Code-only setup loop).
  const setupCcModels = new CcModels({ warn: (line) => console.warn(`[bots] ${line}`) });
  const onboarding = new Onboarding(settings, root, process.env, {
    claudeCode: async (refresh) => {
      if (refresh) resetClaudeAuthCache(); // right after the phone's Claude login: no minute-old "not logged in"
      const login = await claudeLogin(process.env);
      return login.loggedIn ? { models: await setupCcModels.list(undefined, process.env), plan: login.plan } : null;
    },
  });
  // DinoBot: load the host module now, not at the first sign-in RPC; it runs the daemon's sweep of
  // a stale pairing QR picture (lib/qr.mjs startQrSweep). A plain Paseo host has none: no-op.
  void onboarding.host().catch(() => null);
  server.handle(signinOptionsRpc, () => onboarding.options());
  server.handle(signinStartRpc, async (input) => (await onboarding.need()).start(input) as never);
  server.handle(signinSubmitRpc, async (input) => (await onboarding.need()).submit(input) as never);
  server.handle(signinStatusRpc, async (input) => (await onboarding.need()).status(input) as never);
  server.handle(signinCancelRpc, async (input) => (await onboarding.need()).cancel(input) as never);
  server.handle(setupModelsRpc, ({ refresh }) => onboarding.models(refresh) as never);
  server.handle(setupImportScanRpc, () => onboarding.importScan() as never);
  server.handle(setupApplyRpc, (input) => onboarding.apply(input as never));
  // Providers from the app after setup (shared/provider-rpc.ts). The token in provider.install's
  // input is never logged or returned.
  server.handle(providerListRpc, () => onboarding.providerList() as never);
  // Settings → Your data (shared/data-rpc.ts): export and erase, the same code as `dinobot data`.
  const dataHost = new DataHost(process.env);
  server.handle(dataSummaryRpc, () => dataHost.summary());
  server.handle(dataExportRpc, ({ bot }) => dataHost.exportData(bot));
  server.handle(dataDeleteRpc, async ({ bot, confirmName }, { paseo }) => {
    if (confirmName.trim() !== bot) throw new Error(`Type ${bot} to erase it.`);
    const groupsWithBot = groupsFile.list().filter((g) => g.members.includes(bot)).map((g) => g.name);
    if (groupsWithBot.length) throw new Error(`Remove ${bot} from ${groupsWithBot.join(", ")} first.`);
    // Its chats close first (the daemon stops writing them), then the files go.
    if ((await service.list(sdk(paseo))).some((b) => b.id === bot)) await service.archiveChats(bot, sdk(paseo));
    await ccHost.releaseIdle(bot);
    await agyHost!.releaseIdle(bot);
    const result = await dataHost.deleteBot(bot);
    await homeState.forget(await featuredId(paseo), `bot:${bot}`);
    return result;
  });
  server.handle(providerInstallRpc, async (input) => (await onboarding.needProviders()).providerInstall(input) as never);
  server.handle(providerInstallStatusRpc, async (input) => (await onboarding.needProviders()).providerInstallStatus(input) as never);
  server.handle(providerRemoveRpc, async (input) => (await onboarding.needProviders()).providerRemove(input));
  // Settings › Providers, "Two engines" (shared/engines-rpc.ts): the pi card and the Claude Code card.
  server.handle(enginesStatusRpc, () => onboarding.engines());
  server.handle(enginesPiSignOutRpc, async (input) => (await onboarding.needEngines()).piSignOut(input));
  server.handle(enginesClaudeLogoutRpc, async () => (await onboarding.needEngines()).claudeLogout());

  // A bot refused a push to the user (per-bot 10-min limit) gets one system DM when its slot
  // reopens. Pending notices live in push-slots.jsonl (written by bot-dm), so a reload loses none.
  const apns = httpPush(process.env);
  const slots = new PushSlotNotifier({
    send: botDmSender(process.env, { from: SLOT_SENDER, kind: "resume" }),
    nextSlot: async (bot) => {
      const st = await apns.status(bot);
      return st.reachable ? st.nextSlotAt : null;
    },
  });
  void slots.tick();
  const slotTimer = setInterval(() => void slots.tick(), TICK_MS);
  (slotTimer as { unref?: () => void }).unref?.();

  // Background chat imports go on after a limit or a restart, and the bot is switched to a built one (server/import-owner.ts).
  // Not on a lab daemon that would find the real profiles, and only where DinoBot's installer can start a runner.
  const startImport = schedulerRefusal(process.env) ? undefined : importStarter(process.env);
  const imports = startImport
    ? new ImportOwner({
        bots: () => importBots(root, process.env.OPTCHAT_HOME ?? join(homedir(), ".optchat")),
        start: startImport,
        release: async (bot) => {
          await ccHost.releaseIdle(bot);
          await agyHost.releaseIdle(bot);
          await codexHost.releaseIdle(bot);
        },
        held: ({ profileDir }) => importHeld(limitsHost?.limits.snapshot(), importProvider(profileDir, hostSettings)),
        announce: async (bot, text, id) => {
          const chat = lastApi && (await service.botChats(lastApi)).find((row) => row.bot.id === bot)?.chat;
          const timeline = chat && chat.status !== "running" ? lastApi!.agents.ref(chat.id).timeline : undefined;
          if (!timeline?.append) return false;
          return timeline.append({ type: "plugin", id, kind: SYSTEM_LINE_KIND, version: SYSTEM_LINE_VERSION, data: { text } }).then(
            () => true,
            () => false,
          );
        },
        note: (text) => console.warn(`[bots] ${text}`),
      })
    : null;
  imports?.start();

  // One system DM to a bot about a worker stuck without reporting (blocked, stopped, stalled, gone),
  // watched through herdr events on the bots' herdr instance, with a 30 s tick as the fallback.
  let workerNotify: WorkerNotifyService | null = null;
  if (settings.workerNotify) {
    const registryPath = defaultRegistryPath();
    const notifier = new WorkerNotifier({
      registryPath,
      workersRoot: defaultWorkersRoot(),
      noticesPath: defaultNoticesPath(),
      legacyPaths: [legacyStallsPath()],
      listHerdr: herdrCli(herdr.env),
      readError: herdrErrorReader(herdr.env),
      readPane: herdrPaneReader(herdr.env),
      send: botDmSender(process.env, { from: NOTIFY_SENDER, kind: "info" }),
      deliver: (worker, dm) => botDmSender(process.env, { from: `worker:${worker}`, kind: "report" })(dm),
      ownerOf: async (agentId) => (lastApi ? (await service.listWithOwners(lastApi)).ownerOf(agentId) : null),
      rateLimited: limitsHost ? (launch, error) => limitsHost.workerStalled(launch, error) : undefined,
    });
    const watch = new HerdrEventWatch({
      socketPath: async () => {
        await herdr.ready();
        return herdrSocketPath(herdr.env);
      },
      onEvent: () => workerNotify?.poke(),
    });
    workerNotify = new WorkerNotifyService({ notifier, watch, registryStamp: mtimeOf(registryPath) });
    workerNotify.start();
  }

  // Group chat rooms (server/rooms): room sessions are separate Paseo agents in
  // ~/.local/state/bot-rooms/<group>/, labelled room=<group>, never bot=<bot>.
  const roomsSdk = (paseo: unknown) => paseo as RoomsPaseo;
  let roomsRev = 0;
  const roomSessions = new RoomSessions({ roomsRoot: roomsRoot(), botsRoot: root, memAvailable: () => procMemAvailable() });
  // No handover any more (GD1): the main chat sees the group message itself.
  const groupsFile = new GroupsFile(root);
  // The "DinoBot bot" system-prompt section, one file per bot, given to each bot's OptChat session (server/bot-prompt.ts).
  const botPrompts = new BotPrompts({
    root,
    settings,
    optchatHome: process.env.OPTCHAT_HOME ?? join(homedir(), ".optchat"),
    herdr: () => onPath(process.env.PASEO_BOTS_HERDR ?? "herdr"),
    seated: () => {
      try {
        return new Set(groupsFile.list().flatMap((group) => group.members));
      } catch {
        return new Set<string>();
      }
    },
  });
  const warn = (message: string) => console.warn(message);
  botPrompts.refreshAll(warn);
  // Once the section is in place, the old bot-dm block comes out of every profile's AGENTS.md (backed up first; idempotent).
  try {
    for (const { profile, backup } of stripProfiles(process.env.OPTCHAT_HOME ?? join(homedir(), ".optchat")))
      console.warn(`[bots] removed the bot-dm block from ${profile}'s AGENTS.md (backup ${backup})`);
  } catch (error) {
    warn(`[bots] bot-dm block migration: ${error instanceof Error ? error.message : String(error)}`);
  }
  const rooms = new RoomsService({
    groups: groupsFile,
    sessions: roomSessions,
    // GD1 S2: group messages go to the bots' main chats as `[room …]` blocks (queue for the owner, steer for bots).
    deliverDeps: (api) => ({
      openChat: (botId) => service.open(botId, sdk(api)),
      send: (agentId, text, opts) => (api as unknown as DmsPaseo).agents.ref(agentId).send(text, opts),
      forceQueued: (agentId, messageId) =>
        (api as unknown as { agents: { ref(id: string): { forceQueued(m: string): Promise<{ result?: string }> } } }).agents.ref(agentId).forceQueued(messageId),
    }),
    // The shared wake caps count a bot's DMs with its group wakes.
    dmRecords: (botId) => {
      const dir = join(root, botId, "dm");
      return [...readRecords(ledgerPath(dir, "outbox")), ...readRecords(ledgerPath(dir, "inbox"))] as Array<DmMessage | DmStatus>;
    },
    push: apns,
    bots: async (api) =>
      (await withAvatarHashes(await service.list(sdk(api)), avatars)).map((bot) => ({
        id: bot.id,
        name: bot.name,
        icon: bot.icon,
        avatarHash: bot.avatarHash ?? null,
      })),
    mainChat: async (api, botId) => {
      const row = (await service.botChats(sdk(api))).find(({ bot }) => bot.id === botId);
      return row?.chat ? { status: row.chat.status ?? null, lastActivityAt: row.chat.lastActivityAt ?? null } : null;
    },
    assignDeps: (api) => ({
      openChat: (botId) => service.open(botId, sdk(api)),
      send: (agentId, text, opts) => (api as unknown as DmsPaseo).agents.ref(agentId).send(text, opts),
    }),
    // bot-room post: the caller's agent must be a chat of a bot (room sessions are labelled room=, never bot=).
    ownerOf: async (api, agentId) => (await service.listWithOwners(sdk(api))).ownerOf(agentId),
    onChange: (groupId) => {
      botPrompts.refreshAll(warn);
      emit?.(ROOMS_EVENT, { rev: ++roomsRev, data: { groupId } });
    },
    onError: () => {},
  });
  server.handle(roomsListRpc, (_input, { paseo }) => rooms.list(roomsSdk(paseo)));
  server.handle(roomsThreadRpc, ({ groupId, before, limit }, { paseo }) => rooms.thread(roomsSdk(paseo), groupId, before, limit));
  server.handle(roomsPostRpc, ({ groupId, text, assign, dictated, clientMessageId, now }, { paseo }) =>
    rooms.post(roomsSdk(paseo), groupId, text, {
      assign: assign === true,
      ...(now === true ? { now: true } : {}),
      ...(dictated === true ? { dictated: true } : {}),
      ...(clientMessageId ? { clientMessageId } : {}),
    }),
  );
  server.handle(roomsBotPostRpc, (input, { paseo }) => rooms.botPost(roomsSdk(paseo), input));
  server.handle(roomsBotReadRpc, (input, { paseo }) => rooms.botRead(roomsSdk(paseo), input));
  server.handle(roomsSendNowRpc, ({ groupId, msgId, botId }, { paseo }) => rooms.sendNow(roomsSdk(paseo), groupId, msgId, botId));
  // Group chat tools (settings `rooms.fullTools`): read fresh from the file, written keeping every other key.
  // pi-optchat reads the same file on each room turn, so no plugin reload or daemon restart is needed.
  // Settings › Host › Agents › Workers: the global default engine for herdr workers (server/worker-default.ts).
  const workerDeps = {
    claudeSignedIn: () => claudeSignedIn(process.env),
    piSignIns: () => piSignIns(defaultPiAgentDir()),
    agyInstalled: () => findAgy(process.env) !== null,
    codexInstalled: () => findCodex(process.env) !== null,
  };
  server.handle(workersSettingsRpc, () => workerDefault(root, workerDeps));
  server.handle(workersSettingsSetRpc, ({ engine }) => setWorkerDefault(root, engine, workerDeps));
  server.handle(roomsSettingsRpc, () => ({ fullTools: readSettingsAt(root).rooms.fullTools }));
  server.handle(roomsSettingsSetRpc, ({ fullTools }) => {
    const out = writeRoomFullTools(root, fullTools);
    settings.rooms.fullTools = out.fullTools;
    return out;
  });
  server.handle(roomsSetMembersRpc, ({ groupId, members, leads }, { paseo }) =>
    rooms.setMembers(roomsSdk(paseo), groupId, members, leads),
  );
  // Bot management (build 31): pins and archive in ~/bots/.home.json; bot and group create/edit.
  // Archive only hides an item from the home and sidebar. Group routing is not touched.
  const homeState = new HomeStateFile(root);
  const botFiles = new BotFiles({ root });
  const featuredId = async (paseo: unknown) => (await service.list(sdk(paseo))).find((bot) => bot.featured)?.id ?? null;
  server.handle(homeStateRpc, async (_input, { paseo }) => homeState.read(await featuredId(paseo)));
  server.handle(homePinRpc, async ({ key, pinned }, { paseo }) => homeState.pin(await featuredId(paseo), key, pinned));
  server.handle(homeArchiveRpc, async ({ key, archived }, { paseo }) =>
    homeState.archive(await featuredId(paseo), key, archived),
  );
  server.handle(botsAgentsMdRpc, ({ botId }) => botFiles.agentsMd(botId));
  server.handle(botsCreateRpc, async ({ intro, ...input }, { paseo }) => {
    const created = await botFiles.create(input);
    if (!intro) return created;
    // The first chat starts now with the intro prompt; a failure here leaves a working bot.
    try {
      const { agentId } = await service.introduce(created.botId, sdk(paseo), INTRO_PROMPT);
      syncKeepLive(paseo, true);
      return { ...created, agentId };
    } catch {
      return created;
    }
  });
  server.handle(botsDeleteRpc, async ({ botId, confirmName }, { paseo }) => {
    const bot = (await service.list(sdk(paseo))).find((candidate) => candidate.id === botId);
    if (!bot) throw new Error(`Unknown bot: ${botId}`);
    if (confirmName.trim() !== bot.name.trim()) throw new Error(`Type ${bot.name} to delete it.`);
    const groupsWithBot = groupsFile.list().filter((g) => g.members.includes(botId)).map((g) => g.name);
    if (groupsWithBot.length) throw new Error(`Remove ${bot.name} from ${groupsWithBot.join(", ")} first.`);
    const archivedChats = await service.archiveChats(botId, sdk(paseo));
    const { trash } = await botFiles.remove(botId);
    await homeState.forget(await featuredId(paseo), `bot:${botId}`);
    return { ok: true as const, trash, archivedChats };
  });
  // Compaction model (OptChat profile config.json `compactor`): the Edit sheet's model + thinking.
  server.handle(botsCompactorRpc, ({ botId }) => botFiles.compactor(botId));
  server.handle(botsSetCompactorRpc, ({ botId, compactor, runner }) => botFiles.setCompactor(botId, compactor, runner));
  // The bot's engine and model (Edit bot): .bot.json `chat`, then a new chat on it. The engine holding the bot's
  // profile lets it go first, and refuses while the bot is mid-turn (the setting is not written then).
  server.handle(botsChatRpc, async ({ botId }) => ({ chat: await botFiles.chat(botId) }));
  server.handle(botsSetChatRpc, async ({ botId, chat }, { paseo }) => {
    const before = await botFiles.chat(botId);
    if (before?.provider === chat.provider && (before.thinkingOptionId ?? "") === (chat.thinkingOptionId ?? "")) return { ok: true as const, agentId: null };
    // Same engine (MU1): the open chat switches model and thinking in place; another engine starts a new chat.
    const inPlace = engineChanges(before, chat) ? null : await service.applyInPlace(botId, sdk(paseo), chat);
    if (inPlace) {
      await botFiles.setChat(botId, chat);
      return { ok: true as const, agentId: inPlace.agentId };
    }
    await ccHost.releaseIdle(botId);
    await agyHost!.releaseIdle(botId);
    await codexHost!.releaseIdle(botId);
    await botFiles.setChat(botId, chat);
    const result = await service.newChat(botId, sdk(paseo), { carry: false });
    syncKeepLive(paseo, true);
    return { ok: true as const, agentId: result.agentId };
  });
  server.handle(botsUpdateRpc, async ({ botId, name, agentsMd, avatar, avatarJson }) => {
    if (avatar && avatarJson) throw new Error("Send a picture or a designed avatar, not both.");
    // AGENTS.md first: it is the one write that can be refused (changed on the host).
    if (agentsMd) await botFiles.writeAgentsMd(botId, agentsMd.text, agentsMd.baseMtimeMs);
    if (name !== undefined) await botFiles.rename(botId, name);
    if (avatar) await botFiles.setAvatar(botId, avatar);
    if (avatarJson) {
      const saved = await botFiles.saveAvatarJson(botId, avatarJson);
      if (saved.reason === "stale") throw new Error(`The avatar changed on the host since (revision ${saved.revision}). Open Edit again.`);
      if (saved.reason === "invalid") throw new Error(`The avatar is not valid: ${saved.error}`);
      return { ok: true as const, avatarHash: saved.hash };
    }
    return { ok: true as const };
  });
  // Designed avatars (AV1): avatar.json is the source of truth; the host renders 64/128/512 and avatar.png.
  server.handle(botsAvatarSaveRpc, ({ botId, avatar }) => botFiles.saveAvatarJson(botId, avatar));
  server.handle(botsAvatarJsonRpc, async ({ botId }, { paseo }) => {
    const avatar = await botFiles.avatarJson(botId);
    const bot = (await service.list(sdk(paseo))).find((candidate) => candidate.id === botId);
    if (!avatar) {
      // DA1: a bot without avatar.json shows a default avatar; the designer starts from it (revision 0).
      if (!bot || (await avatars.hasOwnPng(bot))) return { avatar: null, hash: null, live: false };
      const fallback = await avatars.defaultDesign(bot);
      return { avatar: fallback.avatar, hash: fallback.hash, live: true };
    }
    const hash = avatarJsonHash(avatar);
    const live = !!bot && (await avatars.hashForBot(bot)) === hash;
    return { avatar, hash, live };
  });
  server.handle(botsAvatarPackVersionRpc, () => ({ packVersion: AVATAR_PACK_VERSION }));
  // The options pack for an app that ships an older one (fetched once, in the background); the phone takes JSON.
  server.handle(botsAvatarPackRpc, ({ have, format }) => {
    const pack = packGzip();
    const send = have === undefined || have < pack.packVersion;
    if (format === "json") {
      return {
        packVersion: pack.packVersion,
        encoding: "json" as const,
        data: null,
        json: send ? AVATAR_PACK_JSON : null,
        bytes: pack.bytes,
        rawBytes: pack.rawBytes,
        sha256: pack.sha256,
      };
    }
    return {
      packVersion: pack.packVersion,
      encoding: "gzip-base64" as const,
      data: send ? pack.data : null,
      bytes: pack.bytes,
      rawBytes: pack.rawBytes,
      sha256: pack.sha256,
    };
  });
  server.handle(roomsCreateRpc, ({ name, members, leads, description }) => {
    const group = createGroup(groupsFile, root, { id: groupIdFor(name), name, members, leads, ...(description ? { description } : {}) });
    botPrompts.refreshAll(warn);
    emit?.(ROOMS_EVENT, { rev: ++roomsRev, data: { groupId: group.id } });
    return { groupId: group.id };
  });
  server.handle(roomsRenameRpc, ({ groupId, name, description }) => {
    renameGroup(groupsFile, groupId, name, description);
    emit?.(ROOMS_EVENT, { rev: ++roomsRev, data: { groupId } });
    return { ok: true as const };
  });

  const before = server.before.bind(server);
  // Paseo resumes agents (daemon restart) without the create-time env: give room agents theirs back.
  // OptChat agents (bots and room sessions) also get the settings (user name, escalation bot) and
  // the bots' herdr instance, so `herdr agent start` from a bot never lands in the user's herdr.
  before("agent.session_open", async ({ request }) => {
    const roomed = rooms.sessionOpen(request);
    if (!isOptChatProvider(request.provider)) return roomed;
    const base = roomed ?? request;
    // A bot's main chat (not a room session) also gets its "DinoBot bot" prompt section.
    const prompt = roomed ? null : botPrompts.envFor(request.cwd);
    await claudeHelper.ready;
    const claude = !roomed && request.provider === PI_PROVIDER && claudeHelper.path ? { [CLAUDE_CODE_ENV]: claudeHelper.path } : null;
    return { ...base, env: { ...base.env, ...botEnv(settings), ...(await herdr.agentEnv()), ...(prompt ?? {}), ...(claude ?? {}), [HOST_SETTINGS_ENV]: hostSettings } };
  });
  on("agent.turn_started", (event) => {
    rooms.turnStarted(event.agent.id);
  });
  on("agent.turn_ended", async (event, { paseo }) => {
    // pi bots' 429s (Claude Code and Antigravity bots report theirs through their providers' onTurnEnd).
    if (limitsHost && event.agent.provider === PI_PROVIDER) {
      limitsHost.piTurnEnd(event.agent.cwd, event.outcome);
    }
    await rooms.turnEnded(roomsSdk(paseo), event).catch(() => {});
  });
  const roomsTimer = setInterval(() => void rooms.tick().catch(() => {}), ROOMS_CHECK_MS);
  (roomsTimer as { unref?: () => void }).unref?.();

  // The daemon waits for this (2 s at most, plugins/runtime.ts) and then loads the next instance. It resolves once the
  // engines' processes are gone: an installed plugin runs in the daemon's own process, so nothing else ends them, and
  // one left over would hold its bot's chat beside the next instance's.
  return async () => {
    // First: closing removes the socket file, which the next instance makes again.
    claudeHelper.close();
    idle.close();
    clearInterval(roomsTimer);
    clearInterval(slotTimer);
    workerNotify?.stop();
    scheduler?.stop();
    imports?.stop();
    push.stop();
    busyFeed.stop();
    extensions.stop();
    limitsHost?.limits.stop();
    const closes = { "Claude Code": ccRuntimes.close(), "Claude Code engines": ccHost.stop(), Antigravity: agyHost!.stop(), Codex: codexHost!.stop(), "the newest Sonnet": latest.close() };
    await Promise.all(Object.entries(closes).map(([what, p]) => p.catch((error: Error) => console.warn(`[bots] closing ${what}: ${error.message}`))));
    viewCache.close();
  };
}
