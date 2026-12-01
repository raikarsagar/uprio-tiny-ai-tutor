// Deck controller: loads the slide markup and exposes the few operations the tutor needs.
// No timing or speech logic lives here; the tutor drives it.

export class Deck {
  constructor(root) {
    this.root = root;
    this.index = 0;
  }

  async load(url = new URL("./slides.html", import.meta.url)) {
    this.root.classList.add("deck");
    this.root.innerHTML = await (await fetch(url)).text();
    this.slides = [...this.root.querySelectorAll(".slide")];
    // 10x10 grid with 25 shaded for slide 1
    const grid = this.root.querySelector(".grid100");
    if (grid) grid.innerHTML = Array.from({ length: 100 }, (_, i) => `<i class="${i < 25 ? "on" : ""}"></i>`).join("");
    this.show(0);
  }

  get count() { return this.slides.length; }

  // Show slide i with nothing revealed (or everything, for a recap after "go back").
  // `reveal` lists the step ids that should already be visible (used when returning to a slide midway).
  show(i, { revealAll = false, reveal = [] } = {}) {
    this.index = Math.max(0, Math.min(i, this.count - 1));
    this.slides.forEach((s, n) => s.classList.toggle("active", n === this.index));
    const shown = new Set(reveal);
    this.slides[this.index].querySelectorAll("[data-step]")
      .forEach((el) => el.classList.toggle("shown", revealAll || shown.has(el.id)));
  }

  reveal(id) {
    if (!id) return;
    const el = this.root.querySelector(`#${id}`);
    if (el) el.classList.add("shown");
    else console.warn(`[deck] no element #${id}`);
  }
}
