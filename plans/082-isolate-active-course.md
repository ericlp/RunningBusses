# 082 – Isolate active course on the map

Status: done.

Goal: let the user toggle hiding all other routes on the map while inspecting a selected course in Plan mode, reducing visual clutter (especially when reviewing runnable GPX overlays and deviations).

## Decisions

- **Toggle:** A compact `chip check plain` map overlay toggle (`Visa bara denna bana` / `Show only this course` / `Afficher uniquement ce parcours`, `aria-pressed`) placed in `.map-corner` directly below the map legend, visible only when a course is selected in Plan mode.
- **Scope:** Applies only when a course is selected in Plan mode. In Browse mode, Build mode, or when no course is selected, all filtered lines render as usual.
- **Map & hit-testing:** When active, background routes are omitted from `layers` and `tappable` is scoped to the active course's legs so hidden lines cannot be tapped accidentally.
- **Persistence:** Saved in `localStorage` under `rb.soloCourse` (`'on'` / `'off'`), validated on load and defaulting to off.
