import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type RefObject,
} from "react";
import {
  Linking,
  Pressable,
  ScrollView,
  Text,
  View,
  type PressableStateCallbackType,
} from "react-native";
import * as Clipboard from "expo-clipboard";
import { useLocalSearchParams, useRouter, type Href } from "expo-router";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import type { Theme } from "@/styles/theme";
import { EditingTextInput, type EditingTextInputHandle } from "@/components/ui/text-input";
import { BackHeader } from "@/components/headers/back-header";
import { Button } from "@/components/ui/button";
import { LoadingSpinner } from "@/components/ui/loading-spinner";
import { APP_DISPLAY_NAME, APP_LINK_SCHEME } from "@/constants/flavour";
import { getHostRuntimeStore } from "@/runtime/host-runtime";
import {
  badgeIsWarning,
  ONBOARDING_RPC,
  type SignInOption,
  type SignInStatus,
} from "@/onboarding/onboarding-model";
import { routeAfterStep } from "@/onboarding/setup-store";
import { ONBOARDING_EXIT_ROUTE, pauseOnboarding } from "@/onboarding/onboarding-pause";
import { createSignInMemory, pendingSessionId } from "@/onboarding/signin-session-store";
import { confirmDialog } from "@/utils/confirm-dialog";
import { setupColumnStyle } from "@/constants/layout";
import { DEVICE_COPY } from "@/constants/device-copy";
import { providerInviteFromIncoming } from "@/hosts/pair-deep-link";
import { providerLinkRoute } from "@/onboarding/provider-model";
import {
  CLAUDE_CODE_INSTALL_ID,
  CLAUDE_CODE_OPTION_ID,
  claudeSetupSteps,
  ENGINES_RPC,
  isEnginesUnsupportedError,
  type ClaudeCodeCard,
  type EnginesAnswer,
} from "@/onboarding/engines-model";
import {
  CLAUDE_CODE_FIRST_RUN_COPY,
  claudeCodeCardPressable,
  extraUsageWarning,
  firstRunClaudeCode,
  orderPiOptions,
  signedInWithClaudeCode,
  signInGate,
  type FirstRunClaudeCode,
} from "@/onboarding/firstrun-claude-code";
import { useOtaReloadHold } from "@/ota/reload-guards";

const ThemedTextInput = withUnistyles(EditingTextInput, (theme: Theme) => ({
  placeholderTextColor: theme.colors.foregroundMuted,
  selectionColor: theme.colors.foreground,
}));
const MutedSpinner = withUnistyles(LoadingSpinner, (theme: Theme) => ({
  color: theme.colors.foregroundMuted,
}));

interface Options {
  available: boolean;
  options: SignInOption[];
  signedIn: string[];
  error: string | null;
}

/** Settings › Providers › Claude Code › Log in: Claude Code's own login, run by the host. */
const CLAUDE_CODE_OPTION: SignInOption = {
  id: CLAUDE_CODE_OPTION_ID,
  provider: "claude-code",
  label: "Claude Code",
  method: "paste-code",
};

/**
 * "Install Claude Code": the host runs Anthropic's native installer, then the same Claude Code
 * login starts by itself (one session: phase "install", then "login"; lib/claude-install.mjs).
 */
const CLAUDE_CODE_INSTALL_OPTION: SignInOption = {
  id: CLAUDE_CODE_INSTALL_ID,
  provider: "claude-code",
  label: "Claude Code",
  method: "install",
};

/** The two Claude Code options the screen starts itself (not in pi's list). */
function claudeCodeOption(id: string): SignInOption | null {
  if (id === CLAUDE_CODE_OPTION_ID) return CLAUDE_CODE_OPTION;
  if (id === CLAUDE_CODE_INSTALL_ID) return CLAUDE_CODE_INSTALL_OPTION;
  return null;
}

/** The longest the first-run step checks what the computer is signed in to before it shows the list anyway. */
const SIGNIN_CHECK_MAX_MS = 12_000;

/** Survives the screen being mounted again (appearance change); see signin-session-store.ts. */
const signInMemory = createSignInMemory<Options>();

/** The paired host's client; right after pairing it may still be connecting, so wait a little. */
async function hostClient(serverId: string) {
  for (let i = 0; i < 40; i++) {
    const client = getHostRuntimeStore().getClient(serverId);
    if (client) return client;
    await new Promise((r) => setTimeout(r, 250));
  }
  return null;
}

async function rpc<T>(serverId: string, method: string, input: unknown): Promise<T> {
  const client = await hostClient(serverId);
  if (!client) throw new Error("Not connected to your computer yet.");
  return (await client.invokePluginRpc(ONBOARDING_RPC.pluginId, method, input)) as T;
}

