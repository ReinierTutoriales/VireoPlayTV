import { GUEST, INCOGNITO, UNKNOWN_VIEWER } from '../configuration/viewer-records.js';
import { isRecord } from '../validation/media-input.js';

const PREFIX = 'yt.leanback.default::';
/** Whether "Autoplay next video" is on, by account ID; some versions keep the guest here too. */
const ACCOUNTS = `${PREFIX}AUTONAV_FOR_LIVING_ROOM`;
const SIGNED_OUT = `${PREFIX}AUTONAV_FOR_SIGN_OUT`;
const IDENTITY = `${PREFIX}last-identity-used`;

function storedData(area: Pick<Storage, 'getItem'>, key: string): unknown {
  try {
    const stored: unknown = JSON.parse(area.getItem(key) ?? 'null');
    return isRecord(stored) ? stored['data'] : undefined;
  } catch {
    return undefined;
  }
}

/** The account in use, by the client's own record; undefined for a guest or when it is unknown. */
function clientAccount(area: Pick<Storage, 'getItem'>): string | undefined {
  const identity = storedData(area, IDENTITY);
  if (!isRecord(identity)) return undefined;
  const type = identity['identityType'];
  if (type === 'GUEST' || type === 'SIGNED_OUT' || type === 'INCOGNITO') return undefined;
  const account = identity['effectiveObfuscatedGaiaId'];
  return typeof account === 'string' && account ? account : undefined;
}

/**
 * A short local name for whoever uses the client now, for the records kept on this TV. It is made
 * from the account ID and does not contain it. Private and unknown identities have no persistent records.
 */
export function clientViewer(area: Pick<Storage, 'getItem'>): string {
  const identity = storedData(area, IDENTITY);
  if (!isRecord(identity)) return UNKNOWN_VIEWER;
  const type = identity['identityType'];
  if (type === 'INCOGNITO') return INCOGNITO;
  if (type === 'GUEST' || type === 'SIGNED_OUT') return GUEST;
  const account = clientAccount(area);
  if (account === undefined) return UNKNOWN_VIEWER;
  // FNV-1a on two seeds: only there to tell a few accounts apart.
  return [0x811c9dc5, 0x1b873593].map((seed) => {
    let hash = seed;
    for (let i = 0; i < account.length; i += 1) hash = Math.imul(hash ^ account.charCodeAt(i), 0x01000193);
    return (hash >>> 0).toString(36);
  }).join('-');
}

/**
 * False when the viewer turned off "Autoplay next video" in the client's own settings, for the
 * account in use. The client's default is on, so a missing or unknown record counts as on.
 */
export function clientAutoplays(area: Pick<Storage, 'getItem'>): boolean {
  const accounts = storedData(area, ACCOUNTS);
  const account = clientAccount(area);
  if (account !== undefined) return !isRecord(accounts) || accounts[account] !== false;
  const signedOut = storedData(area, SIGNED_OUT);
  if (signedOut === false || (isRecord(signedOut) && signedOut['guest'] === false)) return false;
  return !isRecord(accounts) || accounts['guest'] !== false;
}
