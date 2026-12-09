/** Common MISKHub command contract. Providers own persistence, tools own reducers. */
export const WORKSPACE_FORMAT = 1;
export const OPERATION_SCHEMA = 1;
export const isId = value => typeof value === "string" &&
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(value);

export class StorageError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "StorageError";
    this.code = code;
  }
}

export function assertStorage(condition, code, message) {
  if (!condition) throw new StorageError(code, message);
}

export function newManifest() {
  return { format: WORKSPACE_FORMAT, id: crypto.randomUUID(), generation: crypto.randomUUID() };
}

export function validateManifest(manifest) {
  assertStorage(manifest?.format === WORKSPACE_FORMAT && isId(manifest.id) && isId(manifest.generation),
    "FORMAT", "Формат рабочего пространства не поддерживается.");
  return manifest;
}

export function newOperation(session, input) {
  return {
    ...input,
    schemaVersion: OPERATION_SCHEMA,
    operationId: crypto.randomUUID(),
    workspaceId: session.manifest.id,
    generation: session.manifest.generation,
    baseRevision: session.revision,
    recordedAt: new Date().toISOString(),
  };
}

export async function checksum(text) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, "0")).join("");
}

export class WorkspaceSession {
  #backend;
  #tools;
  #closed = false;
  #revision = 0;
  #head = null;

  constructor(backend, manifest, tools) {
    this.#backend = backend;
    this.manifest = Object.freeze(validateManifest(manifest));
    this.#tools = tools;
  }

  get revision() { return this.#revision; }
  capabilities() { return this.#backend.capabilities; }

  async #read() {
    assertStorage(!this.#closed, "CLOSED", "Рабочее пространство закрыто.");
    const journal = await this.#backend.read(this.manifest);
    const previousHead = journal[this.#revision - 1]?.hash ?? null;
    assertStorage(previousHead === this.#head, "HISTORY_CHANGED",
      "История рабочего пространства изменилась вне приложения. Откройте проверенную копию.");
    const states = new Map();
    const seen = new Map();
    for (const [index, entry] of journal.entries()) {
      const command = entry.operation;
      this.#validate(command);
      assertStorage(command.baseRevision === index && !seen.has(command.operationId),
        "JOURNAL", "Нарушена последовательность журнала.");
      this.#apply(states, command);
      seen.set(command.operationId, index + 1);
    }
    this.#revision = journal.length;
    this.#head = journal.at(-1)?.hash ?? null;
    return { journal, states, seen };
  }

  #validate(command) {
    let recorded = NaN;
    if (typeof command?.recordedAt === "string") recorded = Date.parse(command.recordedAt);
    assertStorage(command?.schemaVersion === OPERATION_SCHEMA && isId(command.operationId) &&
      Number.isFinite(recorded) && new Date(recorded).toISOString() === command.recordedAt &&
      Number.isSafeInteger(command.baseRevision) && command.baseRevision >= 0 &&
      Object.hasOwn(this.#tools, command.toolId), "OPERATION", "Неподдерживаемая операция рабочего пространства.");
    assertStorage(command.workspaceId === this.manifest.id && command.generation === this.manifest.generation,
      "WORKSPACE", "Операция относится к другому рабочему пространству или поколению.");
  }

  #apply(states, command) {
    const tool = this.#tools[command.toolId];
    if (!states.has(command.toolId)) states.set(command.toolId, tool.initial());
    tool.apply(states.get(command.toolId), command);
  }

  async query({ toolId }) {
    assertStorage(Object.hasOwn(this.#tools, toolId), "TOOL", "Инструмент не подключён к хранилищу.");
    return this.#backend.lock(this.manifest, async () => {
      const { states, seen } = await this.#read();
      const incomplete = await this.#backend.incomplete?.(seen) ?? 0;
      return { revision: this.revision, state: states.get(toolId) ?? this.#tools[toolId].initial(), incomplete };
    });
  }

  async commit(input) {
    const command = structuredClone(input);
    this.#validate(command);
    return this.#backend.lock(this.manifest, async () => {
      const { journal, states, seen } = await this.#read();
      const existing = seen.get(command.operationId);
      if (existing) {
        assertStorage(JSON.stringify(journal[existing - 1].operation) === JSON.stringify(command),
          "IDEMPOTENCY", "Идентификатор уже использован для другой операции.");
        return { revision: existing, duplicate: true };
      }
      assertStorage(command.baseRevision === this.revision,
        "CONFLICT", "Данные изменились в другой вкладке. Черновик сохранён на экране. Проверьте обновлённые данные перед повтором.");
      this.#apply(states, command);
      const entry = { previous: this.#head, operation: command };
      const hash = await this.#backend.append(this.manifest, this.revision + 1, entry);
      this.#revision += 1;
      this.#head = hash;
      return { revision: this.revision, duplicate: false };
    });
  }

  async exportWorkspace() {
    return this.#backend.lock(this.manifest, async () => {
      const { journal } = await this.#read();
      return { kind: "miskhub-workspace", manifest: this.manifest, journal };
    });
  }

  close() { this.#closed = true; }
}
