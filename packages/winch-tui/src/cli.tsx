import { render } from "@opentui/solid";
import { parseArgs, usageText } from "./args.ts";
import { createSessionId } from "./session.ts";
import { App } from "./app.tsx";

export const VERSION = "0.1.0";

function readArgs() {
  return parseArgs(process.argv.slice(2), process.env);
}

async function main() {
  let args: any;
  try {
    args = readArgs();
  } catch (err: any) {
    console.error(`winch-tui: ${err?.message ?? err}`);
    console.error(usageText());
    process.exitCode = 1;
    return;
  }
  if (args.help) {
    console.log(usageText());
    return;
  }
  if (args.version) {
    console.log(VERSION);
    return;
  }
  const session = args.session || createSessionId();
  const config = {
    baseUrl: args.url,
    token: args.token,
    agent: args.agent,
    repo: args.repo,
    session,
  };
  const reloadConfig = () => {
    try {
      const fresh = readArgs();
      return {
        baseUrl: fresh.url,
        token: fresh.token,
        agent: fresh.agent,
        repo: fresh.repo,
        session,
      };
    } catch {
      return config;
    }
  };
  await render(
    () => <App config={config} reloadConfig={reloadConfig} />,
    { exitOnCtrlC: false, useMouse: true }
  );
}

main().catch((err) => {
  console.error(`winch-tui: ${err?.message ?? err}`);
  process.exitCode = 1;
});
