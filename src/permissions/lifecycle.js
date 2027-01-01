import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { defaultPermissionsPath, lastGoodPath } from "./common.js";
import { compilePermissionsText } from "./compile.js";

// ---- file lifecycle ------------------------------------------------------

function sha256(buffer) {
  return createHash("sha256").update(buffer).digest("hex");
}

function isoSeconds(date) {
  return new Date(date).toISOString().replace(/\.\d{3}Z$/, "Z");
}

function stamp(date) {
  return new Date(date).toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
}

function atomicWrite(filePath, data) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(
    dir,
    `.${path.basename(filePath)}.${process.pid}.${Math.random().toString(16).slice(2)}.tmp`,
  );
  try {
    fs.writeFileSync(tmp, data);
    fs.renameSync(tmp, filePath);
  } catch (err) {
    try { fs.rmSync(tmp, { force: true }); } catch {}
    throw err;
  }
}

function warningLines(warnings, existingText) {
  return warnings.filter((w) => !existingText.includes(`# ${w.message}`));
}

function appendWarningComment(text, warnings, date) {
  if (warnings.length === 0) return { text, changed: false };
  const header = `# --- winch warning at ${isoSeconds(date)} ---`;
  const lines = warnings.map((w) => `# ${w.message}`);
  const prefix = text.endsWith("\n") ? "" : "\n";
  return { text: `${text}${prefix}${header}\n${lines.join("\n")}\n`, changed: true };
}

function nextRejectedPath(filePath, date) {
  const base = `${filePath}.${stamp(date)}`;
  let candidate = `${base}.rejected`;
  let n = 2;
  while (fs.existsSync(candidate)) {
    candidate = `${base}-${n}.rejected`;
    n += 1;
  }
  return candidate;
}

function rejectedComment(error, filePath, date) {
  const detail = String(error?.message ?? error).split("\n")[0];
  const line = error?.line ?? 1;
  const column = error?.column ?? 1;
  return [
    `# --- winch rejected this file at ${isoSeconds(date)} ---`,
    `# error: ${detail}`,
    `# at: line ${line}, column ${column}`,
    `# fix: correct the file and write a new ${filePath}; winch retries on change`,
    "",
  ].join("\n");
}

function rejectActiveFile(filePath, text, error, date, logger) {
  const rejected = nextRejectedPath(filePath, date);
  try {
    fs.renameSync(filePath, rejected);
    const prefix = text.endsWith("\n") ? "" : "\n";
    try {
      fs.appendFileSync(rejected, `${prefix}${rejectedComment(error, filePath, date)}`);
    } catch (err) {
      logger?.warn?.(`winch: failed to append rejection note to ${rejected}: ${err?.message ?? err}`);
    }
  } catch (err) {
    logger?.warn?.(`winch: failed to reject ${filePath}: ${err?.message ?? err}`);
    throw err;
  }
  return rejected;
}

function logSummary(logger, snapshot) {
  logger?.info?.(
    `winch: permissions loaded from ${snapshot.filePath} (${snapshot.profileNames.join(", ")}; ${snapshot.toolCount} tool grant${snapshot.toolCount === 1 ? "" : "s"})`,
  );
}

function acceptText({ text, filePath, logger, clock, writeActive = true, refreshLastGood = true, surface }) {
  const { snapshot, warnings } = compilePermissionsText(text, { filePath, surface });
  const now = clock();
  const newWarnings = warningLines(warnings, text);
  let finalText = text;
  let activeWriteFailed = false;
  if (newWarnings.length > 0) {
    const appended = appendWarningComment(text, newWarnings, now);
    if (writeActive) {
      try {
        atomicWrite(filePath, appended.text);
        finalText = appended.text;
      } catch (err) {
        activeWriteFailed = true;
        logger?.warn?.(`winch: failed to append permission warning to ${filePath}: ${err?.message ?? err}`);
      }
    } else {
      finalText = appended.text;
    }
  }
  for (const warning of warnings) logger?.warn?.(`winch: ${warning.message}`);
  const lastGoodBytes = activeWriteFailed ? text : finalText;
  if (refreshLastGood) {
    try {
      atomicWrite(lastGoodPath(filePath), lastGoodBytes);
    } catch (err) {
      logger?.warn?.(`winch: failed to refresh ${lastGoodPath(filePath)}: ${err?.message ?? err}`);
    }
  }
  logSummary(logger, snapshot);
  return { snapshot, warnings, newWarnings, finalText: finalText, activeText: finalText };
}

