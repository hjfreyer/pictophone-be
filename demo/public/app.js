// One tab at the table. The socket only says "this key is now at this version",
// so each time it speaks the tab reads its watched keys again, all from one cut.

const PEOPLE = [
  { p: "p1", name: "Plato", color: "#3d6fa5" },
  { p: "p2", name: "Hypatia", color: "#b8552f" },
  { p: "p3", name: "Confucius", color: "#7b5ea7" },
  { p: "p4", name: "Hume", color: "#2f7f86" },
  { p: "p5", name: "Simone", color: "#a53f6e" },
];
const FORKS = ["f1", "f2", "f3", "f4", "f5"];
const GROUPS = {
  moods: { label: "Philosophers", keys: PEOPLE.map(({ p }) => `${p}.state`) },
  forks: { label: "Forks and queues", keys: FORKS.flatMap((f) => [`${f}.holder`, `${f}.waiting`]) },
  wants: { label: "Which forks they want", keys: PEOPLE.map(({ p }) => `${p}.wants`) },
};
const LOG_LENGTH = 30;

const table = new URLSearchParams(location.search).get("table") ?? "main";
const base = `/db/${encodeURIComponent(table)}`;
const $ = (id) => document.getElementById(id);
const listed = new Intl.ListFormat("en");
const nameOf = (p) => PEOPLE.find((person) => person.p === p)?.name ?? p;

/** Values as last read. Keys this tab has never read are missing. */
const values = {};
const watching = new Set(Object.keys(GROUPS));
let pending = [];
let sealed = [];

const watchedKeys = () => [...watching].flatMap((group) => GROUPS[group].keys);

// ---- Talking to dolt ----

async function api(action, body) {
  const response = await fetch(`${base}/${action}`, body && {
    method: "POST", body: JSON.stringify(body),
  });
  if (!response.ok) throw new Error(`${action} failed: ${response.status}`);
  return response.json();
}

let socket;
let retryIn = 500;

function connect() {
  socket = new WebSocket(`${location.origin.replace(/^http/, "ws")}${base}/watch`);
  socket.onopen = () => {
    retryIn = 500;
    say("Live");
    ask({ watch: watchedKeys() });
    refresh();
  };
  socket.onmessage = refresh;
  socket.onclose = () => {
    say("Reconnecting");
    setTimeout(connect, retryIn);
    retryIn = Math.min(retryIn * 2, 15_000);
  };
}

function ask(request) {
  if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(request));
}

/** Reads again until nothing new was heard while reading. */
let stale = false;
let refreshing = false;
async function refresh() {
  stale = true;
  if (refreshing) return;
  refreshing = true;
  try {
    while (stale) {
      stale = false;
      const keys = watchedKeys();
      const [seen, waiting] = await Promise.all([
        keys.length > 0 ? api(`read?${new URLSearchParams(keys.map((key) => ["key", key]))}`) : null,
        api("pending"),
      ]);
      if (seen) {
        Object.assign(values, seen.values);
        seen.deltas.forEach(logSealed);
      }
      pending = waiting;
      render();
    }
  } catch (error) {
    console.error(error);
    setTimeout(refresh, 1000);
  } finally {
    refreshing = false;
  }
}

// Appends go one at a time, each after the last, so what this tab did stays in
// the order it did it. Other tabs' deltas are free to land anywhere in between.
let last = [];
let queue = Promise.resolve();
function act(type, body) {
  const delta = { id: crypto.randomUUID(), type, body };
  queue = queue.then(async () => {
    try {
      const done = await append({ ...delta, after: last });
      last = [delta.id];
      if (done.result) logSealed(done);
    } catch (error) {
      console.error(error);
      say(`Could not send ${describe(delta)}`);
    }
    await refresh();
  });
  return queue;
}

/** The id stays the same, so trying again can't do it twice. */
async function append(delta) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await api("append", delta);
    } catch (error) {
      if (attempt === 4) throw error;
      await new Promise((resolve) => setTimeout(resolve, 300 * attempt));
    }
  }
}

async function sealNow(id) {
  logSealed(await api("outcome", { id }));
  await refresh();
}

function logSealed(delta) {
  if (sealed.some(({ id }) => id === delta.id)) return;
  sealed = [delta, ...sealed].slice(0, LOG_LENGTH);
}

// ---- Drawing ----

