// One action per declared verb; the tool layer supplies the gates and wraps
// the value. `capability.provision` is the same idempotent call the wake uses.
export const actions = {
  provision({ store, itemId }) {
    store.capability.provision("workspace", itemId);
    return { itemId, ...store.workspace.read(itemId) };
  },
};
