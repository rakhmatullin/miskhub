import { WorkspaceSession, checksum, newManifest } from "./workspace.js";

export function memoryProvider() {
  const manifest = newManifest();
  const journal = [];
  let queue = Promise.resolve();
  const backend = {
    capabilities: Object.freeze({ mode: "memory", persistent: false, sync: false }),
    lock(_manifest, action) {
      const result = queue.then(action);
      queue = result.catch(() => {});
      return result;
    },
    async read() { return journal.slice(); },
    async append(_manifest, _sequence, entry) {
      const hash = await checksum(JSON.stringify(entry));
      journal.push({ ...entry, hash });
      return hash;
    },
  };
  return { openWorkspace: async tools => new WorkspaceSession(backend, manifest, tools) };
}
