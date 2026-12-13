import { execFile } from "node:child_process";
import { lstat, readlink, readFile as readText } from "node:fs/promises";
import path from "node:path";

const MAX_DIFF_BYTES = 512 * 1024;
const MAX_DIFF_LINES = 4000;
const MAX_DIFF_FILES = 500;
const GIT_TIMEOUT_MS = 5000;
const GIT_STATUS_MAX_BUFFER = 4 * 1024 * 1024;
const GIT_BATCH_MAX_BUFFER = 8 * 1024 * 1024;
// Tracked paths are diffed in batches so a view with hundreds of files no
// longer spawns one `git diff` process per file.
const DIFF_CHUNK_SIZE = 50;

function titleFor(agent) {
  return String(agent?.progress?.name || agent?.name || agent?.id || "Agent");
}

function unavailable(agent, text) {
  return {
    agentId: agent?.id,
    title: titleFor(agent),
    kind: "diff",
    loading: false,
    text,
    files: [],
    stale: false,
    available: false,
  };
}

function validGitPath(value) {
  if (
    typeof value !== "string" ||
    !value ||
    value.includes("\0") ||
    value.startsWith("/") ||
    path.win32.isAbsolute(value)
  )
    return false;
  const segments = value.split("/");
  return segments.every((segment) => segment && segment !== "." && segment !== "..");
}

function literalPathspec(value) {
  return `:(literal)${value}`;
}

const GIT_ESCAPE_SEQUENCES = {
  a: "\u{7}",
  b: "\b",
  t: "\t",
  n: "\n",
  v: "\v",
  f: "\f",
  r: "\r",
  '"': '"',
  "\\": "\\",
};

function unquoteGitPath(raw) {
  const text = String(raw || "").trimEnd();
  if (!text.startsWith('"')) return text;
  let value = "";
  for (let index = 1; index < text.length; index++) {
    const char = text[index];
    if (char === '"') break;
    if (char !== "\\") {
      value += char;
      continue;
    }
    const next = text[++index];
    if (Object.hasOwn(GIT_ESCAPE_SEQUENCES, next)) {
      value += GIT_ESCAPE_SEQUENCES[next];
    } else if (/[0-7]/u.test(next || "")) {
      let octal = next;
      while (octal.length < 3 && /[0-7]/u.test(text[index + 1] || "")) {
        octal += text[++index];
      }
      value += String.fromCodePoint(Number.parseInt(octal, 8));
    } else if (next !== undefined) {
      value += next;
    }
  }
  return value;
}

function quotedTokenEnd(text, start) {
  for (let index = start + 1; index < text.length; index++) {
    if (text[index] === "\\") {
      index++;
      continue;
    }
    if (text[index] === '"') return index + 1;
  }
  return text.length;
}

function diffHeaderPath(line) {
  const rest = line.slice("diff --git ".length);
  if (rest.startsWith('"')) {
    const firstEnd = quotedTokenEnd(rest, 0);
    const first = unquoteGitPath(rest.slice(0, firstEnd));
    let secondStart = firstEnd;
    while (rest[secondStart] === " ") secondStart++;
    let second;
    if (rest[secondStart] === '"') {
      second = unquoteGitPath(rest.slice(secondStart, quotedTokenEnd(rest, secondStart)));
    } else {
      second = unquoteGitPath(rest.slice(secondStart));
    }
    if (first.startsWith("a/") && second.startsWith("b/") && first.slice(2) === second.slice(2)) {
      return first.slice(2);
    }
    return first.startsWith("a/") ? first.slice(2) : null;
  }
  // Unquoted headers keep spaces in the path, so find the ` b/` split whose
  // two sides describe the same path.
  for (let index = rest.indexOf(" b/"); index !== -1; index = rest.indexOf(" b/", index + 1)) {
    const left = rest.slice(0, index);
    const right = rest.slice(index + 1);
    if (left.startsWith("a/") && right.startsWith("b/") && left.slice(2) === right.slice(2)) {
      return left.slice(2);
    }
  }
  return null;
}

