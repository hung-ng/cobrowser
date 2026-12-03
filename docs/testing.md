# Testing

Use Node.js 22.12 or later for Vitest and the other development tools. The installed CLI and helper support Node.js 20 or later.

Run the full check with:

```sh
npm ci
npx playwright install chromium
npm run check
```

The check runs formatting, TypeScript, unit tests, the Playwright suite, and distribution checks. The browser tests use Playwright's bundled Chromium, a temporary profile, and a native-messaging helper. They require permission to launch Chromium, local servers, and Unix sockets. The CLI setup tests use private homes and agent config directories.

On a fresh Linux machine, use `npx playwright install --with-deps chromium` to install the browser and its system libraries.

For individual suites:

```sh
npm test
npm run test:e2e
npm run test:distribution
```

Set `HEADED=1` to show the test browser. Set `KEEP_E2E=1` to retain temporary profiles and logs for debugging.

The tests cover tab filtering, whole and paged reads, cache invalidation, loading pages, shared requests, pause and denylist enforcement, output limits, special documents, screenshots, MCP, setup, and helper lifecycle. Credential redaction tests check tab matching through the CLI, socket and MCP. The same fixture covers browser-accepted alternative HTTP spellings in tab titles and query text. The suite also follows capped tab lists, reads pages across MCP, CLI JSON and socket clients, rejects password selections, and preserves Unicode agent names in the log. Command tests compare active tabs, focused windows, and tab counts before and after each read.

Extraction tests preserve code blank lines and section headings, search visible phrases across Markdown formatting, keep Unicode matches in their excerpts, and distinguish empty rendered text from missing `innerText`. Paged reads reconstruct paragraph separators exactly. Selection tests cover open, closed and nested shadow roots, retained selections after blur, ordinary controls and API fallback. Captured native frames confirm that denied password selections send no text or mask length. HTML snapshots drop credentials from URL attributes containing tabs or line breaks, including links in templates. A large selection stays within its native cap and preserves whole Unicode characters at the cutoff.

Markdown regressions cover list-contained fences, quoted tilde fences, quoted indented code and literal backticks next to inline code. CLI, MCP and socket reads preserve that code while converting prose links. Outlines, section reads and search keep the same section numbers after the code blocks. Searches in retained HTML tables preserve indentation and line breaks in code. Literal table and anchor examples in prose remain searchable. Final hashes in HTML headings stay visible in reads, outlines and search. Sheets searches also check real cell line breaks, tabs, spaces and literal text that resembles formatting. A pipe in a late row still matches when earlier rows contain only generated separators. The excerpt keeps the other cells from that row.

Privacy regressions deny redirected documents during streaming and after caching, discard reads after a brief pause, and match encoded denylist paths. PDF fixtures cover literal operator names, credential redaction, physical pages, textless pages, bookmark destinations and bookmark title encodings. Extraction tests cover HTML links with whitespace in destinations and backslashes in titles. Find tests preserve the full match when it uses all or nearly all of the excerpt limit. A disclosure fixture keeps the summary and body on separate lines while preserving the surrounding section numbers. Continuation tests reconstruct long queries through the CLI, socket and MCP without losing characters or cutting commands. When all numbered query text fits but the structured values need more room, the tests follow a larger-cap JSON retry at the same offset. They also follow millisecond tab filters and code searches containing literal tabs. MCP tests hold reads open while checking ping, independent tools, cancellation, concurrency limits and reused-connection deadlines. Client cancellation tests cover unpinned requests interrupted during browser discovery.

Reload tests hold Chrome's acknowledgement after dispatching a real reload. Closing the tab returns `TAB_NOT_FOUND` through `read`, `query` and `selection` before Chrome replies. The tests also close a tab that finishes loading while the acknowledgement is still pending.

A document read fixture spends more than 20 seconds across tab loading and export. The CLI and socket reads and the MCP search share one export and all complete. A separate fixture loads a PDF tab first, then stalls Cobrowser's fetch and checks its deadline. A virtual clock checks that `read` and `find` can reply after the ordinary 30-second client deadline. Capped read tests keep the known page count when the full section list cannot fit. They check exact text-only and counts-only limits, including MCP request IDs that need JSON escaping. Batch read tests keep the fitting tab prefix and follow both the remaining-tab and in-tab continuations. Selection tests verify that the source tab and URL still fit when the cap leaves room for one copy of the selected text.