function tryReadLastGood(filePath, logger, clock, surface) {
  const lgPath = lastGoodPath(filePath);
  if (!fs.existsSync(lgPath)) return null;
  let bytes;
  try {
    bytes = fs.readFileSync(lgPath);
  } catch (err) {
    logger?.warn?.(`winch: cannot read ${lgPath}: ${err?.message ?? err}`);
    return null;
  }
  try {
    const accepted = acceptText({
      text: bytes.toString("utf8"),
      filePath: lgPath,
      logger: null,
      clock,
      writeActive: false,
      refreshLastGood: false,
      surface,
    });
    return { bytes, snapshot: accepted.snapshot, acceptedText: accepted.finalText };
  } catch (err) {
    logger?.warn?.(`winch: ${lgPath} is not valid permissions YAML: ${err?.message ?? err}`);
    return null;
  }
}

function restoreLastGood(filePath, lastGoodBytes) {
  atomicWrite(filePath, lastGoodBytes);
}

/** CLI-facing loader: accepts the active file, falling back to last-good once. */
export function loadPermissionsForCli({ filePath = defaultPermissionsPath(), logger = null, clock = () => new Date(), surface } = {}) {
  if (!surface) throw new Error("winch: permissions loading requires a tool grant surface");
  let bytes;
  try {
    bytes = fs.readFileSync(filePath);
  } catch (err) {
    if (err?.code === "ENOENT") {
      throw new Error(`winch: refused: permissions file not found at ${filePath}`);
    }
    throw err;
  }
  const text = bytes.toString("utf8");
  try {
    return acceptText({ text, filePath, logger, clock, surface }).snapshot;
  } catch (err) {
    const rejected = rejectActiveFile(filePath, text, err, clock(), logger);
    logger?.warn?.(`winch: rejected ${filePath}: ${err.message} (saved as ${rejected})`);
    const lastGood = tryReadLastGood(filePath, logger, clock, surface);
    if (!lastGood) {
      throw new Error(`winch: refused permissions file ${filePath}: ${err.message} (rejected copy: ${rejected})`);
    }
    restoreLastGood(filePath, lastGood.bytes);
    logger?.warn?.(`winch: restored ${lastGoodPath(filePath)} to ${filePath}`);
    return acceptText({
      text: lastGood.bytes.toString("utf8"),
      filePath,
      logger,
      clock,
      surface,
    }).snapshot;
  }
}

export class PermissionsManager {
  constructor({ filePath = defaultPermissionsPath(), logger = null, clock = () => new Date(), watchIntervalMs = 1000, surface } = {}) {
    if (!surface) throw new Error("winch: permissions manager requires a tool grant surface");
    this.filePath = filePath;
    this.surface = surface;
    this.logger = logger;
    this.clock = clock;
    this.watchIntervalMs = watchIntervalMs;
    this.current = null;
    this.lastSeenHash = null;
    this.watching = false;
    this.closed = false;
    this.debounceTimer = null;
    this.fileListener = null;
    this.reconcileTimer = null;
  }

  get loaded() {
    return this.current !== null;
  }

  get snapshot() {
    return this.current;
  }

  start() {
    let bytes = null;
    try {
      bytes = fs.readFileSync(this.filePath);
    } catch (err) {
      if (err?.code !== "ENOENT") throw err;
    }
    if (bytes === null) {
      this.current = null;
      this.lastSeenHash = null;
      this.logger?.warn?.(
        `winch: permissions file not found at ${this.filePath}; MCP HTTP denies /mcp requests until a permissions file is created`,
      );
      this.startWatcher();
      return { mode: "absent", snapshot: null };
    }
    const text = bytes.toString("utf8");
    try {
      const accepted = acceptText({
        text,
        filePath: this.filePath,
        logger: this.logger,
        clock: this.clock,
        surface: this.surface,
      });
      this.current = accepted.snapshot;
      this.lastSeenHash = sha256(fs.readFileSync(this.filePath));
      this.startWatcher();
      return { mode: "loaded", snapshot: this.current };
    } catch (err) {
      const rejected = rejectActiveFile(this.filePath, text, err, this.clock(), this.logger);
      this.logger?.warn?.(`winch: rejected ${this.filePath}: ${err.message} (saved as ${rejected})`);
      const lastGood = tryReadLastGood(this.filePath, this.logger, this.clock, this.surface);
      if (!lastGood) {
        throw new Error(`winch: refused permissions file ${this.filePath}: ${err.message} (rejected copy: ${rejected})`);
      }
      restoreLastGood(this.filePath, lastGood.bytes);
      this.logger?.warn?.(`winch: restored ${lastGoodPath(this.filePath)} to ${this.filePath}; serving permissions from last-good`);
      const accepted = acceptText({
        text: lastGood.bytes.toString("utf8"),
        filePath: this.filePath,
        logger: this.logger,
        clock: this.clock,
        surface: this.surface,
      });
      this.current = accepted.snapshot;
      this.lastSeenHash = sha256(fs.readFileSync(this.filePath));
      this.startWatcher();
      return { mode: "last-good", snapshot: this.current, rejected };
    }
  }

