# Notes for coding agents

Read this before changing anything. It covers what you can't work out from the code alone.

## What this is

A Premiere Pro panel that takes a script to an edited sequence. It ships in two forms from one codebase:

- **CEP extension** (Premiere 25.5 and older): `cep/`. It has Node, so it can read files, run local services and serve
  the phone page.
- **UXP plugin** (Premiere 25.6 and newer): `lib/host.js`, `lib/io-uxp.js`, `lib/premiere.js`. It has no Node.

`lib/platform.js` picks between them at runtime. Everything else in `lib/` and `main.js` is shared.

## Before you say a task is done

```
npm test             # must pass in full
npm run typecheck    # both Premiere bridges, against Adobe's published types
```

You can't open Premiere. The tests stand in for it: `test/fake-extendscript.js` and `test/fake-hosts.js` simulate both
hosts, and the panel tests boot the real UI against them. A change with no test is not finished. The author tries each
release in the real program afterwards, so say plainly what only a real Premiere can confirm.

## Rules

- **`cep/host.jsx` is ECMAScript 3.** No `JSON`, `map`, `forEach`, `indexOf`, `Object.keys`, `let`, `const` or arrow
  functions. The test engine parses it as ES3 and removes those functions, so a slip fails a test.
- **Keep the two bridges matched.** `cep/premiere.js` and `lib/premiere.js` expose the same interface. A change to one
  needs the same change to the other.
- **Don't guess Premiere's API.** Check `node_modules/@adobe/premierepro` and `types-for-adobe`. If a call isn't in the
  types, treat it as unavailable.
- **Tests never touch the network or a real model.** Use the fakes: the `fake` providers, `test/fake-google.js`, and a
  stubbed `fetch`.
- **Never touch clips the plugin didn't make.** Filling a locked cut replaces only the plugin's own clips.
- **Costly work asks first.** Assistant tools that generate media go through `app.confirm` unless the user turned on
  auto-approve.
- **Secrets stay out of stories.** API keys live in the user's config folder, never in `storyboard.json`, never in the
  repo, and are never sent to the phone page.
- **The phone server is a security boundary** (`cep/remote.js`). Every call needs a paired phone's key, and only the
  story's own media is served. Any change there needs a test in `test/remote.check.js`.
- **Put logic in `lib/`, with a test.** `main.js` is the panel and is already large. Keep it to wiring and markup.
- **`lib/font-data.js` is generated.** Change `tools/build-font.py` and rebuild it instead.

## Releasing

The version lives in `package.json`, `manifest.json`, `CSXS/manifest.xml` and `lib/version.js`. Change all four
together; `npm run package` refuses a mismatch between the manifests. It builds the installers into `release/`, which
is git-ignored here.

## Looking at the UI

`npm run ui-preview` renders every view with sample data to `ui-preview/*.png`. Use it to check layout changes.

## Writing style

Log lines, labels and docs are written for an editor, not a developer: plain words, and say what to do next.