/** Split one batched `git diff` into per-path sections keyed by repository-relative path. */
function splitDiffSections(output) {
  const sections = new Map();
  const lines = String(output || "").split("\n");
  let currentPath = null;
  let currentLines = null;
  // A type change has separate deletion and creation sections for the same path.
  const save = () => {
    if (currentPath === null) return;
    const previous = sections.get(currentPath);
    const section = currentLines.join("\n");
    sections.set(currentPath, previous ? `${previous}\n${section}` : section);
  };
  for (const line of lines) {
    if (line.startsWith("diff --git ")) {
      save();
      currentPath = diffHeaderPath(line);
      currentLines = [line];
      continue;
    }
    if (currentLines) currentLines.push(line);
  }
  save();
  return sections;
}

function runGit(exec, cwd, args, { allowDiffExit = false, maxBuffer = MAX_DIFF_BYTES + 1 } = {}) {
  const env = {
    ...process.env,
    GIT_OPTIONAL_LOCKS: "0",
    GIT_PAGER: "cat",
    GIT_TERMINAL_PROMPT: "0",
  };
  return new Promise((resolve, reject) => {
    exec(
      "git",
      args,
      { cwd, env, timeout: GIT_TIMEOUT_MS, maxBuffer },
      (error, stdout = "", stderr = "") => {
        const output = Buffer.isBuffer(stdout) ? stdout.toString("utf8") : String(stdout);
        if (!error || (allowDiffExit && error.code === 1)) {
          resolve({ output, isTruncated: false });
          return;
        }
        if (error.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") {
          const partial = error.stdout;
          const partialOutput = Buffer.isBuffer(partial)
            ? partial.toString("utf8")
            : String(partial || "");
          resolve({
            output: output || partialOutput,
            isTruncated: true,
          });
          return;
        }
        const message = stderr || error.message || "git command failed";
        reject(new Error(String(message)));
      },
    );
  });
}

function parseStatusEntry(entry) {
  if (typeof entry !== "string" || entry.length < 4 || entry[2] !== " ") return null;
  const code = entry.slice(0, 2);
  if (/[RC]/u.test(code)) return null;
  let filePath = entry.slice(3);
  if (filePath.startsWith('"')) {
    try {
      filePath = JSON.parse(filePath);
    } catch {
      return null;
    }
  }
  if (filePath.includes(" -> ")) return null;
  return { code, filePath };
}

function currentStatusMap(output) {
  const result = new Map();
  for (const entry of output.split("\0")) {
    if (!entry) continue;
    if (entry.length < 4 || entry[2] !== " ") return null;
    const code = entry.slice(0, 2);
    if (/[RC]/u.test(code)) return null;
    result.set(entry.slice(3), code);
  }
  return result;
}

function recordedStatusMap(status, candidates) {
  if (!Array.isArray(status)) return null;
  const selected = new Set(candidates);
  const result = new Map();
  for (const entry of status) {
    const parsed = parseStatusEntry(entry);
    if (!parsed) return null;
    if (selected.has(parsed.filePath)) result.set(parsed.filePath, parsed.code);
  }
  return result;
}

function sameMap(left, right) {
  if (!left || !right || left.size !== right.size) return false;
  for (const [key, value] of left) if (right.get(key) !== value) return false;
  return true;
}

function diffCounts(diff) {
  if (/^(?:Binary files .* differ|GIT binary patch)/mu.test(diff))
    return { added: null, removed: null };
  let added = 0;
  let removed = 0;
  let isInHunk = false;
  for (const line of diff.split("\n")) {
    if (line.startsWith("diff --git ")) isInHunk = false;
    if (line.startsWith("@@")) {
      isInHunk = true;
      continue;
    }
    if (!isInHunk) continue;
    if (line.startsWith("+")) added++;
    else if (line.startsWith("-")) removed++;
  }
  return { added, removed };
}

async function untrackedSymlinkDiff(repository, filePath) {
  let current = repository;
  const segments = filePath.split("/");
  for (const [index, segment] of segments.entries()) {
    current = path.join(current, segment);
    let details;
    try {
      details = await lstat(current);
    } catch (error) {
      if (error.code === "ENOENT" || error.code === "ENOTDIR") return null;
      throw error;
    }
    if (details.isSymbolicLink()) {
      if (index < segments.length - 1) throw new Error("Changed path descends through a symlink");
      const target = await readlink(current);
      const content = target.split("\n").map((line) => `+${line}`);
      if (!target.endsWith("\n")) content.push(String.raw`\ No newline at end of file`);
      return [
        `diff --git a/${filePath} b/${filePath}`,
        "new file mode 120000",
        "--- /dev/null",
        `+++ b/${filePath}`,
        "@@ -0,0 +1 @@",
        ...content,
      ].join("\n");
    }
    if (index < segments.length - 1 && !details.isDirectory())
      throw new Error("Changed path is not a directory");
  }
  return null;
}

