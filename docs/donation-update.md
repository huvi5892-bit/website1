# Donation update — 2026-12-03

Base / rollback commit: 8f2b469e53a670ab5882ce980ecf9791a3ecca29.
Before publishing, create backup/before-donations-2026-12-03 at that commit.

- Preserve original design; donation card beside CTA copy on desktop.
- Sticky donation button, original white footer clearance.
- Both one-time and monthly donations use Nedarim Plus institution 7019349.
- Amount and optional dedication are encoded into the provider URL.
- Payment is completed on Nedarim Plus, not inside this site. No card data is collected locally.
- No transaction success or fundraising totals are inferred from a click or redirect.
- Demonstration totals and preview controls removed. Contact form restored to its original behavior.
- Social links are omitted until official URLs are supplied; configure src/config/donations.mjs.
- Real fundraising totals/goal are not configured yet.

Validation: npm run build; node --test tests/donation-url.test.mjs.
Browser QA opened both provider routes; no card details entered, no payments submitted.
