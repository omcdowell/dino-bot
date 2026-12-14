// The Maestro flow files of test/ios-sim/flows, read without Maestro: the YAML subset they use
// (block mappings and sequences, plain and quoted scalars, comments, a config document then "---"
// then the command list) and Maestro's ${NAME} substitution from the flow's environment.
// No dependencies: the repo root has none (AGENTS.md). Anything outside the subset is an error,
// not a guess, so a new flow construct fails the run loudly instead of running differently.

/** Strips a trailing comment (a # outside quotes, at the start or after whitespace). */
function stripComment(line) {
  let q = null;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (q) {
      if (q === '"' && c === "\\") i++;
      else if (c === q) q = null;
    } else if (c === '"' || c === "'") q = c;
    else if (c === "#" && (i === 0 || /\s/.test(line[i - 1]))) return line.slice(0, i);
  }
  return line;
}

function scalar(text, where) {
  const t = text.trim();
  if (t === "") return null;
  if (t.startsWith('"')) {
    if (!t.endsWith('"') || t.length < 2) throw new Error(`${where}: unterminated string ${t}`);
    return JSON.parse(t.replace(/\\'/g, "'"));
  }
  if (t.startsWith("'")) {
    if (!t.endsWith("'") || t.length < 2) throw new Error(`${where}: unterminated string ${t}`);
    return t.slice(1, -1).replace(/''/g, "'");
  }
  if (/^[[{|>&*!]/.test(t)) throw new Error(`${where}: unsupported YAML: ${t}`);
  if (t === "true") return true;
  if (t === "false") return false;
  return t;
}

/** "key: value" -> [key, value] (value "" when the line ends at the colon); null if not a key line. */
function splitKey(text) {
  let q = null;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) {
      if (q === '"' && c === "\\") i++;
      else if (c === q) q = null;
    } else if (c === '"' || c === "'") q = c;
    else if (c === ":" && (i === text.length - 1 || text[i + 1] === " ")) {
      const key = scalar(text.slice(0, i), "key");
      return [String(key), text.slice(i + 1).trim()];
    }
  }
  return null;
}

function parseDocument(lines) {
  let i = 0;
  function block(indent) {
    const first = lines[i];
    if (first.text === "-" || first.text.startsWith("- ")) return sequence(first.indent);
    return mapping(first.indent);
  }
  function value(rest, parentIndent, where) {
    if (rest !== "") return scalar(rest, where);
    const next = lines[i];
    if (!next || next.indent < parentIndent) return null;
    if (next.indent === parentIndent && !(next.text === "-" || next.text.startsWith("- "))) return null;
    return block(next.indent);
  }
  function sequence(indent) {
    const out = [];
    while (i < lines.length && lines[i].indent === indent && (lines[i].text === "-" || lines[i].text.startsWith("- "))) {
      const line = lines[i];
      const rest = line.text === "-" ? "" : line.text.slice(2);
      const restIndent = indent + 2 + (rest.length - rest.trimStart().length);
      if (rest.trim() === "") {
        i++;
        out.push(lines[i] && lines[i].indent > indent ? block(lines[i].indent) : null);
      } else if (splitKey(rest.trim())) {
        // "- key: ..." starts a mapping whose keys sit at the column after "- ".
        lines[i] = { indent: restIndent, text: rest.trim(), n: line.n };
        out.push(mapping(restIndent));
      } else {
        i++;
        out.push(scalar(rest, `line ${line.n}`));
      }
    }
    return out;
  }
  function mapping(indent) {
    const out = {};
    while (i < lines.length && lines[i].indent === indent) {
      const line = lines[i];
      if (line.text === "-" || line.text.startsWith("- ")) break;
      const kv = splitKey(line.text);
      if (!kv) throw new Error(`line ${line.n}: expected "key: value", got ${line.text}`);
      if (Object.hasOwn(out, kv[0])) throw new Error(`line ${line.n}: duplicate key ${kv[0]}`);
      i++;
      out[kv[0]] = value(kv[1], indent, `line ${line.n}`);
    }
    return out;
  }
  if (lines.length === 0) return null;
  const v = block(lines[0].indent);
  if (i < lines.length) throw new Error(`line ${lines[i].n}: unexpected indentation: ${lines[i].text}`);
  return v;
}

/** A YAML text of one or more documents -> their values. */
export function parseYamlDocuments(text) {
  const docs = [[]];
  text.split(/\r?\n/).forEach((raw, idx) => {
    if (/^---\s*$/.test(raw)) { docs.push([]); return; }
    if (/\t/.test(raw.match(/^\s*/)[0])) throw new Error(`line ${idx + 1}: tab indentation`);
    const line = stripComment(raw).replace(/\s+$/, "");
    if (line.trim() === "") return;
    docs[docs.length - 1].push({ indent: line.length - line.trimStart().length, text: line.trim(), n: idx + 1 });
  });
  if (docs[0].length === 0 && docs.length > 1) docs.shift();
  return docs.map(parseDocument);
}

/** Maestro's ${NAME} in every string of a value, from env (a flow -e or APP_ID). A name the flow
 * was not given is an error: Maestro's script engine fails on an undefined name too. */
export function substitute(value, env) {
  if (typeof value === "string") {
    return value.replace(/\$\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}/g, (_, name) => {
      if (!Object.hasOwn(env, name)) throw new Error(`flow variable ${name} is not set`);
      return String(env[name]);
    });
  }
  if (Array.isArray(value)) return value.map((v) => substitute(v, env));
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, substitute(v, env)]));
  return value;
}

/** A flow file's text -> { config, commands } with ${...} filled in. */
export function parseFlow(text, env) {
  const docs = parseYamlDocuments(text);
  if (docs.length !== 2) throw new Error(`a flow is a config document, "---" and the commands (${docs.length} documents)`);
  const [config, commands] = docs;
  if (!Array.isArray(commands)) throw new Error("the flow's commands are not a list");
  return { config: substitute(config ?? {}, env), commands: substitute(commands, env) };
}
