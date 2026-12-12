# Taxes: `taxes:v1`, a tax capability beside payments

**Status: design; stages A and B built (2026-12-06), not released** -- section 19 steps 2 and 3 and the Core part of step 7
(profiles, grants, the rates engine, the rate table with its change log and rate sources, calculate, record, reverse,
`validateTaxId` at `format`, the ledger and the report; payments, stored charges, subscriptions and changes under
`stated` with the tax recorded at capture and reversed for refunds, and billing documents naming their recorded tax);
what is built is stated in [TAXES.md](../TAXES.md). **The Accounting > Taxes admin routes were approved by the owner on 2026-12-06 as proposed, with answers 1-4: (1) an Accountant may propose and confirm the same change, the log records who did each, no four eyes; (2) source order and schedule under Settings, Admin only, Accountants read the order; (3) a source run's proposals notify the Site's Admins and Accountants once per run through Core's notifications; (4) CH and LI are one VAT area, `ch_vat` is taken for customers in both -- built, [TAXES.md](../TAXES.md#admin-routes).** Questions 12 to 16 of section 20 came up while building stage B. The four tax handlings, the facts about Stripe and the rules for own
invoices and pay on account in section 2 were decided by the owner on 2026-12-01. Everything else is **proposed**
and marked so where it matters; the questions only the owner can answer are in section 20, each with a
recommendation. Every contract change is listed in section 17 so that it ships in one phis-contracts release.

The Shop's side -- the destination settings, the checkout and the build order -- is
[phis-shop design/TAXES.md](../../phis-shop/design/TAXES.md). Pay on account is
[phis-invoices design/INVOICES.md](../../phis-invoices/design/INVOICES.md) section 7.

## 1. Why a capability of its own

Today tax exists only inside a payment: under `tax: "provider"` Stripe Tax computes it in the hosted Checkout,
under `merchant-of-record` Stripe Managed Payments sells and owes it, and under `none` there is none
(PAYMENTS.md section 12). That covers a card paid on a hosted page and nothing else:

- **A stored charge has no tax.** A subscription renewed under `automatic` is charged a final price without tax
  (`@phis/stripe` `STORED_PRICING`: "tax needs Stripe's Tax Calculation API and is not built"), so a taxed
  destination can only use `payment-request` (the Shop's PLANS.md section 5.2).
- **An invoice has no tax.** Pay on account has no hosted page, so nobody computes its tax
  (INVOICES.md section 7 limits it to the seller's own country for that reason).
- **The tax is known only after the payment.** The Review step cannot show it; the order learns it from the
  Provider's totals after capture.
- **Every operator is assumed to be the owner's company.** phis is run by operators who sell below a
  registration threshold, sell only at home, sell across the EU under OSS, sell into many US states, or want no
  registration at all. A Provider's checkout is the right tax engine for none of them in every case.

The answer is to compute tax **before** the payment, through a capability of its own that works without any
checkout: the consumer asks for the tax, shows it, and hands the amount to the payment as a fact. Payments stay
what they are -- execution of an agreed amount -- and tax becomes its own record with its own lifetime: calculated,
recorded when the sale is binding, reversed when money goes back.

## 2. The four tax handlings (decided, owner, 2026-12-01)

Per destination the operator chooses one of four handlings:

| # | Handling | Who computes | Who owes, files and pays | Own invoice | Pay on account |
| --- | --- | --- | --- | --- | --- |
| 1 | **none** | nobody | nobody (e.g. below a registration threshold) | yes, without tax | yes |
| 2 | **own rates** | Core, from a table country x tax category the operator maintains | the operator | yes | yes |
| 3 | **tax service** | an exchangeable service (Stripe Tax first, Avalara or others later) | the operator; the service may file in a few places but never pays | yes | yes |
| 4 | **merchant of record** | the payment Provider, which is the seller | the Provider | **never**: the Provider is the seller | **never** |

Decided with it:

- Under 2 and 3 the tax is computed **by the consumer's side** (through `taxes:v1`), for the Provider's checkout
  page and for the operator's own invoices alike. Under 4 the Provider's own rules apply, including what a
  business's tax id does (`businessTaxIds: charge | reverse-charge`).
- Reverse charge with a validated tax id belongs to 2 and 3.
- Wherever the operator is the seller (1 to 3) an own invoice is possible; under 4 never.
- Pay on account only for signed-in customers with a verified e-mail address. It is **deferred** until the Shop
  runs well; this design prepares it.
- The shop asks the address itself and passes it (`TakesCustomerDetails`); the quote needs only the country
  (the Shop's CHECKOUT.md section 2).
- Gross or net stays per destination (the Shop's MARKETS.md section 2).
- Stripe facts the design builds on: the Tax Calculations API (`POST /v1/tax/calculations`) answers a
  calculation valid 90 days; only a **recorded** tax transaction (`create_from_calculation`) counts for Stripe's
  thresholds, reports and filing; reversals are full or partial (at most 30 partial); tax is computed only where
  the merchant has an active registration in Stripe Tax, elsewhere it is silently zero; about EUR 0.45 per
  transaction (Stripe's pricing page); registrations through Stripe only with "Tax Complete" (EU non-Union OSS
  via Ireland, US remote sellers, Canada simplified), others through partners; Stripe files in a few places but
  never pays -- the merchant remits and stays liable; Stripe Tax cannot be used under Managed Payments.
- Under 4 (Stripe Managed Payments): digital goods only, 3.5 %, and Stripe collects only name and country unless
  a complete address is passed on a Customer.

## 3. Identities and boundaries (proposed)

| Contract identity | Who uses it | Purpose |
| --- | --- | --- |
| `@phis/server/taxes:v1` | the Shop, `@phis/invoices`, any consuming Add-on | calculate, record and reverse tax through Core |
| `@phis/server/service/taxes` | `@phis/stripe` (Stripe Tax), an Avalara Add-on, ... | implement the tax provider adapter Core calls |

As with payments, **Core is the sole supplier** of the capability. A tax service is a Provider Add-on declaring a
`serviceProviders` entry of the kind `@phis/server/service/taxes`; it never supplies `taxes:v1` itself. One
Add-on may implement both service kinds (`@phis/stripe` implements payments and taxes), with separate adapters and
separate profiles.

```text
Consumer (Shop) -> capabilities.taxes -> Core tax service -> built-in rates engine   (handling 2)
                                                          -> registered tax Provider (handling 3)
Consumer (Shop) -> capabilities.payments (tax: "stated") -> Core -> payment Provider
                     Core records the tax transaction when the payment is captured (section 11)
```

`taxes:v1` is **not** part of `payments:v1`: a tax is calculated for an invoice that is never paid by card, a
payment under `none` or `merchant-of-record` has no tax of the operator's, and a tax service can change without
the payment Provider changing. The two meet in one place: a payment may state a tax calculation (section 11).

What Core still does not own: a catalogue, prices, the decision which handling a sale gets (the consumer's
destination decides), the law (the rate table and the service encode it, the operator answers for it), and
filing or paying tax.

## 4. Tax profiles and grants (proposed)

A **tax profile** is to `taxes:v1` what a merchant profile is to `payments:v1`: a Site-local key bound to one
provider key, one account and one mode, with its configuration revision, secret references into the Provider
Add-on's Site secret namespace, a state (`enabled`, `disabled`, `retired`) and a recording of its features
(section 7.6). Changing the provider or the account makes a new profile; a retired profile records no new
transaction but still reverses its old ones.

- **Profiles of the built-in rates engine** (provider key `@phis/server/taxes/rates`) need no credentials. A Site
  normally has one, `rates`; a second one is possible for a second legal seller on the same Site, which is rare.
  Its rows and registrations are edited by Admin and Accountant in the Accounting Area (section 6).
- **Profiles of a tax service** (`@phis/stripe/tax`) are set up by the operator, as payment profiles are:
  `phis tax profile set|probe|enable|disable|retire`. A Stripe tax profile may point at the same secret as the
  Stripe merchant profile; it is still a profile of its own.
- **Grants.** The operator grants a consuming Add-on named operations on named profiles:
  `phis tax profile grant <profile> --addon @phis/shop --operations calculate,record,reverse,read`. No grant, no
  access, as for payments. `validate-tax-id` comes with `calculate`.

The tax profile is named by the consumer's own configuration: a Shop destination under handling 2 or 3 names its
`tax_profile_key` (the Shop's TAXES.md section 2).

## 5. Where own rates live: in Core, as a provider of the same capability (proposed)

Three places were weighed:

| | In the Shop | A separate Add-on `@phis/tax-rates` | **In Core, built-in provider** |
| --- | --- | --- | --- |
| Other consumers (`@phis/invoices`, Support billing, a Medusa bridge) | each needs its own table or must ask the Shop, which Add-ons cannot | through `taxes:v1` | through `taxes:v1` |
| One ledger for the tax return | split: own rates in the Shop, a service's in Core | one | one |
| Consumers treat handling 2 and 3 alike | no: two code paths | yes | yes |
| Install for the most common case (a domestic seller) | nothing | an extra Add-on | nothing |
| What Core must learn | nothing | the service kind | the service kind, a rate table, integer arithmetic |

**Proposed: Core, as the built-in provider `@phis/server/taxes/rates` of `taxes:v1`.** Reasons:

1. **One capability, two engines.** The consumer calls `calculate`, `record` and `reverse` the same way under 2
   and 3; only the profile differs. The Shop's code has no "own rates" branch, and a Site can move from own rates
   to a tax service (or back) by changing the destination's profile.
2. **One ledger.** Every recorded transaction lands in Core's tables whatever engine computed it, so the
   Accounting Area's report (section 14) is the operator's VAT return or OSS return input, for every consumer.
   Under own rates that ledger is the only record there is; it must not live in one Add-on among several.
3. **Invoices are not the Shop's.** `@phis/invoices` (and its manual invoices later) needs the same rates for the
   same seller. Add-ons reach Core, not each other.
4. **It is small.** A table, a lookup by specificity and integer arithmetic with one rounding rule. It knows no
   law; the operator's rows are the law as the operator applies it.
5. **It sits next to what is already in Core:** billing documents and number series (`billing:v1`), the Site's
   time zone, the Accounting Area and its roles.

The cost is that PAYMENTS.md section 1's sentence "Core owns ... not ... tax calculations" changes: Core still
computes no tax inside a payment, but it hosts a tax engine beside it. That sentence moves to this contract
when it is built.

## 6. The rate table (proposed)

One table per rates profile. Admin and Accountant edit it in **Accounting > Taxes > Rates** (and
`phis tax rates list|set|import` for the operator). A Maintainer sees nothing of it; the Shop's manager sees a
read-only summary in the destination form (the Shop's TAXES.md section 2).

| Column | Meaning |
| --- | --- |
| `country` | ISO 3166-1 alpha-2 of the customer's taxing address, or `*` for every other country |
| `region` | a subdivision (`US-CA`, `CA-QC`) or empty for the whole country |
| `category` | a `PhisPaymentTaxCategory`, or `*` for every category |
| `taxability` | `taxable`, `zero-rated` (e.g. an export of goods), `exempt`, `outside-scope` (the place of supply is not the seller's: services to abroad) |
| `rate` | a decimal string with at most three decimals, `"8.1"`; `"0"` for everything but `taxable` |
| `jurisdiction` | who the tax is owed to: ISO code, optionally `-region`; by default the row's country. A German seller below the EU threshold of EUR 10,000 taxes French consumers at DE 19 %: row `FR`, `digital-goods`, `19`, jurisdiction `DE` |
| `label` | what the documents print: "MWST", "VAT", "USt." |
| `validFrom`, `validTo` | the dates (Site time zone) the row applies; a rate change is a new row from its date, the old row closed the day before. Rows are never edited once a transaction used them, only closed |
| `flags` | `ReverseChargeEligible`: a business with a validated tax id of the row's country pays no tax here (section 8); `Sourced`: the row follows the profile's rate source (section 6.1) |
| `checkedAt` | when a source last confirmed the row; empty for a manual row |

**Registrations.** Beside the rows the profile holds the seller: the home country and one entry per jurisdiction
the seller is registered in (`jurisdiction`, the tax id as printed, the kind -- `domestic`, `oss-union`,
`oss-non-union`, `ioss`, `state`, `other` -- and the dates). A `taxable` row whose jurisdiction has no registration
on its dates is refused when saved. The registrations are what the rates profile reports as its features (7.6).

**Lookup.** For each line the engine takes the most specific row valid on the tax date: country and region with
the category, country with the category, country with `*`, `*` with the category, `*` with `*`. **No row is a
refusal** (`no_rate`), never a silent zero: a destination that sells where the table says nothing does not sell
there. (A tax service answers zero where unregistered; that is its rule, reported as `not-registered`.)

**Arithmetic.** Integers only (BigInt over minor units; rates scaled by 1000). Discounts are spread over the lines
in proportion to their amounts, largest remainder last, before tax (section 7.1). Tax is computed **per document
and per jurisdiction-and-rate group**: under `final` the group's tax is `gross x rate / (100 + rate)`, under `net`
`net x rate / 100`, rounded half up to the minor unit; it is then spread over the group's lines by largest
remainder, so line taxes always add up to the group's. Shipping is a line of category `shipping` and takes the
rate the table gives it (`*`/`shipping` rows, or the main rate as the operator enters it).

**Presets (proposed, section 20 question 5).** Core ships dated rate presets the operator can import into a
profile and then owns: `ch` (CH and LI at the Swiss rates) and `eu-oss` (the 27 member states' standard rates for
`digital-goods`, `digital-service`, `service` and `general`). An import shows the rows before it writes them and
states the preset's date. Core never updates rows by itself.

### 6.1 Rate sources (owner's addition, 2026-12-01; design proposed)

The owner asked that the table can take its rates from an exchangeable **source** instead of manual entry alone:
Core asks a source periodically for the current rate per country and category and keeps the table current, with a
change log and the operator's confirmation where a rate changed.

**The manual table stays the default and the only thing a calculation reads.** A source never computes a tax and
is never asked during a checkout; it proposes rows. Where no source is configured, nothing changes. Where a source
is configured and cannot answer, the row stays as the operator confirmed it, and a country or category without a
confirmed row is still `no_rate` -- an error the operator sees in the destination form and the checkout refuses --
never a rate taken from somewhere else.

**What a source is.** A provider feature of `taxes:v1`, not a second capability: a tax provider that can tell rates
declares the bit `ReportsRates` and implements one more operation,

```ts
reportRates(input: {
  jurisdictions: readonly string[];              // "DE", "FR", "US-WA"
  categories: readonly PhisPaymentTaxCategory[];
  date: string;                                  // YYYY-MM-DD the rates apply on
  signal: AbortSignal;
}): Promise<readonly {
  jurisdiction: string; category: PhisPaymentTaxCategory;
  /** `rate` set only for `reported`; `unknown`: the source cannot say (not registered there, not covered). */
  outcome: "reported" | "unknown";
  rate: string | null; taxability: PhisTaxability | null; label: string | null;
}[]>;
```

A rates profile names its source: `source: { profileKey } | null`, the profile of a tax service that declares
`ReportsRates`, or Core's own `tedb` source (below). Each row carries whether it follows the source
(`PhisTaxRateFlag.Sourced`); rows the operator does not want touched (an export row, an `outside-scope` row) do not.

**How it runs.** A Core job `taxes.rates.sync` (weekly by default, per rates profile with a source; also
**Check now** in Accounting > Taxes > Rates) asks the source for every `Sourced` row's jurisdiction and category on
today's date and, where the source can look ahead, on a date 60 days on:

- the same rate: the row's `checkedAt` moves, nothing else;
- another rate: a **proposed change** is written to `phis.tax_rate_changes` (row, old rate, new rate, the date the
  source states or the day it was seen, the source and its answer) and Admin and Accountant are told (Accounting
  notice and a mail). Nothing applies until one of them **confirms** it, optionally correcting the date; confirming
  closes the old row the day before and opens the new one. **Reject** keeps the row and records why;
- `unknown`: the row is marked "source silent since ..." in the table; the row itself stays as confirmed.

The change log keeps every proposal, confirmation and rejection with who and when, for the auditor. A confirmed
change that lies in the past (the source saw it only after it took effect) is shown with the transactions recorded
at the old rate since then; correcting them is the accountant's decision, never Core's.

**Stripe Tax as a source (findings, read 2026-12-01):**

- **A calculation without a recorded transaction is billed.** Stripe's support article on API pricing states a
  per-call price for the Calculation API ($0.05) and the Transaction API ($0.50), with "up to 10 Calculation API
  calls ... included for every 1 Transactional API call" as a monthly rebate; its example of 1,000 calculations
  and no transactions costs $50 with "no rebate". The EUR pricing page states EUR 0.45 per transaction with 10
  calculation calls included and EUR 0.04 per additional call (Tax Basic, API integration); Tax Complete plans
  carry a monthly allowance of calculation calls.
  <https://support.stripe.com/questions/stripe-tax-api-pay-as-you-go-pricing-examples>,
  <https://stripe.com/tax/pricing>
- **No rate where the merchant has no active registration.** "Stripe only calculates tax in jurisdictions where you
  have an active tax registration. Without a registration in the customer's location, the calculation returns zero
  tax" (taxability reason `not_collecting`, which also stands for the non-taxable code `txcd_00000000`); Stripe's own
  example of such a result shows the rate at `0.0`. **So Stripe works as a source only for jurisdictions the
  merchant is registered in**, and answers `unknown` everywhere else -- exactly the countries where an operator of
  handling 2 might want a rate it has not entered.
  <https://docs.stripe.com/tax/custom>, <https://docs.stripe.com/tax/zero-tax>
- **The result exposes the rate and the taxability.** The top-level `tax_breakdown` carries per entry
  `tax_rate_details.percentage_decimal` ("8.5"), `country`, `state`, `tax_type` and `taxability_reason`
  (`standard_rated`, `reduced_rated`, `zero_rated`, `product_exempt`, `reverse_charge`, `not_collecting`,
  `not_subject_to_tax`, `not_supported`, ...); `line_items.data.tax_breakdown` (expanded) breaks it down per
  jurisdiction level with `display_name`. The rate depends on the product tax code sent, so a source call is one
  calculation per jurisdiction and category (the category's code of PAYMENTS_STRIPE.md section 8).
  <https://docs.stripe.com/api/tax/calculations/object>
- **No endpoint lists Stripe Tax's rates without a calculation.** `GET /v1/tax_rates` lists the account's own
  `TaxRate` objects (manual rates, and rates Stripe Tax created on invoices and Sessions it taxed), not a rate table;
  `GET /v1/tax/locations` lists performance venues. Nothing else was found.
  <https://docs.stripe.com/api/tax_rates/object>, <https://docs.stripe.com/api/tax/location/list>
- **Cost of a sync:** one calculation per jurisdiction and category; the EU at four categories is 108 calls,
  about EUR 4 a run where no transaction rebates them. Weekly is about EUR 17 a month, daily too much; the
  default is weekly and the cadence a setting (section 20 question 11). Stripe cannot look ahead: it is asked for
  today, so it reports a change on or after the day it applies.

**The Commission's Taxes in Europe Database (TEDB) as a free source for the EU (findings, read 2026-12-01):** a SOAP
web service exists for machine-to-machine use: WSDL
<https://ec.europa.eu/taxation_customs/tedb/ws/VatRetrievalService.wsdl>, operation `RetrieveVatRates`, inputs
member states (ISO codes, XI for Northern Ireland), `situationOn` (the date the rates apply -- so it can be asked
for a future date and sees announced changes ahead), optional TEDB categories, CN or CPA codes; outputs per
member state the type `STANDARD` or `REDUCED`, the rate's type (`DEFAULT`, `NOT_APPLICABLE`, `OUT_OF_SCOPE`,
`EXEMPTED`) and value, with its categories and a comment.
<https://taxation-customs.ec.europa.eu/system/files/2021-06/soap_webservice_documentation.pdf>
**Unverified:** terms of use and rate limits (the documentation names no authentication), and how current the data
is kept; the Commission states the database is not a reference for legal purposes. Its categories are TEDB's own
(`ACCOMMODATION`, `FOODSTUFFS`, `NEWSPAPERS`, ...), not ours: the source maps the standard rate to `general`,
`digital-goods`, `digital-service` and `service`, and a `reduced-goods` row names the TEDB category it follows.
Proposed as Core's built-in source `tedb` beside the rates engine (an outbound call from Core, as VIES in
section 8), so an EU seller under OSS gets rate changes ahead of time and at no cost. Switzerland has no such
service that was found; CH rows stay manual (the preset `ch`).

## 7. Operations (proposed)

The types go into a new `@phis/contracts/taxes` (`src/taxes.ts`) and reuse the payment types where they fit:
`PhisPaymentLineItem`, `PhisPaymentTaxCategory`, `PhisPaymentDiscount`, `PhisPaymentCustomerDetails`,
`PhisPaymentAddition`, `PhisPaymentMoney`, `PhisPaymentPricingBasis`, `PhisPaymentBusinessTaxIdHandling`.
Yes/no facts are bits of `flags` numbers, as everywhere in the contracts.

### 7.1 `calculate`

```ts
export type PhisTaxCalculateInput = {
  profileKey: string;
  /** The consumer's sale: an order number, a period, an invoice. Opaque to Core. */
  reference: string;
  currency: string;
  basis: PhisPaymentPricingBasis;
  /** `YYYY-MM-DD` in the Site's time zone whose rates apply; absent: today. */
  taxDate?: string | null;
  /** Country required; region and postal code where the profile needs them (US, CA); tax ids as entered. */
  customer: PhisPaymentCustomerDetails;
  /** What a validated tax id does at this sale; the consumer's destination decides, the profile must offer it. */
  businessTaxIds: PhisPaymentBusinessTaxIdHandling;
  lineItems: readonly PhisPaymentLineItem[];
  shipping: { minor: string; taxCategory: "shipping" } | null;
  discounts: readonly PhisPaymentDiscount[];
  /** Location evidence besides the address (EU digital supplies); stored with the transaction. */
  evidence?: { ipCountry: string | null } | null;
};

export type PhisTaxability =
  | "taxable" | "zero-rated" | "exempt" | "outside-scope" | "reverse-charge" | "not-registered";

export type PhisTaxCalculationLine = {
  /** The line item's reference, or `shipping`. */
  reference: string;
  taxCategory: PhisPaymentTaxCategory;
  /** The line after its share of the discounts, in the calculation's basis. */
  amountMinor: string;
  taxMinor: string;
  rate: string | null;          // display only, "8.1"
  jurisdiction: string | null;  // "CH", "DE", "US-CA"
  taxability: PhisTaxability;
};

export type PhisTaxCalculation = {
  id: PhisTaxCalculationId;
  profileKey: string;
  providerKey: string;
  reference: string;
  currency: string;
  basis: PhisPaymentPricingBasis;
  taxDate: string;
  customer: PhisPaymentCustomerDetails;
  /** The tax id that decided a reverse charge, with its check; `null` where none was used. */
  taxId: PhisTaxIdCheck | null;
  /** Who sells, as printed: home country and the tax id of the jurisdiction taxed (else the home one). */
  seller: { country: string; taxId: string | null };
  lines: readonly PhisTaxCalculationLine[];
  /** One `tax` addition per jurisdiction and rate: `collectedBy: "merchant"`, `Inclusive` under `final`. */
  additions: readonly PhisPaymentAddition[];
  /** Lines plus shipping minus discounts: the payment's base amount. */
  base: PhisPaymentMoney;
  tax: PhisPaymentMoney;
  /** What the customer pays: `base` under `final`, `base + tax` under `net`. */
  total: PhisPaymentMoney;
  expiresAt: string;
  /** `PhisTaxCalculationFlag`: `ReverseCharge`, `NotRegistered` (a line is zero for want of a registration). */
  flags: number;
};
```

- The amounts are the **payment's arithmetic**: `base` is exactly what `payments:v1` calls the base amount for the
  same lines, shipping and discounts, and `additions` have the shape a payment's totals already carry. A consumer
  shows a calculation with the same code that shows a payment's totals today.
- Core validates the input with the bounds of PAYMENTS.md section 12 (200 lines, 20 discounts, 8 tax ids) and
  spreads the discounts before it asks any engine, so every engine taxes the same discounted line amounts.
- **A calculation is not a transaction.** It counts for nothing until recorded. Core keeps it until `expiresAt`
  (the Provider's validity, 90 days for Stripe; 90 days for the rates engine too).
- **Reuse.** An input whose canonical fingerprint equals that of a calculation of the same consumer and profile,
  made under 60 minutes ago with the same tax date, answers that calculation without asking the engine. A quote
  asked again, the Review step reloaded and the order placed after it therefore cost one calculation. The
  browser never holds a calculation id; the consumer asks again with the same input.
- Errors: `no_rate` (the rates engine has no row), `location_insufficient` (the service needs a postal code or a
  region), `business_tax_ids_unsupported` (the profile cannot do what `businessTaxIds` asks), `profile_unavailable`,
  `provider_unavailable`, `invalid_input`, `forbidden`.

### 7.2 `record`

```ts
record(input: {
  calculationId: PhisTaxCalculationId;
  idempotencyKey: string;
  /** When the tax liability arises; absent: now. Not before the tax date's day. */
  postedAt?: string | null;
}): Promise<PhisTaxTransaction>;
```

Turns a calculation into a **tax transaction**, the only thing that counts: for the ledger, for the report, and at
a tax service for its thresholds, reports and filing. One calculation records once; recording it again with the
same key answers the same transaction, with another key `already_recorded`. An expired calculation answers
`calculation_expired`: the consumer calculates again (and, where the amount changes, asks the customer again).

The consumer calls `record` itself only where no payment carries the calculation -- an invoice on account, an
invoice paid by bank transfer. A payment that states a calculation is recorded by Core at capture (section 11).

### 7.3 `reverse`

```ts
reverse(input: {
  transactionId: PhisTaxTransactionId;
  idempotencyKey: string;
  reference: string;            // the credit note, refund or write-off
  lines: "all" | readonly { reference: string; minor: string }[];
}): Promise<PhisTaxTransaction>; // kind "reversal"
```

- `"all"` reverses what is left of the transaction. Lines name **what the customer gets back for that line,
  tax included** (the money of a refund); Core splits each into base and tax in the proportion of the original
  line, and the reversal that empties a line takes its exact remainder, so a line is never reversed past zero
  and its reversals add up to it exactly.
- A reversal never recalculates with today's rates: it reverses what was recorded.
- A Provider declares how many partial reversals one transaction takes (`maxPartialReversals`, 30 for Stripe);
  the one that would pass it answers `too_many_reversals`, and the consumer reverses `"all"` and records anew if
  it must.
- Errors besides the usual: `reversal_exceeds`, `too_many_reversals`, `not_found`.

### 7.4 `validateTaxId`

```ts
validateTaxId(input: { type: PhisTaxIdType; value: string; country: string }): Promise<PhisTaxIdCheck>;

export type PhisTaxIdCheck = {
  type: PhisTaxIdType; value: string; country: string;
  level: "format" | "registry";
  result: "valid" | "invalid" | "unavailable";
  checkedAt: string;
  /** What the registry answered: VIES's consultation number where the seller's own VAT id was sent, the name. */
  registry: { source: "vies" | "ch-uid"; consultation: string | null; name: string | null } | null;
};
```

Core's own, whatever the profile's engine (section 8). It needs the grant `calculate`. A check is kept and
reused for 24 hours per value.

### 7.5 Reads

`getCalculation`, `getTransaction`, `listTransactions({ reference })` under the grant `read`, answering only the
consumer's own. The report (section 14) is Core's Accounting Area's, for Admin and Accountant, not an Add-on
operation in v1.

### 7.6 Provider features, recorded

What a tax profile can do, asked of its engine and recorded by Core as payment profile features are
(PAYMENTS.md section 14), so that a destination form and a hook read it without a Provider call:

```ts
export type PhisTaxProviderFeatures = {
  bases: readonly PhisPaymentPricingBasis[];
  categories: readonly PhisPaymentTaxCategory[];
  businessTaxIds: readonly PhisPaymentBusinessTaxIdHandling[];
  /** Where the seller is registered, as the engine knows it: the rates profile's own list, Stripe's registrations. */
  registrations: readonly {
    jurisdiction: string; kind: "domestic" | "oss-union" | "oss-non-union" | "ioss" | "state" | "other";
    activeFrom: string; expiresAt: string | null;
  }[];
  /** What the customer's address must hold, per country (`US`: postal code; `*`: country). */
  location: readonly { country: string; requires: readonly ("postalCode" | "region")[] }[];
  calculationSeconds: number;            // how long a calculation stays recordable
  maxPartialReversals: number | null;    // null: no limit
  /** `PhisTaxProviderFeatureFlag`: `ZeroWhereUnregistered` (else it refuses), `Files` (the service files somewhere),
   *  `ReportsRates` (it answers `reportRates`, section 6.1). */
  flags: number;
};
```

`taxProfileFeatures(profileKey)` reads the recording; `refreshTaxProfileFeatures(profileKey)` asks again (merchant
action, at most once a minute, as for payment profiles). The rates profile's recording is rewritten whenever its
rows or registrations change.

## 8. Business customers and tax ids (proposed)

Reverse charge is part of handlings 2 and 3 (decided). It needs three things: the destination allows it (the
Shop's `ReverseCharge` destination bit), the customer gives a tax id, and the id is **validated**.

What validation can mean:

| Level | What it proves | Where it is available |
| --- | --- | --- |
| **format** | the id is well formed for its country, and its check digit is right where the country defines one (CH UID mod 11, most EU VAT numbers) | everywhere, offline, in Core |
| **registry** | the id exists and is active in the government register today | EU VAT ids: **VIES** (the Commission's service; with the seller's own VAT id it answers a consultation number that serves as evidence). Swiss and Liechtenstein: the **UID register** of the Federal Statistical Office (public web service, rate-limited). Elsewhere (GB, NO, AU, ...) each country's own service; not in v1 |

- **Stripe does not validate against government registries** (owner, 2026-12-01): the Tax Calculations API applies
  reverse charge to an id that is merely well formed. Stripe's documentation says the same and adds a nuance:
  "The Tax API doesn't automatically validate tax IDs against government databases", but an id stored on a Stripe
  Customer is checked asynchronously for EU VAT (VIES), GB VAT (HMRC) and AU ABN, with a `verification.status` of
  `pending`, `verified`, `unverified` or `unavailable`; and "Stripe Tax applies reverse charge ... when the tax ID
  has the required format, regardless of the government verification result"
  (<https://docs.stripe.com/tax/custom>, <https://docs.stripe.com/billing/customer/tax-ids>). phis does not rely on
  that Customer check -- it is asynchronous, tied to Stripe Customers, and does not cover the Swiss UID. Core
  validates **before** it hands an id to any engine, and hands it over only where the check passed at the level the
  profile asks.
- The level is a setting of the tax profile: `format` or `registry` (default `registry` where a row is
  `ReverseChargeEligible`). `registry` falls back to nothing: an `unavailable` answer (VIES is down by member
  state now and then) is not `valid` (section 20 question 4).
- The engine decides reverse charge **per line**: the row is `ReverseChargeEligible`, the id's country is the
  customer's country, that country is not the seller's home country (domestic B2B is taxed), and the check is
  `valid`. The line is then `reverse-charge` at rate 0 with the jurisdiction of the customer's country, and the
  calculation carries `ReverseCharge`. A tax service applies its own rule to the id Core passed.
- `businessTaxIds: "charge"` passes no id to the engine: the business pays the tax and reclaims it.
- Under `final` a reverse-charged line costs the gross price less its tax share (the Shop's MARKETS.md 5a):
  the line's amount is reduced before the payment, and the calculation's `base` says so.
- The check is stored (section 10) and printed on the invoice with the legal note the operator words
  ("Reverse charge: VAT owed by the recipient").

## 9. Idempotency and durable operations (proposed)

The rules of PAYMENTS.md section 8, applied to tax:

- `record` and `reverse` require an idempotency key, unique per Site, consumer and action; the canonical request
  is stored, and a different request under the same key is `idempotency_conflict`.
- Core reserves the operation and the transaction id before it calls an engine, derives one stable provider
  idempotency key from the operation, and sends its own transaction id as the Provider's unique `reference`
  (Stripe requires `reference` unique per account on transactions and reversals). No database transaction is held
  across the Provider call.
- An unknown outcome leaves the operation `indeterminate`; `recover` (a Provider operation) settles it by
  replaying the same provider idempotency key within its window or by finding the transaction by its reference.
  It never records twice and never invents a failure because time passed.
- The rates engine records inside Core's own transaction: nothing can be indeterminate there.
- `calculate` takes no key: it changes nothing, and reuse (7.1) keeps repeats cheap.

## 10. What Core stores (proposed)

| Table | What | Kept |
| --- | --- | --- |
| `phis.tax_profiles`, `phis.tax_profile_grants` | as payment profiles and grants; features recording as JSON | while the Site lives |
| `phis.tax_rates`, `phis.tax_registrations` | the rates profile's rows and registrations, with their dates | rows used by a transaction are never deleted, only closed |
| `phis.tax_rate_changes` | proposed, confirmed and rejected rate changes from a source, with the source's answer, who decided and when | as long as the rows they touched |
| `phis.tax_calculations` | consumer, profile, reference, canonical input and its fingerprint, the answer, provider binding, `expires_at` | until `expires_at`, unless recorded |
| `phis.tax_transactions` | kind `sale` or `reversal`, consumer, profile, provider key, reference, calculation, `reverses_id`, posted at, currency, customer details as taxed, evidence, the tax id check, seller, totals, payment and refund ids where a payment carried it, provider binding | ten years after the end of the year posted (MWSTG art. 70, EU OSS records art. 369k VAT Directive); detached, not deleted, when the person's account goes |
| `phis.tax_transaction_lines` | per line: reference, category, amount, tax, rate, jurisdiction, taxability; per reversal line its original line | with the transaction |
| `phis.tax_operations` | durable record and reverse operations | as payment operations |
| `phis.tax_id_checks` | type, value, country, level, result, registry answer, checked at | as long as a transaction refers to it, else 30 days |

Nothing of a catalogue, a cart or an order is stored beyond what the calculation needs.

## 11. Payments and taxes together (proposed)

**Who computes the amount the checkout shows.** Under 1 nobody; under 2 and 3 **Core, through `taxes:v1`, before
the payment** -- the Provider's page shows that amount and computes nothing; under 4 the Provider.

`payments:v1` gets a tax handling for it, **`stated`**: the payment states its tax, computed outside the payment
Provider, and the Provider charges it as stated.

```ts
export type PhisPaymentTaxHandling = "none" | "stated" | "provider" | "merchant-of-record"; // `provider`: section 20 q.1

// The line-item member of PhisPaymentPricing, under tax "stated":
{
  basis; tax: "stated"; lineItems; shipping; discounts;
  promotionCodes: "none";                 // a code on the Provider's page would change the tax base
  customer: PhisPaymentCustomerDetails;   // required: what was taxed
  taxes: {
    profileKey: string;
    /** The calculation the customer was shown; `null` only in a subscription's recurring terms. */
    calculationId: PhisTaxCalculationId | null;
    businessTaxIds: PhisPaymentBusinessTaxIdHandling;
  };
}
```

**A one-time payment** (`create`): Core reads the calculation, checks that it is the consumer's, not expired, not
recorded, and made for exactly these lines, shipping, discounts, basis, currency and customer, and that `amount`
equals its `base` (`tax_calculation_mismatch` otherwise). Core then passes the Provider the calculation's tax
additions as `statedTaxes` in the create command. The Provider charges `total` and shows the tax as it can
(`@phis/stripe`: section 15); it reports totals **without** tax additions of its own, and Core stores the stated
ones in the totals and checks `total = base + exclusive stated tax`.

**Recorded at capture, by Core.** The transaction that records the capture writes a `tax` task
(`phis.payment_record_tasks`, beside `settlements` and `documents`); the job `payments.records.collect` records
the calculation (`postedAt` the capture) under the payment's consumer, retried as documents are for 14 days, then
`failed` and listed in Accounting. Core does it, not the consumer, because Core is the one that knows the moment of
capture for every path -- a hosted checkout, a stored charge, a payment-request period -- and a consumer that
forgets to record leaves the operator owing tax nobody reported. (The alternative, the consumer recording after
`payment.changed`, is section 20 question 2.)

**A subscription.** Its recurring terms carry `tax: "stated"` with `calculationId: null`: Core calculates each
period itself, from the terms' lines and customer, with the period's start as tax date, **before** it charges a
stored method (`automatic`) or when the customer comes to pay a requested period (`payment-request`). The first
period's terms may carry the calculation the customer saw. A calculation that fails for want of the engine
(`provider_unavailable`) postpones the charge attempt like an unreachable Provider, never declines it; `no_rate`
is a fact the consumer is told (`attention`). A change of address is a change of terms (PAYMENTS.md section 13.3).
Under `final` the price stays and only the split changes when a rate changes; under `net` the period's total
follows the rate.

**Stored charges get tax.** A Provider that can charge a stored method an amount stated in full declares
`stated` in `stored.pricing`; `@phis/stripe` can (it only charges the total). So `chooseCollection` answers
`automatic` for a taxed destination under 2 and 3, which today only `final`/`none` gets.

**Refunds.** `refund` takes `tax?: "all" | readonly { reference: string; minor: string }[] | null`. For a payment
under `stated` Core reverses the recorded transaction once the refund has **succeeded**: absent means in proportion
to the refunded money over the lines; a list names what each line gives back (an item returned). The reversal's
tax becomes the refund's `additions`. A refund of a payment whose transaction is not yet recorded waits for it.

**Checks Core adds to an observation under `stated`:** no `tax` addition from the Provider; no customer promotion
code; `total` equals `base` plus the exclusive stated tax; the customer details the Provider reports may differ
from the stated ones (a page may let the name change) but the tax does not follow them.

## 12. Refunds, credit notes and write-offs (proposed)

| Event | Tax | Document |
| --- | --- | --- |
| Refund of a card payment under `stated` | Core reverses (section 11) | the issuer's credit note (`billing:v1`, `correctsId` the invoice), printing the reversal's lines and tax |
| Credit note without money back (a price reduced on an unpaid invoice) | the issuer calls `reverse` with the lines | credit note |
| Invoice on account written off | `reverse` `"all"` (the operator's accountant decides whether a bad debt reduces tax; a setting of `@phis/invoices` later) | credit note or a write-off note |
| Under 4 | nothing: the Provider reverses its own tax and issues its own credit note | the Provider's, archived (`billing:v1`) |
| Under 1 | nothing | credit note without tax |

A credit note's tax is always the reversal's, never a recomputation.

## 13. Documents (proposed)

An own invoice (handlings 1 to 3) is a `billing:v1` document issued by the Shop or `@phis/invoices` with
`issuer.kind: "merchant"`. Its tax comes from the transaction: the lines' rates, and `totals.taxes` one entry per
jurisdiction and rate. Proposed for `billing:v1`: `totals.taxes[]` gains `jurisdiction` (an OSS invoice names the
member state's rate), and the issue input gains `taxTransactionId`, which Core checks -- the document's tax totals
must equal the transaction's, so a document never prints a tax the ledger does not hold. The seller's tax id
printed is the calculation's `seller.taxId`. Under reverse charge the buyer's tax id and the operator's note are
printed. Under 4 no own invoice exists: the Shop's document is a payment confirmation (PLANS.md section 8.11).

## 14. Reports and filing (proposed)

**Accounting > Taxes** (Admin and Accountant):

- **Transactions**: every recorded sale and reversal, filtered by period, profile, jurisdiction, consumer; each
  links to its payment and its document.
- **Report**: for a period, per profile, jurisdiction, rate and currency: taxable base and tax of sales, of
  reversals, and net; zero-rated, exempt, outside-scope and reverse-charged amounts apart (the Swiss return asks
  for them apart, the OSS return per member state and rate). CSV export.
- **Not collected**: transactions whose lines are `not-registered`, per jurisdiction and year -- the figure a
  seller watches against a registration threshold.
- **Rates** and **Registrations** of the rates profiles; the recorded registrations of service profiles (read-only).
- **Failed recordings**: `tax` tasks given up, with Retry.

Filing and paying stay the operator's. A tax service that files somewhere (Stripe in a few places) does so from
its own records; Core's report is the operator's view of the same transactions. Amounts are reported in the
currency of the sale; converting for a return (OSS in EUR at the ECB rate of the period's last day, Swiss VAT in
CHF) is the accountant's in v1 (section 20 question 8).

## 15. Stripe Tax as the first tax service (proposed)

`@phis/stripe` registers a second service provider, `@phis/stripe/tax`, with its own profile and adapter:

- **calculate** -> `POST /v1/tax/calculations`: `currency`; `customer_details.address` from the customer details
  and `address_source` from `addressSource`; `tax_ids` only where Core passed a validated id; `ip_address` is not
  sent (Core keeps the country only); `line_items[]` with the discounted `amount`, `quantity`, `reference`,
  `tax_behavior` (`inclusive` under `final`, `exclusive` under `net`) and the product tax code of PAYMENTS_STRIPE.md
  section 8 (or the line's `providerTaxCodes` override); `shipping_cost` with the shipping code; the tax date where
  Stripe takes it. The answer's `tax_breakdown` and line `tax_breakdown` become the lines and additions;
  `taxability_reason` maps to `PhisTaxability` (`not_collecting` and `not_subject_to_tax` where unregistered become
  `not-registered`, `reverse_charge` becomes `reverse-charge`, `zero_rated`, `product_exempt`, ...).
- **record** -> `POST /v1/tax/transactions/create_from_calculation` with `reference` = Core's transaction id.
- **reverse** -> `POST /v1/tax/transactions/create_reversal`, `mode: full` or `partial` with the lines' amounts and
  tax as Core split them, `reference` = Core's reversal id. `maxPartialReversals: 30`.
- **features**: the registrations from Stripe's tax registrations (active ones, with dates), the categories of
  the code table, both bases, `businessTaxIds: ["charge", "reverse-charge"]`, `calculationSeconds` 90 days, flags
  `ZeroWhereUnregistered`, `Files` and `ReportsRates`.
- **Payments under `stated`** (the payment adapter, not the tax adapter): no `automatic_tax`, no
  `tax_id_collection`, no `allow_promotion_codes`. Under `final` the lines are sent as the gross amounts they are
  and the tax shown in the Session's custom text ("incl. VAT 8.1 %: CHF 7.49"); under `net` each stated tax is one
  more line item with its exact amount ("VAT 19 % (DE)"). Stripe's own `tax_rates` objects are not used: Stripe
  would compute the tax again per line and could round differently from the stated amount. A stored charge charges
  the total. **To verify in the sandbox** before it is built: how the Session shows the custom text, and that a
  coupon and an extra tax line keep `amount_total` exact.
- **Cost:** EUR 0.45 per recorded transaction with 10 calculation calls included, EUR 0.04 per further
  calculation call (Tax Basic, API; <https://stripe.com/tax/pricing>); **a calculation is billed even when nothing
  is recorded** (section 6.1). The design keeps calculations few: one per Review step, reuse by fingerprint
  (7.1), none for the cart.
- **Rates source:** `ReportsRates`, by one nominal calculation per jurisdiction and category, registered
  jurisdictions only (section 6.1).

Avalara or another service is an Add-on of its own implementing the same kind.

## 16. Operator configurations

Six operators, the owner's company one of them. "Destination" is the Shop's (its TAXES.md section 2).

**A. A Swiss sole proprietor below the threshold** (turnover under CHF 100,000, not VAT-registered), selling
prints and workshops in CH and LI.
- Destination CH/LI, CHF, `none` (gross by construction). No tax profile.
- Own invoices and receipts without tax; pay on account possible once built.
- When the turnover passes the threshold: a rates profile with the preset `ch`, the destination moves to `rates`.

**B. A Swiss GmbH, VAT-registered, selling at home and exporting goods.**
- Rates profile, home CH, registration CH (`CHE-123.456.789 MWST`). Rows: `CH`/`*` taxable 8.1; `CH`/`reduced-goods`
  2.6; `LI` the same with jurisdiction CH (Liechtenstein shares Swiss VAT); `*`/`general` zero-rated (export);
  `*`/`service` and `*`/`digital-service` outside-scope (place of supply abroad).
- Destinations: CH/LI CHF gross `rates`; `*` EUR net `rates` with `ImportChargesByCarrier`.
- Own invoices; stored cards charged with tax under `automatic` (section 11).

**C. A German GmbH selling software and SaaS to consumers and businesses across the EU** (OSS-registered).
- Rates profile, home DE, registrations DE (domestic, `DE123456789`) and Union OSS. Rows from the preset `eu-oss`:
  DE 19 for the digital categories; each other member state at its own rate, jurisdiction that state,
  `ReverseChargeEligible`; `*` digital outside-scope (customers outside the EU, until the seller registers there).
- Destination EU-27, EUR, gross, `rates`, `ReverseCharge`, tax ids checked at `registry` level (VIES).
- A French business with a valid VAT id pays the gross price less its tax share, its invoice says reverse charge;
  a German business pays German VAT. The report gives the OSS return per member state and rate.
- Below the EUR 10,000 EU threshold the same table with every member state at 19 %, jurisdiction DE.

**D. A US company selling SaaS into many states.**
- Rates are impractical (thousands of local rates, rules per product): tax service, a Stripe tax profile
  (or Avalara) with registrations in the states where it has nexus.
- Destination US, USD, net, `service`. States without registration answer `not-registered` lines at zero, and are
  recorded all the same, so Stripe's threshold monitoring and Core's "Not collected" both see them.
- Reverse charge does not exist here; exemption certificates are not in v1 (section 18).

**E. A company that wants no registrations anywhere** (selling a desktop app worldwide).
- Destination `*`, `merchant-of-record` through Stripe Managed Payments (or Paddle, ...): digital goods only, the
  Provider sells, owes, files and pays. No own invoice, no pay on account.
- Physical goods cannot go this way: they are sold only at home under `none` or `rates`, or not at all.

**F. Phisys AG (the owner's company):** a Swiss AG; sells in CH itself and in the EU through Stripe as merchant of
record.
- CH/LI, CHF, gross: `rates` with the preset `ch` once registered, `none` while it is not (MARKETS.md section 2);
  today's destination (`provider` or `none`) moves to one of them. Web hosting and Nextcloud are sold here only.
- EU, EUR, gross: `merchant-of-record` (Managed Payments), digital goods and services only (MARKETS.md 5a).
- Rest of the world, USD, net: `merchant-of-record`.
- Own invoices for CH/LI (by `@phis/invoices` once it exists), pay on account for CH/LI later; payment
  confirmations and Link's invoice elsewhere.
- What changes for phisys: CH subscriptions can be renewed `automatic` with VAT (today only without), the Review
  step shows the VAT, and Stripe Tax is no longer needed in Stripe for CH at all (no Stripe Tax fee).

## 17. Contract changes, one release (proposed)

Brought together so that phis-contracts ships them at once (a breaking change raises the minor). Each is put to
the owner before it is written (API shape).

**phis-contracts**

| Where | Change |
| --- | --- |
| new `src/taxes.ts`, export `@phis/contracts/taxes` | `PhisTaxesCapabilityV1` (`calculate`, `record`, `reverse`, `validateTaxId`, `getCalculation`, `getTransaction`, `listTransactions`, `listTaxProfiles`, `taxProfileFeatures`, `refreshTaxProfileFeatures`); `PhisTaxProviderV1` (`probe`, `calculate`, `record`, `reverse`, `recover`, and `reportRates` where `ReportsRates` is declared); the types of section 7 (`PhisTaxCalculateInput`, `PhisTaxCalculation`, `PhisTaxCalculationLine`, `PhisTaxTransaction`, `PhisTaxability`, `PhisTaxIdCheck`, `PhisTaxIdType`, `PhisTaxProviderFeatures`, `PhisTaxProfileSummary`); flag objects `PhisTaxCalculationFlag` (`ReverseCharge`, `NotRegistered`), `PhisTaxProviderFeatureFlag` (`ZeroWhereUnregistered`, `Files`, `ReportsRates`), `PhisTaxRateFlag` (`ReverseChargeEligible`, `Sourced`); `PhisTaxRateReport` and `PhisTaxRateChange` (section 6.1); `PhisTaxErrorCode` |
| `src/core.ts` | capability `taxes: "@phis/server/taxes:v1"`; service kind `taxes: "@phis/server/service/taxes"` |
| `src/addon.ts` | the capability requestable in a manifest; the service kind declarable in `serviceProviders` |
| `src/payments.ts` | `PhisPaymentTaxHandling` gains `stated` (and loses `provider` if section 20 q.1 says so); the line-item pricing under `stated` carries `taxes: { profileKey, calculationId, businessTaxIds }`, requires `customer` and `promotionCodes: "none"`; the Provider's `create` and `charge` commands gain `statedTaxes: readonly PhisPaymentAddition[] \| null` (exactly under `stated`); `refund` input gains `tax?: "all" \| readonly { reference, minor }[] \| null`; `PhisPayment` and `PhisPaymentRefund` gain `taxTransactionId: string \| null`; `PhisPaymentErrorCode` gains `tax_calculation_mismatch`, `tax_calculation_expired`, `tax_unavailable`; `PhisPaymentObservedTotals` gains `instrumentCountry: string \| null` (the card's country, location evidence; section 20 q.10). The profile recording needs no new type: `stated` is one more policy in `pricing.bases x pricing.tax` |
| `src/billing.ts` | `PhisBillingDocumentContent.totals.taxes[]` gains `jurisdiction: string \| null`; `PhisBillingDocumentIssueInput` and `PhisBillingDocument` gain `taxTransactionId: string \| null` |
| `src/addon.ts` (request context) | `client.ip` (asked for with `requestContext: ["ip"]`; Core reads it through the trusted proxy hops, `readPhiClientIp`; it replaced `clientIp`) carries what the IP country evidence needs |

**phis-server**: the tables of section 10; the capability and its authority; the built-in rates engine; the
`tax` record task; the rate sources (`taxes.rates.sync`, the change log, the built-in `tedb` source); Accounting > Taxes; `phis tax profile|rates|report`; `stated` in pricing validation,
observation checks and `chooseCollection`; per-period calculation for subscriptions; VIES and UID register
clients; DB.md, PAYMENTS.md section 12, and this design moved into a `TAXES.md` contract once built.

**phis-stripe**: `stated` on hosted methods and on stored charges (`STORED_PRICING` gains `stated` and `net`);
the Stripe Tax adapter of section 15 with `reportRates`; `instrumentCountry` from the charge's card country.

**phis-shop** and **phis-invoices**: their own shapes, listed in their documents.

## 18. Not in v1

- US exemption certificates and resale ids (Stripe: `taxability_override: customer_exempt`); a later field on
  the calculation input.
- Registry checks beyond VIES and the Swiss UID register.
- Marketplace facilitator rules, import VAT on low-value goods (IOSS) beyond a registration entry, tax on
  tips or gift cards.
- Converting reports into a return currency.
- Filing through phis.

## 19. Build order (Core side)

1. The contracts release (section 17), together with the Shop's and Stripe's shapes.
2. Core: tax profiles and grants, the rates engine, the rate table with Accounting > Taxes > Rates, `calculate`,
   `record`, `reverse`, `validateTaxId` at `format` level, the ledger and the report.
3. `payments:v1` under `stated`: create, observation checks, the `tax` record task, refunds with reversal; then
   per-period calculation and `stated` in `chooseCollection`.
4. `@phis/stripe`: `stated` on checkout and stored charges (sandbox first).
5. Registry checks (VIES, UID register).
6. The Stripe Tax adapter.
7. Rate sources: the change log and confirmation, then the `tedb` source, then `reportRates` in `@phis/stripe`.

The Shop's order follows in its TAXES.md section 7.

## 20. Open decisions

1. **Remove `provider` from `PhisPaymentTaxHandling`?** -- *Decided (owner, 2026-12-01): as recommended.* With `stated`, a Provider computing tax inside its own
   checkout is a second path whose transactions never reach Core's ledger and which cannot tax a stored charge or an
   invoice. *Recommendation: remove it in the same release; sweep phisys's destinations to `rates` or `none` by
   hand; `@phis/stripe` drops `automatic_tax` from the payment adapter.*
2. *Decided (owner, 2026-12-01): Core, as recommended.* **Core records the tax at capture (and calculates each subscription period), or the consumer does after
   `payment.changed`?** *Recommendation: Core (section 11): it alone knows the moment for every collection mode, and
   a forgotten record is unreported tax.*
3. *Decided (owner, 2026-12-01): yes, in Core, configured by an administrator in Core's Settings -- whether registry checks run and which registry answers for which countries (VIES for EU ids, the Swiss UID register for CHE ids, later others); the tax profile's level reads that setting.* **Registry checks of tax ids in Core** (outbound calls to VIES and the UID register)? *Recommendation: yes, as
   the profile's level `registry`, default where a row is `ReverseChargeEligible`; `format` stays available for an
   operator who checks by hand.*
4. *Decided (owner, 2026-12-01): charge the tax, as recommended.* **A registry that does not answer at checkout:** charge the tax, or accept the id on its format and check
   again later? *Recommendation: charge the tax and say so on the Review step; the business can ask for a
   corrected invoice (credit note and a new invoice). No sale is then taxed wrongly in the seller's disfavour.*
5. *Decided (owner, 2026-12-01): yes, as recommended.* **Rate presets shipped with Core** (`ch`, `eu-oss`), imported by hand and never updated by Core?
   *Recommendation: yes; every preset carries its date and Core's release notes name changed rates.*
6. *Decided (owner, 2026-12-01): at issue, as recommended.* **When the tax of an invoice on account arises:** recorded when the invoice is issued (agreed consideration),
   reversed on write-off? *Recommendation: yes, at issue; Swiss settlement by received consideration
   ("vereinnahmte Entgelte") becomes a second view of the report later, not a second recording.*
7. *Decided (owner, 2026-12-05): as recommended.* **Under a tax service, tax shown from the Review step only** (the cart and the country-only quote show "tax
   calculated at review")? *Recommendation: yes, to keep calculations -- possibly billed -- to one per checkout;
   under own rates the quote shows tax from the country at once, since it costs nothing.*
8. *Decided (owner, 2026-12-05): as recommended -- Core reports what was paid, per currency; the accountant converts.* **Currency conversion for returns** (OSS in EUR, Swiss VAT in CHF): *Recommendation: v1 reports per currency and
   the accountant converts; ECB and ESTV rates in Core later, if operators ask.*
9. *Decided (owner, 2026-12-05): `rates` with the preset `ch` -- Phisys AG is VAT-registered.* **Phisys AG's CH/LI destination: `rates` or `none`** -- it follows from whether Phisys AG is VAT-registered
   (MARKETS.md section 2). *Recommendation: `rates` with the preset `ch` as soon as it is registered; `none` until then.*
10. *Decided (owner, 2026-12-05): yes, `instrumentCountry` in this release.* **Location evidence for EU digital supplies** (the address plus the IP country and the card's country): add
    `instrumentCountry` to the payment's observed totals in this release? *Recommendation: yes, now, since
    contract changes are bundled; the Shop stores the IP country from the market lookup it already plans.*
11. *Decided (owner, 2026-12-05), replacing the built-in `tedb` source and amending decision 5: rate sources are Add-ons of a service kind of their own (a tax rate source declaring the countries it covers), and the presets (`ch`, `eu-oss`) come from such sources, not from Core; Core keeps the rate table, the change log, the schedule and a person's confirmation. Two sources for one country (owner, 2026-12-05): an administrator orders all rate sources in one list; per country and category the first source that has a row proposes it, a later source fills only what the earlier ones lack; a person still confirms every change. The order is a Core setting, not a contract shape; tax services that calculate stay chosen per destination.* **Rate sources: which, and how often?** *Recommendation: the built-in `tedb` source first (free, EU only, sees
    changes ahead), weekly; Stripe Tax as a source only for operators who are registered through Stripe anyway, since
    every sync is billed and unregistered countries come back `unknown`; Swiss rows stay manual. A source only ever
    proposes; a person confirms.*
12. *Decided (owner, 2026-12-06): as recommended.* **Reverse charge under `final` on a payment.** The rates engine reduces a
    reverse-charged line under `final` to its gross less its tax share (section 8), so the calculation's `base` is
    below the lines' sum; a payment's `amount` equals the lines' sum less the stated discounts by its shape, and
    `PhisPaymentStatedTaxes` asks for "exactly these lines" and `amount` its `base` -- both cannot hold. Core now
    refuses such a calculation (`tax_calculation_mismatch`; `TaxRefused` for a period). *Recommendation: a
    contract note, no new type: under `stated` the consumer states the reduction as one more stated discount with
    the reserved reference `reverse-charge`, which Core checks equals the calculation's reduction and leaves out
    when it compares the discounts; the Provider shows it as a discount ("Reverse charge"). Core calculates a
    period the same way. Until then a Shop offers reverse charge under `net` only.*
13. *Decided (owner, 2026-12-06): as recommended.* **A change's due under `net` has no tax in its quote.** `PhisPaymentSubscriptionChangeQuote`
    and `expectedDue` are base amounts; Core calculates the due's tax only when the change is made.
    *Recommendation: add `tax: PhisPaymentMoney | null` (and the additions) to the quote in the next contracts
    release, calculated as the change would be; until then the consumer shows "plus VAT" under `net`.*
14. *Decided (owner, 2026-12-06): as recommended.* **A change's one-time part under `stated`.** Its terms are not recurring, so the contract
    asks for a calculation, which Core does not use: it calculates the due (new period, one-time part, credit)
    as one sale. *Recommendation: a contract note that a `oneTime` under `stated` names `calculationId: null`;
    Core already accepts both.*
15. *Decided (owner, 2026-12-06): as recommended.* **A document without tax naming a transaction.** `PhisBillingDocumentIssueInput.taxTransactionId`
    is "required where any `totals.taxes` entry has a non-zero `tax`; absent or `null` otherwise". Core reads the
    second half as "may be absent" and checks a named one the same way, so a reverse-charged invoice names its
    sale. *Recommendation: say "optional otherwise, and checked where given" in the JSDoc.* Core compares the tax
    per jurisdiction and rate, not the printed `base` (a tax service may state no rate; under `final` the base
    holds the tax): *recommendation: keep it so.*
16. *Decided (owner, 2026-12-06): as recommended.* **Write-off.** Decision 6 says the tax of an invoice on account is reversed on write-off;
    the contract leaves the reversal to the issuer (`reverse` "for a credit note without money back and a
    write-off"), and section 12 makes it a setting of `@phis/invoices`. Core does not reverse when an invoice's
    payment state becomes `written-off`. *Recommendation: keep it the issuer's (the accountant decides whether a
    bad debt reduces tax).*