const at = (degrees, radius) => {
  const angle = ((degrees - 90) * Math.PI) / 180;
  return [Math.cos(angle) * radius, Math.sin(angle) * radius];
};
const seatAngle = (i) => i * 72;
const PLATES = 110; // How far they are from the middle.

function drawTable() {
  const seats = PEOPLE.map(({ p, name, color }, i) => {
    const [px, py] = at(seatAngle(i), PLATES);
    const [fx, fy] = at(seatAngle(i), 238);
    return `
      <g id="${p}">
        <circle class="plate" cx="${px}" cy="${py}" r="37"/>
        <circle class="well" cx="${px}" cy="${py}" r="25"/>
        <path class="pasta" transform="translate(${px} ${py})"
          d="M-14 2c4-12 16-14 20-5s-6 16-13 10 2-17 12-13 8 15 2 19M-8-10c8-4 18 0 20 9"/>
        <circle class="face" cx="${fx}" cy="${fy}" r="27" fill="${color}"/>
        <text x="${fx}" y="${fy + 6}">${name[0]}</text>
        <text x="${fx}" y="${i === 0 ? fy - 38 : fy + 47}">${name}</text>
      </g>`;
  });
  const forks = FORKS.map((f) => `
    <g id="${f}" class="fork">
      <rect class="hit" x="-14" y="-32" width="28" height="64"/>
      <path d="M0 28V-6M-7-26v12q0 8 7 8t7-8v-12M0-26v18"/>
      <text y="47">${f}</text>
    </g>`);
  $("picture").innerHTML = `
    <circle class="cloth-shadow" cx="7" cy="10" r="186"/>
    <circle class="cloth" r="184"/><circle class="cloth-edge" r="174"/>
    ${seats.join("")}${forks.join("")}`;
  for (const f of FORKS) {
    const take = () => values[`${f}.holder`] && act("Revoke", { f });
    $(f).addEventListener("click", take);
    $(f).addEventListener("keydown", (event) => {
      if (event.key !== "Enter" && event.key !== " ") return;
      event.preventDefault();
      take();
    });
  }
}

function drawControls() {
  $("seats").innerHTML = PEOPLE.map(({ p, name }) => `
    <div class="seat" id="seat-${p}">
      <div><b>${name}</b><small class="mood"></small></div>
      <div class="forks" role="group" aria-label="Forks ${name} wants">
        ${FORKS.map((f) => `<button data-fork="${f}">${f}</button>`).join("")}
      </div>
      <button class="act"></button>
    </div>`).join("");
  for (const { p } of PEOPLE) {
    const seat = $(`seat-${p}`);
    seat.querySelector(".act").onclick = () =>
      act(values[`${p}.state`] === "eating" ? "Done" : "Eat", { p });
    for (const button of seat.querySelectorAll("[data-fork]")) {
      button.onclick = () => {
        const { fork } = button.dataset;
        const wants = values[`${p}.wants`] ?? [];
        const forks = wants.includes(fork) ? wants.filter((f) => f !== fork) : [...wants, fork].sort();
        act("SetForks", { p, forks });
      };
    }
  }
  $("watching").innerHTML = Object.entries(GROUPS).map(([group, { label }]) => `
    <label class="switch"><input type="checkbox" id="watch-${group}" checked> ${label}</label>`).join("");
  for (const [group, { keys }] of Object.entries(GROUPS)) {
    $(`watch-${group}`).onchange = ({ target }) => {
      if (target.checked) watching.add(group);
      else watching.delete(group);
      ask(target.checked ? { watch: keys } : { unwatch: keys });
      render();
      refresh();
    };
  }
}