  startWatcher() {
    if (this.watching || this.closed) return;
    this.watching = true;
    this.fileListener = () => this.schedule();
    fs.watchFile(this.filePath, { interval: this.watchIntervalMs, persistent: true }, this.fileListener);
    // fs.watchFile takes its baseline stat asynchronously, so an edit landing
    // before that callback would never fire a change event. One delayed check
    // reconciles against lastSeenHash once the baseline exists.
    this.reconcileTimer = setTimeout(() => {
      this.reconcileTimer = null;
      this.check();
    }, this.watchIntervalMs);
  }

  schedule() {
    if (this.closed || !this.watching) return;
    if (this.debounceTimer) clearTimeout(this.debounceTimer);
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null;
      this.check();
    }, 50);
  }

  check() {
    if (this.closed) return;
    let bytes;
    try {
      bytes = fs.readFileSync(this.filePath);
    } catch (err) {
      if (err?.code === "ENOENT") {
        if (this.current) {
          this.logger?.warn?.(`winch: permissions file ${this.filePath} disappeared; keeping current snapshot`);
          const lastGood = tryReadLastGood(this.filePath, this.logger, this.clock, this.surface);
          if (lastGood) {
            try {
              restoreLastGood(this.filePath, lastGood.bytes);
              this.lastSeenHash = sha256(lastGood.bytes);
            } catch (writeErr) {
              this.logger?.warn?.(`winch: failed to restore ${this.filePath}: ${writeErr?.message ?? writeErr}`);
            }
          }
        }
        return;
      }
      this.logger?.warn?.(`winch: permissions reload read failed: ${err?.message ?? err}`);
      return;
    }
    const hash = sha256(bytes);
    if (this.lastSeenHash !== null && hash === this.lastSeenHash) return;
    if (this.lastSeenHash === null && this.current === null) {
      // Was absent at startup: a new file is a valid reload target.
    }
    const text = bytes.toString("utf8");
    try {
      const accepted = acceptText({
        text,
        filePath: this.filePath,
        logger: this.logger,
        clock: this.clock,
        surface: this.surface,
      });
      this.current = accepted.snapshot;
      this.lastSeenHash = sha256(fs.readFileSync(this.filePath));
    } catch (err) {
      let rejected = null;
      try {
        rejected = rejectActiveFile(this.filePath, text, err, this.clock(), this.logger);
      } catch (rejectErr) {
        this.logger?.warn?.(`winch: failed to reject invalid ${this.filePath}: ${rejectErr?.message ?? rejectErr}`);
      }
      this.logger?.warn?.(
        `winch: rejected reload of ${this.filePath}: ${err.message}${rejected ? ` (saved as ${rejected})` : ""}; keeping current snapshot`,
      );
      const lastGood = tryReadLastGood(this.filePath, this.logger, this.clock, this.surface);
      if (lastGood) {
        try {
          restoreLastGood(this.filePath, lastGood.bytes);
          this.lastSeenHash = sha256(lastGood.bytes);
        } catch (writeErr) {
          this.logger?.warn?.(`winch: failed to restore ${lastGoodPath(this.filePath)}: ${writeErr?.message ?? writeErr}`);
        }
      } else {
        this.lastSeenHash = null;
      }
    }
  }

  close() {
    this.closed = true;
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    if (this.reconcileTimer) {
      clearTimeout(this.reconcileTimer);
      this.reconcileTimer = null;
    }
    if (this.watching) {
      fs.unwatchFile(this.filePath, this.fileListener);
      this.watching = false;
      this.fileListener = null;
    }
  }
}

export function createPermissionsManager(options = {}) {
  return new PermissionsManager(options);
}