Google export tests open Docs, Sheets and Slides PDFs in Chromium and check that Cobrowser uses the original export URL and physical page count. They also reject an HTML interstitial at a PDF export URL. Published Docs and Sheets fixtures read their HTML through the CLI, socket and MCP without issuing a document export fetch. PDF text tests preserve literal Markdown punctuation and bookmark sections. Missing-tab and missing-section tests run the suggested recovery commands with two helpers active. They check that tight caps omit commands that cannot fit whole.

Redirect tests check intermediate hosts through CLI, socket and MCP reads. They preserve ordinary and partitioned cookies, read cached redirect chains without network requests, isolate concurrent reads from unmarked fetches, and verify the existing CORS fallback and local PDF path. Scoped event-delivery faults exercise missing markers, ambiguous identity and invalid event order while Chromium still performs real requests. Deadline, trace-size, hop and 16-operation limits discard content and release their slots. Every command compares tabs, focus and scroll positions before and after.

The temporary profile enables Developer mode through the extensions page before tests start. Chromium accepts the initial command-line extension load without it, but disables the extension on reload. The reload test asks the helper to restart and verifies that the extension reconnects without changing browser state. It does not use an installed browser profile.

The install transaction suite upgrades a running private Chromium profile through `cobrowser setup` using its installed launcher. It waits for the new helper version and the new worker revision. The installed CLI checks that pause survives the upgrade. After resuming, the denylist still blocks a read and a background tab remains readable. Tab IDs, selection, focus, and scroll stay in place. A repeat setup with the same build reconnects the helper and keeps the active options tab open. Closing Chromium removes the helper socket. The test starts a second socket and verifies that a previously printed continuation reports `BROWSER_OFFLINE` without contacting it. Reopening Chromium reconnects the installed build with pause and the denylist still in effect.

A separate Playwright CLI pass verified a live installed upgrade from 0.1.0 to 0.1.1 on macOS. Setup installed both the extension and native host in a private profile. The pass rejected an incomplete build, upgraded the running helper and extension, preserved pause and denylist settings, read a background tab, reran setup, and reopened the browser. With web pages active, both windows, all three tabs, the focused window and scroll positions stayed unchanged. The helper removed its socket when the browser closed and started again on reopening. Local screenshots and state comparisons are under `output/playwright/upgrade-check/`.

Chromium closes the extension's own UI tabs during `chrome.runtime.reload()`. The probe observed this with `popup.html` opened as a regular tab. If that tab is active, Chromium selects its neighbor. This differs from reading a web tab, which preserves the browser state. Setup reruns with regular web pages active passed the full state comparison.

The follow-up now avoids that reload when the assets are unchanged and the connected worker reports the installed revision. A fresh Playwright CLI pass verified that the active options tab, selected tabs, focused window and scroll positions survive while a new helper reconnects. Changed assets and stale or unknown workers still get a full reload. Its local evidence is under `output/playwright/upgrade-r4/`.

A later Playwright CLI pass upgraded an installed five-permission build to the build with `webRequest`. The private unpacked extension reloaded and reconnected without an approval click. Its actual running revision matched the new files, privacy settings survived, and tab IDs, selection, focus and scroll positions stayed unchanged. The installed CLI denied a forbidden intermediate host and read the same redirect chain when allowed. The browser, helper, server and installation were cleaned up. Evidence is under `output/playwright/permission-upgrade-r5/`. This verifies unpacked Chromium updates; it does not claim packaged-store update behavior.

The setup tests cover saved custom directories, shared-directory conflicts, missing installed files, ESM runtime metadata, agent registration upgrades, and failed installs. Fault probes run copied builds and verify that failed updates restore working files or preserve recovery backups. Agent registration tests preserve environment settings, tool policies and disabled state across regular and inline TOML layouts. They also repair missing config targets through relative symlinks and reject links that point to directories where setup needs a file. Skill tests restore a missing Claude link and check that setup preserves user-owned skills.

