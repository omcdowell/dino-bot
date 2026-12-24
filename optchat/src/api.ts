// pi-optchat/api: what the DinoBot bots plugin (a Claude Code bot's memory, turns and /optchat tools) uses from OptChat.
// Everything else in src/ is internal (package.json `exports`). Only modules that do not import pi's packages may be
// re-exported here: the daemon's plugin compiler follows type imports too, and pi's type graph does not load there.
export { bytes, cap, Memory, NODE, tag, type Compression, type Kind } from './memory.ts';
export { classify, CompactorError } from './provider-error.ts';
export { compactorPrompt } from './prompts.ts';
export { readSettings } from './settings.ts';
export { previousExchange, previousExchangeText, type PreviousExchange } from './previous-exchange.ts';
export {
  contextText,
  messageText,
  partsText,
  settledExchange,
  standingInstructions,
  turnBlocks,
  turnContext,
  turnMessages,
  turnView,
  uploadedFileText,
  type MessageContent,
  type TurnContext,
  type TurnContextSettings,
} from './turn-context.ts';
export { task } from './compaction-task.ts';
export { viewBlocks } from './cache.ts';
export { primeFirst } from './prime.ts';
export { writeLine, type PromptBlock } from './write-line.ts';
export { promptParts, sendWith, Turns } from './turn.ts';
export { userText } from './run-log.ts';
export { exportBrowser } from './browser.ts';
export { lockProfile } from './lock.ts';
export { memoryDirectory } from './import/active.ts';
export { pendingImport } from './import/job.ts';
export {
  backgroundRunner,
  backgroundState,
  failBackground,
  finishBackground,
  importStep,
  runBackground,
  startBackground,
} from './import/auto.ts';
export { hostClaudeCode } from './claude-code-host.ts';
export { CLAUDE_CODE_ENV, type ClaudeCodeAnswer, type ClaudeCodeRequest } from './claude-code-wire.ts';
export { compactorOfPick, HOST_SETTINGS_ENV, hostCompactorAt, type HostCompactor } from './host-compactor.ts';
export {
  BUILTIN_SONNET,
  isModelRefusal,
  NEWEST_SONNET,
  newestFirst,
  newestSonnets,
  sonnetVersion,
  type ListedModel,
} from './newest-sonnet.ts';