/**
 * Onboarding step "signin": pick how the bots sign in. The login itself is pi-ai's, run by the
 * computer (device code or copy code, never a localhost callback), and the tokens are stored
 * there in pi's auth.json, never on this phone. Claude login is last and needs the EXTRA USAGE
 * confirm sheet first.
 *
 * First run only (FR1, 15 Nov): Claude Code's own login is on top ("uses your Claude Pro/Max
 * plan"), its state from engines.status as on Settings › Providers; pi's list follows. From
 * Settings the list is pi's only (Providers has its own Claude Code card). The old pi-only
 * first-run screen is gone (15 Nov): an older daemon (no engines.*) still gets both options, the
 * Claude Code card asking to update the computer first.
 */
export default function SetupSignInScreen() {
  useOtaReloadHold("sign-in", true);
  const insets = useSafeAreaInsets();
  const router = useRouter();
  const params = useLocalSearchParams<{
    serverId?: string;
    from?: string;
    option?: string;
    add?: string;
    pick?: string;
  }>();
  const serverId = typeof params.serverId === "string" ? params.serverId : "";
  // Opened from Settings → Providers (or after installing a provider from a link), not onboarding:
  // done goes back there, and `option` starts that sign-in at once.
  const fromSettings = params.from === "settings";
  const optionParam = typeof params.option === "string" ? params.option : "";
  // Settings › Providers › "Add a provider package": only the install-from-a-link card.
  const packageOnly = fromSettings && params.add === "package";
  // The user came back to the list on purpose (Back from Choose models, or no models there): no skipping on.
  const pick = params.pick === "1";
  // Kept outside the screen so a remount (appearance change) keeps the list and a sign-in going.
  const memory = useSyncExternalStore(
    signInMemory.subscribe,
    () => signInMemory.get(serverId),
    () => signInMemory.get(serverId),
  );
  const { options, status } = memory;
  const setOptions = useCallback(
    (o: Options | null) => signInMemory.setOptions(serverId, o),
    [serverId],
  );
  const setStatus = useCallback(
    (s: SignInStatus | null) => signInMemory.setStatus(serverId, s),
    [serverId],
  );
  const [loadError, setLoadError] = useState<string | null>(null);
  // start/submit failures, shown on the screen (Alert.alert does nothing on web and desktop).
  const [actionError, setActionError] = useState<string | null>(null);
  const [input, setInput] = useState("");
  const [busy, setBusy] = useState(false);
  const inputRef = useRef<EditingTextInputHandle>(null);
  // First run: the Claude Code card (engines.status, as on Settings › Providers).
  const showClaudeCode = !fromSettings;
  const [ccCard, setCcCard] = useState<ClaudeCodeCard | null>(null);
  const [ccUnsupported, setCcUnsupported] = useState(false);
  const [ccChecked, setCcChecked] = useState(false);
  const loadClaudeCode = useCallback(async () => {
    try {
      const r = await rpc<EnginesAnswer>(serverId, ENGINES_RPC.status, {});
      setCcCard(r?.claudeCode ?? null);
      setCcUnsupported(false);
    } catch (e) {
      // An older daemon has no Claude Code login either: the card asks to update it. Other
      // errors: the card stays usable (signin.start reports what is wrong).
      if (isEnginesUnsupportedError(e)) setCcUnsupported(true);
    } finally {
      setCcChecked(true);
    }
  }, [serverId]);
  const reloadClaudeCode = useCallback(() => void loadClaudeCode(), [loadClaudeCode]);
  useEffect(() => {
    if (showClaudeCode) reloadClaudeCode();
  }, [showClaudeCode, reloadClaudeCode]);
  const claudeCode: FirstRunClaudeCode = showClaudeCode
    ? firstRunClaudeCode({ unsupported: ccUnsupported, card: ccCard })
    : { kind: "hidden" };
  const signedIn = options ? signedInWithClaudeCode(options.signedIn, claudeCode) : [];

  const next = useCallback(async () => {
    signInMemory.forget(serverId);
    if (fromSettings) {
      if (router.canGoBack()) router.back();
      else router.replace("/" as Href);
      return;
    }
    if (!serverId) {
      router.replace("/" as Href);
      return;
    }
    const route = await routeAfterStep("signin", serverId);
    router.replace(route as Href);
  }, [router, serverId, fromSettings]);
  const goNext = useCallback(() => void next(), [next]);

  // First run on a computer that is already signed in (pi, or Claude Code's own login or proxy): this step is done,
  // so it goes straight on (SR2). The list shows for a first-time user, and stays once shown.
  const [listShown, setListShown] = useState(false);
  const gate = signInGate({
    firstRun: !fromSettings && !optionParam,
    pick,
    shown: listShown,
    sessionActive: Boolean(status),
    loadError: Boolean(loadError),
    options,
    claudeCode,
    claudeCodeChecked: ccChecked,
  });
  useEffect(() => {
    if (gate === "show" && !listShown) setListShown(true);
  }, [gate, listShown]);
  const skipped = useRef(false);
  useEffect(() => {
    if (gate !== "skip" || skipped.current) return;
    skipped.current = true;
    void next();
  }, [gate, next]);
  // A computer slow to answer: show the list after a while rather than a check that never ends.
  useEffect(() => {
    if (gate !== "wait") return undefined;
    const timer = setTimeout(() => setListShown(true), SIGNIN_CHECK_MAX_MS);
    return () => clearTimeout(timer);
  }, [gate]);

  const load = useCallback(async () => {
    setLoadError(null);
    let o: Options;
    try {
      o = await rpc<Options>(serverId, ONBOARDING_RPC.signinOptions, {});
    } catch (e) {
      setLoadError((e as Error).message);
      return;
    }
    // A host without DinoBot's setup (plain Paseo) has nothing to sign in here.
    if (!o.available) await next();
    else setOptions(o);
  }, [serverId, next, setOptions]);
  const reload = useCallback(() => void load(), [load]);
  useEffect(reload, [reload]);

  // Poll while a sign-in is going, from whichever mount of this screen is showing it.
  const pendingId = pendingSessionId(status);
  useEffect(() => {
    if (!pendingId) return undefined;
    const timer = setInterval(() => {
      rpc<SignInStatus>(serverId, ONBOARDING_RPC.signinStatus, { sessionId: pendingId })
        .then((s) => {
          if (signInMemory.get(serverId).status?.sessionId === pendingId) setStatus(s);
          return undefined;
        })
        .catch(() => undefined);
    }, 1000);
    return () => clearInterval(timer);
  }, [serverId, pendingId, setStatus]);

  const start = useCallback(
    async (option: SignInOption, confirmed: boolean) => {
      setBusy(true);
      setInput("");
      setActionError(null);
      try {
        const s = await rpc<SignInStatus>(serverId, ONBOARDING_RPC.signinStart, {
          optionId: option.id,
          confirmed,
        });
        setStatus(s);
      } catch (e) {
        setActionError(`Sign-in did not start: ${(e as Error).message}`);
      } finally {
        setBusy(false);
      }
    },
    [serverId, setStatus],
  );

  const choose = useCallback(
    (option: SignInOption) => {
      if (!option.confirm) return void start(option, false);
      // Claude login: say plainly what it costs before anything starts (27 Oct). confirmDialog,
      // not Alert.alert: that one does nothing on the desktop app, so the login never started.
      const { title, body, ok } = option.confirm;
      void confirmDialog({ title, message: body, confirmLabel: ok, cancelLabel: "Choose another" })
        .then((yes) => (yes ? start(option, true) : undefined))
        .catch((e: Error) => setActionError(e.message));
    },
    [start],
  );

  const submit = useCallback(async () => {
    if (!status) return;
    setBusy(true);
    setActionError(null);
    try {
      const s = await rpc<SignInStatus>(serverId, ONBOARDING_RPC.signinSubmit, {
        sessionId: status.sessionId,
        text: input,
      });
      setInput("");
      inputRef.current?.reset();
      setStatus(s);
    } catch (e) {
      setActionError(`Could not send it: ${(e as Error).message}`);
    } finally {
      setBusy(false);
    }
  }, [serverId, status, input, setStatus]);
  const handleSubmit = useCallback(() => void submit(), [submit]);

  // From Settings with an option (e.g. right after installing a provider plugin): start that sign-in once.
  const autoStarted = useRef(false);
  useEffect(() => {
    if (!optionParam || autoStarted.current || status || !options) return;
    // The Claude Code login is not one of pi's options: the host runs `claude auth login`.
    const option =
      claudeCodeOption(optionParam) ?? options.options.find((o) => o.id === optionParam);
    autoStarted.current = true;
    if (option) choose(option);
    else setActionError("That sign-in is not offered by this computer any more. Pick one below.");
  }, [optionParam, options, status, choose]);

  // Back: stops a sign-in in progress; otherwise it leaves this screen: Settings, or on first run
  // Welcome, still in onboarding (onboarding-pause.ts: no bounce back in, never the bots home with
  // setup unfinished). It no longer means "next" (SR1 fix 1): "Skip for now" is the visible way on.
  const back = useCallback(() => {
    if (status && status.state !== "done") {
      void rpc(serverId, ONBOARDING_RPC.signinCancel, { sessionId: status.sessionId }).catch(
        () => undefined,
      );
      setStatus(null);
      return;
    }
    if (fromSettings) return void next();
    signInMemory.forget(serverId);
    pauseOnboarding(serverId);
    router.dismissTo(ONBOARDING_EXIT_ROUTE as Href);
  }, [status, serverId, next, setStatus, fromSettings, router]);

  // Several accounts are fine (e.g. a subscription plus an API key): back to the list.
  const another = useCallback(() => {
    setStatus(null);
    setOptions(null);
    void load();
    if (showClaudeCode) reloadClaudeCode();
  }, [load, setStatus, setOptions, showClaudeCode, reloadClaudeCode]);
  const chooseClaudeCode = useCallback(() => choose(CLAUDE_CODE_OPTION), [choose]);
  const chooseAgain = useCallback(() => setStatus(null), [setStatus]);
  // "Install Claude Code" failed: the same one button again (install if still missing, then login).
  const tryAgain = useCallback(() => void start(CLAUDE_CODE_INSTALL_OPTION, false), [start]);
  const installClaudeCode = useCallback(() => tryAgain(), [tryAgain]);

  const openAndCopy = useCallback(async () => {
    if (status?.code) await Clipboard.setStringAsync(status.code);
    if (status?.url) await Linking.openURL(status.url);
  }, [status]);
  const handleOpenAndCopy = useCallback(() => void openAndCopy(), [openAndCopy]);
  const openUrl = useCallback(() => {
    if (status?.url) void Linking.openURL(status.url);
  }, [status]);

  const contentStyle = useMemo(
    () => [styles.content, { paddingBottom: insets.bottom + 24 }],
    [insets.bottom],
  );

  return (
    <View style={styles.container} testID="setup-signin-screen">
      <BackHeader
        title={
          packageOnly
            ? "Add a provider package"
            : optionParam === CLAUDE_CODE_OPTION_ID
              ? "Log in to Claude Code"
              : optionParam === CLAUDE_CODE_INSTALL_ID
                ? "Install Claude Code"
                : fromSettings
                  ? "Add a sign-in"
                  : "Sign in for your bots"
        }
        onBack={back}
      />
      <ScrollView contentContainerStyle={contentStyle} keyboardShouldPersistTaps="handled">
        {actionError ? (
          <View style={styles.card} testID="setup-signin-action-error">
            <Text style={styles.error}>{actionError}</Text>
          </View>
        ) : null}
        {packageOnly && serverId ? (
          <InstallFromLink serverId={serverId} />
        ) : gate !== "show" ? (
          <View style={styles.card} testID="setup-signin-checking">
            <MutedSpinner />
            <Text style={styles.body}>{CLAUDE_CODE_FIRST_RUN_COPY.checking}</Text>
          </View>
        ) : status ? (
          <View style={styles.card} testID="setup-signin-session">
            <Text style={styles.title}>{status.label}</Text>
            <SessionBody
              status={status}
              input={input}
              busy={busy}
              inputRef={inputRef}
              onInput={setInput}
              onSubmit={handleSubmit}
              onContinue={goNext}
              continueLabel={fromSettings ? "Done" : "Continue"}
              onAnother={another}
              onChooseAgain={chooseAgain}
              onTryAgain={tryAgain}
              onOpenAndCopy={handleOpenAndCopy}
              onOpenUrl={openUrl}
            />
          </View>
        ) : (
          <>
            {claudeCode.kind === "hidden" ? (
              <Text style={styles.lead}>
                {`${APP_DISPLAY_NAME}'s bots run on your computer. Pick the account they use. You sign in here; your computer keeps the sign-in.`}
              </Text>
            ) : (
              <View style={styles.intro} testID="setup-signin-choice">
                <Text style={styles.heading}>{CLAUDE_CODE_FIRST_RUN_COPY.choiceTitle}</Text>
                <Text style={styles.body}>{CLAUDE_CODE_FIRST_RUN_COPY.choiceLead}</Text>
              </View>
            )}
            {signedIn.length ? (
              <View style={styles.card}>
                <Text style={styles.ok}>{`✓ Already signed in: ${signedIn.join(", ")}`}</Text>
                {fromSettings ? null : (
                  <Button variant="default" onPress={goNext} testID="setup-signin-skip">
                    Continue with this
                  </Button>
                )}
              </View>
            ) : null}
            {claudeCode.kind === "hidden" ? null : (
              <ClaudeCodeOption
                state={claudeCode}
                disabled={busy}
                onChoose={chooseClaudeCode}
                onInstall={installClaudeCode}
                onCheckAgain={reloadClaudeCode}
              />
            )}
            {claudeCode.kind === "hidden" ? null : (
              <Text style={styles.or}>{CLAUDE_CODE_FIRST_RUN_COPY.or}</Text>
            )}
            <View style={styles.piBox} testID="setup-signin-pi">
              <View
                style={styles.piHead}
                testID={claudeCode.kind === "hidden" ? undefined : "setup-signin-pi-heading"}
              >
                {claudeCode.kind === "hidden" ? null : (
                  <Text style={styles.kicker}>{CLAUDE_CODE_FIRST_RUN_COPY.optionTwo}</Text>
                )}
                <Text style={styles.title}>{CLAUDE_CODE_FIRST_RUN_COPY.piTitle}</Text>
                <Text style={styles.body}>
                  {claudeCode.kind === "hidden"
                    ? CLAUDE_CODE_FIRST_RUN_COPY.piDetailSettings
                    : CLAUDE_CODE_FIRST_RUN_COPY.piDetail}
                </Text>
              </View>
              <OptionsList
                options={options}
                loadError={loadError}
                busy={busy}
                onRetry={reload}
                onChoose={choose}
              />
            </View>
            {fromSettings && serverId ? <InstallFromLink serverId={serverId} /> : null}
            {fromSettings || signedIn.length ? null : (
              <Button onPress={goNext} testID="setup-signin-skip-for-now">
                Skip for now
              </Button>
            )}
          </>
        )}
      </ScrollView>
    </View>
  );
}

