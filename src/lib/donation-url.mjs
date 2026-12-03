import { mosadId } from '../config/donations.mjs';
export function buildDonationUrl({ amount, frequency, dedication = '' }) {
  if (!Number.isInteger(amount) || amount < 1 || amount > 1000000) throw new RangeError('Invalid amount');
  if (frequency !== 'once' && frequency !== 'monthly') throw new TypeError('Invalid frequency');
  const url = new URL('https://www.matara.pro/nedarimplus/online/');
  url.searchParams.set('mosad', mosadId);
  url.searchParams.set('Amount', String(amount));
  if (frequency === 'monthly') url.searchParams.set('KevaDefault', '1');
  else { url.searchParams.set('NormalDefault', '1'); url.searchParams.set('OnlyNormal', '1'); }
  if (dedication.trim()) url.searchParams.set('avour', dedication.trim().slice(0, 150));
  return url.toString();
}
