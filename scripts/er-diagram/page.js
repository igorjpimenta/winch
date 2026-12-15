  const DATA = JSON.parse(document.getElementById("er-data").textContent);
  const DOMAIN_OF = DATA.domainOf;
  const COLOR_OF = DATA.colorOf;
  const nodes = [...document.querySelectorAll("g.node")];
  const edges = [...document.querySelectorAll("path.edge")];
  const cols = [...document.querySelectorAll("g.node text[data-k]")];
  const chips = [...document.querySelectorAll(".lg")];
  const svg = document.querySelector(".graph svg");
  let pinned = null;
  let domain = null;

  function clear() {
    for (const e of edges) {
      e.classList.remove("on", "out", "in", "off");
      e.style.stroke = "";
    }
    for (const n of nodes) n.classList.remove("sel", "dim");
    for (const c of cols) c.classList.remove("hl-fk", "hl-pk", "hl-both");
    for (const c of chips) c.classList.remove("on");
  }

  function paintDomain(key) {
    clear();
    if (!key) return;
    const color = COLOR_OF[key];
    for (const n of nodes) n.classList.toggle("dim", DOMAIN_OF[n.dataset.id] !== key);
    for (const e of edges) {
      const inside = DOMAIN_OF[e.dataset.from] === key && DOMAIN_OF[e.dataset.to] === key;
      e.classList.toggle("off", !inside);
      if (inside) e.style.stroke = color;
    }
    for (const c of chips) c.classList.toggle("on", c.dataset.domain === key);
  }

  function paint(id) {
    clear();
    if (!id) return;
    const linked = new Set([id]);
    const fk = new Set();
    const pk = new Set();
    for (const e of edges) {
      const out = e.dataset.from === id;
      const inc = e.dataset.to === id;
      e.classList.toggle("on", out || inc);
      e.classList.toggle("out", out);
      e.classList.toggle("in", inc);
      if (out || inc) {
        linked.add(e.dataset.from);
        linked.add(e.dataset.to);
        fk.add(e.dataset.fk);
        pk.add(e.dataset.pk);
      }
    }
    for (const n of nodes) {
      n.classList.toggle("sel", n.dataset.id === id);
      n.classList.toggle("dim", !linked.has(n.dataset.id));
    }
    for (const c of cols) {
      const k = c.dataset.k;
      const isFk = fk.has(k);
      const isPk = pk.has(k);
      c.classList.toggle("hl-fk", isFk && !isPk);
      c.classList.toggle("hl-pk", isPk && !isFk);
      c.classList.toggle("hl-both", isFk && isPk);
    }
  }

  for (const n of nodes) {
    n.addEventListener("mouseenter", () => { if (!pinned && !domain) paint(n.dataset.id); });
    n.addEventListener("mouseleave", () => { if (!pinned && !domain) paint(null); });
    n.addEventListener("click", (ev) => {
      ev.stopPropagation();
      domain = null;
      pinned = pinned === n.dataset.id ? null : n.dataset.id;
      paint(pinned);
    });
  }
  for (const chip of chips) {
    chip.addEventListener("click", (ev) => {
      ev.stopPropagation();
      pinned = null;
      domain = domain === chip.dataset.domain ? null : chip.dataset.domain;
      paintDomain(domain);
    });
  }
  svg.addEventListener("click", () => { pinned = null; paint(null); });
  document.addEventListener("keydown", (ev) => {
    if (ev.key === "Escape") { pinned = null; domain = null; clear(); }
  });