Concurrent setup tests hold private processes at filesystem boundaries and check that all registrations survive. They cover physical-root aliases, dead owners, replacement-lock cleanup and reserved lock paths. Legacy registry tests move the Linux config root and check that setup preserves a different install's manifest while upgrading its own. Socket path tests prevent colliding native-host directories and diagnose an existing directory or dangling symlink at a socket path. Another fixture runs the installed launcher and checks that doctor reports a dangling or obstructed log path. Setup tests also check that a rejected or interrupted restart reports a warning after installation, while an offline browser stays quiet. Manifest, empty-file and unreadable-file probes check rejection before replacement, doctor repair guidance and successful setup repairs. CLI tests check early error caps and literal flag-shaped search arguments through their actual continuations. Tiny CLI caps preserve literal `next:` lines in plain and JSON replies and keep Unicode characters whole.

Options tests save from multiple editors and verify the resulting policy through the CLI and socket. They cover unseen additions and removals, queued edits, dirty drafts, delayed replies, storage failures, capacity limits and exact default resets. Refresh cases check events from both before and after the acknowledged write. Saves also work while the native helper is offline.

Helper-process tests coordinate simultaneous starts and socket replacement through a private Node preload. They verify that failed binds, stale probes and old-process shutdown leave the surviving helper reachable through the socket and CLI. A read-log test runs two helpers against a full shared log. The CLI, socket and MCP check each browser's history after rotation, including when Chrome's current policy denies a historical Chrome entry and Brave still returns its own entries. Privacy tests compare capture-time document epochs across same-URL reloads, changing policies and byte-bounded guard batches. Link tests preserve code while converting nested list links, and continuation tests follow every returned command at small caps.

A separate Chromium case logs an encoded path longer than the display limit and rotates the file. A new denylist rule then blocks that closed tab's historical entry through the CLI, socket and MCP. Before the rule is added, those entry points return the shortened URL and omit the private field. The test checks that the saved path has no credentials, query or fragment. It also checks that older entries still use complete URLs when available and that entries with missing paths stay out of the results.

Screenshot tests delay real Chrome API delivery while synthetic local pages switch in the requested window. Before the fix, the public socket and CLI returned one tab's pixels with the other tab's ID. The regression now rejects the capture before sending a native image or writing an output file. Closing the target window returns `TAB_NOT_FOUND` and discards any image, including when the window closes after the final tab lookup. Controls cover stable targets, switches in another window, pause and same-URL reload.

Distribution checks build and pack a temporary source copy, install it with an empty offline npm cache, remove access to development dependencies, and exercise the installed CLI and copied helper/client runtime inside a CommonJS project. They also cover failed builds and failed rollback. Set `COBROWSER_TEST_NODE` to an absolute Node binary path to check runtime compatibility separately from the development Node version.

## Browser coverage

On 2026-12-03, `npm run check` passed at `c3cff53` on macOS and Debian 13 arm64 in an isolated OrbStack VM. Each passed 167 unit tests, 464 integration tests and four distribution scenarios, with one platform-specific skip. Both read the fixture's native host manifest from `<user-data-dir>/NativeMessagingHosts/cobrowser.json`.

Credential redaction tests cover tabs and line breaks inside credentials, neighboring URLs and email addresses, and credentials split across HTML text nodes. The Chromium fixture also checks that query HTML keeps a same-scheme relative `href` intact and that Markdown links preserve where relative references point.

The first Debian run at `1fe7db6` missed one Sheets PDF fetch. Ten focused replays passed. The test now opens each export in its own tab and waits for Chromium to report the completed navigation. Four focused macOS cases also passed with that fixture change.

An earlier Debian run at `d15a027` caught a timing race in the shared read fixture. The fixture now waits for the extension to observe the target URL while the tab is loading. Both affected cases passed four focused replays on Debian.

The Linux distribution run used Node.js 22.23.4 and `COBROWSER_TEST_NODE=/opt/cobrowser-node20/bin/node` to verify the installed CLI, copied runtime, helper and client on Node.js 20.19.2.

Playwright Chromium is the acceptance path selected for this work. It does not model Arc spaces or prove Arc-specific behavior. Direct Arc checks can add browser-specific evidence when that browser is available; they do not block this automated validation.
