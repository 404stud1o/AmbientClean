# Mediabunny add-ons (vendored)

Version 1.66.5 of `@mediabunny/ac3`, `@mediabunny/aac-encoder`, `@mediabunny/mp3-encoder` and
`@mediabunny/flac-encoder`, copied from their `dist/bundles/*.min.mjs`. The only change: the bare
`from"mediabunny"` import is rewritten to `from"../mediabunny/mediabunny.min.mjs"` so the page needs no
bundler or import map, and the add-ons register into the same Mediabunny instance as `js/media.js`.

AmbientClean loads each one only when it's needed (a Dolby AC-3/E-AC-3 track, a browser without an AAC
encoder, or an MP3/FLAC download).

- The add-ons are MPL-2.0 (see `LICENSE`).
- `ac3` and `aac-encoder` contain an LGPL-2.1-or-later FFmpeg build with no GPL or nonfree parts.
- `mp3-encoder` contains the LGPL LAME encoder (https://lame.sourceforge.io/).
- `flac-encoder` contains libFLAC (Xiph.Org BSD-style licence).

Their licence files are in `licenses/`. Rebuild steps are in each package's README on npm.
