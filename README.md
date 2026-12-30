# alex-orca-addons

Portable add-ons for Orca agent workflows.

[Pi dispatch guard](extention/pi/) keeps heavy commands and project edits in worker sessions.

[OMP dispatch guard](extention/omp/) is the OMP port of the same guard.

## Tests

From the repository root, run (Node.js 22.18+ with native TypeScript type stripping):

```sh
node --test test/dispatch-guard.test.mjs
```