interface SessionBodyProps {
  status: SignInStatus;
  input: string;
  busy: boolean;
  inputRef: RefObject<EditingTextInputHandle | null>;
  onInput: (text: string) => void;
  onSubmit: () => void;
  onContinue: () => void;
  continueLabel: string;
  onAnother: () => void;
  onChooseAgain: () => void;
  onTryAgain: () => void;
  onOpenAndCopy: () => void;
  onOpenUrl: () => void;
}

/** "Install Claude Code": 1 Installing → 2 Log in → 3 Done, the current one marked. */
function SetupSteps({ status }: { status: SignInStatus }) {
  const steps = claudeSetupSteps(status);
  if (!steps) return null;
  const mark = { done: "✓", current: "→", failed: "✕", todo: "○" } as const;
  return (
    <View style={styles.steps} testID="setup-signin-steps">
      {steps.map((step, i) => (
        <Text
          key={step.label}
          style={
            step.state === "failed"
              ? styles.error
              : step.state === "todo"
                ? styles.body
                : styles.stepOn
          }
          testID={`setup-signin-step-${i + 1}-${step.state}`}
        >
          {`${mark[step.state]} ${i + 1}. ${step.label}`}
        </Text>
      ))}
      {status.phase === "install" && status.state === "running" ? (
        <View style={styles.progressRow}>
          <MutedSpinner />
          <Text style={styles.body} numberOfLines={2} testID="setup-signin-progress">
            {status.progress ?? "Installing…"}
          </Text>
        </View>
      ) : null}
    </View>
  );
}

