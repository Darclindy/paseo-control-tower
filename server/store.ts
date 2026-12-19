import { createHash, randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  writeFileSync,
  rmSync,
} from "node:fs";
import { join } from "node:path";
import { EventEmitter } from "node:events";
import { stateSchema, type State } from "../shared/contracts";
import { empty } from "./model";

// Synchronous transactions contain no await. Hooks and concurrent tool/RPC calls
// see either the previous complete snapshot or the committed next snapshot.
export class Store {
  events = new EventEmitter();
  constructor(private dir: string) {
    mkdirSync(dir, { recursive: true });
    this.events.setMaxListeners(0);
  }
  file(id: string) {
    return join(
      this.dir,
      createHash("sha256").update(id).digest("hex") + ".json",
    );
  }
  exists(id: string) {
    return existsSync(this.file(id));
  }
  read(id: string) {
    const file = this.file(id);
    return existsSync(file)
      ? stateSchema.parse(JSON.parse(readFileSync(file, "utf8")))
      : empty(id);
  }
  delete(id: string) {
    rmSync(this.file(id), { force: true });
  }
  migrate(legacyId: string, targetId: string, root?: string) {
    if (legacyId === targetId || this.exists(targetId) || !this.exists(legacyId))
      return false;
    const legacy = this.read(legacyId);
    const migrated: State = stateSchema.parse({
      ...legacy,
      workspaceId: targetId,
      root: root || legacy.root,
      chief: legacy.chief
        ? {
            ...legacy.chief,
            workspaceId: legacy.chief.workspaceId ?? legacy.workspaceId,
          }
        : null,
      workers: legacy.workers.map((w) => ({
        ...w,
        workspaceId: w.workspaceId ?? legacy.workspaceId,
      })),
    });
    const dest = this.file(targetId),
      tmp = dest + "." + randomUUID();
    try {
      writeFileSync(tmp, JSON.stringify(migrated), { flag: "wx", mode: 0o600 });
      renameSync(tmp, dest);
    } finally {
      rmSync(tmp, { force: true });
    }
    this.events.emit(targetId, migrated);
    this.events.emit("*", migrated);
    return true;
  }
  all() {
    return readdirSync(this.dir)
      .filter((n) => /^[a-f0-9]{64}\.json$/.test(n))
      .map((n) =>
        stateSchema.parse(JSON.parse(readFileSync(join(this.dir, n), "utf8"))),
      );
  }
  update(id: string, fn: (s: State) => void) {
    const s = this.read(id),
      before = JSON.stringify(stateSchema.parse(s));
    fn(s);
    const body = JSON.stringify(stateSchema.parse(s));
    if (before !== body) {
      const dest = this.file(id),
        tmp = dest + "." + randomUUID();
      try {
        writeFileSync(tmp, body, { flag: "wx", mode: 0o600 });
        renameSync(tmp, dest);
      } finally {
        rmSync(tmp, { force: true });
      }
      this.events.emit(id, s);
      this.events.emit("*", s);
    }
    return s;
  }
}
