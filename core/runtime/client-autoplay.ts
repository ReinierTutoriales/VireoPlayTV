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

/**
 * False when the viewer turned off "Autoplay next video" in the client's own settings, for the
 * account in use. The client's default is on, so a missing or unknown record counts as on.
 */
export function clientAutoplays(area: Pick<Storage, 'getItem'>): boolean {
  const accounts = storedData(area, ACCOUNTS);
  const identity = storedData(area, IDENTITY);
  const account = isRecord(identity) ? identity['effectiveObfuscatedGaiaId'] : undefined;
  if (typeof account === 'string' && account) return !isRecord(accounts) || accounts[account] !== false;
  const signedOut = storedData(area, SIGNED_OUT);
  if (signedOut === false || (isRecord(signedOut) && signedOut['guest'] === false)) return false;
  return !isRecord(accounts) || accounts['guest'] !== false;
}
