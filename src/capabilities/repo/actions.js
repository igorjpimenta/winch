// One action per declared verb. The tool layer owns class, toggle, ownership
// and argument gates; these handlers own what the verb means and return the
// value the tool wraps. Throwing an Error whose message starts with "repo:"
// is the refusal the caller reads.
export const actions = {
  read({ store, itemId }) {
    const read = store.capability.read("repo", itemId);
    if (!read) throw new Error(`repo: not found: ${itemId}`);
    return read;
  },
  list({ store, itemId, args }) {
    return store.repo.list({
      itemId: args.itemId ?? itemId ?? undefined,
      storyId: args.storyId,
      epicId: args.epicId,
      remote: args.remote,
    });
  },
  bind({ store, itemId, args, cli = false }) {
    const key = String(args.remote ?? "").trim();
    if (!cli && !store.repo.getRepo(key)) {
      throw new Error(`repo: ${args.remote} is not a registered remote — ask an operator to add it`);
    }
    const row = store.repo.bind({
      itemId,
      remote: args.remote,
      base: args.base,
      branch: args.branch,
      force: args.force ?? false,
    });
    if (cli) return row;
    return {
      itemId,
      state: row.state,
      branch: row.branch,
      base: row.base,
      path: row.path,
      error: row.error ?? null,
    };
  },
  check({ store, itemId, args }) {
    return store.repo.probe({ itemId, timeoutMs: args.timeoutMs ?? 30_000 });
  },
  async checkout({ store, itemId, args }) {
    const row = await store.repo.checkout({
      itemId,
      force: args.force ?? false,
      timeoutMs: args.timeoutMs ?? 180_000,
    });
    return {
      itemId,
      state: row.state,
      branch: row.branch,
      base: row.base,
      path: row.path,
      error: row.error ?? null,
    };
  },
  prune({ store, args }) {
    return store.repo.prune({
      olderThanMs: args.olderThanMs ?? 0,
      dryRun: args.dryRun ?? false,
      force: args.force ?? false,
    });
  },
  remote_add({ store, args }) {
    return store.repo.remoteAdd({ remote: args.remote });
  },
};
