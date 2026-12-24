import { readdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

export const q = (n: number) => `HM-q-${String(n).padStart(5, "0")}`;
export const a = (n: number) => `HM-a-${String(n).padStart(5, "0")}`;
export const ask = (n: number) => `Question ${q(n)}: how is the clock doing?`;
export const all = (turns: number) =>
  Array.from({ length: turns }, (_u, k) => [q(k + 1), a(k + 1)]).flat();
/** The same question as another bot sends it: the chat shows it as a DM card. */
export const dm = (n: number) =>
  `[dm 01TEST${String(n).padStart(5, "0")} from helper to pi kind=request hop=1 re=-]\n${ask(n)}`;
export const DEEP = "marmalade sandwich";

/** Replaces a lab bot's log: `turns` turns, tools(n) calls each, `pad` more characters per result; an import first, then day files. */
export function longLog(
  dir: string,
  bot: string,
  turns: number,
  tools: (n: number) => number,
  pad = 0,
  prompt: (n: number) => string = ask,
) {
  const main = path.join(dir, "o/profiles", bot, "main");
  for (const f of readdirSync(main)) rmSync(path.join(main, f));
  const rows: Array<{ kind: string; text: string }> = [];
  const filler = "lorem ipsum ".repeat(Math.ceil(pad / 12)).slice(0, pad);
  for (let n = 1; n <= turns; n++) {
    rows.push({ kind: "user", text: prompt(n) });
    for (let t = 0; t < tools(n); t++)
      rows.push(
        { kind: "tool", text: `Bash {"command":"echo check-${n}-${t}"}` },
        { kind: "echo", text: `Bash: check-${n}-${t} ${filler}` },
      );
    rows.push({
      kind: "talk",
      text: `Answer ${a(n)}: it is on time.${n === 9 ? ` Keep the ${DEEP}.` : ""}`,
    });
  }
  const ended = (lines: string[]) => lines.map((l) => `${l}\n`).join("");
  const line = (r: object, i: number) =>
    JSON.stringify({
      i,
      ...r,
      date: new Date(Date.parse("2026-01-01T08:00:00Z") + i * 60_000).toISOString(),
      size: 40,
    });
  const text = rows.map(line);
  writeFileSync(path.join(main, "000-import.jsonl"), ended(text.slice(0, 101)));
  for (let at = 101, day = 1; at < text.length; at += 1000, day++)
    writeFileSync(
      path.join(main, `${new Date(Date.UTC(2026, 1, day)).toISOString().slice(0, 10)}.jsonl`),
      ended(text.slice(at, at + 1000)),
    );
  const nodes: string[] = [];
  for (let l = 0; 2 ** l <= rows.length; l++)
    for (let i = 0; (i + 1) * 2 ** l <= rows.length; i++)
      nodes.push(JSON.stringify({ l, i, text: `part ${l}.${i}` }));
  writeFileSync(path.join(dir, "o/profiles", bot, "tree/2026-12-01.jsonl"), ended(nodes));
  return rows.length;
}