/** One sign-in in progress: done, failed, or waiting (code / page / pasted code or key). */
function SessionBody(props: SessionBodyProps) {
  return (
    <>
      <SetupSteps status={props.status} />
      <SessionState {...props} />
    </>
  );
}

function SessionState(props: SessionBodyProps) {
  const { status } = props;
  if (status.state === "done") {
    return (
      <>
        <Text style={styles.ok} testID="setup-signin-done">
          {`✓ Signed in. Your computer keeps the sign-in; ${DEVICE_COPY.thisApp} never stores it.`}
        </Text>
        <Button variant="default" onPress={props.onContinue} testID="setup-signin-continue">
          {props.continueLabel}
        </Button>
        <Button onPress={props.onAnother} testID="setup-signin-another">
          Add another sign-in
        </Button>
      </>
    );
  }
  if (status.state === "error") {
    return (
      <>
        <Text style={styles.error} testID="setup-signin-error">
          {status.error ?? "Sign-in failed."}
        </Text>
        {status.phase === "install" ? (
          <Button variant="default" onPress={props.onTryAgain} testID="setup-signin-try-again">
            Try again
          </Button>
        ) : null}
        <Button onPress={props.onChooseAgain}>Choose again</Button>
      </>
    );
  }
  const isKey = status.prompt?.kind === "key";
  // pi's other questions can take a blank answer: GitHub Copilot asks "GitHub Enterprise
  // URL/domain (blank for github.com)", so an empty answer must be sendable (only a key needs text).
  return (
    <>
      <SessionLink
        status={status}
        onOpenAndCopy={props.onOpenAndCopy}
        onOpenUrl={props.onOpenUrl}
      />
      {status.prompt ? (
        <>
          <Text style={styles.body}>{status.prompt.message}</Text>
          <ThemedTextInput
            ref={props.inputRef}
            onChangeText={props.onInput}
            autoCapitalize="none"
            autoCorrect={false}
            secureTextEntry={isKey}
            placeholder={isKey ? "Paste the key" : "Type or paste here"}
            style={styles.input}
            testID="setup-signin-input"
          />
          <Button
            variant="default"
            onPress={props.onSubmit}
            disabled={(isKey && !props.input.trim()) || props.busy}
            loading={props.busy}
          >
            {isKey ? "Save key" : "Continue"}
          </Button>
        </>
      ) : status.phase === "install" ? null : (
        <View style={styles.row}>
          <MutedSpinner />
          <Text style={styles.body}>
            {status.code ? "Waiting for you to approve it…" : "Working…"}
          </Text>
        </View>
      )}
    </>
  );
}

