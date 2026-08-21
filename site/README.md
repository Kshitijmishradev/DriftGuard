# site/

The illustrated field guide, served at
<https://kshitijmishradev.github.io/DriftGuard/>.

Hand-written HTML, one stylesheet, one ES module with no imports and six
drawn scenes. There is no build step, no dependency and no generator —
what is in this folder is what ships. `.github/workflows/pages.yml`
uploads it verbatim.

Two things worth knowing before editing it:

- **Every path is relative** (`./assets/…`, `./scenes/…`), which is what
  lets the site serve from a project subpath rather than a domain root.
  An absolute `/assets/…` would 404 on Pages. The `og:` tags are the one
  deliberate exception — link unfurlers do not resolve relative image
  URLs, so those are absolute and carry the deployed hostname.

- **The scenes are the artwork**, not decoration to be regenerated. The
  contrast work in `assets/site.css` is written to sit *over* them —
  paper-coloured text halos, a left wash on the stage, local radial
  scrims behind the floating controls — precisely so no image needs
  touching. Every text element clears 4.5:1 against its worst chapter,
  measured by sampling rendered pixels rather than assumed. If you change
  a colour there, re-measure.

This folder is deliberately **not** under `docs/`. That folder holds the
markdown DriftGuard scans against its own OpenAPI spec, and a website
living in it would add files to the fixture that demonstrates the
detector doesn't report false positives.
