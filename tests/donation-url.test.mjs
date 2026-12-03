import test from 'node:test';
import assert from 'node:assert/strict';
import { buildDonationUrl } from '../src/lib/donation-url.mjs';
test('one-time donations keep the institution and amount, without recurring defaults',()=>{
 const u=new URL(buildDonationUrl({amount:360,frequency:'once'}));
 assert.equal(u.origin,'https://www.matara.pro');assert.equal(u.searchParams.get('mosad'),'7019349');
 assert.equal(u.searchParams.get('Amount'),'360');assert.equal(u.searchParams.get('OnlyNormal'),'1');assert.equal(u.searchParams.has('KevaDefault'),false);
});
test('monthly donations preserve amount and select recurring without the single-payment restriction',()=>{
 const u=new URL(buildDonationUrl({amount:180,frequency:'monthly',dedication:'לכבוד & למשפחה'}));
 assert.equal(u.searchParams.get('KevaDefault'),'1');assert.equal(u.searchParams.get('Amount'),'180');assert.equal(u.searchParams.has('OnlyNormal'),false);assert.equal(u.searchParams.get('avour'),'לכבוד & למשפחה');
});
test('invalid input cannot create a payment redirect',()=>{
 for(const amount of [0,-1,NaN,Infinity,1.5,1000001,'180'])assert.throws(()=>buildDonationUrl({amount,frequency:'once'}));
 assert.throws(()=>buildDonationUrl({amount:180,frequency:'other'}));
});
