// The owner's integrations (docs/integrations.md): what each one is, whether it is connected, and the secrets the owner set from
// the Integrations page. One store per instance, in its own state directory (`<state>/integrations/`, directory 0700, files
// 0600), so Nova's secrets are never readable by ORBIT and the reverse.
//
// A secret is written once and never returned by any route: the page only learns that it is set, when, and a short hint (the
// host and last 4 characters). It is never sent to the model, logged, put in a notification or in /status.
//
// Precedence: a systemd credential installed by an admin (`$CREDENTIALS_DIRECTORY/<persona id>.<credential>`) wins, and the
// integration shows as "managed on the server" (read-only on the page). Deleting that file on the host hands it to the page.
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PERSONA } from "./persona.ts";

export type Stored = { value: Record<string, string>; setAt: string; hint: string };
const NAME = /^[a-z][a-z0-9-]{0,30}$/;

export function integrationStore(stateDir: string | undefined, env: NodeJS.ProcessEnv = process.env, now: () => Date = () => new Date()) {
  const dir = stateDir ? join(stateDir, "integrations") : undefined;
  const mem = new Map<string, Stored>();
  const file = (name: string) => {
    if (!NAME.test(name)) throw new Error("bad integration name");
    return dir ? join(dir, `${name}.json`) : undefined;
  };
  const read = (name: string): Stored | undefined => {
    const f = file(name);
    if (!f) return mem.get(name);
    try {
      const x = JSON.parse(readFileSync(f, "utf8")) as Stored;
      return x && typeof x === "object" && x.value && typeof x.value === "object" ? x : undefined;
    } catch {
      return undefined;
    }
  };
  return {
    persisted: Boolean(dir),
    // The value an integration should use now, and who manages it. `credential` is the systemd credential's name without the
    // persona prefix (calendar-ics, ...); `key` is the field of the stored value that carries the same secret.
    resolve(name: string, credential: string, key: string): { value: string; managed: "server" | "self" } | undefined {
      const cdir = env.CREDENTIALS_DIRECTORY;
      if (cdir) {
        try {
          const v = readFileSync(join(cdir, `${PERSONA.id}.${credential}`), "utf8").trim();
          if (v) return { value: v, managed: "server" };
        } catch {
          // not installed on the server
        }
      }
      const s = read(name);
      const v = s?.value[key];
      return typeof v === "string" && v ? { value: v, managed: "self" } : undefined;
    },
    // The same for an integration whose secret has several fields: a server credential file is turned into fields by `parse`
    // (email: "address\napp password"); a stored value is returned whole.
    resolveRecord(name: string, credential: string, parse: (text: string) => Record<string, string> | undefined): { value: Record<string, string>; managed: "server" | "self" } | undefined {
      const cdir = env.CREDENTIALS_DIRECTORY;
      if (cdir) {
        try {
          const v = parse(readFileSync(join(cdir, `${PERSONA.id}.${credential}`), "utf8"));
          if (v) return { value: v, managed: "server" };
        } catch {
          // not installed on the server
        }
      }
      const s = read(name);
      return s ? { value: s.value, managed: "self" } : undefined;
    },
    // The self-service value itself, for the server's own use (never returned by a route).
    stored(name: string): Record<string, string> | undefined {
      return read(name)?.value;
    },
    // What the page may know about a stored value: never the value itself.
    meta(name: string): { setAt: string; hint: string } | undefined {
      const s = read(name);
      return s ? { setAt: s.setAt, hint: s.hint } : undefined;
    },
    set(name: string, value: Record<string, string>, hint: string): void {
      const f = file(name);
      const rec: Stored = { value, setAt: now().toISOString(), hint };
      if (!f) {
        mem.set(name, rec);
        return;
      }
      mkdirSync(dir!, { recursive: true, mode: 0o700 });
      chmodSync(dir!, 0o700);
      const tmp = `${f}.${process.pid}.tmp`;
      writeFileSync(tmp, JSON.stringify(rec), { mode: 0o600 });
      renameSync(tmp, f);
    },
    remove(name: string): boolean {
      const f = file(name);
      if (!f) return mem.delete(name);
      if (!existsSync(f)) return false;
      rmSync(f, { force: true });
      return true;
    },
  };
}
export type IntegrationStore = ReturnType<typeof integrationStore>;

// The email account: a server credential "<id>.gmail" holds the address on the first line and the app password on the second;
// a self-service one is stored as { address, password }.
export function resolveEmail(store: IntegrationStore): { address: string; password: string; managed: "server" | "self" } | undefined {
  const r = store.resolveRecord("email", "gmail", (text) => {
    const [address, password] = text.split(/\r?\n/).map((l) => l.trim());
    return address && password ? { address, password: password.replace(/\s+/g, "") } : undefined;
  });
  const address = r?.value.address;
  const password = r?.value.password;
  return r && address && password ? { address, password, managed: r.managed } : undefined;
}

// Calendars (docs/integrations.md): several, each with a label, and one default (the owner's main calendar: "my calendar",
// and where new events will go once events can be added). Server credential <id>.calendar-ics holds one address per line,
// optionally "Label | address"; those are read-only on the page. Self-service ones are stored as { list, default } (JSON),
// and the earlier single-calendar form { url } is read as one calendar called "Calendar".
export type CalendarEntry = { id: string; label: string; url: string; managed: "server" | "self"; isDefault: boolean; setAt?: string };
type StoredCal = { id: string; label: string; url: string; setAt?: string };

export function storedCalendars(store: IntegrationStore): { list: StoredCal[]; default?: string } {
  const v = store.stored("calendar");
  if (!v) return { list: [] };
  if (typeof v.list === "string") {
    try {
      const list = (JSON.parse(v.list) as StoredCal[]).filter((c) => c && typeof c.id === "string" && typeof c.label === "string" && typeof c.url === "string");
      return { list, ...(v.default ? { default: v.default } : {}) };
    } catch {
      return { list: [] };
    }
  }
  return typeof v.url === "string" && v.url ? { list: [{ id: "c1", label: "Calendar", url: v.url }], default: "c1" } : { list: [] };
}

export function resolveCalendars(store: IntegrationStore, env: NodeJS.ProcessEnv = process.env): CalendarEntry[] {
  const server: CalendarEntry[] = [];
  const cdir = env.CREDENTIALS_DIRECTORY;
  if (cdir) {
    try {
      const lines = readFileSync(join(cdir, `${PERSONA.id}.calendar-ics`), "utf8").split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
      lines.forEach((l, i) => {
        const m = l.match(/^(.{1,40}?)\s*\|\s*(\S+)$/);
        server.push({ id: `server-${i + 1}`, label: m ? m[1]! : lines.length > 1 ? `Calendar ${i + 1}` : "Calendar", url: m ? m[2]! : l, managed: "server", isDefault: false });
      });
    } catch {
      // none on the server
    }
  }
  const own = storedCalendars(store);
  const all: CalendarEntry[] = [...server, ...own.list.map((c) => ({ ...c, managed: "self" as const, isDefault: false }))];
  const def = all.find((c) => c.id === own.default) ?? all[0];
  if (def) def.isDefault = true;
  return all;
}

export function saveCalendars(store: IntegrationStore, list: StoredCal[], defaultId: string | undefined): void {
  if (!list.length && !defaultId) {
    store.remove("calendar");
    return;
  }
  store.set("calendar", { list: JSON.stringify(list), ...(defaultId ? { default: defaultId } : {}) }, `${list.length} calendar${list.length === 1 ? "" : "s"}`);
}
