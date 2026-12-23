export function minSnapshotCursor(snapshots: Record<string, any> | null | undefined) {
  if (!snapshots) return 0;
  const cursors = [];
  for (const key of ["queues", "backlog", "dispatch", "activity", "events"]) {
    const value = snapshots[key]?.cursor;
    if (typeof value === "number" && Number.isFinite(value) && value >= 0) cursors.push(value);
  }
  if (!cursors.length) return 0;
  return Math.min(...cursors);
}

export function missingTokenError(token: string, baseUrl: string) {
  if (token && String(token).trim()) return null;
  return {
    code: "missing_token",
    status: 0,
    title: "WINCH_OPERATOR_TOKEN is not set",
    message: `winch-tui needs an operator token to connect to ${baseUrl}.`,
    hint: "Export WINCH_OPERATOR_TOKEN (for example: openssl rand -hex 32) and restart the TUI.",
    retryable: true,
  };
}

export function describeStartupError(err: any, opts: { baseUrl?: string } = {}) {
  const baseUrl = opts.baseUrl ?? "";
  const status = Number(err?.status ?? 0);
  const code = err?.code ?? (err?.name === "OperatorApiError" ? "internal_error" : "error");
  const raw = String(err?.message ?? err ?? "startup failed");
  if (code === "missing_token") {
    return {
      code, status: 0,
      title: "Operator token missing",
      message: raw,
      hint: "Set WINCH_OPERATOR_TOKEN in the environment, then retry.",
      retryable: true,
    };
  }
  if (code === "operator_disabled" || status === 503) {
    return {
      code: "operator_disabled", status,
      title: "Operator surface disabled",
      message: raw,
      hint: "Start winch with WINCH_OPERATOR_TOKEN set (in addition to WINCH_BEARER) and retry.",
      retryable: true,
    };
  }
  if (code === "unauthorized" || status === 401) {
    return {
      code: "unauthorized", status,
      title: "Operator token rejected",
      message: raw,
      hint: "Check WINCH_OPERATOR_TOKEN matches the daemon's WINCH_OPERATOR_TOKEN (WINCH_BEARER is not accepted here).",
      retryable: true,
    };
  }
  if (code === "invalid_identity" || (status === 400 && /identity/i.test(raw))) {
    return {
      code: "invalid_identity", status,
      title: "Operator identity rejected",
      message: raw,
      hint: "WINCH_OPERATOR_AGENT must be a clean non-reserved layer label such as operator; restart to get a fresh session id.",
      retryable: true,
    };
  }
  if (code === "forbidden" || status === 403) {
    return {
      code: "forbidden", status,
      title: "Operator route refused",
      message: raw,
      hint: "winch-tui v1 connects only to a local daemon URL (loopback host, matching Origin).",
      retryable: true,
    };
  }
  if (code === "network_error" || code === "aborted") {
    return {
      code: code === "network_error" ? "network_error" : "unreachable", status,
      title: "Cannot reach winch daemon",
      message: raw,
      hint: baseUrl ? `Check that "winch serve --mcp http" is running at ${baseUrl}, then retry.` : "Check the daemon URL and retry.",
      retryable: true,
    };
  }
  return {
    code, status,
    title: "Operator console startup failed",
    message: raw,
    hint: "Check the daemon status and configuration, then retry.",
    retryable: true,
  };
}

export function startupErrorView({ token, error, baseUrl }) {
  if (!token || !String(token).trim()) {
    return describeStartupError(missingTokenError(token, baseUrl), { baseUrl });
  }
  if (!error) return null;
  return describeStartupError(error, { baseUrl });
}