/** The device code to type in, or the sign-in page to open (copy-code logins). */
function SessionLink({
  status,
  onOpenAndCopy,
  onOpenUrl,
}: {
  status: SignInStatus;
  onOpenAndCopy: () => void;
  onOpenUrl: () => void;
}) {
  if (status.code) {
    return (
      <>
        <Text style={styles.body}>Open the page and enter this code:</Text>
        <Text style={styles.code} selectable testID="setup-signin-code">
          {status.code}
        </Text>
        <Button variant="default" onPress={onOpenAndCopy}>
          Copy code and open
        </Button>
      </>
    );
  }
  if (!status.url) return null;
  return (
    <>
      <Text style={styles.body}>
        {status.instructions ?? "Open the sign-in page, sign in, then copy the code it shows."}
      </Text>
      <Button variant="default" onPress={onOpenUrl}>
        Open sign-in page
      </Button>
    </>
  );
}

function OptionsList({
  options,
  loadError,
  busy,
  onRetry,
  onChoose,
}: {
  options: Options | null;
  loadError: string | null;
  busy: boolean;
  onRetry: () => void;
  onChoose: (option: SignInOption) => void;
}) {
  if (loadError) {
    return (
      <View style={styles.card}>
        <Text style={styles.error}>{loadError}</Text>
        <Button onPress={onRetry}>Try again</Button>
      </View>
    );
  }
  if (!options) {
    return (
      <View style={styles.row}>
        <MutedSpinner />
        <Text style={styles.body}>Asking your computer…</Text>
      </View>
    );
  }
  return (
    <>
      {orderPiOptions(options.options).map((o) => (
        <SignInOptionRow key={o.id} option={o} disabled={busy} onChoose={onChoose} />
      ))}
    </>
  );
}