function cappedDiff(text, extraOmissions = []) {
  const sourceLines = text.split("\n");
  if (sourceLines.at(-1) === "") sourceLines.pop();
  const shown = [];
  const noticeParts = [...extraOmissions];
  let bytes = 0;
  let isTruncated = false;
  for (const line of sourceLines) {
    const nextBytes = Buffer.byteLength(line, "utf8") + (shown.length > 0 ? 1 : 0);
    if (shown.length >= MAX_DIFF_LINES - 1 || bytes + nextBytes > MAX_DIFF_BYTES - 128) {
      isTruncated = true;
      break;
    }
    shown.push(line);
    bytes += nextBytes;
  }
  if (isTruncated) noticeParts.unshift("diff output");
  if (noticeParts.length > 0) {
    const summary = `[Omitted ${noticeParts.join(" and ")}.]`;
    shown.push(summary);
  }
  return shown.join("\n");
}

/** Read a worker's uncommitted diff without changing its repository or index. */
export async function readAgentDiff(agent, { exec = execFile, readFile = readText } = {}) {
  if (typeof agent?.resultPath !== "string" || !agent.resultPath.trim())
    return unavailable(agent, "No recorded worker result is available for this agent.");

  let result;
  try {
    result = JSON.parse(await readFile(agent.resultPath, "utf8"));
  } catch {
    return unavailable(agent, "The worker result could not be read.");
  }

  const repository = result?.repository;
  if (typeof repository !== "string" || !path.isAbsolute(repository))
    return unavailable(agent, "The worker result does not name an absolute repository path.");
  const changedPaths = result?.run_delta?.changed_paths;
  if (!Array.isArray(changedPaths))
    return unavailable(agent, "The worker result has no changed-path list.");

  const validPaths = changedPaths.filter(validGitPath);
  const allPaths = [...new Set(validPaths)];
  if (allPaths.length === 0 && changedPaths.length > 0)
    return unavailable(agent, "The worker result has no safe changed paths.");

  const paths = allPaths.slice(0, MAX_DIFF_FILES);
  const invalidCount = changedPaths.length - validPaths.length;
  const excessFileCount = allPaths.length - paths.length;
  const omissionNotes = [];
  if (invalidCount > 0) omissionNotes.push(`${invalidCount} invalid paths`);
  if (excessFileCount > 0) omissionNotes.push(`${excessFileCount} files`);

  if (paths.length === 0) {
    return {
      ...unavailable(agent, "No changed paths were recorded for this run."),
      available: true,
    };
  }

  const statusByPath = new Map();
  let isStatusReliable = true;
  try {
    for (let index = 0; index < paths.length; index += 64) {
      const group = paths.slice(index, index + 64);
      const { output } = await runGit(
        exec,
        repository,
        [
          "--no-pager",
          "status",
          "--porcelain=v1",
          "-z",
          "--untracked-files=all",
          "--no-renames",
          "--",
          ...group.map(literalPathspec),
        ],
        { maxBuffer: GIT_STATUS_MAX_BUFFER },
      );
      const current = currentStatusMap(output);
      if (current) {
        for (const [filePath, code] of current) statusByPath.set(filePath, code);
      } else {
        isStatusReliable = false;
      }
    }
  } catch {
    return unavailable(agent, "The worker repository could not be read.");
  }

  const recorded = recordedStatusMap(result.git_after?.status, paths);
  const isStale = Boolean(recorded && isStatusReliable && !sameMap(recorded, statusByPath));
  const files = paths.map((filePath) => ({ path: filePath, added: null, removed: null }));
  const diffs = [];
  let stoppedAt = paths.length;
  let isCommandTruncated = false;
  let collectedBytes = 0;
  let collectedLines = 0;

  const trackedDiffArgs = (group) => [
    "-c",
    "core.quotePath=false",
    "--no-pager",
    "diff",
    "--no-color",
    "--no-ext-diff",
    "--no-textconv",
    "--no-renames",
    "--src-prefix=a/",
    "--dst-prefix=b/",
    "--unified=3",
    "HEAD",
    "--",
    ...group.map(literalPathspec),
  ];
  const untrackedArgs = (filePath) => [
    "--no-pager",
    "diff",
    "--no-index",
    "--no-color",
    "--no-ext-diff",
    "--no-textconv",
    "--unified=3",
    "--",
    "/dev/null",
    filePath,
  ];
  const readUntrackedDiff = async (filePath) => {
    let response;
    try {
      const symlinkDiff = await untrackedSymlinkDiff(repository, filePath);
      if (symlinkDiff !== null) response = { output: symlinkDiff, isTruncated: false };
    } catch {
      return { error: "The worker diff includes a path through a symlink." };
    }
    try {
      response ??= await runGit(exec, repository, untrackedArgs(filePath), {
        allowDiffExit: true,
      });
    } catch {
      return { error: "The worker diff could not be read." };
    }
    return { response };
  };

  let isReachedCap = false;
  for (
    let chunkStart = 0;
    chunkStart < paths.length && !isReachedCap;
    chunkStart += DIFF_CHUNK_SIZE
  ) {
    const group = paths.slice(chunkStart, chunkStart + DIFF_CHUNK_SIZE);
    const trackedGroup = group.filter((filePath) => statusByPath.get(filePath) !== "??");
    let batchResponse = null;
    let sections = new Map();
    let truncatedPath = null;
    if (trackedGroup.length > 0) {
      try {
        batchResponse = await runGit(exec, repository, trackedDiffArgs(trackedGroup), {
          maxBuffer: GIT_BATCH_MAX_BUFFER,
        });
      } catch {
        return unavailable(agent, "The worker diff could not be read.");
      }
      sections = splitDiffSections(batchResponse.output);
      if (batchResponse.isTruncated) truncatedPath = sections.keys().toArray().at(-1) ?? null;
    }

    for (const [offset, filePath] of group.entries()) {
      if (isReachedCap) continue;
      const index = chunkStart + offset;
      const isUntracked = statusByPath.get(filePath) === "??";
      let response;
      if (isUntracked) {
        const result = await readUntrackedDiff(filePath);
        if (result.error) return unavailable(agent, result.error);
        response = result.response;
      } else if (sections.has(filePath)) {
        response = {
          output: sections.get(filePath),
          isTruncated: batchResponse.isTruncated && filePath === truncatedPath,
        };
      } else if (batchResponse?.output) {
        // A header we could not split: fall back to one command for this path.
        try {
          response = await runGit(exec, repository, trackedDiffArgs([filePath]));
        } catch {
          return unavailable(agent, "The worker diff could not be read.");
        }
      } else {
        response = { output: "", isTruncated: false };
      }
      isCommandTruncated ||= response.isTruncated;
      const diff = response.output;
      const counts = response.isTruncated ? { added: null, removed: null } : diffCounts(diff);
      files[index] = { path: filePath, ...counts };
      if (diff) {
        if (diffs.length > 0) diffs.push("");
        diffs.push(diff.replace(/\n+$/u, ""));
        collectedBytes += Buffer.byteLength(diff, "utf8");
        collectedLines += diff.split("\n").length;
      }
      const isCapped =
        response.isTruncated ||
        collectedBytes >= MAX_DIFF_BYTES ||
        collectedLines >= MAX_DIFF_LINES;
      stoppedAt = isCapped ? index + 1 : stoppedAt;
      isReachedCap = isCapped;
    }
  }

  if (stoppedAt < paths.length) omissionNotes.push(`${paths.length - stoppedAt} files`);
  if (isCommandTruncated) omissionNotes.push("a file diff");
  const diffText = diffs.join("\n");
  const text = cappedDiff(
    diffText || "No diff is available for the recorded paths.",
    omissionNotes,
  );
  return {
    agentId: agent?.id,
    title: titleFor(agent),
    kind: "diff",
    loading: false,
    text,
    files,
    stale: isStale,
    available: true,
  };
}
