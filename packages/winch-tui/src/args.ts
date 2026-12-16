export const DEFAULT_URL = "http://127.0.0.1:38292";
export const DEFAULT_AGENT = "operator";

const USAGE = `Usage: winch-tui [options]

Options:
  --url <base>     winch daemon base URL (default ${DEFAULT_URL})
  --repo <path>    default repo path on the winch daemon host for repo actions
  --help, -h       show this help
  --version, -v    show version

Environment:
  WINCH_OPERATOR_TOKEN   required operator bearer token (never accepted as a flag)
  WINCH_OPERATOR_AGENT   optional agent label for X-Winch-Operator-Agent (default operator)`;

export function normalizeBaseUrl(raw) {
  const value = String(raw ?? "").trim();
  if (!value) throw new Error("--url must not be empty");
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`invalid --url: ${value}`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error(`--url must be http or https: ${value}`);
  }
  if (url.search || url.hash) throw new Error("--url must not include query or fragment");
  if (url.username || url.password) throw new Error("--url must not include credentials");
  const pathname = url.pathname.replace(/\/+$/, "");
  return `${url.origin}${pathname}`;
}

export function parseArgs(argv = [], env = {}) {
  let url = DEFAULT_URL;
  let repo = null;
  let help = false;
  let version = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") {
      help = true;
    } else if (arg === "--version" || arg === "-v") {
      version = true;
    } else if (arg === "--url") {
      const value = argv[++i];
      if (value === undefined) throw new Error("--url requires a value");
      url = normalizeBaseUrl(value);
    } else if (arg.startsWith("--url=")) {
      url = normalizeBaseUrl(arg.slice("--url=".length));
    } else if (arg === "--repo") {
      const value = argv[++i];
      if (value === undefined) throw new Error("--repo requires a value");
      repo = value;
    } else if (arg.startsWith("--repo=")) {
      repo = arg.slice("--repo=".length);
    } else if (arg === "--token" || arg.startsWith("--token=")) {
      throw new Error("tokens are read only from WINCH_OPERATOR_TOKEN, never from flags");
    } else if (arg.startsWith("-")) {
      throw new Error(`unknown option: ${arg}`);
    } else {
      throw new Error(`unexpected argument: ${arg}`);
    }
  }
  if (repo != null && !repo.trim()) throw new Error("--repo must not be empty");
  const token = env.WINCH_OPERATOR_TOKEN ?? "";
  const agent = String(env.WINCH_OPERATOR_AGENT ?? "").trim() || DEFAULT_AGENT;
  return {
    url,
    repo: repo ? repo.trim() : null,
    token,
    agent,
    help,
    version,
    session: env.WINCH_OPERATOR_SESSION || null,
  };
}

export function usageText() {
  return USAGE;
}
