import { SETTINGS_STORAGE_KEY, type StartPage } from '../configuration/configuration-store.js';
import { isRecord } from '../validation/media-input.js';

/** Where the TV client keeps when each of its recurring screens was last shown. */
const RECURRING_ACTIONS = 'yt.leanback.default::recurring_actions';
/**
 * The account question at start. Known names: `startup-screen-account-selector-with-guest` with
 * accounts, `whos_watching_fullscreen_zero_accounts` as a guest and
 * `startup-screen-signed-out-welcome-back` signed out. The part that says what it asks is enough, so
 * a new ending or prefix does not bring the question back.
 */
const ACCOUNT_QUESTION = /account[-_]selector|whos[-_]watching|signed[-_]out[-_]welcome/;
/** Renewed at every start, so the question stays away while the option is on. */
const HOLD_MS = 7 * 86_400_000;

/**
 * Dates the client's account question ahead while the viewer chose to skip it, and back to now once
 * they did not. The client reads the date at start, so this runs at document start, before the
 * settings store exists. Only entries the client already wrote are changed.
 *
 * Returns 'unknown' when the viewer skips the question and the client's record names none of them.
 */
export function holdAccountQuestion(
  area: Pick<Storage, 'getItem' | 'setItem'>, now = Date.now(),
): 'off' | 'held' | 'unknown' {
  let skip = false;
  let found = false;
  try {
    const settings: unknown = JSON.parse(area.getItem(SETTINGS_STORAGE_KEY) ?? 'null');
    const ui = isRecord(settings) ? settings['ui'] : undefined;
    skip = isRecord(ui) && ui['skipAccountQuestion'] === true;
    const stored: unknown = JSON.parse(area.getItem(RECURRING_ACTIONS) ?? 'null');
    const outer = isRecord(stored) ? stored['data'] : undefined;
    const actions = isRecord(outer) ? outer['data'] : undefined;
    if (!isRecord(actions)) return skip ? 'unknown' : 'off';
    let changed = false;
    for (const [name, action] of Object.entries(actions)) {
      if (!ACCOUNT_QUESTION.test(name) || !isRecord(action) || typeof action['lastFired'] !== 'number') continue;
      found = true;
      // Only this function dates one ahead.
      if (!skip && action['lastFired'] <= now) continue;
      action['lastFired'] = skip ? now + HOLD_MS : now;
      changed = true;
    }
    if (changed) area.setItem(RECURRING_ACTIONS, JSON.stringify(stored));
  } catch {
    // The client asks as usual.
  }
  if (!skip) return 'off';
  return found ? 'held' : 'unknown';
}

/** The page each choice opens, by the destination of its entry in the client's side menu. */
export const START_PAGE_BROWSE_IDS: Readonly<Record<Exclude<StartPage, 'home'>, string>> = {
  subscriptions: 'FEsubscriptions',
  library: 'FElibrary',
  music: 'FEtopics_music',
  live: 'FEtopics_live',
};

/** True on the page the client opens by itself: a link, a video or another page is left alone. */
export function isHomeRoute(href: string): boolean {
  const { pathname, search, hash } = new URL(href);
  if (!/^\/tv\/?$/.test(pathname) || /[?&](?:v|list|launch|c)=/.test(search)) return false;
  return /^(?:#\/?(?:\?.*)?|#\/browse\?c=FEtopics(?:&.*)?)?$/.test(hash) && !/[?&](?:v|list)=/.test(hash);
}
