/** A new custom theme id from its name, clear of presets and kept themes. */
export function customThemeId(label: string, taken: ReadonlySet<string>) {
  const slug =
    label
      .toLowerCase()
      .normalize("NFKD")
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 40) || "theme";
  const base = `my-${slug}`;
  let id = base;
  for (let n = 2; taken.has(id); n++) id = `${base}-${n}`;
  return id;
}

/** "Custom theme", then "Custom theme 2" and on, whichever is free. */
export function nextCustomLabel(themes: readonly { label: string }[]) {
  const labels = new Set(themes.map((theme) => theme.label));
  let label = "Custom theme";
  for (let n = 2; labels.has(label); n++) label = `Custom theme ${n}`;
  return label;
}
