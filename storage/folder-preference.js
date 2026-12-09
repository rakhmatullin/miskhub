// Device convenience only. The handle can be lost without affecting the workspace.
export async function folderPreference(key, folder) {
  const db = await new Promise((resolve, reject) => {
    const request = indexedDB.open("miskhub-storage", 1);
    request.onupgradeneeded = () => request.result.createObjectStore("folders");
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  try {
    return await new Promise((resolve, reject) => {
      const writable = folder !== undefined;
      const tx = db.transaction("folders", writable ? "readwrite" : "readonly");
      const store = tx.objectStore("folders");
      const request = !writable ? store.get(key) : folder === null ? store.delete(key) : store.put(folder, key);
      tx.oncomplete = () => resolve(request.result);
      tx.onabort = () => reject(tx.error);
    });
  } finally { db.close(); }
}
