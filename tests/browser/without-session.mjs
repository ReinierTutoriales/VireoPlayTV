// Functions of the app that no session in a browser runs, each with its reason and the test that runs
// it instead. The audit fails for a function that is neither used by a session nor named here, and
// for an entry that a session does use or that is no longer in the app.
const NO_NATIVE = 'Stands in for a part the app always has on a TV.';
const READERS = 'Read or driven only by the tests that have no page.';

export const WITHOUT_SESSION = [
  { file: 'tv-command-adapter.ts', text: 'const ENGLISH_LABEL', reason: NO_NATIVE, test: 'tests/unit/flux-architecture.test.ts' },
  { file: 'configuration-store.ts', text: 'private readonly map = new Map', reason: NO_NATIVE, test: 'tests/unit/core-contracts.test.ts' },
  { file: 'configuration-store.ts', text: 'public read(key: string): string | null {', reason: NO_NATIVE, test: 'tests/unit/core-contracts.test.ts' },
  { file: 'configuration-store.ts', text: 'public writeAtomic(key: string, value: string): void {', reason: NO_NATIVE, test: 'tests/unit/core-contracts.test.ts' },
  { file: 'flux-bridge.ts', text: 'private localFallback(', reason: NO_NATIVE, test: 'tests/unit/flux-architecture.test.ts' },
  { file: 'document-stylesheet.ts', text: 'replace: (css) => {', reason: 'For an engine without adopted style sheets.', test: 'tests/unit/flux-architecture.test.ts' },
  { file: 'document-stylesheet.ts', text: 'remove: () => el.remove()', reason: 'For an engine without adopted style sheets.', test: 'tests/unit/flux-architecture.test.ts' },
  { file: 'module-registry.ts', text: "const initOk = await this.runIsolated(entry, 'initialize'", reason: 'Every module of the app is registered before the start.', test: 'tests/unit/core-contracts.test.ts' },
  { file: 'module-registry.ts', text: 'public getStatus(', reason: READERS, test: 'tests/unit/core-contracts.test.ts' },
  { file: 'tv-document.ts', text: 'let syncResponseOptions = ()', reason: 'Holds the place of the real one until the settings are read; nothing plays before.', test: 'none: it does nothing' },
  { file: 'vireoplay-runtime.ts', text: '() => sleepValue(this.sleep.getChoice()),', reason: 'The name of a list; the menu shows this row as segments.', test: 'tests/unit/flux-sleep.test.ts' },
  { file: 'bridge-guard.ts', text: 'return value.every((item) => hasOnlySafeJsonValues', reason: 'No message of the app carries a list; the guard refuses a bad one all the same.', test: 'tests/unit/core-contracts.test.ts' },
  { file: 'flux-ui.ts', text: 'public getOpenChoice(', reason: READERS, test: 'tests/unit/flux-architecture.test.ts' },
  { file: 'flux-ui.ts', text: 'public pageRows(', reason: READERS, test: 'tests/unit/flux-menu-layout.test.ts' },
  { file: 'flux-ui.ts', text: 'public choiceOptions(', reason: READERS, test: 'tests/unit/flux-menu-layout.test.ts' },
  { file: 'flux-ui.ts', text: 'public async rowInfo(', reason: READERS, test: 'tests/unit/channel-actions.test.ts' },
  { file: 'flux-ui.ts', text: 'public async handleKeyDown(', reason: READERS, test: 'tests/unit/flux-architecture.test.ts' },
  { file: 'flux-ui.ts', text: 'private viewLength(): number {', reason: READERS, test: 'tests/unit/flux-menu-layout.test.ts' },
  { file: 'stitched-ad-skipper.ts', text: 'if (this.deps.createObserver)', reason: READERS, test: 'tests/unit/stitched-ad-skipper.test.ts' },
];