function render() {
  const seen = (group) => watching.has(group);
  const held = Object.groupBy(FORKS, (f) => values[`${f}.holder`] ?? "nobody");

  PEOPLE.forEach(({ p, name }) => {
    const state = values[`${p}.state`];
    $(p).setAttribute("class", `${state ?? ""} ${seen("moods") ? "" : "stale"}`);
    const seat = $(`seat-${p}`);
    seat.querySelector(".mood").textContent = moodOf(p, state) + (seen("moods") ? "" : ", last seen");
    const button = seat.querySelector(".act");
    button.textContent = state === "eating" ? "Done" : state === "hungry" ? "Try again" : "Eat";
    button.disabled = state === undefined;
    button.setAttribute("aria-label", `${button.textContent}, ${name}`);
    const wants = values[`${p}.wants`];
    seat.querySelector(".forks").classList.toggle("stale", !seen("wants"));
    for (const fork of seat.querySelectorAll("[data-fork]")) {
      fork.disabled = wants === undefined;
      fork.setAttribute("aria-pressed", String(wants?.includes(fork.dataset.fork) ?? false));
    }
  });

  FORKS.forEach((f, i) => {
    const holder = values[`${f}.holder`] ?? null;
    let [x, y] = at(seatAngle(i) - 36, PLATES);
    if (holder) {
      const seat = PEOPLE.findIndex(({ p }) => p === holder);
      const [px, py] = at(seatAngle(seat), PLATES);
      // Left, right, then further left: forks lie on either side of the plate.
      const place = held[holder].indexOf(f);
      x = px + (place % 2 ? 1 : -1) * (50 + 20 * Math.floor(place / 2));
      y = py - 4;
    }
    const fork = $(f);
    fork.style.transform = `translate(${x}px, ${y}px)`;
    fork.setAttribute("class", `fork ${holder ? "held" : ""} ${seen("forks") ? "" : "stale"}`);
    if (holder) {
      fork.setAttribute("tabindex", "0");
      fork.setAttribute("role", "button");
      fork.setAttribute("aria-label", `Take ${f} from ${nameOf(holder)}`);
    } else {
      for (const name of ["tabindex", "role", "aria-label"]) fork.removeAttribute(name);
    }
  });

  $("count").textContent = pending.length > 0 ? `(${pending.length})` : "";
  fill($("pending"), pending, "Nothing is pending.", (delta) => {
    const button = document.createElement("button");
    button.textContent = "What did it do?";
    button.onclick = () => sealNow(delta.id).catch(console.error);
    return [describe(delta), button];
  });
  fill($("sealed"), sealed, "Nothing yet.", (delta) => {
    const outcome = document.createElement("small");
    outcome.textContent = outcomeOf(delta);
    return [describe(delta), outcome];
  });
}

/** Leaves the list alone if it hasn't changed, so a button isn't replaced mid-click. */
function fill(list, deltas, empty, contents) {
  const shows = deltas.map(({ id }) => id).join();
  if (list.dataset.shows === shows) return;
  list.dataset.shows = shows;
  if (deltas.length === 0) {
    const item = document.createElement("li");
    item.className = "empty";
    item.textContent = empty;
    return list.replaceChildren(item);
  }
  list.replaceChildren(...deltas.map((delta) => {
    const item = document.createElement("li");
    item.append(...contents(delta));
    return item;
  }));
}

function moodOf(p, state) {
  if (state !== "hungry") return state ?? "";
  const queues = FORKS.filter((f) => values[`${f}.waiting`]?.includes(p));
  return queues.length > 0 ? `hungry, waiting for ${listed.format(queues)}` : "hungry";
}

function describe({ type, body }) {
  if (type === "Revoke") return `Take ${body.f} away`;
  if (type === "SetForks") return `${nameOf(body.p)} wants ${listed.format(body.forks) || "no forks"}`;
  return `${nameOf(body.p)}: ${type}`;
}

function outcomeOf({ type, result }) {
  if (!result.ok) return result.why;
  const what = {
    Eat: "eats",
    Done: "puts forks down",
    SetForks: { eating: "eats", hungry: "has to wait" }[result.now] ?? "noted",
  }[type] ?? `taken from ${nameOf(result.from)}`;
  const fed = result.fed?.length > 0 ? `, so ${listed.format(result.fed.map(nameOf))} can eat` : "";
  return what + fed;
}

function say(text) {
  $("status").textContent = text;
}

// ---- Playing by themselves ----

const pick = (list) => list[Math.floor(Math.random() * list.length)];

function playSometimes() {
  setTimeout(async () => {
    if ($("auto").checked) await playOnce();
    playSometimes();
  }, 500 + Math.random() * 700);
}

function playOnce() {
  const { p } = pick(PEOPLE);
  const chance = Math.random();
  if (chance < 0.06) return act("SetForks", { p, forks: FORKS.filter(() => Math.random() < 0.4) });
  if (chance < 0.12) return act("Revoke", { f: pick(FORKS) });
  return act(values[`${p}.state`] === "eating" ? "Done" : "Eat", { p });
}

$("another").href = location.href;
drawTable();
drawControls();
render();
connect();
playSometimes();
// The socket says nothing about deltas that stay pending, so look now and then
// while some keys go unwatched and there is someone here to see it.
setInterval(() => {
  if (watching.size < Object.keys(GROUPS).length && !document.hidden) refresh();
}, 2000);
