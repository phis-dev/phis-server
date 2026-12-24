# Taxes: `taxes:v1`

**Status: stages A and B built (2026-12-06), not released.** The design, its reasons and the owner's
decisions are [design/TAXES.md](./design/TAXES.md); this document states what Core does. The types are
`@phis/contracts/taxes` (phis-contracts 0.10.0, `src/taxes.ts`), which is the contract: they are not copied
here. Built: tax profiles and grants, Core's rates engine, the rate table with its change log and rate
sources, `calculate`, `record`, `reverse`, `validateTaxId` at the level `format`, the reads, the ledger and the
report, `phis tax` (stage A); payments, stored charges, subscriptions and changes under `stated`, the tax Core
records at capture and reverses for a refund, and billing documents that name their recorded tax (stage B,
section 8), and the Accounting > Taxes routes of the Site API with the notice of a source's proposals
([Admin routes](#admin-routes), approved by the owner 2026-12-06). **Not built yet:** registry checks of tax ids
(VIES, the Swiss UID register), the Accounting > Taxes pages (phis-ui), and every Add-on side: no tax service,
no rate source and no Provider that charges `stated` exists yet.

## 1. Boundaries

| Contract identity | Who uses it | Purpose |
| --- | --- | --- |
| `@phis/server/taxes:v1` | the Shop, `@phis/invoices`, any consuming Add-on | calculate, record and reverse tax through Core |
| `@phis/server/service/taxes` | a tax service Add-on (`PhisTaxProviderV1`): Stripe Tax, Avalara, ... | compute, record and reverse for Core |
| `@phis/server/service/tax-rates` | a rate source Add-on (`PhisTaxRateSourceV1`) | report rates and offer presets for Core's rate table |

Core is the sole supplier of `taxes:v1` (`src/lib/taxes/runtime.ts`, delivered by
`src/lib/addons/core-capabilities.ts`). It hosts the built-in rates engine (provider key
`@phis/server/taxes/rates`, `PHIS_TAX_RATES_PROVIDER_KEY`) and calls a tax service the way it calls a payment
Provider: `resolvePhisServiceProvider` on the installed Add-on, a factory given `PhisTaxProviderConfigV1` and a
context whose only credential reader reaches the profile's own references. Core still computes no tax inside a
payment; the tax engine sits beside payments. It knows no law: the rows are the law as the operator applies it,
and every rate a source reports waits for a person.

## 2. Tax profiles and grants

A tax profile (`phis.tax_profiles`) is a Site-local key bound to one engine, one account and one mode, with
its home country (the seller as printed), credential references into the tax service Add-on's Site secret
namespace, a revision, flags `Enabled` and `Retired`, and the recorded `PhisTaxProviderFeatures`.

- **Rates profiles** (provider key `@phis/server/taxes/rates`, no Add-on): always `live`, no credentials.
  Their features are written from the table whenever rows or registrations change (both bases; every category
  where a row names `*`, else the rows' categories; `reverse-charge` where a row is `ReverseChargeEligible`;
  the registrations; `region` required for countries with regional rows; 90 days; no partial-reversal limit).
- **Tax service profiles**: a new engine, account or mode is a new profile; `set` raises the revision,
  disables the profile and clears its recording. A calculation made before a service profile's revision
  changed is not recorded under it (`profile_unavailable`).
- **States.** Only an enabled profile calculates and records; a disabled or retired one still reverses its
  transactions. Enabling records the features first and checks that every ready instance serves
  `taxes:v1` (and, for a service, the Add-on's version), as payment profiles do.
- **Grants** (`phis.tax_profile_grants`): per consumer, the operations `calculate` (with `validateTaxId`),
  `record`, `reverse`, `read`, and the merchant action `profileRefresh` (roles, jobs, events of the consumer's
  manifest). No grant, no access: a profile without one is not named and answers `not_found`. A consumer must
  require `taxes:v1` to be granted.
- **Authority.** Core binds Site, consumer and actor; an unverified hook reaches nothing (`forbidden`).
  `refreshTaxProfileFeatures` is a merchant action (operator, the Admin, a listed `requires` condition, job or event), at most
  once a minute per profile (`rate_limited`), claimed by moving `probed_at`.

## 3. The rate table

One table per rates profile (`phis.tax_rates`): country (or `*`), region, category (or `*`), taxability, rate
(stored in thousandths, `rate_milli`), jurisdiction, label, `validFrom`/`validTo` in the Site's time zone,
flags `ReverseChargeEligible` and `Sourced`, `checkedAt`, and since when no source answered for it.

- **Lookup**, most specific first: country and region with the category, country with the category, country
  with `*`, `*` with the category, `*` with `*`. No row valid on the tax date is `no_rate`, never a zero. A
  regional row names a category (it is only ever looked up with one).
- **Never edited.** Every change is an entry of the change log (`phis.tax_rate_changes`): `open` a row,
  `replace` a row from a date (Core closes the old one the day before and opens the new one with its country,
  region and category), `close` a row. A person or a source proposes; a person confirms (optionally on another
  date) or rejects with a reason. A newer proposal for a row supersedes the pending one -- except that a
  source never supersedes a person's pending proposal. Rows of one key never overlap; a `taxable` row needs a
  registration of its jurisdiction on all its dates, and a registration cannot end while a taxable row
  depends on it. Confirming a change that lies in the past answers how many sales were recorded with the old
  row since then: correcting them is the accountant's decision. Who proposed and decided, when and why is kept.
- **Registrations** (`phis.tax_registrations`): one per jurisdiction (an OSS registration lists each member
  state it covers, as Stripe's registrations do), with the tax id as printed, the kind and the dates. The
  calculation's seller tax id is that of the one jurisdiction its taxable lines are owed to, else the home
  country's.
- **Presets** come only from rate sources (owner decision 11): `phis tax rates import` fetches one, shows its
  rows, and with `--yes` writes each as an `open` change proposed and confirmed by the operator in one
  transaction; from then on the rows are the operator's.

### 3.1 Rate sources

Rate sources are Add-ons of the service kind `tax-rates`. A Manager of Accounting orders all of them in one list
per Site (`phis.tax_rate_sources.position`, a Core setting, not a contract shape). The Core job
`taxes.rates.sync` runs daily at 04:10 UTC and asks each Site whose schedule falls due (every 30 days unless
set, `phis.tax_rate_sync`; owner, 2026-12-09: VAT rates are announced in advance, and a `LooksAhead` source is
asked 60 days ahead, so a monthly run still sees a change before it applies); `phis tax sources sync` is
"Check now". Order and schedule are set on Accounting > Settings > Taxes. A run (`src/lib/taxes/rate-sync.ts`):

1. probes every source and records its coverage, presets and bits (`LooksAhead`, `Billed`);
2. collects the `Sourced` rows still open (rows of category `*` are not asked);
3. per jurisdiction and category, asks the sources in order -- only for pairs a source covers, one category
   per call: the first that reports a rate decides, one that answers `unknown` leaves the pair to the next. A
   source that covers a pair and cannot answer blocks the pair for this run; a later source does not stand in
   for it. A source that `LooksAhead` is asked again 60 days on for the pairs it decided;
4. in one transaction: a row the answer confirms gets `checkedAt`; a row nobody answered for is marked silent
   since the first such run; a row that differs (rate or taxability) gets a `replace` proposal dated today --
   or, for a difference seen only ahead, the day asked about, which the confirming person corrects -- unless
   the same proposal is already pending or a person's proposal is.

A source is never asked during a checkout and changes nothing by itself. Adding a source that declares
`Billed` shows how many pairs a run would ask and needs `--accept-billed`. A run that proposed changes -- the
job's or a person's "Check now" -- logs `tax.rates.proposed`; every run after which changes wait raises Core's
notice `tax-rates-proposed`
(design/THREADS.md, "Notices"; a Warning, so its opening is mailed as `staff_notice`) with the number of changes
that wait. It is addressed to the enabled members who stand at **Manager** on Core's ladder
`@phis/server/core:accounting` (holding the Accountant role) -- effective standing, their own grant and their
Teams' folded as the evaluators fold them -- the people who confirm tax changes, and to the Site's Admins only
where nobody does (owner, 2026-12-06, answer 3; 2026-12-09; the mail of each run became a notice 2026-12-14).
A further run while changes wait counts a repeat (one UPDATE with the new number, no mail). Confirming or
rejecting the last waiting change (Accounting, `POST /api/site/accounting/taxes/changes/{id}/confirm|reject`),
or a run after which nothing waits, resolves it. Both count what waits under the notice sender's lock, on the
transaction that writes the notice (`settlePhiCoreNotice`), so a decision and a run at the same moment cannot
leave it resolved while changes wait or open while none does. A notice that cannot be written or settled is logged (`tax.rates.notice_failed`) and the run or the
decision stands. `phis tax sources sync` asks
the sources without a notice: the operator sees its answer.

## 4. Operations

`src/lib/taxes/engine.ts` (`PhisTaxEngine`), the pure parts in `calculation.ts` and `arithmetic.ts`.

- **`calculate`.** Input validated with the payment's bounds (200 lines, 20 discounts, 8 tax ids; no line
  named `shipping`; tax id types `eu_vat`, `ch_vat`). The profile must be enabled, offer the basis and
  `businessTaxIds` (`business_tax_ids_unsupported`), and have the location its features require
  (`location_insufficient`). The tax date defaults to today in the Site's time zone. An input whose canonical
  fingerprint (everything but `reference`) matches a calculation of the same consumer and profile revision made
  under 60 minutes ago (and recordable for another hour) is not asked of any engine again: under the same
  `reference` it answers that calculation; under another it answers a new calculation of its own -- a new id and
  that reference, with the lines, totals, seller, tax id check, binding, rate rows, evidence, tax date, expiry,
  profile revision and creation time copied -- so the Review step's calculation, made before the order has its
  number, serves the order placed after it, and each calculation keeps exactly one reference (one payment may
  state it, one sale records it). The copy's hour is the first answer's and never starts again. Under a rates
  profile only a calculation made from the table as it is now is taken: every confirmed change and every
  registration added or ended records the profile's features again (`probed_at`), the calculation keeps the
  instant it read (`engine.tableAt`), and one made before a change is never answered again -- the next
  calculation, the order placed after a Review step included, is at the new rate. The profile revision is not
  raised for that: it stays the mark of a changed engine, account, mode or state, which a tax service's
  recording and the enable/disable forms are keyed on. A tax service's binding can be held by more than one
  calculation; each one recorded is its own `record` command (own transaction id and provider key) on that
  binding. Whether one service calculation may become two transactions is the Stripe Tax adapter's to decide
  (TODOS.md). Under `reverse-charge` the first tax id is checked (section 5) and handed to an engine only where
  `valid`. Discounts are spread over all lines, shipping
  included, by largest remainder before any engine is asked. The rates engine taxes per jurisdiction-and-rate
  group (`final`: gross x rate / (100 + rate), `net`: net x rate / 100, half up) and spreads each group's tax
  over its lines by largest remainder; a line is reverse-charged only where its row is `ReverseChargeEligible`, the
  passed tax id is of the customer's country and the row's jurisdiction (the VAT area that taxes the sale) is not the
  profile's home country, so a customer in a country the home jurisdiction's rows cover (LI under CH) is domestic;
  a reverse-charged line is `reverse-charge` at rate 0 in the customer's
  country, and under `final` costs its gross less its tax share. One `tax` addition per jurisdiction and rate of
  the taxable lines (`collectedBy: "merchant"`, `Inclusive` under `final`), labelled with the row's label. A tax
  service's answer must name the same lines in the same order and amounts (lower only for a reverse-charged
  line under `final`) and an expiry within its declared validity; anything else is `provider_unavailable`.
  A line's tax is named as the service names it (`PhisTaxCalculationLine.label`, phis-contracts 0.11: a text of
  at most 40 characters, else `provider_unavailable`), else `Tax`, and the additions carry that label. The
  seller's tax id is the one the service declared for its registration (`registrations[].taxId`, at most 64
  characters, recorded with the profile's features): of the single jurisdiction taxed, else of the home country,
  the rule of the rates engine; `null` where it declared none. A calculation's discounts never hold the reserved
  `reverse-charge` (`invalid_input`; section 8).
- **`record`.** Under `record`, from an enabled profile: the same key answers the same transaction, another
  request under it is `idempotency_conflict`, another key for a recorded calculation `already_recorded`, an
  expired calculation `calculation_expired`, a `postedAt` before the tax date's day `invalid_input`, and a
  calculation a payment that may still be captured states `invalid_state` -- Core records that one (section 8).
  The mode is the profile's; a sale Core records for a payment takes the payment's.
- **`reverse`.** Under `reverse`, any state of the profile. `all` takes what is left of every line; a line
  names what is given back tax included and is split in the original line's proportion (half up), the reversal
  that empties a line taking its exact remainder; never past zero (`reversal_exceeds`), never recalculated.
  The first `all` of an untouched sale is `full` at the engine, everything else `partial`; one more partial
  reversal than the engine's `maxPartialReversals` is `too_many_reversals`. A reversal is not reversed. The key
  of a reversal that was taken back is refused (`invalid_state`); reversing anew takes a new one.
- **`reinstate`.** Under `reverse`: takes one whole reversal back, for one whose credit note could not be
  issued. The result is a transaction of kind `reinstatement` with the reversal's lines and totals,
  `reversesId` the reversal, posted now; what the reversal gave back counts as sold again and can be reversed
  anew. Once per reversal (a partial unique index); the same key answers the same transaction. Refused
  (`invalid_state`) for a sale or a reinstatement, a reversal taken back already, one a document that was not
  voided prints, one of a payment's refund, Core's own reversal of a reminder fee's tax, and under a tax
  service's profile. Under the sale's row lock, which `reverse` takes, and the reversal's, which a credit
  note's issue takes. No credit note prints a reversal that was taken back.
- **Discounts with `lines`.** A discount naming its `lines` (by `reference`, `shipping` for the shipping) is
  spread over these alone, those first and in the order stated, and refused (`invalid_input`) where it is more
  than what is left of them. The others are then spread together over every line and the shipping.
- **Durable operations** (`phis.tax_operations`). `record` and `reverse` are reserved under the consumer's key with the
  transaction id and one provider idempotency key before an engine is asked; one calculation records once
  (a partial unique index). The rates engine writes operation and transaction in one transaction. A tax
  service is asked outside any transaction; `applied` writes the transaction with its binding, `rejected`
  fails the operation with the refusal, an answer it cannot tell leaves it `indeterminate` and answers
  `provider_unavailable`. The same request again, or the hourly Core job `taxes.operations.recover`, asks the
  service's `recover` with the same command and `submittedAt`, the instant Core reserved it; nothing records
  twice. The split lines of every open or succeeded reversal that was not taken back count against what is left.
- **Reads.** `getCalculation`, `getTransaction`, `listTransactions` (by `reference` or `reversesId`, exactly
  one) answer the consumer's own under `read`; `taxProfileFeatures` the recording; `coverage` per country and
  category the row a rates profile's lookup takes (`invalid_state` for a tax service).

## 5. Tax ids

`validateTaxId` (under `calculate` on any profile) and the reverse charge use Core's own check
(`src/lib/taxes/tax-id.ts`), kept in `phis.tax_id_checks` and reused for 24 hours per value and level. The
level `format` checks the shape per member state (VIES formats; Greece `EL`; Northern Ireland's `XI` ids are
not taken) and the check digit where the module knows the rule: CH UID, AT, BE, DE, DK, FI, FR (numeric key),
IT, LU, NL, PL, PT, SE, SI; the other states by shape only. `ch_vat` is a Swiss UID (CHE, modulo 11) for a
customer in `CH` or `LI`: one VAT area (owner, 2026-12-06, answer 4). A customer in `LI` may also give
Liechtenstein's own five-digit MWST number, checked on its format only since no check digit is published
(owner, 2026-12-06). A
check asked at `registry` answers at `format` (the contract allows it: lower than asked where Core's settings
name no registry). The seam is `phisTaxIdRegistryFor`: the registry checks of design section 19 step 5,
configured by an administrator in Core's Settings (decision 3), answer there; an `unavailable` registry never
counts as `valid` (decision 4).

## 6. The ledger and the report

Every recorded sale, reversal and reinstatement is a row of `phis.tax_transactions` with its lines in
`phis.tax_transaction_lines` (amount, tax, rate, jurisdiction, taxability, and for the rates engine the row it
took), whatever engine computed it, with `retain_until` the end of the posted year plus ten. It names no
account. `phis tax journal` lists it; `phis tax report --from --to` sums the live ledger per profile,
jurisdiction, rate, currency and taxability, sales and reversals apart and net (a reinstatement counts among
the sales, on the day it was made), the base always net of tax
(`src/lib/taxes/report.ts`, CSV with `--csv`). Test transactions never reach the report. Amounts stay in the
sale's currency (decision 8). The daily Core job `taxes.prune` (03:40 UTC) forgets calculations that expired
unrecorded and tax id checks older than 30 days that nothing refers to.

## 7. Operator commands

`phis tax profile|registrations|rates|sources|journal|report|recordings` ([docs/CLI.md](./docs/CLI.md#tax-profiles-and-rates)).
The operator at the shell is the person who proposes, confirms and rejects (`operator` in the change log).

## 8. Payments under `stated`

What a payment under `stated` does is [PAYMENTS.md](./PAYMENTS.md) sections 12, 13.4, 15 and 16; where it meets
this engine (`src/lib/payments/tax.ts`):

- **Checked when it is made.** The calculation a payment states is the consumer's under the named profile,
  still recordable and made for exactly the payment's lines, shipping, discounts, basis, currency, customer and
  tax id handling, with `amount` its `base`; the profile is granted `calculate`, enabled, and a tax service's is
  in the payment's mode. One calculation is stated by one payment that may still be captured.
- **Recorded at capture, by Core** (owner, decision 2): a `tax` record task (`payments.records.collect`) calls
  the engine's `recordPayment` -- not part of `taxes:v1`, under no grant -- with the payment's consumer and
  mode, the instant Core observed the capture as `postedAt`, and the card's country as evidence. Core's keys are
  `phis:payment:<id>:<attempt>`: an attempt still open at a tax service is settled first (as
  `taxes.operations.recover` does), a refused one leaves the next attempt to staff's retry
  (`phis tax recordings retry`). The rates engine records whatever its profile's state and the calculation's
  expiry; a tax service's profile only calculations of its current revision. The payment's `taxTransactionId`
  is written in the transaction that writes the sale, beside whoever holds the payment, with `payment.changed`.
- **Reversed for a refund**, once it succeeded and the sale is recorded: `reversePayment` (keys
  `phis:refund:<id>:<attempt>`), a recorded one (`recordRefund`, PAYMENTS.md section 5) included, by the lines the refund named, `all`, or the refund's money spread over what is
  left of the lines (`phisTaxProportionalReversal`, largest remainder; everything left is `all`). The refund
  gets the reversal's id and its tax as `additions`. A consumer's own `reverse` of the same sale (a credit note
  without money back) counts against what is left as any reversal does.
- **Calculated by Core** for a subscription's period (tax date its start) and a change's due (today, also for
  the change's quote, which carries its `tax` and `additions` -- a preview under a tax service's profile asks the
  service nothing and answers `null`, decision 7), through `calculate` under the consumer's grant;
  a refusal it cannot overcome sets `TaxRefused` (a period) or refuses the quote and the change. A change's
  `oneTime` part names `calculationId: null`: Core calculates the due as one sale.
- **Reverse charge under `final`** (design section 20, decision 12): a reverse-charged line costs its gross less
  its tax share, so the calculation's `base` is below the lines' sum. The consumer states the reduction as the
  reserved discount `reverse-charge` and the payment's amount as the base; Core checks it equals the lines,
  shipping and other discounts less the base of a calculation that reverse-charged under `final`, and leaves it
  out when it compares the discounts. For a period or a due it calculates itself, Core states it the same way.
  Refused under any other basis and handling (PAYMENTS.md section 12).
- **Printed.** A merchant's billing document that prints tax names the transaction; Core compares its taxes
  per jurisdiction and rate (PAYMENTS.md section 16). The column references the ledger.
- **Kept.** `taxes.prune` keeps every calculation a payment that may still be captured, or was, states.

Decided (owner, 2026-12-06), design section 20 decisions 12 to 16: 12 and 14 above, 13 the quote's tax
(PAYMENTS.md 13.3), 15 a document without tax may name its sale and is checked where it does, 16 a write-off
reverses no tax by itself (the issuer calls `reverse`).

## Admin routes

The Accounting > Taxes routes of the Site API (`/api/site/*` through the Site's proxy, session-guarded), as the
owner approved them on 2026-12-06 with answers 1 to 4 (design/TAXES.md status). Every route calls the functions
the CLI calls; each is listed with its request and answer in [docs/API.md](./docs/API.md).

- **Who.** The daily work -- profiles, the journal, the report, failed recordings -- is the Site roles Admin
  and Accountant (`requireSiteBillingApiContext`, as billing documents), never a Maintainer. What defines the
  taxes -- the rate table, its changes, the registrations, the sources with Check now, presets and import -- is
  Accounting > Settings: an Accountant at Manager on Core's ladder `@phis/server/core:accounting`, and the
  Admin (`requireSiteAccountingSettingsApiContext`, AUTHORIZATION.md "Core ladders"; owner, 2026-12-09),
  refused with `403 { error: "Not permitted." }`. So are the sources' order and schedule (owner, 2026-12-09:
  one Settings page Taxes for all of it). Whoever may propose may confirm the same change; the log records the
  person for each (`proposedBy`/`decidedBy` `user` with the user id; the CLI records `operator`).
- **Refusals** `{ error, code }` with the `PhisTaxErrorCode`: `400` invalid_input, `403` forbidden, `404`
  not_found, `409` invalid_state and idempotency_conflict (and any other code), `429` rate_limited, `503`
  provider_unavailable and profile_unavailable (also a rate source that is not installed or ready).
- **Forms.** Bodies are flat (a relay form sends no objects), and an optional text or date sent as `""` counts as `null`
  (proposal `region`, `validTo` and the replaced fields, registration `taxId` and `expiresAt`, confirm `effectiveOn`,
  import `from`); a required one sent as `""` is `400` naming the field.
- **Lists** newest first, `limit` 1 to 100 (default 50) and an opaque `cursor` (the last row's id; for
  recordings its payment and refund); dates `YYYY-MM-DD` in the Site's time zone.

| Route | Who | What |
| --- | --- | --- |
| `GET accounting/taxes/profiles` | Accountant | profiles without credentials, account identity or grants |
| `GET accounting/taxes/profiles/:key/rates` | Manager | rows on a day (`on`, default today) or `all=1`, with `silentSince` |
| `GET`, `POST accounting/taxes/profiles/:key/registrations`, `POST .../registrations/:id/end` | Manager | registrations; ending one a taxable row depends on is `409` |
| `GET`, `POST accounting/taxes/profiles/:key/changes` | Manager | the change log; a proposal with flat fields (`open`, `replace` -- only rate, taxability, label, jurisdiction, flags -- or `close`; `flags` the names `reverse-charge`, `sourced`) |
| `POST accounting/taxes/changes/:id/confirm`, `.../reject` | Manager | the decision, `{ change, openedRateId, recordedSince }` or `{ change }` |
| `GET accounting/taxes/sources` | Manager | the sources in their order with the schedule, without credentials |
| `POST accounting/taxes/sources/sync` | Manager | "Check now": once in 10 minutes per Site, counted from any run (`429`) |
| `GET accounting/taxes/sources/:key/presets/:preset`, `POST accounting/taxes/profiles/:key/import` | Manager | a preset asked now; its import, all or none |
| `PUT settings/taxes/sources/order`, `PUT settings/taxes/sources/schedule` | Manager | the order (every source once) and `everyDays` 1-366 |
| `GET accounting/taxes/transactions`, `.../transactions/:id` | Accountant | the ledger (`mode` live by default), one transaction with what answers it: a sale's reversals and their reinstatements, a reversal's reinstatement |
| `GET accounting/taxes/report` | Accountant | `from`, `to` required; `format=csv` downloads |
| `GET accounting/taxes/recordings`, `POST .../recordings/:paymentId/retry` | Accountant | "Failed recordings" (`state` failed by default) and Retry (`refundId` absent: all of the payment, `null`: the capture) |

Accountant: the Site roles Admin and Accountant. Manager: an Accountant at Manager on `@phis/server/core:accounting`,
and the Admin.

Setting up profiles and grants and adding or removing a source stay the operator's (`phis tax`).
