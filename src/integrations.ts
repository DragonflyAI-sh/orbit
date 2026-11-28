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
