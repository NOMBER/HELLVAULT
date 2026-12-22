# Changelog

## Unreleased: OBSIGAMA SDK 0.2.3 (draft)

- Connecting HELLVAULT to an ObsiGama account no longer sends this device's totals to it. On a shared device account B
  got account A's kills, deaths, best arena wave and achievements after allowing the game (reproduced on Postgres v7).
- "Import local progress into @user" is a separate, explicit button in the settings (ObsiGama asks to confirm).
- Existing saves, achievements, history and queues are kept; nothing is assigned to an account by guessing.

## Unreleased: OBSIGAMA SDK 0.2.2 (draft)

- Update the vendored OBSIGAMA SDK from 0.2.1 to 0.2.2, copied byte-for-byte from NOMBER/ObsiGama `packages/sdk` at commit `54517dd3fc104f0ffce0ccf0a94620ef5426919a` (branch `stage-1-reliability-security`). Not published as a stable release.
- SDK 0.2.2 fixes found in the Stage IV-A.5 audit: event keys of a repeated result no longer depend on achievements already unlocked on this device; a full-progress snapshot never includes results that belong to another account or to none yet; achievements reported by the server are applied only while that account is still signed in. Protocol, sync file and saves are unchanged.

## Unreleased: OBSIGAMA SDK 0.2.1 (draft)

- Update the vendored OBSIGAMA SDK from 0.2.0 to 0.2.1, copied byte-for-byte from NOMBER/ObsiGama `packages/sdk` at commit `aa2bad34f82f86f738bb1d7e786725f548a6f0d9` (branch `stage-1-reliability-security`). SDK 0.2.1 is not published as a stable release.
- SDK 0.2.1 adds optional reliable operations (`endRun({ opId })`): a repeated call never adds a second set of results, a failed write of `obsigama-sync.json` is reported instead of hidden, and nothing is sent before it is written. Without `opId` it behaves as 0.2.0; the game code of this update does not change.
- The sync file gets a new `ops` field; files of SDK 0.2.0 load as is. Saves are not changed.

## Unreleased: OBSIGAMA SDK 0.2.0 (draft)

- Update the vendored OBSIGAMA SDK from 0.1.0 to 0.2.0, copied from NOMBER/ObsiGama commit `71c832007151de855eb04f3a876d95d548e329fe`. SDK 0.2.0 is not published as a stable release.
- Fix: in SDK 0.1.x, runs played before the game was first connected to an OBSIGAMA account could be dropped from the queue when the first snapshot was sent, so those runs and their play time never reached the profile. SDK 0.2.0 keeps them.
- Saves, achievements, statistics and the OBSIGAMA sync file are kept when updating. Results already synced are not sent again.

### Results without an account and "Add to @user"

Results that were waiting in the queue of SDK 0.1.x have no reliable account, so after the update they are kept as **not assigned to an account**. The same applies to results played while sync was off, while signed out, or while another account was signed in.

- They are never sent automatically to the next account that signs in.
- If this game was never connected to an account before, they are offered in the OBSIGAMA consent dialog, which names the account and the number of results.
- Otherwise open **Settings → HELLVAULT** and press **Add to @user** (Russian: **«Добавить в @user»**) next to "Results not assigned to an account". Only then are they added to the account shown.
- Runs and play time lost by earlier SDK 0.1.x versions cannot be restored, because no reliable original events remain. Earlier statistics of some accounts may therefore be incomplete.

## 1.2.0

- Add three original synthesized soundtracks with independent music volume.
- Add exact numeric controls for sensitivity, sound effects, and music.
- Add a local kill feed and kill log with links to the actual notes.
- Index eligible Markdown notes, with included and excluded folder pickers and a refresh control.

## 1.1.1

- Count only active gameplay time in OBSIGAMA, excluding pauses and menus.
- Use names of open notes and preserve folder exclusions without listing vault files.
- Attest release assets and publish only the three files used by Obsidian.

## 1.1.0

- Add optional OBSIGAMA integration with local-first progress and opt-in sync.
- Import existing progress and report completed runs, achievements, and records.
- Clarify vault access and network use in the English and Russian READMEs.
- Update plugin metadata and styles for the community plugin checks.
- Add a reproducible build for the bundled game and vendored OBSIGAMA SDK.

## 1.0.0

- First public release.
