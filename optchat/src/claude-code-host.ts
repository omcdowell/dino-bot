/**
 * The pi side's call to the host's Claude Code (claude-code.ts says when it is used). Kept free of pi's types: the bots
 * plugin reaches it through `pi-optchat/api`, and pi's type graph must not follow.
 */
import { request } from 'node:http';
import { CLAUDE_CODE_ENV, type ClaudeCodeAnswer, type ClaudeCodeRequest } from './claude-code-wire.ts';

/** Longer than the host's own limit on a call, so the host's reason is the one heard. */
const ANSWER_MS = 5 * 60_000;

export type ClaudeCodeAsk = (req: ClaudeCodeRequest, signal: AbortSignal) => Promise<ClaudeCodeAnswer>;

/** The host's Claude Code, or undefined when the host offers none. */
export function hostClaudeCode(env: NodeJS.ProcessEnv = process.env): ClaudeCodeAsk | undefined {
  const socketPath = env[CLAUDE_CODE_ENV];
  if (!socketPath) return undefined;
  return (req, signal) =>
    new Promise((resolve, reject) => {
      const body = JSON.stringify(req);
      const call = request(
        {
          socketPath,
          method: 'POST',
          path: '/complete',
          signal,
          headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) },
        },
        response => {
          const parts: Buffer[] = [];
          response.on('data', (part: Buffer) => parts.push(part));
          response.on('error', reject);
          response.on('end', () => {
            try {
              const answer = JSON.parse(Buffer.concat(parts).toString('utf8')) as ClaudeCodeAnswer;
              if (!('text' in answer) && !('error' in answer)) throw new Error('no text');
              resolve(answer);
            } catch {
              reject(new Error(`the host's answer could not be read (status ${response.statusCode})`));
            }
          });
        },
      );
      call.setTimeout(ANSWER_MS, () => call.destroy(new Error('no answer from the host')));
      // No socket there: the host is gone or restarting, so nothing was tried.
      call.on('error', (error: NodeJS.ErrnoException) =>
        error.code === 'ENOENT' || error.code === 'ECONNREFUSED' ? resolve({ error: error.message, missing: true }) : reject(error),
      );
      call.end(body);
    });
}
