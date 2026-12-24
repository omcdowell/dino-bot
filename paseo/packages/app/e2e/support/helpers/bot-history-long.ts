import { readdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { expect, type Page } from "@playwright/test";

export const q = (n: number) => `HM-q-${String(n).padStart(5, "0")}`;
export const a = (n: number) => `HM-a-${String(n).padStart(5, "0")}`;
export const ask = (n: number) => `Question ${q(n)}: how is the clock doing?`;
export const all = (turns: number) =>
  Array.from({ length: turns }, (_u, k) => [q(k + 1), a(k + 1)]).flat();
export const DEEP = "marmalade sandwich";

/** Replaces a lab bot's log: `turns` turns, tools(n) calls each, `pad` more characters per result; an import first, then day files. */
export function longLog(
  dir: string,
  bot: string,
  turns: number,
  tools: (n: number) => number,
  pad = 0,
) {
  const main = path.join(dir, "o/profiles", bot, "main");
  for (const f of readdirSync(main)) rmSync(path.join(main, f));
  const rows: Array<{ kind: string; text: string }> = [];
  const filler = "lorem ipsum ".repeat(Math.ceil(pad / 12)).slice(0, pad);
  for (let n = 1; n <= turns; n++) {
    rows.push({ kind: "user", text: ask(n) });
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

/**
 * Scrolls from the newest message to the first of `expected` in steps under one screen, so that every message is on
 * screen at some point: one that never is, is missing from the chat.
 */
export async function readUp(page: Page, expected: string[]) {
  const scroll = page.locator('[data-testid="agent-chat-scroll"]:visible').first();
  const place = new Map(expected.map((id, i) => [id, i]));
  const seen = new Set<string>();
  const duplicates = new Set<string>();
  let ordered = true;
  const look = async () => {
    const ids: string[] = (await scroll.innerText()).match(/HM-[qa]-\d+/g) ?? [];
    ids.forEach((id, i) => {
      if (ids.indexOf(id) !== i) duplicates.add(id);
      else if (i > 0 && place.get(ids[i - 1]!)! > place.get(id)!) ordered = false;
      seen.add(id);
    });
  };
  await expect(page.getByText(expected.at(-1)!).first()).toBeVisible({ timeout: 30_000 });
  await scroll.hover();
  await look();
  while (!seen.has(expected[0]!)) {
    const had = seen.size;
    await page.mouse.wheel(0, -400);
    await page.evaluate(
      () =>
        new Promise<void>((resolve) => {
          requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
        }),
    );
    await look();
    if (seen.size > had || (await scroll.evaluate((e) => e.scrollTop)) > 0) continue;
    // At the top: an older page brings new messages, the start of the history does not.
    const more = expect.poll(async () => (await look(), seen.size), { timeout: 10_000 });
    if (
      !(await more.toBeGreaterThan(had).then(
        () => true,
        () => false,
      ))
    )
      break;
  }
  return {
    shown: seen.size,
    missing: expected.filter((id) => !seen.has(id)),
    duplicates: [...duplicates],
    ordered,
  };
}