/**
 * Settings only: paste a provider invite link (`<scheme>://provider/add?…`) and open it on the
 * provider-link screen, which asks this computer to install it.
 */
function InstallFromLink({ serverId }: { serverId: string }) {
  const router = useRouter();
  const [text, setText] = useState("");
  const invite = providerInviteFromIncoming(text, APP_LINK_SCHEME);
  const open = useCallback(() => {
    if (invite) router.push(providerLinkRoute(invite.link, serverId) as Href);
  }, [invite, router, serverId]);
  return (
    <View style={styles.card} testID="setup-signin-install-link">
      <Text style={styles.title}>Install from a link</Text>
      <Text style={styles.body}>
        {`Paste a ${APP_LINK_SCHEME}://provider/add link someone sent you. Your computer installs the provider.`}
      </Text>
      <ThemedTextInput
        onChangeText={setText}
        autoCapitalize="none"
        autoCorrect={false}
        placeholder={`${APP_LINK_SCHEME}://provider/add?…`}
        style={styles.input}
        testID="setup-signin-install-link-input"
      />
      {text.trim() && !invite ? (
        <Text style={styles.error}>That is not a provider link.</Text>
      ) : null}
      <Button
        variant="default"
        onPress={open}
        disabled={!invite}
        testID="setup-signin-install-link-open"
      >
        Continue
      </Button>
    </View>
  );
}

function pressableCardStyle({ pressed }: PressableStateCallbackType) {
  return [styles.card, pressed && styles.pressed];
}

function pressableClaudeCardStyle({ pressed }: PressableStateCallbackType) {
  return [styles.card, styles.recommendedCard, pressed && styles.pressed];
}

