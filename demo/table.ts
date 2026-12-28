import type { Json, Key, Schema, Tx } from "../src";

// Dining philosophers. Each one can change which forks they want at any time, a
// blocked one queues for their forks, and whoever frees a fork feeds the queue.
// So nobody eats without exactly the forks they want, and nobody stays hungry
// while all of theirs are free.
//
//   pN.state   "thinking", "hungry" or "eating"
//   pN.wants   the forks pN needs to eat
//   pN.holds   the forks pN has
//   fN.holder  who has the fork, or null
//   fN.waiting who is queueing for it, first come first

const PHILOSOPHERS = ["p1", "p2", "p3", "p4", "p5"];
const FORKS = ["f1", "f2", "f3", "f4", "f5"];

export const KEYS: Key[] = [
  ...PHILOSOPHERS.flatMap((p) => [`${p}.state`, `${p}.wants`, `${p}.holds`]),
  ...FORKS.flatMap((f) => [`${f}.holder`, `${f}.waiting`]),
];

/** What a key holds before anything writes it. */
export function initial(key: Key): Json {
  const [owner, field] = key.split(".") as [string, string];
  if (field === "state") return "thinking";
  if (field === "holder") return null;
  if (field !== "wants") return [];
  const seat = PHILOSOPHERS.indexOf(owner);
  return [FORKS[seat]!, FORKS[(seat + 1) % FORKS.length]!];
}

/** Whether a delta from outside is one the handlers below can run. */
export function isValid(type: unknown, body: unknown): body is Record<string, Json> {
  if (typeof body !== "object" || body === null) return false;
  const { p, f, forks } = body as Record<string, unknown>;
  if (type === "Revoke") return FORKS.includes(f as string);
  if (!PHILOSOPHERS.includes(p as string)) return false;
  if (type !== "SetForks") return type === "Eat" || type === "Done";
  return (
    Array.isArray(forks) &&
    new Set(forks).size === forks.length &&
    forks.every((fork) => FORKS.includes(fork))
  );
}

async function read<T extends Json>(tx: Tx, key: Key): Promise<T> {
  return ((await tx.read(key)) ?? initial(key)) as T;
}

async function firstTaken(tx: Tx, forks: string[]): Promise<string | undefined> {
  for (const f of forks) {
    if ((await read<string | null>(tx, `${f}.holder`)) !== null) return f;
  }
  return undefined;
}

/** Eats if all these forks are free. Otherwise waits for them, and says which one is taken. */
async function tryToEat(tx: Tx, p: string, forks: string[]): Promise<string | undefined> {
  const taken = await firstTaken(tx, forks);
  if (taken === undefined) {
    await pickUp(tx, p, forks);
    return undefined;
  }
  tx.write(`${p}.state`, "hungry");
  for (const f of forks) {
    const queue = await read<string[]>(tx, `${f}.waiting`);
    if (!queue.includes(p)) tx.write(`${f}.waiting`, [...queue, p]);
  }
  return taken;
}

async function pickUp(tx: Tx, p: string, forks: string[]): Promise<void> {
  for (const f of forks) {
    tx.write(`${f}.holder`, p);
    await leaveQueue(tx, p, f);
  }
  tx.write(`${p}.holds`, forks);
  tx.write(`${p}.state`, "eating");
}

async function leaveQueue(tx: Tx, p: string, f: string): Promise<void> {
  const queue = await read<string[]>(tx, `${f}.waiting`);
  if (queue.includes(p)) tx.write(`${f}.waiting`, queue.filter((other) => other !== p));
}

/** Frees everything p holds, and says what that was. */
async function putDown(tx: Tx, p: string): Promise<string[]> {
  const forks = await read<string[]>(tx, `${p}.holds`);
  for (const f of forks) tx.write(`${f}.holder`, null);
  tx.write(`${p}.holds`, []);
  tx.write(`${p}.state`, "thinking");
  return forks;
}

/** Lets whoever is waiting for these forks eat, if they now can. */
async function feedWaiting(tx: Tx, forks: string[]): Promise<string[]> {
  const fed: string[] = [];
  for (const f of forks) {
    for (const next of await read<string[]>(tx, `${f}.waiting`)) {
      if (fed.includes(next)) continue;
      const wants = await read<string[]>(tx, `${next}.wants`);
      if (!wants.includes(f)) {
        await leaveQueue(tx, next, f);
      } else if ((await firstTaken(tx, wants)) === undefined) {
        await pickUp(tx, next, wants);
        fed.push(next);
      }
    }
  }
  return fed;
}

export const table: Schema = {
  handlers: {
    async SetForks({ body }, tx): Promise<Json> {
      const { p, forks } = body as { p: string; forks: string[] };
      const before = await read<string[]>(tx, `${p}.wants`);
      const state = await read<string>(tx, `${p}.state`);
      tx.write(`${p}.wants`, forks);
      if (state === "thinking") return { ok: true, now: "thinking", fed: [] };

      // They start over with the new forks, and get first pick of the ones they
      // put down. Then it's the turn of whoever else was waiting for those.
      const freed = await putDown(tx, p);
      for (const f of before) if (!forks.includes(f)) await leaveQueue(tx, p, f);
      if (forks.length > 0) await tryToEat(tx, p, forks);
      const fed = await feedWaiting(tx, freed);
      return { ok: true, now: await read(tx, `${p}.state`), fed };
    },

    async Eat({ body }, tx): Promise<Json> {
      const { p } = body as { p: string };
      if ((await read(tx, `${p}.state`)) === "eating") return { ok: false, why: "already eating" };
      const wants = await read<string[]>(tx, `${p}.wants`);
      if (wants.length === 0) return { ok: false, why: "wants no forks" };
      const taken = await tryToEat(tx, p, wants);
      return taken === undefined ? { ok: true } : { ok: false, why: `${taken} is taken` };
    },

    async Done({ body }, tx): Promise<Json> {
      const { p } = body as { p: string };
      if ((await read(tx, `${p}.state`)) !== "eating") return { ok: false, why: "was not eating" };
      return { ok: true, fed: await feedWaiting(tx, await putDown(tx, p)) };
    },

    async Revoke({ body }, tx): Promise<Json> {
      const { f } = body as { f: string };
      const holder = await read<string | null>(tx, `${f}.holder`);
      if (holder === null) return { ok: false, why: "fork was free" };
      return { ok: true, from: holder, fed: await feedWaiting(tx, await putDown(tx, holder)) };
    },
  },

  mightTouch({ type, body }, key) {
    const { p } = body as { p?: string };
    const [owner, field] = key.split(".");
    if (field === "wants") return type === "SetForks" && owner === p;
    if (type === "Eat") return owner === p || field === "holder" || field === "waiting";
    return true; // Freeing a fork can feed anyone.
  },
};