/**
 * The "Choose" box on each option (LO1): green on Claude Code, grey on pi's providers. It is the
 * look of a button only; the whole card is the one press target (no button inside a button).
 */
function ChooseBox({ tone, testID }: { tone: "green" | "grey"; testID: string }) {
  return (
    <View style={tone === "green" ? styles.chooseGreen : styles.chooseGrey} testID={testID}>
      <Text style={tone === "green" ? styles.chooseGreenText : styles.chooseGreyText}>
        {CLAUDE_CODE_FIRST_RUN_COPY.choose}
      </Text>
    </View>
  );
}

/**
 * One way to sign in; the Claude login carries its badge from the host's list (EXTRA USAGE, or
 * UNOFFICIAL when the host has a provider plugin for the Claude plan), shown as a warning.
 */
function SignInOptionRow({
  option,
  disabled,
  onChoose,
}: {
  option: SignInOption;
  disabled: boolean;
  onChoose: (option: SignInOption) => void;
}) {
  const handlePress = useCallback(() => onChoose(option), [onChoose, option]);
  const warning = extraUsageWarning(option);
  return (
    <Pressable
      onPress={handlePress}
      disabled={disabled}
      style={pressableCardStyle}
      testID={`setup-signin-${option.id}`}
    >
      <View style={styles.optionRow}>
        <View style={styles.optionText}>
          <View style={styles.titleRow}>
            <Text style={styles.title}>{option.label}</Text>
            {option.badge ? (
              <Text style={badgeIsWarning(option) ? styles.badgeWarn : styles.badge}>
                {option.badge}
              </Text>
            ) : null}
          </View>
          {option.note ? <Text style={styles.body}>{option.note}</Text> : null}
          {warning ? (
            <Text style={styles.warn} testID={`setup-signin-${option.id}-warning`}>
              {warning}
            </Text>
          ) : null}
        </View>
        <ChooseBox tone="grey" testID={`setup-signin-${option.id}-choose`} />
      </View>
    </Pressable>
  );
}

/**
 * First run: Claude Code's own login, above pi's list. Pressing it starts the same login as
 * Settings › Providers › Claude Code › Log in. Without the `claude` CLI on the computer: one
 * "Install Claude Code" button (the host runs Anthropic's installer, then the login starts by
 * itself), or on an older host the Providers page's install line and "Check again".
 */
function ClaudeCodeOption({
  state,
  disabled,
  onChoose,
  onInstall,
  onCheckAgain,
}: {
  state: FirstRunClaudeCode;
  disabled: boolean;
  onChoose: () => void;
  onInstall: () => void;
  onCheckAgain: () => void;
}) {
  const pressable = claudeCodeCardPressable(state);
  const body = (
    <>
      <View style={styles.optionRow}>
        <View style={styles.optionText}>
          <Text style={styles.kicker}>{CLAUDE_CODE_FIRST_RUN_COPY.optionOne}</Text>
          <View style={styles.titleRow}>
            <Text style={styles.title}>
              {CLAUDE_CODE_FIRST_RUN_COPY.label}{" "}
              <Text style={styles.recommended} testID="setup-signin-claude-code-recommended">
                {CLAUDE_CODE_FIRST_RUN_COPY.recommended}
              </Text>
            </Text>
          </View>
          <Text style={styles.ok}>{CLAUDE_CODE_FIRST_RUN_COPY.note}</Text>
          <Text style={styles.body}>{CLAUDE_CODE_FIRST_RUN_COPY.detail}</Text>
        </View>
        {pressable ? <ChooseBox tone="green" testID="setup-signin-claude-code-choose" /> : null}
      </View>
      {state.kind === "logged-in" ? (
        <Text
          style={styles.ok}
          testID="setup-signin-claude-code-status"
        >{`✓ ${state.status}`}</Text>
      ) : null}
      {state.kind === "error" ? <Text style={styles.error}>{state.message}</Text> : null}
      {state.kind === "update-host" ? (
        <>
          <Text style={styles.body} testID="setup-signin-claude-code-update">
            {state.message}
          </Text>
          <Button onPress={onCheckAgain} testID="setup-signin-claude-code-check">
            Check again
          </Button>
        </>
      ) : null}
      {state.kind === "not-installed" ? (
        <>
          <Text style={styles.body} testID="setup-signin-claude-code-install">
            {state.message}
          </Text>
          {state.canInstall ? (
            <Button
              variant="default"
              onPress={onInstall}
              disabled={disabled}
              testID="setup-signin-claude-code-install-button"
            >
              {CLAUDE_CODE_FIRST_RUN_COPY.installButton}
            </Button>
          ) : (
            <Button onPress={onCheckAgain} testID="setup-signin-claude-code-check">
              Check again
            </Button>
          )}
        </>
      ) : null}
    </>
  );
  if (!pressable) {
    return (
      <View style={[styles.card, styles.recommendedCard]} testID="setup-signin-claude-code">
        {body}
      </View>
    );
  }
  return (
    <Pressable
      onPress={onChoose}
      disabled={disabled}
      style={pressableClaudeCardStyle}
      testID="setup-signin-claude-code"
    >
      {body}
    </Pressable>
  );
}

const styles = StyleSheet.create((theme) => ({
  container: { flex: 1, backgroundColor: theme.colors.surface0 },
  content: { padding: theme.spacing[6], gap: theme.spacing[3], ...setupColumnStyle },
  lead: { color: theme.colors.foreground, fontSize: theme.fontSize.base },
  card: {
    padding: theme.spacing[4],
    borderRadius: theme.borderRadius.xl,
    backgroundColor: theme.colors.surface2,
    gap: theme.spacing[2],
  },
  pressed: { opacity: 0.7 },
  intro: { gap: theme.spacing[2] },
  heading: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.lg,
    fontWeight: theme.fontWeight.semibold,
  },
  kicker: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.semibold,
    textTransform: "uppercase",
    letterSpacing: 0.5,
  },
  // Option 1: the dino green outline (spring green accent).
  recommendedCard: { borderWidth: theme.borderWidth[2], borderColor: theme.colors.accent },
  // A green chip with the dark ink on it (as on the green buttons): the spring green as text is
  // only ~2:1 on light cards. (A light/dark switch in this sheet does not reach web: CSS variables.)
  recommended: {
    color: theme.colors.accentForeground,
    backgroundColor: theme.colors.accent,
    fontWeight: theme.fontWeight.semibold,
    borderRadius: theme.borderRadius.md,
    paddingHorizontal: theme.spacing[1],
  },
  or: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.semibold,
    textAlign: "center",
  },
  // Option 2: one soft panel under all of pi's providers.
  piBox: {
    padding: theme.spacing[3],
    borderRadius: theme.borderRadius["2xl"],
    backgroundColor: theme.colors.surface1,
    borderWidth: theme.borderWidth[1],
    borderColor: theme.colors.border,
    gap: theme.spacing[3],
  },
  piHead: { gap: theme.spacing[1], paddingHorizontal: theme.spacing[1] },
  optionRow: { flexDirection: "row", alignItems: "center", gap: theme.spacing[3] },
  optionText: { flex: 1, minWidth: 0, gap: theme.spacing[2] },
  titleRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    flexWrap: "wrap",
  },
  chooseGreen: {
    paddingHorizontal: theme.spacing[4],
    paddingVertical: theme.spacing[2],
    borderRadius: theme.borderRadius.lg,
    backgroundColor: theme.colors.accent,
  },
  chooseGreenText: {
    color: theme.colors.accentForeground,
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.semibold,
  },
  chooseGrey: {
    paddingHorizontal: theme.spacing[4],
    paddingVertical: theme.spacing[2],
    borderRadius: theme.borderRadius.lg,
    backgroundColor: theme.colors.surface3,
  },
  chooseGreyText: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.semibold,
  },
  steps: { gap: theme.spacing[1], paddingBottom: theme.spacing[1] },
  progressRow: { flexDirection: "row", alignItems: "center", gap: theme.spacing[2] },
  stepOn: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.semibold,
  },
  title: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.base,
    fontWeight: theme.fontWeight.semibold,
    flexShrink: 1,
  },
  body: { color: theme.colors.foregroundMuted, fontSize: theme.fontSize.sm, flexShrink: 1 },
  ok: { color: theme.colors.foreground, fontSize: theme.fontSize.sm },
  error: { color: theme.colors.destructive, fontSize: theme.fontSize.sm },
  warn: {
    color: theme.colors.destructive,
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.semibold,
  },
  code: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize["2xl"],
    fontWeight: theme.fontWeight.semibold,
    letterSpacing: 2,
    textAlign: "center",
    paddingVertical: theme.spacing[2],
  },
  input: {
    color: theme.colors.foreground,
    backgroundColor: theme.colors.surface0,
    borderRadius: theme.borderRadius.lg,
    paddingHorizontal: theme.spacing[3],
    paddingVertical: theme.spacing[2],
    fontSize: theme.fontSize.base,
  },
  row: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    justifyContent: "space-between",
  },
  badge: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.semibold,
  },
  badgeWarn: {
    color: theme.colors.destructive,
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.semibold,
  },
}));
