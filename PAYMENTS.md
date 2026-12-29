# Payment Service and Capabilities

**Status: approved v1 contract, Core execution implemented.** Approved on 2026-10-04;
the pricing extension of section 12 (provider-added tax, shipping and discounts) was approved and built on 2026-11-02.
The consumer and Provider types are exported from `@phis/contracts/payments` and `/addon`. Core now
binds both capabilities, resolves statically installed Providers, persists merchant profiles/grants,
payments, commands, refunds and verified receipts, and routes `payment.changed` to the owning consumer.
Stored payment methods and subscriptions on Core's own schedule (section 13) were approved by the owner
and built on 2026-11-10, as an extension of this contract in place.
The development database has been updated explicitly to the creation schema; this does not deploy any compiled installation.

The agreed commerce ownership is recorded in [COMMERCE_AND_PAYMENTS.md](./design/COMMERCE_AND_PAYMENTS.md).
The existing installation and Service Provider boundary is
[SERVER_ADDONS.md](./SERVER_ADDONS.md). The Payment service, consumer capability and notification ingress are admitted together with their
implementation. Notification ingress is bound only to an original external hook; no route, job or
Provider factory receives authority to submit a synthetic request.

## 1. Three boundaries

| Contract identity | Who uses it | Purpose |
| --- | --- | --- |
| `@phis/server/payments:v1` | Shop, booking or another consuming Add-on | Request payment execution through Core |
| `@phis/server/service/payments` | Stripe, PayPal, Mollie or another Provider Add-on | Implement the provider adapter Core calls |
| `@phis/server/payment-notifications:v1` | A Payment Provider Add-on's external hook | Ask Core to verify a notification and reconcile known payments |

Core is the sole supplier of both capabilities. Providers declare `serviceProviders`, not a second
supplier of `payments:v1`. The provider interface has version 1 and its own interface digest. A
provider key is package-qualified, for example `@phis/stripe/stripe`.

```text
Consumer handler -> capabilities.payments -> Core payment service -> registered Provider adapter

Provider hook -> capabilities.paymentNotifications -> Core verification/reconciliation
              -> payment record and transactional event -> owning Consumer Add-on
```

The second capability has intentionally narrower authority. A webhook cannot mark a payment paid,
select another consumer, supply a trusted amount or gain the general write authority of a verified
system actor. It can only submit its bound external request for verification and reconciliation.

Core owns payment execution records and the schedule of a subscription (section 13), not a product
catalogue, a cart, invoices, inventory, fulfilment or accounting. Core computes no tax inside a payment; it hosts a
tax engine beside it, `taxes:v1` ([TAXES.md](./TAXES.md)). The consuming Add-on supplies the final amount and decides what
that payment means for its own business record. Core does not inspect another Add-on's tables.

## 2. Merchant profiles and ownership

A merchant profile is identified by a stable Site-local key. It binds one registered provider key to
one merchant account and one mode (`test` or `live`). Core records its configuration revision and
validated operation capabilities. Secret references point into the declaring Provider Add-on's
existing Site secret namespace; their values never enter a manifest or a client response.

The operator grants named consuming Add-ons access to specific profiles and operations. An installed
Add-on declaring `payments:v1` does not thereby gain every merchant profile on a Site. No grants means
no payment access. Profile configuration and secret writes remain operator/authorized administration
operations, not methods on the consumer capability.

Every payment is permanently bound to:

```text
Site + consuming Add-on + opaque business reference
merchant profile + provider key + merchant identity + mode
requested amount/currency + capture mode + provider method selection
```

The business reference is an opaque, stable consumer-owned key, such as an order or booking id. It is
not an email address, an authorization token or a foreign key Core resolves. The Site and consuming
Add-on come from the bound capability context, never request arguments.

Changing provider, merchant or mode creates a new profile. Existing payments keep their binding.
Credential rotation for the same binding is allowed. A retired profile rejects new payments but can
still service its existing payments while its Provider Add-on remains enabled. Disabling the Provider
Add-on stops remote operations; Core can still return its persisted payment records. No automatic
provider failover is allowed for a financial operation.

## 3. Authority

The consumer capability is a server-only business service, not a public payment-by-id API. Core checks
Site, consumer ownership and configured profile grants on every operation. `get` answers `null` for
an absent or inaccessible record. A mutation uses the same `not_found` result for either case.

The consuming Add-on also enforces access to its business resource before making a call. For example,
a guest's opaque order-access token is checked by the Shop, and a merchant's order role is checked by
its management route. The Site proxy's internal token authenticates a transport, not a customer or a
merchant. A browser knowing a payment id is not entitled to operate it.

Core additionally enforces the configured merchant-action policy for capture, cancel and refund:
the Admin, a level or duty on the consuming Add-on's ladder (`requires`), or an explicitly authorized system context. A
job or verified event may be such a context; an ordinary request labelled `internal` by a Site proxy
is not sufficient. The policy and the grant operation of `refund` cover `recordRefund` (section 5): no
separate action exists. Unverified external hooks cannot use these consumer methods, with two exceptions:
`profileFeatures` and `chooseCollection` read what Core recorded of a profile's declarations and name
nothing of a payment, a customer or the account, so a public hook may call them (section 14). Every other
operation, including every other one under the grant `read`, refuses a hook with `forbidden`.

`complete` is the customer-flow continuation: it can only advance the previously agreed payment,
using its stored provider binding and amount. It cannot change the amount, turn manual capture into
automatic capture or replace the payment source. The Provider verifies approval itself; browser
query parameters claiming success are not accepted as evidence.

## 4. Consumer capability

The following declarations are exported from `@phis/contracts/payments`. Runtime validation is
required in addition to these types. The capability and Provider interfaces are server-only in use;
a Site may import checkout-plan types without receiving a capability or merchant credentials.

The declarations themselves are not copied here: `@phis/contracts/payments` (`src/payments.ts`) is the
contract, and a copy beside it drifted (owner, 2026-11-27). What this document states is what Core does with
them. Since phis-contracts 0.9 every yes/no fact of a record is a bit of a `flags` number, read against the
flag object named beside it, never a boolean (13.1 item 28 of the Shop's PLANS.md):

| Record | Flag object | Bits |
| --- | --- | --- |
| `PhisPayment.flags` | `PhisPaymentFlag` | `ReconciliationRequired` |
| `PhisPaymentFeatures.flags` | `PhisPaymentFeatureFlag` | `PartialCapture`, `Cancel`, `Refund`, `PartialRefund` (only with `Refund`) |
| `PhisPaymentStoredFeatures.flags` | `PhisPaymentStoredFeatureFlag` | `Expires` |
| `PhisPaymentPricingFeatures.flags` | `PhisPaymentPricingFeatureFlag` | `CollectsCustomerDetails`, `CollectsTaxIds`, `TakesCustomerDetails`, `SplitsAmongPayees` |
| `PhisPaymentAddition.flags` | `PhisPaymentAdditionFlag` | `Inclusive` (never on a `discount`) |
| `PhisPaymentSubscription.flags` | `PhisPaymentSubscriptionFlag` | `CustomerActionRequired`, `CancelAtPeriodEnd`, `TaxRefused` (under `stated`, section 13.4) |
| `PhisPaymentScheduleFeatures.flags` | `PhisPaymentScheduleFeatureFlag` | `IntervalChange`, `ChangedOutside` (prepared) |
| `PhisPaymentCurrencyFeatures.flags` | `PhisPaymentCurrencyFeatureFlag` | `SettlementRecords` |
| `PhisPaymentDocumentFeatures.kinds[].flags` | `PhisPaymentDocumentFeatureFlag` | `Fetchable`, `Delayed` |

A method's features (`probe`, `listMethods`) carry, beside capture modes, checkout kinds, pricing, `stored`
and `checkoutExpiry`: `collection` (which collection modes it can run under the probed policy, section 13),
`currency` (required: amounts, conversion, conversion currencies and cost, the merchant's settlement
currencies, `SettlementRecords`; section 15) and `documents` (the kinds the Provider issues, each `Fetchable`
and/or `Delayed`, and the issuer under the policy; section 16) and `reach` (required: whom and how much the
method charges in the probed currency -- `customerCountries`, ISO codes each once or `null` for no stated
limit, and `minMinor`/`maxMinor`, `null` where unstated). Core validates each declaration and refuses
a probe with a bit or a key it does not know, or without `reach` (`profile_unavailable`). `listMethods`, and
the live probe behind `create`, offer only methods whose `reach` takes the amount asked; the countries are
the consumer's to check against a destination, since a listing names no customer. A profile's recording
keeps the union over each policy's methods (`PhisPaymentPolicyRecording.reach`: the countries joined, `null`
where one method states no limit, the smallest minimum and the largest maximum, `null` where one states
none). `PhisPaymentObservedTotals.presentment`
is what the customer was shown in their own currency where the Provider converted; Core stores it with the
totals, never sums it, and refuses one in the payment's own currency. It may arrive after the total became
binding, which no other part of the totals may.

Error codes beyond those of a single payment: `rate_limited` (section 14), `quote_outdated` (a change that
now costs more than the `expectedDue` the customer was shown, section 13), and for `stated` (section 12)
`tax_calculation_mismatch`, `tax_calculation_expired` and `tax_unavailable`.

**Consumer and observers.** A payment names the Add-on that created it (`PhisPayment.consumerAddonId`), whose
`reference` and line-item `payee`s these are. The operator may let other Add-ons observe one profile's
payments (`PhisPaymentProfileDraft.observers: { observerAddonId }[]`, beside `grants`): only one whose
manifest asks (`payments.observe.reason`, the line the operator reads first) and that requires
`payments:v1`; `phis payment profile add|set` refuses any other. An observer is told of every payment of the
profile -- `payment.changed` with the `payment` facts, written to its outbox beside the consumer's row where
it is enabled and ready on the Site, never twice to an Add-on that is both; the `subscription` facts reach
the consumer alone -- and reads them through `get`, `getRefund`, `listPayments` and `listProfiles`, and
nothing more: no command, no operation, no subscription, stored method, document or settlement. A refund it
reads carries no `idempotencyKey`, and a recorded one neither its `note` nor its `recordedBy`. Withdrawn
from the draft, it reads nothing further. `listPayments({ profileKey, cursor?, limit? })` answers one
profile's payments newest first (creation instant, then id), 50 by default and at most 100, with an opaque
cursor that is `null` on the last page: every consumer's for an observer, the caller's own under `read`
otherwise, `not_found` for a profile it holds neither on, `forbidden` from a hook.

The grant operations are `read`, `create`, `complete`, `refresh`, `capture`, `cancel`, `refund`,
`method-store`, `method-read`, `method-remove`, `subscription-read`, `subscription-create`,
`subscription-cancel`, `subscription-change` (preview, change, take back, list changes and read the credit;
the payment of `due` also needs `create`, and under `automatic` `method-store`), `document-read` (the
documents archived for this consumer's payments, through `billing:v1`) and `settlement-read`
(`listSettlements`, and only for an acting user with the Site role Admin or Accountant).

Money uses an uppercase ISO currency code and a canonical non-negative integer string of minor units:
`{ currency: "CHF", minor: "1990" }` represents CHF 19.90. No floating-point arithmetic or provider
decimal string is accepted at this boundary. Creation, capture and refund amounts are positive;
recorded totals may be zero. Core retains the validated currency exponent with the payment. A Provider
adapts this representation to its API's currency rules. Values and lengths have bounded validation.


A consumer can maintain independent prices in CHF, EUR, USD or another supported currency. Price
selection and any exchange-rate conversion belong to that consumer. Each payment attempt uses exactly
one currency and one agreed amount; capture and every refund inherit that currency from the payment.
Core does not convert currencies, combine mixed-currency carts or choose a settlement currency. A
merchant profile may serve several currencies when the Provider supports the requested currency and
method combination. There is no installation-wide or profile-wide single-currency restriction.

`listMethods` is a current availability query, not a promise that a later creation must succeed. Core
checks availability again when executing. It asks the Provider every time; what a profile sells as
Merchant of Record, and which collection mode a subscription would get, is also read from Core's
recording, without a Provider call, through `profileFeatures` and `chooseCollection` (section 14). `methodKey: null` means provider-managed selection; it is
valid only when returned as an available option. Its advertised features are the intersection of the
methods the Provider can actually offer for that request. Method keys are opaque and profile-bound.

`get`, `getOperation` and `getRefund` read persisted state and make no external calls. `refresh` is an
explicit, bounded reconciliation operation: it may update Core state and emit an event after querying
the Provider. Its effect is not hidden in an ordinary read. The bound request/job signal limits calls;
a transport abort does not imply a financial rollback.

Validation or authority failures before reserving an operation use a typed error with an error code.
Once an operation is reserved, expected Provider outcomes are persisted and returned through the
command result, including `indeterminate`. Unexpected failures remain recoverable by the durable
operation key. Raw Provider errors are logged server-side with redaction, not returned as HTML or SDK
exceptions to a client.

`returnPath` is a path on the Site's configured public origin. Core canonicalizes it, rejects a
different origin, and constructs the return URL and payment correlation. Neither browser `Host` nor
an arbitrary callback URL selects the Site. Returning or closing the checkout does not call `cancel`.

**Checkout end.** `create` takes an optional `expiresAt`, an ISO 8601 instant with `Z` or an offset: until
when the customer can complete the payment, for a consumer that holds something for them only so long
(a Shop's stock reservation). A method states the ends its checkout can be given as
`features.checkoutExpiry: { minSeconds, maxSeconds }`, whole seconds after Core accepts the payment;
absent or `null`, it cannot be given one and a create with `expiresAt` answers `unsupported_operation`. An
end that is malformed, not ahead, or outside the method's window answers `invalid_input`: Core never moves
it, because the consumer chose it for a reason of its own. Core sends it in UTC as the create command's
`expiresAt`; the Provider ends the checkout then or, in a coarser unit, just before, never later, and
reports that end as `checkout.expiresAt`. When it comes, the payment becomes `expired` with
`payment.changed`, as any checkout that ran out. A retry with the same idempotency key is answered after
the end too, and a different `expiresAt` under the same key is an `idempotency_conflict`.
`createSubscription`, `settleSubscription` and `setupMethod` take no end: they hold nothing for the customer
that runs out, and gain one when a consumer needs it.

**Payer's e-mail.** `create` takes an optional `customerEmail`: where the payer is reached, as the consumer
knows it. Core requires it to be the shape of an e-mail address (`isPhiEmailAddress`, at most 320
characters, no control characters; anything else answers `invalid_input`), keeps it as the consumer spelled
it in the operation's request and command, and sends it as the create command's `customerEmail` only where
it was stated. A Provider whose page asks for an e-mail address starts from it. It is never read back: no
observation carries it, the payment does not answer it, and the consumer's own address stays what counts.
A different `customerEmail` under the same idempotency key is an `idempotency_conflict`.

**Checkout appearance.** `create` takes an optional `appearance` (`backgroundColor`, `buttonColor` as `#RRGGBB`,
`borderStyle` one of `rounded`, `rectangular`, `pill`), a hint for provider-hosted or embedded checkout UIs.
Core accepts no other key and no other colour notation (`invalid_input`), keeps it in the operation's request
and command, and sends it as the create command's `appearance` only where it was stated. A Provider may ignore
it. A different `appearance` under the same idempotency key is an `idempotency_conflict`.

Provider UI plans select a statically installed Module/adapter contribution. Parameters are explicitly
client-safe, short-lived checkout values; no merchant or webhook secret is permitted. There is no
remote script, arbitrary HTML or dynamic package import in a plan.

Core admits a `provider-ui` plan in every flow a customer is present in: `create`, `listMethods`,
`createSubscription` (its first payment), `changeSubscription` (the due's payment), a period's payment on its
checkout, a payment that stores a method, and `setupMethod`. A charge of a stored method has no customer step
and no checkout. The Provider answers the plan while the payment is `awaiting_customer`, and only for a payment
(or set-up) created with `checkoutKind: "provider-ui"` (a redirect asked for answers a redirect, and the
reverse). Core refuses the observation (`provider_unavailable`), or fails the set-up, unless:

- `moduleId` is the Provider Add-on's package name followed by a path (`@phis/stripe` owns
  `@phis/stripe/modules/stripe`; not the bare name, not a sibling package sharing the prefix), and the Site
  runs that Module in a published Area;
- `adapterKey` is a reference (1-255 characters, no whitespace or control characters);
- `parameters` has at most 8 entries, each key a reference and each value a non-empty string of at most
  2048 characters without control characters (a publishable key and a session client secret fit).

The plan is stored in the payment record like a redirect plan (the client secret is kept as the hosted URL
is) and returned as `payment.checkout` to the owning consumer and to an observer through `get`, `refresh`
and the `create` answer (a set-up's plan is kept on the stored method's setup record and answered by
`setupMethod`, again on its replay while pending); it is `null` as soon as the payment is no longer awaiting the customer. The
`returnUrl` Core hands the Provider is the same one a redirect uses (`phisPaymentReturnUrl`).

## 5. Payment, capture and refund semantics

| State | Meaning |
| --- | --- |
| `created` | Core reserved the attempt; remote creation is not yet established |
| `awaiting_customer` | A checkout/approval action is available |
| `processing` | The Provider has not confirmed a final result |
| `authorized` | Funds are authorized, with a provider-reported expiry where available |
| `captured` | The Provider confirmed collection of `capturedMinor`; `capturedAt` is when Core first observed it, set once |
| `canceled` / `expired` / `failed` | The Provider or a confirmed local pre-submission result ended the attempt |

A successful command operation is not necessarily a captured payment. Creating a checkout can succeed
while its payment awaits the customer; an accepted refund can remain pending. `created` with an
indeterminate create operation does not prove that no external payment exists.

`automatic` authorizes and collects as part of the customer flow. `manual` authorizes first; only the
separate merchant-authorized `capture` can collect funds. `complete` can finish PayPal-style server
approval/capture for automatic mode, but leaves manual mode authorized. For a Provider whose customer
flow already completes everything, it reconciles the result without another charge.

V1 permits one final capture, optionally smaller than the authorization if the method advertises
partial capture. The uncaptured remainder is released and cannot be captured again under the same
payment. Multiple captures, incremental authorizations and increasing the agreed amount are outside
v1. Full Medusa integration can still use Medusa's own richer payment path independently.

Refunds are separate records. `refundedMinor` counts confirmed successful refunds, not merely accepted
requests. Pending and indeterminate refunds reserve their amount so concurrent calls cannot exceed
the captured balance. A failed/canceled refund releases its reservation only after an authoritative
result. A full refund does not turn the original payment into a failed or canceled payment.

Core enforces same currency, non-negative totals, captured amount no greater than the customer's total
(section 12; under the fixed-total policy that is the agreed amount), and successful plus reserved
refunds no greater than captured funds (a refund at the Provider on top of a recorded one is the one exception,
below). Fulfilment remains the consumer's
decision: it checks the captured amount against its own amount due, not merely the state name.
Captured funds are not a claim of payout completion or immunity from later disputes. Payouts, answering a
dispute and platform commissions are outside this execution contract.

**A refund that fails later.** `succeeded` is not final: a Provider may report that the money came back
(`failed`). Core takes exactly that transition, recomputes `refundedMinor`, says `payment.changed` with the
refund's id and asks for the refund's settlements again. A tax reversal already recorded and a credit note
already issued stand: the customer is still owed the money. `succeededAt` (set once, when Core first observed
`succeeded`) says that a failed refund had succeeded. `refund({ replaces })` makes such a refund good: same
`minor`, only once (another replacement is possible after the replacement itself failed), no `tax`
(`invalid_input`); any other target is `invalid_state`. The new refund carries `replacesId`, and once it
succeeded the first one's `taxTransactionId` and additions: no second reversal is recorded. A replacement that
failed in turn before it carried that reversal is followed down to the refund it had replaced. Where none of
them was ever reversed (the first failed before its task ran), the new refund records its own, by the first
one's stated lines.

**Refunds while a failed one is open.** A refund that had succeeded and failed is open while no pending or
succeeded refund replaces it (a refund and its replacements are one claim on one amount), under every tax handling
and whether or not a reversal was recorded. While one is open:

- `refund` without `replaces`, whatever its amount, is refused (`invalid_state`; the message names the open
  refunds and their minors): it would return, and document, the same money again. Money of another amount can
  then be returned only at the Provider, or after the failed refunds are replaced. Where the payment has a recorded
  refund, an open one holds back a plain `refund` or `recordRefund` only while it can still be made good: the pending
  and succeeded refunds and its amount stay within `capturedMinor`.
- A refund made at the Provider (in its dashboard) cannot name `replaces`. Where exactly one open refund has its
  amount, Core takes it as if it did (`replacesId` set, no second reversal). Otherwise (another amount, or several
  of that amount) it stands on its own, and Accounting gets the notice `payment-refund-unmatched`, naming the
  payment, the new refund and the open ones. The notice is opened and closed at once. Core never chooses between
  several. A refund first observed already `failed` or `canceled` takes nothing over.

**Settled by hand.** `phis payment refund settle --site <key> --payment <id> --refund <failed refund id> --by <refund
id>[,<refund id>...]` (operator, [docs/CLI.md](docs/CLI.md#payment-profiles)) states that refunds made at the
Provider, or recorded as paid outside it, made a failed one good: succeeded refunds of the same payment that PhiS did
not send to the Provider and that replace nothing yet. Without `--apply` it only shows both sides. With it each gets `replacesId`, the payment's version moves
and the consumer is told by `payment.changed`; where the amounts together differ from the failed one,
`--accept-difference` is needed too. Under `stated` one reversal is kept for the money returned where that can be:
a named refund not reversed yet carries the failed refund's reversal. A reversal Core has recorded is never taken
back (`reinstate` refuses a refund's reversal): where a named refund has one of its own, the failed refund's is
surplus (the others then record their own), and where the amounts differ, the carried one is too large or too small.
The answer (`byHand`) says what Accounting books by hand. One refund cannot make two failed ones good.

**Recorded refunds.** `recordRefund({ paymentId, idempotencyKey, minor, paidAt, note, tax?, replaces? })` writes
a refund the merchant paid back outside the Provider (a bank transfer, cash). It is a row of the same ledger,
`succeeded` at once, without a provider binding, with `recorded: { paidAt, note, recordedBy }`; `recorded` is
`null` on every other refund. The Provider is never asked and no lease is claimed: one transaction writes the
operation (action `refund`, already `succeeded`, so one key is never also a `refund`), the refund,
`refundedMinor`, `payment.changed` and, under `stated`, the `tax` task.

- The rules are those of `refund`: the captured balance less the pending and succeeded refunds, `replaces` for a
  failed refund (and required while one is open), `tax`, the grant operation `refund` and the merchant action
  `refund`; an unresolved operation of the payment is `reconciliation_required`. The method's `Refund` and
  `PartialRefund` are not asked, and the profile may be disabled or retired.
- `paidAt` is an ISO 8601 instant with a zone, not in the future; `note` a text of 1 to 500 characters, trimmed.
  A wrong value is `invalid_input`, and so is a `paidAt` on a day, in the Site's time zone, before the one the
  payment was created on: money is not paid back before the payment exists. `recordedBy` is the acting person's entitlement subject, set by Core; `null`
  for the operator, a job and an event, and once the account is deleted. An observer gets `note` and
  `recordedBy` as `null`.
- `succeededAt`, the tax reversal and a credit note are dated when the refund is recorded; `paidAt` is the day
  the money went. Core asks the Provider for no settlement and no document of it.
- It cannot be undone. Core takes back no reversal that belongs to a refund.
- A new record is logged as `payment.refund.recorded` (payment, refund, `replacesId`, amount, `paidAt`, who,
  consumer), without the note.

**A refund at the Provider on top of a recorded one.** Only the refunds the Provider knows are held against what
it captured; a Provider that reports more than it captured is still refused (`provider_unavailable`).
`refundedMinor` is the sum of the succeeded refunds, at most `capturedMinor`. When a refund made at the Provider
succeeds and brings that sum above the captured amount, Accounting gets the notice `payment-refund-exceeds`,
once per such refund, opened and closed at once. The refund stays in the ledger as reported; under `stated` its
reversal is refused where nothing is left to reverse and shows under the failed tax recordings.

`listRefunds(paymentId)` answers every refund of a payment, oldest first, failed ones, those made outside PhiS
and those recorded included, at most 500: the consumer's own under `read`, or one the Add-on observes (then
without `idempotencyKey`, and without `note` and `recordedBy` of a recorded one, as `getRefund` does); empty
where the payment is unknown to it.

**Disputes.** A Provider states a payment's disputes in one word (`observation.dispute`: `open` while any is
open, else `lost` where any was lost, else `won`; absent or `null`: none). Core reads it anew with every
observation and keeps it (`phis.payments.dispute`); a Provider that states none any more has closed an open
dispute as `won`, and how a closed one ended stays. `PhisPaymentFlag.Disputed` (`open`) and `DisputeLost`
(`lost`) follow the kept word; no captured or refunded amount changes. When the word moves, a first `won` and
`lost` -> `won` included, Core asks for the capture's settlements again (14 days from now) and tells the
Managers of `core:accounting`; where the flags change it also says `payment.changed` (to observers too):

- `payment-disputed`, one per payment: open while the dispute waits, closed with `won` or `lost`. A dispute
  first seen closed opens and closes it at once.
- `payment-dispute-changed`: `lost` -> `won` or `won` -> `lost`, opened and closed at once.

An inquiry that becomes a chargeback stays `open`, and its money is withdrawn only then. So Core also asks
for the settlements again whenever an observation states a dispute whose movements are not recorded: `open` or
`lost` without a `dispute` record, `won` with one and no `dispute-returned`. A lost dispute revokes nothing: the
consumer decides what the sale still grants. A captured payment is not asked about on its own, so a dispute
(or an escalation) whose notifications are all lost shows only after a `refresh`.

**The limit of open dispute notices.** A Site has at most 20 `payment-disputed` notices open; a further one is
not written, only logged: `notice.refused` (naming the topic) and `notice.core_failed`, whose `meta` carries
`paymentId` and `reference` (`journalctl -u 'phis@*' | grep notice.core_failed`). Every payment with an open
dispute, told or not, is found with:

```sql
SELECT p.id, p.record->>'reference' AS reference, p.updated_at FROM phis.payments p
  JOIN phis.sites s ON s.id = p.site_id WHERE s.key = '<site key>' AND p.dispute = 'open' ORDER BY p.updated_at;
```

One whose notice was refused is reported when it closes, if there is room under the limit then.

**Captured with 0.** Where a customer's code (`promotionCodes: "provider"`) brought the total to 0, the
payment is `captured` with `capturedMinor` `"0"`: it is paid, owes no settlement task, is documented only
where the Provider keeps a document, and cannot be refunded. Core accepts a capture of 0 in no other case.
Such a code and `store` exclude each other (`invalid_input`), and so does `automatic` on a subscription's
first payment.
Stored payment methods and subscriptions are section 13.

## 6. Provider adapter

The factory receives validated profile configuration and a credential reader bound to that one
Provider/profile. A credential bundle can contain the API credential, client id and webhook secret
the integration needs. It cannot resolve another secret by name. Core checks that all references
belong to the selected Provider Add-on and Site before building the context.

```ts
export type PhisPaymentProviderConfigV1 = {
  profileKey: string;
  mode: "test" | "live";
  merchantIdentity: string | null;
};

export type PhisPaymentProviderContextV1 = {
  providerKey: string;
  readCredentials(): Promise<Readonly<Record<string, string>> | null>;
};

export type PhisPaymentProviderBinding = {
  reference: string;
  data: Readonly<Record<string, string>>;
};

export type PhisPaymentProviderProbe = {
  merchantIdentity: string;
  mode: "test" | "live";
  methods: readonly Omit<PhisPaymentMethod, "profileKey">[];
};

export type PhisPaymentProviderObservation = {
  binding: PhisPaymentProviderBinding;
  merchantIdentity: string;
  mode: "test" | "live";
  status: PhisPaymentStatus;
  amount: PhisPaymentMoney;
  authorizedMinor: string;
  capturedMinor: string;
  authorizationExpiresAt: string | null;
  checkout: PhisPaymentCheckoutPlan | null;
  refunds: readonly {
    operationId: PhisPaymentOperationId | null;
    binding: PhisPaymentProviderBinding;
    minor: string;
    status: PhisPaymentRefund["status"];
  }[];
};

export type PhisPaymentProviderCommand = {
  operationId: PhisPaymentOperationId;
  paymentId: PhisPaymentId;
  providerIdempotencyKey: string;
  signal: AbortSignal;
} & (
  | {
      action: "create";
      amount: PhisPaymentMoney;
      description: string;
      captureMode: PhisPaymentCaptureMode;
      methodKey: string | null;
      checkoutKind: PhisPaymentCheckoutKind;
      returnUrl: string;
      notificationUrl: string;
    }
  | { action: "complete" | "cancel"; binding: PhisPaymentProviderBinding }
  | { action: "capture"; binding: PhisPaymentProviderBinding; minor: string }
  | { action: "refund"; binding: PhisPaymentProviderBinding; minor: string; reason: string }
);

export type PhisPaymentProviderExecution =
  | {
      outcome: "applied" | "pending";
      observation: PhisPaymentProviderObservation;
    }
  | { outcome: "rejected"; code: PhisPaymentErrorCode }
  | { outcome: "unknown" };

export type PhisPaymentProviderNotification =
  | { outcome: "verified"; deliveryId: string; reference: string }
  | { outcome: "lookup-required"; reference: string }
  | { outcome: "irrelevant" }
  | { outcome: "rejected" }
  | { outcome: "unavailable" };

export interface PhisPaymentProviderV1 {
  probe(input: {
    amount: PhisPaymentMoney;
    captureMode: PhisPaymentCaptureMode;
    checkoutKind: PhisPaymentCheckoutKind;
    signal: AbortSignal;
  }): Promise<PhisPaymentProviderProbe>;
  execute(input: PhisPaymentProviderCommand): Promise<PhisPaymentProviderExecution>;
  observe(input: {
    binding: PhisPaymentProviderBinding;
    signal: AbortSignal;
  }): Promise<PhisPaymentProviderObservation>;
  recover(input: {
    command: PhisPaymentProviderCommand;
    binding: PhisPaymentProviderBinding | null;
    submittedAt: string;
  }): Promise<PhisPaymentProviderExecution>;
  verifyNotification(input: {
    method: string;
    headers: Readonly<Record<string, string>>;
    body: Uint8Array;
    signal: AbortSignal;
  }): Promise<PhisPaymentProviderNotification>;
}

export interface PhisPaymentNotificationsCapabilityV1 {
  receive(input: {
    profileKey: string;
  }): Promise<{ outcome: "processed" | "duplicate" | "ignored" }>;
}
```

Provider bindings are opaque, server-only references and identifiers needed to resume the same remote
operation. They contain no credentials, card data or free-form request payload. Core stores them but
does not interpret Stripe/PayPal-specific identifiers. A Provider checks the remote merchant, mode,
amount and currency on its observations; Core validates the normalized facts against its binding.

`merchantIdentity: null` in configuration is allowed only while setting up an unprobed profile. The
probe reports the identity and mode actually reached with its credentials. Core pins them before
enabling the profile and refuses a mismatch on subsequent probes or observations. Provider idempotency
keys and correlation values are persisted before a call; the transient `AbortSignal` is reconstructed
from the current bounded request and is never persisted as a business argument.

A refund with `operationId: null` originated outside Core, for example in the merchant's Provider
dashboard. Core assigns it a refund identity using the stable remote binding, includes it in the
confirmed/reserved totals and emits the owning consumer's event. Absence of a local operation is not
permission to omit a known external refund or to create it again.

`applied` confirms execution of that operation, not that every resulting payment state is final.
`pending` means that operation is still awaiting an external result. `rejected` is a confirmed refusal,
not a network exception. A timeout, connection loss or unverifiable response after submission is
`unknown` unless the Provider can establish what happened.

`recover` establishes the result of the stored command by retrieving its remote object, using its
operation correlation, or safely replaying the identical provider idempotency key within its documented
retention window. If none is safe, it returns `unknown`. It must never create a replacement operation
with a new key, another merchant account or another Provider. `submittedAt` is when Core reserved the
command: it was not sent before, so it bounds the search. A Provider that lists its records completely and
finds nothing answers `rejected` with `provider_unavailable` -- the command never arrived -- and only from
`PHIS_PAYMENT_RECOVERY_ABSENCE_SECONDS` (600) on; Core treats an earlier such answer as `unknown` (the
Core host's and database's clock must be kept by NTP: a command is looked for from its reservation on). The payment
then ends `failed`, and the next hourly run or a new request can make another. Complete observations reconcile all
refund records for that payment, including external refunds; a Provider may make multiple bounded API
reads to obtain them. Observation and reconciliation never recreate a remote refund.

The factory has no database handle, general Core capability bag or unbounded secret accessor. Network
calls belong to its installed, trusted Provider code and honor the signal. Merchant identity is
established by a profile probe and must match subsequent credential rotations.

A Provider maps the complete checkout lifecycle, not an isolated unsuccessful charge. If its checkout
still allows another customer attempt, a declined card does not make the Core payment terminal or
release the business reference for a second checkout. Remote authorization/capture takes precedence
over checkout expiry. The concrete first-provider mapping is in [PAYMENTS_STRIPE.md](./PAYMENTS_STRIPE.md).

The listing above is the shape before 0.9; `@phis/contracts/payments` is the contract. Since 0.9 a Provider
also answers, where it declares what needs them: `listDocuments` and `fetchDocument` (required where a method
declares `documents` with a `Fetchable` kind; section 16), `observeSettlements` (required where a method
declares `SettlementRecords`; section 15), and observations whose totals carry `presentment`. Core calls
each only for a payment whose method declared it under the payment's policy, and checks every answer.
`executeSubscription`, `observeSubscription` and the notification subject `subscription` are prepared for
`provider-managed` and not called: Core ignores a `subscription` notification until the mode is built.

## 7. Notifications and consumer events

The Provider declares its external hook in its normal Add-on namespace, for example
`/api/hooks/phis/stripe/payments/{profileKey}` on the Site. Its handler calls only
`capabilities.paymentNotifications.receive({ profileKey })` and maps the result to an HTTP response.
Core binds this capability to the original hook method, headers, raw body, Site and declaring Add-on.
It is available for that hook context only, not an ordinary route, job or service factory.

Core verifies that the selected profile's Provider belongs to the declaring Add-on, resolves its
adapter through the service registry, and calls `verifyNotification`. No request-supplied verification
scheme, secret reference or factory name is accepted. This contract deliberately leaves the hook's
ambient actor unverified: successful payment reconciliation does not grant its handler write access
to unrelated Provider or consumer data.

For `verified`, Core accepts the delivery id only after signature validation. For `lookup-required`,
as with a classic Mollie notification, only a reference already bound to this profile's payment may
be retrieved. The body supplies no trusted state. In both cases Core asks the authenticated Provider
API for its current observation before updating payment records.

A verified delivery naming a payment this profile does not have (another Site, environment or integration on
the same merchant account) is `ignored`: the Provider is answered 2xx, an info line
`payment.notification.ignored` is logged and no receipt is kept. Two exceptions are refused as retryable:
a reference that is no Core id (a Provider's own) while a creation under the profile is unresolved and has no
binding, since the delivery may be faster than Core's answer; and a reference two payments answer to.

Malformed/signature-rejected notifications fail without mutation. Unavailable credentials, verification
services or Provider reads are retryable failures, not successful ignored deliveries. Unrelated events
may yield `irrelevant` only after they are safely identified as outside this payment contract. The first
implementation specifies exact HTTP status mapping and Provider retry behaviour.

Every refusal leaves a line in Core's log, `payment.notification.refused` at `warn`, with its reason and
what the delivery named: the Provider rejected its signature or shape; the Provider could not verify it
now; no payment of this profile has the reference it names (`reference`, `subject`); the same delivery is
being processed by another call (`reference`, `deliveryId`); the Provider did not answer the reconciliation
the notification started, or its answer could not be applied (`paymentId`). A Provider Add-on answers these
as 400 or 503, and without the line the status in the Site's log was all there was to go by.

A verified notification that meets a payment another call holds (the payer's return, a refresh, the order
page asking, another notification of the same payment -- a Checkout payment brings two or three within one
second) is not refused. It is a knock: Core reads the truth from the Provider itself, and answering "done"
would be wrong, since the call holding the payment may have asked the Provider before the event. The knock is
remembered on the payment (`payments.notified_generation`, the lease generation it met), the delivery's receipt
is finished in the same transaction, and the Provider is answered `processed` -- which is true because the
knock is owed an observation: the holder looks at the payment under the same row lock that releases its lease
when it applies its result, and when a knock met its own claim it observes the Provider once more (up to
`PHIS_PAYMENT_KNOCK_REPEATS`, 3, repeats; each repeat leaves the info line `payment.reconcile.repeated` with the
payment and the count). A knock that meets a command (create, capture, refund) is answered the same way after
the command. A reconciliation that claimed after the knock and observed the Provider clears it. If the repeats
run out, or the holder crashes (its lease runs out unanswered), the knock stays and the bounded maintenance
reconciliation (`maintain --task payments`) selects the payment, as does any later reconciliation; no timer or
waiting is involved. A repeat of the same delivery finds its finished receipt and is `duplicate`. A payment
nobody holds is reconciled at once as before, one observation. A refresh, the operator and the maintenance run
still meet a held payment as `provider_unavailable`; only a notification is remembered. A remembered knock
leaves the info line `payment.notification.remembered`.

Implemented delivery uses the existing after-commit outbox trigger: successful mutating capability
calls and committed notification reconciliation schedule an owner-event drain. An already processed
notification schedules another drain of any still-owed events before returning `duplicate`, covering
an earlier delivery attempt interrupted after the financial commit. Ordinary reads schedule no writes.
Consumer delivery failure leaves the event owed and does not turn a committed PSP observation into
a failed notification acknowledgement; the existing operator/job retry path remains available.

Payment notifications use a dedicated inbox lifecycle. The existing generic hook delivery claim, which
claims an id before the handler finishes, is not reused as a completed-payment receipt. A claim is
recoverable; only a successfully applied observation commits it as processed. A repeated notification
while the first is still processing is not acknowledged as a completed duplicate. State update and
consumer-event enqueue share a transaction. An HTTP success follows their durable commit, not the
consumer's later fulfilment.

The target v1 Core event is `payment.changed`. It is delivered only to the payment's owning consuming
Add-on, with a stable delivery id and `{ paymentId, reference, version, operationId, refundId }`, where
the last two fields are nullable. The consumer reads current state through its bound `payments`
capability and performs its own idempotent business update. The event is not a command to ship.

Existing Add-on events are thread-specific. Adding this event requires an explicit subject union,
owner-targeted recipient selection and outbox schema extension; a fake thread or generic broadcast is
not an alternative. Delivery is at least once after commit. Failed consumer delivery stays in the
outbox and is retried through the existing request/operator-driven mechanism, without a new in-process
scheduler. A payment may be captured while fulfilment is still pending.

## 8. Durable operations, concurrency and recovery

Every mutation requires an idempotency key. Its uniqueness is scoped to Site, consumer and action;
the persisted canonical request includes payment/profile binding and every business argument. Reusing
a key with different arguments is an `idempotency_conflict`, not a second operation. Keys and business
references are bounded strings without personal data. The durable Core command is the authoritative
identity; a fingerprint may compare arguments but does not replace it.

Creation reserves the payment and operation before contacting the Provider. Core derives one stable,
opaque provider idempotency key from the operation identity. A retry returns or recovers that same
operation. While a reference has an active or indeterminate attempt, creation of another attempt for
that same Site/consumer/reference is refused. Confirmed failed, expired or canceled attempts permit a
new attempt. A captured attempt requires a new explicit business reference for any further amount;
Core does not infer a new debt from a refunded payment.

Capture and refund reserve their amount under the payment lock before external execution. Core never
holds a database transaction open across a Provider HTTP call. After the call it applies the result
under the same payment's optimistic version/operation checks. Concurrent commands or observations must
not reuse a reservation or overwrite a newer captured/refunded state with a stale response. Where
ordering cannot be established, Core re-observes instead of guessing from event timestamps.

The local transaction and external API cannot commit together. A crash after remote acceptance leaves
an operation needing recovery, not a confirmed failure. the `ReconciliationRequired` bit is set while any
financial operation has an indeterminate result. Core forbids conflicting commands and a replacement
attempt until recovery establishes the outcome. Provider idempotency retention is finite; Core does
not blindly replay an old command beyond the adapter's safe recovery window.

Recovery is driven by a repeat of the same command, explicit `refresh`, an incoming notification or a
bounded operator-invoked maintenance operation. There is no new per-instance polling timer. A provider
read that is temporarily unavailable leaves the known state unchanged and reports that availability
failure. It never marks an unknown operation failed merely because time passed: only a Provider's
`rejected` does, and its `provider_unavailable` from `recover` only once the command is
`PHIS_PAYMENT_RECOVERY_ABSENCE_SECONDS` old (section 6).

## 9. Minimum persistence and retention

Implementation needs Core-owned records for merchant profiles/grants, payments, command operations,
refunds and payment notification receipts. It also extends the existing event outbox for payment
subjects. All runtime SQL lives under `src/db/`; the concrete tables, constraints and migration DDL are documented in [DB.md](./DB.md#payment-execution).
Each record includes its Site binding and the relevant owner/provider identity.

Store the normalized execution facts, immutable merchant binding, request arguments, provider references,
operation correlation and versions needed for recovery. Do not store a catalogue, a tax engine, complete
order contents, card numbers, Provider secrets or entire webhook payloads by default. Short-lived
checkout parameters with client secrets are protected at rest and redacted from logs; their expiry does
not discard the underlying payment reference.

Deleting or disabling a commerce Add-on does not erase payment evidence or make unresolved funds disappear.
Profile retirement and Provider removal are checked against unresolved operations. A retained consumer
identity can be inactive without transferring its payment ownership to another Add-on. The precise
retention/export/purge rules require an explicit administrative design before destructive operations
are implemented; historical financial records are not silently included in a general Add-on purge.

## 10. Examples and Medusa boundary

```ts
declare const payments: PhisPaymentsCapabilityV1;

export async function beginExamplePurchase() {
  return payments.create({
    profileKey: "main",
    reference: "order/opaque-order-id",
    idempotencyKey: "checkout/opaque-attempt-id",
    amount: { currency: "CHF", minor: "1990" },
    description: "Purchase",
    captureMode: "automatic",
    methodKey: null,
    checkoutKind: "redirect",
    returnPath: "/de/shop/return",
  });
}

export async function refundExample(paymentId: PhisPaymentId) {
  return payments.refund({
    paymentId,
    idempotencyKey: "refund/opaque-refund-request-id",
    minor: "500",
    reason: "Customer return",
  });
}
```

The Shop checks its own order amount and guest access before the first example, and merchant authority
before the second. CHF 5.00 is reserved for refund and becomes part of `refundedMinor` only when
confirmed. No API field lets either caller assert that its payment is captured.

The Medusa Bridge is independent of the small Shop. Initially Medusa uses its own payment workflow.
A later Medusa-side Payment Provider adapter can call an authenticated Bridge operation that uses
this capability in the Bridge's consumer scope. External backend authentication and merchant-action
authority need a dedicated design; forwarding the installation-wide internal token to Medusa is not
the integration contract. Medusa keeps its order workflow and never executes the same charge through
both Medusa's native provider and the Phis Provider. Unsupported advanced Medusa operations stay on
the native path rather than being simulated by additional Phis charges.

## 11. Admission and implementation checks

The public types, capability catalogue ids and delivered context fields, service kind/version/digest,
payment event and execution support are implemented together. The consumer capability closes over
its Site/Add-on/actor; its object exposes exactly the documented methods, no engine, pool or recovery
handle. Notification ingress exists only in a bound hook context. A Provider registers its factory
through the existing static manifest. Profile probes record merchant identity, mode and supported
operations, per currency (section 14); enabling checks referenced credentials and the serving instances. The first end-to-end path is a redirect checkout with one Provider and one
consumer; further Providers must satisfy the same contract.

Before release, verify:

- Two Sites/consumers cannot read or operate each other's payment/profile/operation ids.
- A Site proxy's internal token does not grant merchant actions or guest order access.
- Concurrent identical commands perform one external operation; conflicting key reuse is refused.
- A timeout/crash after external acceptance is recovered without a replacement charge.
- A repeated or concurrent webhook is acknowledged only after its state is durable.
- Bad signatures, wrong merchant/mode/currency and forged unsigned status updates cannot settle payment.
- Delayed/out-of-order observations cannot regress captured/refunded amounts or trigger fulfilment twice.
- Concurrent partial refunds reserve balances correctly; pending failures do not release them early.
- Customer approval of a manual payment does not capture funds; a partial final capture cannot be repeated.
- Profile retirement/credential rotation preserves existing bindings; changing Provider never migrates them.
- A captured payment survives consumer-event failure and later drives one consumer business update.
- Invalid return URLs, unsafe UI adapter selection and logged credentials are rejected/redacted.

The first-provider execution plan, profile/grant configuration, merchant-action policies and exact
hook/event extension are target v1 in [PAYMENTS_STRIPE.md](./PAYMENTS_STRIPE.md). They complete the
approved first implementation scope. Deployment and external notification verification remain installation-specific.
Provider-specific public UI schemas and external Medusa backend exposure remain later contracts.
The first implementation retains financial records and offers no destructive purge; an administrative
retention/export policy is required before such an operation is introduced.

## 12. Pricing: stated tax, shipping and discounts

`amount` is the consumer's **base amount**. A pricing policy, stated on create and immutable afterwards,
says whether the customer pays exactly that amount or what is added to it. The policy types are in
section 4; the vocabulary is provider-neutral, and each Provider documents its mapping of the closed
tax-category vocabulary to its own codes.

| `basis` | `tax` | Meaning | Customer's total |
| --- | --- | --- | --- |
| `final` | `none` | v1 behaviour; no line items; the default and the only policy every Provider must support | equals the base amount |
| any | `none` | line items, shipping and discounts, no tax | equals the base amount |
| `final` | `stated` | gross prices; the tax Core calculated through `taxes:v1` is included, the Provider charges it as stated | equals the base amount; tax additions carry `Inclusive` |
| `net` | `stated` | net prices; Core's calculated tax goes on top, the Provider charges it as stated | base plus exclusive additions |
| any | `merchant-of-record` | the Provider is the legal seller, computes and owes the tax | as above; tax additions are `collectedBy: "provider"` |

There is no handling in which a Provider computes the merchant's tax inside its checkout (phis-contracts
0.10 removed `provider`): such a tax never reached Core's ledger and could not tax a stored charge or an
invoice. Under `stated` the policy carries `taxes` (`PhisPaymentStatedTaxes`: the tax profile, the
calculation the customer was shown -- `null` only in a subscription's `recurring` terms -- and what a
validated tax id does), the customer is required and `promotionCodes` is `none`, since a code entered on
the Provider's page would change the taxed base after the tax was stated. Core hands the Provider the
calculation's `tax` additions as `statedTaxes` on `create` and `charge` (`null` under every other
handling), checks the calculation against the lines, records the tax transaction at capture
(`PhisPayment.taxTransactionId`) and the reversal once a refund succeeded
(`PhisPaymentRefund.taxTransactionId`).

**Under `stated`** ([TAXES.md](./TAXES.md) section 8; design/TAXES.md section 11, owner decision 2):

- **The tax profile** the policy names must be granted to the consumer with `calculate`, enabled, offer the
  basis and the tax id handling, and -- for a tax service -- be in the payment profile's mode, so a test
  payment never records into a live service (`tax_unavailable`, `invalid_input` for basis or handling).
- **`create`** (and a stored charge Core makes) checks the calculation before anything is reserved, after an
  idempotent retry is answered: this consumer's under the named profile (`tax_calculation_mismatch`), still
  recordable -- not expired, not recorded, of a tax service's current revision (`tax_calculation_expired`) --,
  made for exactly the payment's lines, shipping, discounts, basis, currency, customer and tax id handling, and
  `amount` its `base` (`tax_calculation_mismatch`). One calculation is stated by one payment that may still be
  captured or was (`active_attempt_exists`; `payments_stated_calculation_idx`), and a consumer's own `record`
  of a calculation such a payment states is refused (`invalid_state`): Core records it. The calculation's `tax`
  additions are the command's `statedTaxes`, kept with the operation.
- **At capture** the transaction that observes it writes a `tax` record task (section 15); the job records
  the calculation under the payment's consumer, mode and the instant Core observed the capture, with the
  card's country as evidence, and sets `taxTransactionId` (a new `version`, `payment.changed`) in the
  transaction that writes the sale. Core records whatever the rates profile's state and the calculation's
  expiry, since the money was taken at that tax; a tax service's profile only calculations of its current
  revision. Not before the tax date's day is not asked of Core's own record (a period paid early is posted
  when it is paid).
- **A refund** under `stated` keeps its `tax` in the request. Once the refund succeeded, a `tax` task reverses
  the recorded sale (waiting for it where it is not recorded yet): by the lines it names, `all`, or -- absent
  -- the refund's money spread over what is left of the lines in proportion (largest remainder; a refund of
  everything left is `all`). The reversal's `tax` additions become the refund's `additions` and its id the
  refund's `taxTransactionId`; what the Provider reports as a refund's additions is not taken under `stated`.
  A list names lines of the payment (or `shipping`) once each and adds up to `minor`; `all` is only for a refund
  of everything still captured (`invalid_input` otherwise).
  A recorded refund (`recordRefund`, section 5) is reversed in the same way.
- **Reverse charge under `final`** (design/TAXES.md section 20, decision 12). A reverse-charged line costs its
  gross price less its tax share (TAXES.md, rates engine), so the calculation's `base` is below the lines' sum.
  The consumer states that reduction as one more stated discount with the reserved reference `reverse-charge`
  ("Reverse charge" in its language) and `amount` the base; Core checks that the calculation reverse-charged
  under `final` and that the discount is exactly the lines, shipping and other discounts less the base, and
  leaves it out when it compares the discounts with the calculation's (`tax_calculation_mismatch` otherwise).
  The reference is refused under every other basis and handling, in recurring terms (Core states it itself)
  and in a `taxes:v1` calculation (`invalid_input`). For a period or a change's due Core calculates itself,
  Core adds the discount and charges the base; the period keeps the amount its terms say. A reverse charge
  without the discount is refused as before (`tax_calculation_mismatch`, `TaxRefused` for a period).

**Line items** name the product of the Site's directory they sell (`product`, a product id, or `null` for
a fee or a custom line) and whose money they are (`payee`, the consumer's own opaque reference, or `null`
for the Site's own). Both keys are required. Core checks the product id's spelling, not that the Site
still lists it, and does nothing with `payee`; a Provider that declares
`PhisPaymentPricingFeatureFlag.SplitsAmongPayees` routes each payee's share to the account it holds for
that payee, any other carries it.

Every policy but `final`/`none` carries line items with a tax category each, shipping as a line of its
own, the consumer's stated discounts and whether the customer may enter a promotion code on the
Provider's page. The base amount then equals the lines' sum plus shipping minus the stated discounts;
Core refuses a create whose `amount` disagrees with its own lines. A tax category names what is sold,
never a rate; a consumer that needs a finer Provider code sets it in `providerTaxCodes` under that
Provider's key. `exempt` is a consumer assertion. Reverse charge is the calculation's under `stated`
(TAXES.md) and the Provider's own under `merchant-of-record`. Gift cards, store credit and loyalty balances
are consumer state: the consumer lowers a unit price or states a discount, and Core keeps no balance.

**Ownership does not move.** The consumer keeps catalogue, prices, tax categories, listing mode, orders
and receipts; it delegates the arithmetic under rules it states. Core stores policy, total and
additions and enforces the rules below. The Provider translates; its method features (`pricing`)
declare which bases, tax handlings, how many stated discounts and which promotion-code arrangement it
supports, and `listMethods` filters by them. On the Medusa path totals already contain tax and arrive
under `final`/`none` (design/COMMERCE_AND_PAYMENTS.md section 7).

**Customer details** (`PhisPaymentCustomerDetails`) are the same shape both ways: what a consumer that
collected the address itself states as the policy's `customer`, and what the Provider's page collected as
the totals' `customer`. Every key is required: `country` (ISO alpha-2, upper case), `postalCode` (32),
`region` (64), `addressSource`, `taxIds` (at most 8), and `name` (200), `line1` (200), `line2` (200) and
`city` (100), each of the latter `null` where its side does not know it. A consumer spells exactly these
keys; of a Provider's report only these are copied. A method that declares `TakesCustomerDetails`
starts its page from the stated customer and `customerEmail`; what the page finally taxed by still comes
back in the totals' `customer`.

**Create.** Core validates the policy's shape and bounds (at most 200 lines, 20 discounts, 8 tax ids,
8 Provider code overrides per line, texts of 200 characters), requires the selected method's features
to cover it (`method_unavailable` otherwise), stores it in the payment record and passes it to the
Provider's create command. The policy is part of the idempotent request.

**Observation.** `amount` must still equal the stored base amount; a Provider never changes it.
`totals` may be `null` only while nothing is authorized or captured and no total is bound yet; from
`authorized` or `captured` on it is required. When present, Core checks:

- Under `final`/`none` there are no additions and the total equals the base amount.
- A `tax` addition of the Provider's exists only under `merchant-of-record`; it carries `Inclusive` exactly
  under `basis: "final"` and `collectedBy: "provider"`. Under `stated` the Provider reports none of its own --
  no `tax` addition, or the stated ones back exactly as given (`@phis/stripe` reads them from its metadata) --
  and no customer's promotion code: Core stores the stated additions (`collectedBy: "merchant"`, `Inclusive`
  under `final`) once, after the Provider's others, and counts them below; the customer details the Provider
  reports may differ from the stated ones, and the tax does not follow them.
- A `shipping` addition carries `Inclusive`, appears once, and only with the policy's shipping line, whose
  amount it repeats.
- Every stated discount appears exactly once as a `discount` addition whose `code` is its reference
  and whose amount is the stated one. A further `discount` addition is admitted only under
  `promotionCodes: "provider"` and carries the customer's code. All discounts together are at most
  the lines plus shipping.
- The total equals the base amount plus exclusive `tax` additions (under `stated` the stated ones) minus the
  discounts that are not stated ones (those are already inside the base amount). Inclusive additions sum to
  at most the total.
- Authorized and captured minors are at most the total (the base amount while no total is known).

While a total is not bound, a later observation may replace it: a hosted page recomputes tax when the
customer changes the address. Core binds the total (`frozenAt`) the first time it stores an
observation in `authorized` or `captured`; afterwards a differing total, additions or customer
details fail the observation like a differing base amount does, and stored facts stay untouched.
`presentment` and `instrumentCountry` -- the country that issued the payment instrument (a card's issuing
country, ISO alpha-2 upper case, or `null`) -- are informational, may arrive after the total bound and are
never compared. Both keys are required in every report. `instrumentCountry` is location evidence for EU
digital supplies, kept with the tax transaction under `stated`; it decides nothing.

**Refunds** are issued against captured money, which includes tax. A Provider that knows a refund's
tax or discount share reports it as the refund's `additions`; Core stores it, requires it to be at
most the refund's amount and never to change once reported, and derives nothing from it. Under `stated`
the refund's additions are the reversal's tax, written by Core once the reversal is recorded, and `refund`'s
`tax` says how it is reversed (in proportion, per line, or `all`; above).

**Consumers** read `totals` from the payment after `payment.changed`, keep it verbatim next to their
own lines, and use `totals.total` rather than recomputing it. When a tax addition says
`collectedBy: "provider"`, the receipt names the Provider as the seller of record. An export order
whose import charges the carrier collects on delivery uses `final`/`none` and states that on the
order; the payment carries no tax.

**Persistence.** Policy and totals are members of the payment record; a refund's additions are
members of the refund record. The `phis.payments` check constraint measures captured funds against the
total when one is present and against the base amount otherwise ([DB.md](./DB.md#phispayments)).

Multiple captures, platform commissions and disputes remain outside this contract (section 5); they
are other kinds of extension, not richer amounts. A stored-method charge and a subscription period
follow the same arithmetic as any payment (section 13). The first
Provider mapping is in [PAYMENTS_STRIPE.md](./PAYMENTS_STRIPE.md) section 8.

## 13. Stored payment methods and subscriptions

Part of `payments:v1`, extended in place: no further capability, service kind or notification ingress.
The reasons for each choice are in [design/SUBSCRIPTIONS.md](./design/SUBSCRIPTIONS.md) and, for collection
modes, grace and changes, in the Shop's design (`phis-shop/design/PLANS.md`, sections 5 and 7, decided
2026-11-27); this section is what is built. The types are in `@phis/contracts/payments`, the tables in
[DB.md](./DB.md#phispayment_stored_methods).

**Who owns what.** Core owns the schedule, the retries, the requests and the end of a subscription. A
Provider stores a payment method while the customer is present and charges it later without them, or
offers a checkout for a period the customer is asked to pay; it runs no schedule and decides no retry. The
consumer states the price and owns the service state. Payment details never reach phis.

**Declared per method and policy.** `PhisPaymentFeatures.stored` says whether a method can be stored and
how: `setup` (`with-payment`, `alone`), `chargeResult` (`notified`, `immediate`), the `Expires` bit,
`perPayer` (`single`, `many`) and the `pricing` a charge without a checkout can carry. `collection` says,
per collection mode, which interval units and the longest period the method runs under the probed policy:
`automatic` (requires `stored`; Core refuses a declaration of it without), `paymentRequest`, and
`providerManaged` (prepared, below). `listMethods` and `probe` take `usage: "recurring"` and then answer
only the methods that can collect a subscription in a mode Core runs: stored with `collection.automatic`,
or with `collection.paymentRequest`. Core holds no list of method names.

**Stored methods.** `create` with `store` stores the method the customer pays with (`with-payment`);
`setupMethod` opens a hosted page on which a method is stored and nothing is charged (`alone`). Either
way the record exists at once as `pending` and becomes `active` when the Provider reports the method,
or `invalid` when the payment or the page ended without one. `invalid`, `revoked` and `expired` are
final. `removeStoredMethod` revokes at the Provider first and records it second, and is refused while a
subscription that has not ended is charged to the method. Where a Provider keeps one method per payer,
a new one revokes the others and takes over their subscriptions. Storing needs the grant
`method-store`, which `create` does not imply.

**A charge without the customer** is an ordinary payment with `initiator` `schedule` or `merchant`, no
checkout, and operation action `charge`. It is not a consumer method: Core makes it for a subscription
period under `automatic`, idempotent on a key derived from the subscription, the period and the number of
charges asked for. Its answer is one of these: paid (or pending where `chargeResult` is `notified`); failed
with `payment_declined`; failed with `customer_action_required` or `stored_method_unavailable`, after which
no retry can succeed without the payer; or refused with any other code, which says no charge was made for a
reason that is not the payer's and uses no attempt (13.2). An unknown outcome is recovered, never sent
again.

### 13.1 Collection modes

`PhisPaymentSubscriptionCreateInput.collection` says how the periods after the first are paid; it is
recorded on the subscription and never changes by itself. The consumer derives it from what the profile
declares (`chooseCollection`, section 14); `createSubscription` confirms it with a live `listMethods`
(`usage: "recurring"`): the method must collect in that mode for the interval, and carry the recurring
pricing -- `stored.pricing` under `automatic`, the method's checkout `pricing` under `payment-request`.
`invoice` needs no Provider and asks it nothing (section 13.5).

| Mode | Who runs the schedule | How a period is paid | Built |
| --- | --- | --- | --- |
| `automatic` | Core | Core charges the stored method; a decline is retried by `dunning.retryAfterDays` | yes |
| `payment-request` | Core | `leadDays` before the paid period ends Core opens the next one and asks the customer to pay it on a checkout (`settleSubscription`), as a one-time payment; nothing is stored | yes |
| `provider-managed` | the Provider | the Provider charges and retries; Core would mirror it | prepared only: refused with `unsupported_operation`, recorded as not usable, never answered by `chooseCollection`; a notification with `subject: "subscription"` is ignored |
| `invoice` | Core | every period, the first included, is asked for by an invoice of `billing:v1` and settled by it (`settlePeriodByDocument`); no payment, no checkout (section 13.5) | yes |

The first payment stores the method only under `automatic`. `replaceSubscriptionMethod` is only for
`automatic` (`unsupported_operation` otherwise).

### 13.2 Grace, lead and the end

- **`graceDays`** (every mode, whole days 0 to 30, below the shortest period of the interval; the Site-wide
  `entitlement_grace_days` is gone): an entitlement bound to the subscription counts until the latest paid
  period's end plus `graceDays` while the subscription has not ended, until the period's end once it has -- or once
  it is cancelled at its period end (`CancelAtPeriodEnd`): no renewal is coming for the grace to wait on.
  Each period records `graceEndsAt` (its start plus the grace). **A period still unpaid when its grace ends
  has failed, and the subscription ends (`canceled`)**, in every mode. There is no `unpaid` state.
- **`leadDays`** (`payment-request` and `invoice`, 0 to 30, below the shortest period): the next period is
  opened that many days before the paid period ends. Paying early moves no boundary.
- **`dueDays`** (`invoice` only, 0 to 90, whatever the interval): the days from an invoice's issue to its due
  date. Under `invoice` a period's grace counts from its invoice's due date (section 13.5).
- **Dunning** (`automatic`): `retryAfterDays`, at most 8, strictly later each time, counted from the day
  the period fell due, and none past `graceDays` (refused otherwise). With a grace of 0 a declined renewal
  ends the subscription at once. Without a further attempt the customer may still settle the open period
  until the grace ends. Where the customer has to return (`CustomerActionRequired`), no attempt is made
  and the grace's end is the end; `replaceSubscriptionMethod` clears the bit and the schedule tries again.
  A retry day that had already passed when the latest attempt was made (it came late) is dropped. An attempt
  means a charge that was made: one that could not be (below) is not the latest attempt, and its retry day
  stays owed.
  A subscription collected automatically takes no promotion code (`promotionCodes: "provider"`) on any term,
  `first` or `recurring`, at creation or in a change (`invalid_input`): each of its checkouts stores the method.
- **A charge that cannot be made** (`automatic`): the profile is disabled, the grant withdrawn, the Provider
  or the tax engine not reachable, or the Provider refused for a reason that is not the payer's
  (`provider_unavailable`, `profile_unavailable`, `rate_limited`, `provider_rejected`, ...). It uses no
  attempt, and the schedule looks again in an hour, also where an earlier charge of the period was declined
  and the one that could not be made was a retry. The first time, the period's `graceEndsAt` moves on by
  `dunning.unavailableDays` (0 to 30, stated by the consumer), once per period, capped so that
  `graceDays` plus it stays below the shortest period; bound entitlements follow that date, and only the log
  says more (`payment.subscription.postponed`). On the second day (UTC) without a possible charge the
  subscription is `past_due` and says `ChargeUnavailable`, and the Managers of `core:accounting` are told
  (`subscription-charges-unavailable`, one notice per Site with the number). A real attempt clears it; a
  subscription ended for it keeps the flag. The period fails only when its grace has ended AND it could not
  be charged on three different days, and never while a payment of it is unresolved, since money may have
  moved (where the Provider Add-on was removed, a person decides). A decline counted after such a time keeps
  the moved-on grace.

| Status | Means |
| --- | --- |
| `pending` | the first payment is open |
| `active` | the latest period is paid; under `payment-request` a requested period may be open (`CustomerActionRequired`); under `invoice` a period whose invoice is not overdue may be open, the first one from the start |
| `past_due` | the paid period ended and the next is unpaid: retried under `automatic`, waited for under `payment-request`, until the grace ends; under `invoice` the open period's invoice is overdue |
| `canceled` | final: cancelled, ended at once, the first payment never captured, or a period unpaid at the grace's end |

**A `payment-request` period.** With E the paid period's end, L the lead and G the grace, each moment is
said once, as `payment.changed` with the subscription subject and its `moment`:

| When | What Core does | `moment` |
| --- | --- | --- |
| E − L | opens period n+1 (`requestedAt`), sets `CustomerActionRequired`; a scheduled change is applied first | `requested` |
| E − 3 days, only where it lies after the request | nothing but the fact | `reminder` |
| E, still unpaid | `past_due` | `due` |
| E + G − 1 day, only where G ≥ 2 | nothing but the fact | `grace-ending` |
| E + G, still unpaid | the period `failed`, the subscription `canceled` | -- |

No payment is opened at E − L (a checkout cannot stay open for weeks): the customer pays through
`settleSubscription`, which is allowed for a requested period while the subscription is `active` and for
any `past_due` period, until its grace ends, and stores nothing under `payment-request`. On capture the
period is paid, the subscription is `active` without `CustomerActionRequired`, and `nextChargeAt` is the
next request date (E′ − L). `nextChargeAt` is always when Core next acts on its own: a renewal or a retry
under `automatic`, a request, a reminder or the grace's end under `payment-request`.

**Terms.** Boundaries are computed from the start of the current term (`term.startsAt`, the column
`anchor_at`) and the period index less `term.firstIndex` (`term_first_index`), never from the day a charge
happened to succeed, so neither a late charge nor a short month moves them. A subscription that never
changed has one term from its first period; an applied change starts a new one. Each period is one row,
settled in the transaction of the payment that pays it; the payment carries `subscriptionId` and
`periodIndex` and is referenced `<subscription reference>#<index>`.

### 13.3 Changes of terms

A subscription changes what its periods cost, how long they are, its grace and (under `payment-request`)
its lead with `changeSubscription`, under the grant `subscription-change` (and `create` for the payment of
`due`). Only an `active` subscription without `CancelAtPeriodEnd`, a pending change or an open period
changes, in its currency, at its profile and in its collection mode; the new recurring pricing must be one
the stored method can carry under `automatic`.

- **Quote (`previewSubscriptionChange`), one rule, with its tax:** `credit = floor(R × (periodEnd − at) / (periodEnd −
  periodStart))` by the second, rounded down in the customer's favour, summed over the paid periods that
  have not ended by `at` (the running one and, under `payment-request`, a requested one paid early). `R` is
  the recurring amount the period was charged under less what was refunded of its payment; period 0 counts
  the subscription's `recurring` at the start, never the one-time part of `first` and no more than what was paid
  for the period. A period opened by a `now` change counts the change's recurring amount, not its `due`. `charge` is the first
  period under the new terms plus `oneTime`; `due = charge − credit`. A credit beyond the charge is
  refused (`invalid_input`): that is a downgrade, which goes at the period end. No credit balance is kept.
  `period-end` quotes credit and due 0 and the boundary as `effectiveAt`. `tax` and `additions`: under `stated`
  the tax Core calculates on `due` as the change would be made (section 13.4) -- one `tax` addition per
  jurisdiction and rate, `Inclusive` and contained in `due` under `final`, added to it under `net` -- and zero
  with no additions for `period-end` or a due of zero; `null` under `none` and `merchant-of-record`, and in a
  preview under `stated` where the recurring terms' tax profile is a tax service's: `previewSubscriptionChange`
  asks no (possibly billed) service, as a Shop shows tax from its Review step under one (design/TAXES.md
  decision 7), and the tax is calculated when the change is made. A change made under `stated` charges the
  calculation its own quote made, so the customer pays what was quoted.
- **`period-end`** stores the change `scheduled`. The schedule applies it before it charges or requests
  the next period: a new term starts at the boundary and the period costs the new terms.
- **`now` with nothing due** is applied at once. **With something due** the change is `awaiting_payment`
  and Core creates its payment (`<subscription reference>~<change reference>`, `initiator: "customer"`, with
  `store` under `automatic`) on the checkout the consumer names; the credit is a stated discount "Credit for
  the unused part of the current period" where the pricing carries line items. On capture, in that
  payment's transaction, the paid period ends there (`endedEarlyAt`), a new term starts with a paid period
  under the new terms (`changeId` on it), the stored method becomes the one the payment stored under
  `automatic`, and the renewal or request date moves to the new period's end. An entitlement bound to the
  subscription follows by itself.
- **Under `invoice`** `checkout` is not read and no payment is made. A change also changes the lead and the
  invoice term (`leadDays`, `dueDays` 0 to 90, refused under the other modes); the change record carries
  `dueDays` (`null` outside `invoice`). `now` with something due is applied at once: the paid period ends there
  (`endedEarlyAt`), a new term starts, and its first period, costing `due`, is `open` and asked for by an
  invoice like any period (section 13.5) -- the subscription's latest paid period stays the one paid before, so
  a bound entitlement counts on through that period's grace; settled, the new term runs from the change.
  `now` with nothing due is applied as under the other modes.
- **`expectedDue`**: the due the customer was shown; a quote that now costs more, or a subscription that
  moved between quote and change, answers `quote_outdated`. Idempotent on `idempotencyKey`.
- **Void:** the payment of `due` ends unpaid, `cancelSubscriptionChange` takes it back (and Core ends its
  checkout where the method can be cancelled), a renewal falls due or a period is requested first, the
  subscription is cancelled at the period end or ends. A voided change changed nothing; a payment captured
  after its change was void is the consumer's to refund. `CancelAtPeriodEnd` voids a scheduled change and
  resuming does not bring it back. `changeSubscriptionPrice` is refused while a change is pending.
- `listSubscriptionChanges` answers newest first; `subscriptionCredit` the credit now, for a consumer that
  ends the subscription for a purchase. Each change, schedule, application and void is `payment.changed`
  with the subscription subject and its `changeId`.

### 13.4 Under `stated`

Recurring terms under `stated` name no calculation (`calculationId` `null`, required; `invalid_input`
otherwise): Core calculates each period itself through `taxes:v1` under the consumer's grant, with the period's
start as tax date (in the Site's time zone) -- under `automatic` before it charges the stored method, under
`payment-request` when the customer comes to pay (`settleSubscription`, also for a `past_due` period under
`automatic`). The first period's terms (`first`) state the calculation the customer was shown, checked as for
`create`. A calculation a former attempt of the period stated is taken again while it stays recordable and has
the same tax date; otherwise `taxes:v1` answers the same input within the hour without asking the engine.
`createSubscription`, `changeSubscriptionPrice` and `changeSubscription` check the recurring terms' tax profile
as `create` does.

- **An engine that cannot answer** (a tax service unreachable, a profile disabled, a grant withdrawn) postpones
  the attempt by an hour like an unreachable Provider and uses no attempt; `settleSubscription` answers
  `tax_unavailable`.
- **A refusal Core will not overcome by itself** (`no_rate`, `location_insufficient`,
  `business_tax_ids_unsupported`, an input the engine refuses, or a `base` that is not the terms' amount) sets
  `TaxRefused` with `payment.changed`: nothing is charged or requested (no reminder, no `grace-ending`), the
  period becomes `past_due` once it has started (`due` under `payment-request`), and it fails when its grace
  ends. `changeSubscriptionPrice` lifts the bit -- also with the same terms, after the operator added the
  missing row -- and the schedule looks at the open period at its next run (a period whose first attempt
  was never made is charged then); an applied change and a paid period lift it too. `settleSubscription`
  answers `tax_unavailable` while it is set.
- **A change's due** is calculated by Core when it is quoted and when it is made, over the new period's lines
  and the one-time part (a one-time part names the recurring terms' tax profile and handling, and
  `calculationId: null`; a calculation it names is not used), less the credit as a stated discount, with the
  change's moment as tax date; `expectedDue` stays a base amount and the quote carries the tax (13.3). A
  refused calculation refuses the quote and the change before anything is stored (`tax_calculation_mismatch`
  or `tax_unavailable`).
- **Reverse charge under `final`:** a period or a due Core calculates is charged at the calculation's base,
  with the reserved discount `reverse-charge` Core states itself (section 12).
- `chooseCollection` answers `automatic` under `stated` only where a method's `stored.pricing` carries it
  (section 14).

**Ending.** `cancelSubscription` at `period-end` charges or requests nothing further and ends the
subscription with the paid period; `resumeSubscription` takes it back until then. A subscription with
nothing paid ahead ends at once. `now` ends a paid subscription at once and is a merchant action under
`merchantActions.subscriptionEnd`; it refunds nothing. `changeSubscriptionPrice` replaces what every later
period costs, under `merchantActions.subscriptionPrice`, in the same currency and, under `automatic`,
within what the stored method can carry; a period that already exists keeps its amount and is charged with the
pricing it was opened with. New terms reach it where they leave that amount as it is (a corrected tax category
or address), and under `stated` their customer and tax profile do in either case.

**The schedule** is the Core job `payments.subscriptions.advance`, every five minutes: it takes what is due
under a lease, acts as nobody with the consumer's scope and grant, and never charges while an earlier
payment for the same period is unresolved. A charge that could not be made at all (a disabled profile, a
withdrawn grant) uses no attempt; it is logged and looked at again in an hour. A subscription whose last payment is unresolved is reconciled once an hour.

**Events.** `payment.changed` has two subjects: a payment, and a subscription with the period it concerns,
the change (`changeId`) and the moment of a requested period (`moment`) where it is about one. A renewal
produces both, and a handler narrows on `subject.kind`.

**Grants.** `method-store`, `method-read`, `method-remove`, `subscription-read`, `subscription-create`
(also needs `create`, and `method-store` under `automatic`; it is also what a price change asks for),
`subscription-cancel` (cancel at the period end, resume, settle -- on a checkout or, under `invoice`, by
document --, change the method) and `subscription-change`.

**Not built:** trials, pauses, a cancellation at a chosen date, `provider-managed`, and a notice when
several periods are overdue after an outage (they are charged one per run).

### 13.5 Collected by invoice

A service sold by hand, billed on account (owner decision D14): staff start the subscription for a customer
through the consumer, and each period is asked for by an invoice of `billing:v1` that the consumer, or the
Add-on issuing for it, issues naming the period (`subscription.periodIndex`).

- **Start.** `createSubscription` with `collection: { mode: "invoice", leadDays, dueDays }` opens no payment
  and no checkout: `methodKey`, `checkoutKind` and `returnPath` are not read, the answer's `payment` is `null`,
  and the idempotent request leaves them out. The profile is still required (an enabled, probed one: the
  invoice may be paid online at it) and the grant `subscription-create`; no Provider is asked. The subscription
  is `active` at once with `CustomerActionRequired`, its term starting now, and its first period, costing
  `first` (whose calculation, under `stated`, may be `null`: no payment states it, the invoice's issuer
  calculates what it prints), is `open` with no `documentId` and `graceEndsAt` its start plus the grace.
- **The link.** When an invoice naming an open period becomes `available` -- or is voided, or credit notes
  reach or leave its total -- billing calls `syncPhisPaymentSubscriptionPeriodDocument` in that transaction
  (section 16): the period's `documentId` is the newest `available` merchant invoice naming it that is not
  fully credited, in the period's currency, and `graceEndsAt` that invoice's `dueAt` (its start where the
  invoice names none) plus the grace; without one, no document and the grace from the start. A move owes
  `payment.changed` with the period's index, and `entitlement.changed` for the bound entries.
- **The schedule.** `leadDays` before the paid period ends the next period is opened (a scheduled change
  applied first), `CustomerActionRequired` is set, and `payment.changed` with its index tells the consumer to
  invoice it. A period whose linked invoice is past its due date (never before the period starts or the paid
  period ends) makes the subscription `past_due`; a period without an invoice is overdue for nobody. A period still open when its
  grace ends fails, and the subscription ends. No `moment` is said (the contract names them for
  `payment-request`): the invoice's issuer reminds (`billing:v1` reminders).
- **Settled.** `settlePeriodByDocument({ subscriptionId, periodIndex, documentId, at, idempotencyKey })`, by the
  consumer under the grant `subscription-cancel`: the period must be the open one and the document an
  `available` invoice of `billing:v1` naming this subscription and period, of the consumer's sale, in the
  period's currency, whose `paymentState` is `paid` and whose `paymentState.at` is `at` (`invalid_input`
  otherwise; `at` in the future too). The period becomes `paid` with that `documentId` and no payment, the
  subscription `active` with it as its latest paid period, `CustomerActionRequired` cleared, and the next request
  date its `nextChargeAt`; `payment.changed`, and a bound entitlement's paid end moves. Idempotent per
  subscription on the key (`phis.payment_subscription_periods.settlement_key`): the same key answers the period
  it settled, another period or document under it is `idempotency_conflict`; a period paid by the same document
  is answered as it is, by another one -- or one that is not the open one -- `invalid_state`. `invalid_input`
  under every other mode.
- **Refused.** `settleSubscription` (`invalid_state`: a period is settled only by its invoice),
  `replaceSubscriptionMethod` (`unsupported_operation`), as for `payment-request`.
- **Entitlements.** A bound entry counts through the open period's grace: from the start for the first
  period, nothing paid yet (`paidUntil` `null`), and for a later one until its invoice's due date plus the grace
  where that is later than the paid end plus the grace (SERVER_ADDONS.md, entitlements:v1). Overdue -- `InGrace`,
  its `entitlement.changed`, and `past_due` -- means past the due date of the period's linked invoice, never
  before the paid end (phis-contracts 0.11, `PhisEntitlementStateFlag.InGrace`): a renewal invoice not yet issued
  or not yet due is not overdue, whatever `dueDays`.

## 14. Profile features and the collection mode

Part of `payments:v1`, extended in place (phis-contracts 0.9: `profileFeatures`, `refreshProfileFeatures`
and `chooseCollection` replace `profileReach` and `refreshProfileReach`, owner 2026-11-27). A consumer has
to know what a profile can do where no payment is being made: which countries a Shop sells to under
Merchant of Record, which collection mode a plan would get, who issues the documents, whether a currency
is converted. Asking the Provider there means a probe per page view from a hook.

**The recording.** `phis.payment_profiles.features` holds, per uppercase currency, a
`PhisPaymentProfileFeatures`: `{ currency, probedAt, policies }`. Core asks the Provider with 100 minor units
of the currency, `automatic` capture, a `redirect` checkout, no stated discount and no promotion code, first
under `final`/`none` -- which every method supports, so the Provider answers every method it has -- and then
once per further pricing policy the methods declare (`pricing.bases` × `pricing.tax`, `merchant-of-record`
only where declared), each policy in both usages (one-time and `recurring`). Each `PhisPaymentPolicyRecording`
is the union over the methods a hosted payment could use: capture modes; `collection` per mode (every unit,
the longest `maxDays`; `automatic` only from methods whose `stored.pricing` carries the policy -- under
`stated` the tax stated in full --, since each period is charged to the stored method; `providerManaged`
always recorded `null` until built); `currency` (the strictest
conversion and who bears it, the union of conversion and settlement currencies, the bits OR-ed); `documents`
(each kind once with its bits OR-ed, the first method's issuer); `merchantOfRecord` (countries, categories,
business tax id handling). `probed_at` is the last time Core asked about the profile in any currency. Three
things record: `phis payment profile probe|enable --currency CHF,EUR` (each named currency, after all were
answered), `refreshProfileFeatures`, and `phis addon migrate|reconcile` when it registers a new release of the
Provider Add-on (docs/CLI.md). A currency not asked keeps its recording; `profile set` clears all of it.

**`profileFeatures`** reads the recording and never asks the Provider; `null` where the profile was never
asked in that currency. **`chooseCollection`** answers, from the recording of the currency and the policy of
`pricing`, the first mode in Core's order -- `automatic`, then `provider-managed` (never answered until
built), then `payment-request` -- that the consumer allows and that runs the interval (its unit, and its
longest possible period, months as 31 days and years as 366, within `maxDays`), and then `invoice` where the
consumer lists it, which needs no recording and runs every interval (`{ units: day, week, month, year;
maxDays: null }`); `null` where none. `modes` lists at most four modes. Both need
the grant `read` and an enabled profile that is not retired (`profile_unavailable` otherwise), and are the
operations a hook may call (section 3). A single payment may still be refused, which `create` and
`createSubscription` decide when it is made.

**`refreshProfileFeatures`** asks the Provider again, per currency (1 to 16, each once) and per policy, and
records and answers each recording. It is a merchant action under `merchantActions.profileRefresh`
(operator, the Admin, a listed `requires` condition, job or event); absent means nobody, and a hook is always refused. At
most once a minute per profile, counted from `probed_at` and claimed in the same statement that moves it;
sooner answers `rate_limited`. A Provider that fails answers `provider_unavailable`; a currency recorded
before it stays recorded.

**The profiles a consumer may choose from.** Where a seller picks a profile -- a Shop's destination -- it
is chosen from `listProfiles()` (`PhisPaymentProfileSummary`: key, provider key and Add-on, mode, and `state`
`enabled` | `disabled` | `retired`), the Site's profiles whose grant for the calling consumer holds `read`,
read in one statement. No credentials, grants or merchant identity are named. A hook is refused.

**Before v1** the recording has no other shape. A profile recorded before 0.9 held `methods` (a probe per
currency); the column goes by hand (DB.md) and every profile is probed again in its currencies.

## 15. Records: what was settled

Beside the documents (section 16) Core records what each balance movement of a payment did to the merchant's
balance at the Provider -- the capture, a refund, a refund that failed and came back, a dispute's
withdrawal and its return, a later adjustment: `kind` (`capture`, `refund`, `refund-returned`, `dispute`,
`dispute-returned`, `adjustment`), with `refundId` exactly for `refund` and `refund-returned` -- where the
payment's method declared `PhisPaymentCurrencyFeatureFlag.SettlementRecords` under the payment's policy
(`PhisPaymentSettlement`: gross, settled, fee, withheld tax, net, exchange rate, available and booked at).
Since phis-contracts faa7330 (owner, 2026-11-27) the amounts are **signed from the merchant's side**
(`PhisPaymentSignedMoney`) and there is no `direction`: `settled` positive where money came in, negative where
it left; `fee` positive where the Provider charged one, negative where it gave one back; `withheldTax` positive
where withheld, negative where given back, `null` where none; and `net = settled − fee − (withheldTax ?? 0)` in
every case. A refund with a fee of its own is `settled −1000, fee 30, net −1030`; one that returns withheld tax
`settled −1000, fee 0, withheldTax −81, net −919`; the failed refund coming back `settled 1000, net 1000` with
the same `refundId`. `gross` stays the payment's or refund's magnitude in its own currency.

- **Recorded refunds** (section 5) moved nothing on the balance at the Provider: they have no record and no
  `settlements` or `documents` task, and `listSettlements` does not show them.
- **Collecting.** The transaction that records a capture or a succeeded refund of the Provider writes a task per kind the
  method declared (`phis.payment_record_tasks`: `settlements`, and `documents` where a declared kind is
  `Fetchable`), and under `stated` a `tax` task (section 12), written first. A `tax` task is done through the
  engine of `taxes:v1`, never the payment Provider: a tax service that does not answer, or a refund whose sale
  is not recorded yet, is asked again without an attempt (every five minutes, 14 days from the fact); a
  refusal of the engine fails the task at once. `fact_at` is when Core observed the capture or refund, and a
  retry never moves it. The sale's tax is posted at that instant, a refund's reversal when its task runs. Failed and pending recordings are listed by
  `phis tax recordings`, and `phis tax recordings retry` starts a failed one again (design/TAXES.md section 14;
  the Accounting page waits for its routes). A `documents` task of the same fact waits while its `tax` task is
  pending, so a Provider's document names the transaction. The Core job `payments.records.collect` (every five minutes, bounded per run) asks
  `observeSettlements` and records each record once by its reference per profile, never rewritten (a
  correction is a further record). The task is done once the Provider answers `complete` and the capture
  or refund it stands for has a record; otherwise it is asked again after 5 minutes, 15 minutes, 1 hour,
  6 hours, then daily, for 14 days from the fact, and then given up (`failed`). A Provider that cannot be
  reached uses no attempt; an answer that is refused does. A dispute that moves (or whose movements are not
  recorded yet) and a refund that fails open
  the task of the capture or refund again, with 14 days counted anew.
- **A given-up settlement task** is started again with `phis payment settlements retry --site <key>`
  (`--payment <id>` for one payment, else every failed one of the Site): pending, 14 days counted anew.
  **Rollout:** a Provider Add-on that states no `kind` on its settlement records has every answer refused, and
  its tasks are given up after 14 days. Upgrade Core and the Provider Add-on (the Stripe adapter) together;
  where the Add-on follows later than that, run the retry on each Site once it is in place.
- **Checked.** Gross a non-negative amount in the payment's currency; the record balanced by the contract's one
  check, `isPhisPaymentSettlementBalanced` (signed minors without `-0`, one settlement currency, the sum exact
  on integers), which the table repeats (`payment_settlements_balanced_check`); an exchange rate a positive
  decimal string that never enters Core arithmetic; a refund's record named by a refund Core has observed
  (another waits for the next attempt). An inconsistent answer is refused (`provider_unavailable`) and uses
  an attempt.
- **Read.** `listSettlements(paymentId)`, oldest first, under the grant `settlement-read` and only for an
  acting user with the Site role Admin or Accountant (`forbidden` otherwise, and for a job, an event, the
  operator and a hook). The customer sees only what they paid (`totals`) and, where converted,
  `presentment`.

## 16. Billing documents (`billing:v1`)

Core keeps every billing document of a Site in one place -- the Provider's, fetched after a payment, and the
merchant's own, issued by Add-ons -- and shows a person all of theirs and Admin and Accountant all of them
(`@phis/contracts/billing`, `@phis/server/billing:v1`; owner, 2026-11-27). The tables are in
[DB.md](./DB.md#phisbilling_documents); the Add-on contract in [SERVER_ADDONS.md](./SERVER_ADDONS.md).

- **The Provider's documents.** A `documents` task (section 15) asks `listDocuments` for the payment's
  binding, records each document of a declared `Fetchable` kind once by its reference (unique per Site and
  source) as `pending`, fetches what is `ready` with `fetchDocument` into Core's private store -- counting
  the bytes against the Site's largest object and hashing them -- and marks it `available`. The task of a
  capture waits for every declared kind but the credit note, the task of a refund for the credit note. The
  document belongs to the payment's `documentSubject` and is listed by its `documentLabel` (`create` and
  `createSubscription` take both; a subscription's payments inherit them), its sale's reference is the
  subscription's number for a subscription's payments and the payment's reference otherwise. A task given up
  after 14 days leaves its documents `failed`; Accounting's **Retry** (and `phis billing documents retry`)
  starts it again.
- **Recorded tax.** A merchant's document that prints a non-zero tax names its recorded tax transaction
  (`taxTransactionId`, required; `invalid_input` otherwise); one without tax may name one (a reverse-charged
  invoice). Core checks it in the issuing transaction: a transaction of the sale's Add-on or of the issuer, in
  the document's currency; a sale for an invoice, receipt or confirmation, for a reminder the sale of its own
  taxed lines (a fee) and never its invoice's, for a credit note a reversal of the sale its invoice names; of the document's payment and refund where both
  name one; and `content.totals.taxes` equal to its tax per jurisdiction, and per jurisdiction and rate wherever
  the transaction states a rate (rates compare without trailing zeros). An entry's `rate` is `null` where the
  tax service stated none (decision 15): it is compared by jurisdiction only, and the document prints the tax
  without a rate. An invoice on account is recorded by its
  issuer through `taxes:v1` `record` before it is issued (owner, decision 6) and reversed by `reverse` on a
  credit note or a write-off; a payment's sale and a refund's reversal are Core's (section 12). The column
  references the ledger (`billing_documents.tax_transaction_id`), which never cascades.
- **Issued documents.** An Add-on the Site's operator allowed as a source (`phis billing source allow`, for
  kinds its manifest declares in `billing.issues`) issues for its own sales, or for an Add-on whose manifest
  names it in `billing.issuedBy`. `issue` writes the document and, for an invoice, credit note or reminder,
  takes its number from the open series of the key it names (a series that lists the source and the kind),
  in the same transaction: the counter row per series and reset period is advanced under its row lock and
  rolls back with the document -- gap-free, never a sequence; a voided document's number is a used number.
  With `file: "follows"` the document is `pending` until `attachFile` streams its PDF (size and sha256
  checked while it is stored, once); a receipt or confirmation may be issued with `file: "none"` and is
  `available` at once, served as Core's page of its content. Core sets the buyer's customer number
  (`customerNumber`, owner 2026-12-16) itself in the same transaction, never the issuer -- an input naming
  one is refused (`invalid_input`), for `preview` too: an invoice's is its subject's stored customer number on
  the Site (below, customer numbers), given in the same transaction where the person has none yet, a credit
  note's and a reminder's -- Core's own reminders included -- the one of the invoice they refer to, as printed
  there; `null` for a guest's invoice, for a person without one where the Site has no open customer number
  series, and for a receipt, a confirmation and a Provider's document. A preview carries the one `issue` would
  set, and keeps nothing. The renderer
  is handed it (`PhisBillingRenderDocument.customerNumber`) and prints it with the buyer's address under its
  own translated word; Core's page of a document's content prints it below the buyer ("Customer number",
  "Kundennummer"). Core's delivery mail names no buyer data and stays as it is. From `issue` on nothing of it changes but the
  file, the status, the settlements, a write-off, `creditedMinor`, `Credited` and `Detached`, and
  `paymentState`, which follows from them. A credit note names its invoice and is refused where the credited
  total would pass the invoice's; the invoice's `creditedMinor` is what its credit notes that are not voided
  take off, and `Credited` is set while they reach its total -- voiding a pending credit note takes both back.
  `void` withdraws a document still `pending`; the job `payments.records.collect` voids an issued one still
  `pending` after 24 hours (reason "not completed") -- never one Core is still rendering. Idempotent on the source's `idempotencyKey`: the same
  request answers the same document, another `idempotency_conflict`. `issuedBy` names the person who issued it
  by hand and is refused where it is not the acting user's own subject.
- **Rendered documents.** Core keeps no layout of its own (owner, 2026-12-06): the PDF of an issued document
  is the issuer's own (`file: "follows"`) or rendered by the Site's billing renderer (`file: "render"`), a
  replaceable Add-on of the service kind `@phis/server/service/billing-renderer` (`PhisBillingRendererV1`,
  [SERVER_ADDONS.md](./SERVER_ADDONS.md#internal-service-providers)) that every issuer shares. The operator
  selects it per Site with `phis billing renderer set --provider` (probed then, the probe recorded with the
  selection); none selected, Core renders nothing and `issue`
  refuses `render` (`invalid_state`), as it does for a document whose payment code the recorded probe does not
  print (`SwissQrBill`, `EpcQr`) -- before a number is taken. Every locale is printed (owner, 2026-12-06): the
  renderer declares its own words once, in its manifest's `sourceLocale`, in its probe (`texts`, keys and
  words with `%1` placeholders), Core records them in the Site's translation store as the renderer Add-on's
  words (`<addonId>: billing document`, TRANSLATIONS.md, "Words Core records") and hands each rendering the
  words in the document's language. A word said differently per jurisdiction in the same language (owner,
  2026-12-06) -- the tax id's label ("MWST-Nr." in Switzerland, "USt-IdNr." in Germany, "UID-Nr." in Austria),
  the tax's name ("MWST", "USt") -- is declared once per jurisdiction with a context qualifier of its own
  (`contexts`), kept under `<addonId>: billing document, <qualifier>` and translated on its own; the renderer
  picks the seller's by the seller's tax id and country, the buyer's by the buyer's, a tax line's by its
  jurisdiction. `issue` writes a rendering task (`billing_render_tasks`) in its transaction and
  tries it once right after the commit; the job `billing.documents.render` (every 5 minutes, 20 per run)
  works off the rest under a lease. A run asks the renderer's probe again, records its words, reads them in the
  document's language -- the Site's store for the document's locale where the Site offers it, else for the
  Site's locale of the same language, else for the document's own; a translator's text, else the translation
  provider's (asked for what is missing and kept), else the word as declared -- and hands the renderer the
  document as Core stores it (number, the buyer's customer number, dates,
  issuer, content with seller, buyer, lines, taxes per taxability, payment instructions with the payment
  code, notes, a reminder's level, and for a credit note or reminder the invoice it refers to, as printed),
  the locale (which dates and amounts are formatted in), the words, the Site's time zone and its branding --
  from the Site itself (owner, 2026-12-06), so nothing is kept twice: the accent is the published Theme's
  primary colour (light mode's where the Theme sets one per mode), the logo its brand logo for light
  backgrounds (else its only one) as a PNG or JPEG; an SVG logo (the Site's own Media Asset, also as a
  `--logo-asset` override) Core rasterises to a PNG itself with sharp before handing it (at most 600 x 600 px,
  aspect kept, transparent background kept, at most `PHIS_BILLING_RENDER_LOGO_MAX_BYTES`; per rendering, nothing
  is stored). The renderer's input stays PNG/JPEG. An SVG that references anything outside itself -- a script,
  a DOCTYPE/entity, an `href`/`src`/`url()`/`@import` that is not an in-document `#id` or a `data:` URI -- is
  refused by Core before rasterising (a Theme logo that fails is handed as none and the renderer prints the
  seller's name; an override that fails holds the rendering back with the reason). Beyond that check,
  librsvg (which libvips renders SVG with) reads a relative file only below the SVG's base directory, and a
  buffer has none, and it fetches no `http(s)` address; sharp offers no switch for it --; `phis
  billing renderer set --accent/--logo-asset` override either. A
  word standing in for a provider that failed holds the rendering back for its first two attempts (5 and 15
  minutes later); from the third the document is printed with the declared word -- nobody is waited for
  longer. Core takes at most 10 MiB of `application/pdf` starting
  with `%PDF-` within 60 seconds, stores it as `<name>.rendered.pdf` beside where an attached file goes (counted, hashed and booked as an attached
  file) and marks the document `available` (`rendering.state` `rendered`, `billing-document.changed`). What
  fails -- no renderer selected any more, the Add-on not resolvable, a throw, a timeout, an answer Core
  refuses -- keeps the document `pending` with the reason in `rendering.error` and asks again after 5 and 15
  minutes, an hour, six hours, then daily, never giving up; `phis billing renderer retry` asks at the next
  run. The issuer's own file wins: `attachFile` is taken while no rendering is stored and skips the
  rendering (`skipped`); a rendering stored meanwhile is removed again and its booking given back. `void`
  skips it too.
- **Content.** Every sale is documented by a full invoice (owner, 2026-12-06): an invoice, credit note and
  reminder name their buyer with name and at least one address line; only a receipt or confirmation may have
  none. A seller without a tax number states `taxId: null` and its file prints nothing in its place. Every line
  has a `reference` unique in the document (the tax calculation's line reference, `shipping` for shipping), a
  `kind` (`item`, `shipping`, `discount` -- subtracted, amounts stay magnitudes --, `fee`, `interest`) and a
  `taxability`; interest is always `outside-scope`. `totals.taxes` hold one entry per jurisdiction, rate and
  taxability, and only a `taxable` entry carries tax. Payment terms (`content.payment`, an invoice or a
  reminder only) state the due date, the creditor reference by its type (`qr-reference` 27 digits with its
  check digit, to a QR-IBAN only; `iso11649` `RF…` by modulo 97; `none`), the IBAN by its check digits, the
  BIC, a payment code and `payRoute`. A payment code is kept as printed so it can be drawn again without the
  file, checked by its `scheme`: `swiss-qr-bill` (`SPC`/`0200`, at most 997 bytes, the printed IBAN, currency
  CHF or EUR, reference type and reference, trailer `EPD`) or `epc-qr` (`BCD`, at most 331 bytes, EUR, the
  printed IBAN, the ISO 11649 reference as structured remittance); a scheme Core does not know is refused.
  `payRoute` is the id of one of the issuer's own `GET` routes for a signed-in person (`auth: "site-user"`).
- **Reminders.** A reminder is its own numbered document that refers to one invoice (`correctsId`) -- never
  of a written-off one -- and states its level, the invoice's open amount on its date (`content.reminder`, at
  most what the invoice and its credit notes leave) and a new due date (`content.payment`, required). Its own
  lines are only what it charges itself, a `fee` or `interest`, each with its taxability (a Swiss reminder fee
  is taxable, a German or Austrian one `outside-scope`); a reminder that charges nothing has no lines. It has a
  payment state only for those lines, `null` where it has none: the debt stays the invoice's. Core reminds of
  every open invoice by itself (**Dunning**, below); an issuer allowed to issue `reminder` still may, and Core
  counts its reminders' levels too.
- **Delivery** (contracts 0.11.1; owner, 2026-12-07). Every invoice, credit note and reminder of a merchant states
  how it reaches its buyer (`delivery: { channel, at }`): `email` -- Core mails the PDF to the subject's
  primary address once the document is available (occasion `billing_document`, written in the transaction
  that made it available, sent by `notifications.deliver`, `at` set once the mail was accepted) -- or `paper`
  -- listed in Accounting "to print" (`GET /api/site/accounting/billing-documents/to-print`) until staff mark
  it sent (`POST .../billing-documents/:id/delivery`, `{ action: "sent" }`); staff also move a document that
  has not gone out between the two (`email`, `paper`). `null` for a receipt, a confirmation, a Provider's
  document, a guest's that is not on paper (its issuer delivers it) and documents issued before 0.11.1. The
  channel is decided at issue (`phisBillingDeliveryChannel`, `src/lib/billing/delivery-rules.ts`): a person
  issuing by hand (`issuedBy`) who gives one gets it; otherwise the buyer's address entry
  (`buyerAddressId`, the subject's own or a guest's; for a credit note or reminder the current version of the
  invoice's) carrying `PhisSiteAddressFlags.PaperDocuments` means `paper`; then the issuer's given default, a
  Core reminder level's setting, the invoice's channel (credit note, reminder), the Site's setting (Accounting >
  Billing settings, `email` unless changed). `email` without a subject is refused. The issuer sends no mail of
  its own about a document Core delivers.
- **Dunning failed** (owner, 2026-12-15). An invoice a reminder was due for and Core could not issue -- no
  open series numbers reminders, no renderer, content or renderer refusing it, the fee's tax not recorded,
  an error -- is `blocked` and logged (`billing.dunning.skipped`, `billing.dunning.failed`). A level whose
  reminder staff withdrew (voided; its idempotency key stays) is `skipped`, not `blocked`: their decision, not a
  failure (`billing.dunning.withdrawn`, info). A run that met one on a Site raises Core's notice
  `billing-dunning-failed` there (a Warning to the Managers of `core:accounting`, the Admins where nobody is
  one) with the number as `failed`; a run that looked at every candidate of a Site and met none resolves it --
  every Site it walked past, though cut short by its limit (5000) or its signal later, but not the Site it began
  within or stopped within. A run goes on after the invoice where the run before stopped (the job's cursor,
  `phis.job_states.cursor`) and round from the beginning to there, so a limit never leaves the same invoices
  last.
- **Dunning** (owner, 2026-12-07). The daily Core job `billing.dunning` (`src/lib/billing/dunning.ts`) looks at
  every merchant invoice that is available, open or partly paid and past its due date, on every Site whose
  billing settings name a reminder series and that has a renderer, and under the invoice's row lock takes the
  step `phisBillingNextDunningStep` gives: three levels -- 1 the payment reminder (switchable off), 2 the
  first, 3 the final reminder -- each once the invoice's due date, or the previous reminder's, has passed with
  the invoice still open and the previous one gone out (`delivery.at`); after the final level's period
  `DunningEnded` on the invoice and nothing more. Every reminder of the invoice counts, whoever issued it. A
  Core reminder (`IssuedByCore`, `issuedBy` null) carries the invoice's issuer, source, consumer, subject and
  reference, is numbered from the settings' series whatever its `sources` say, prints the current version of
  the buyer's address entry, asks for the open amount, a fee and interest only as staff entered them (the
  level's fee in the invoice's currency; simple interest at the Site's yearly rate for the whole days since
  the invoice's due date or the last interest line, on levels flagged `Interest`), and carries the invoice's
  payment code with the amount asked now; its due date is the level's grace days on. Interest is always
  `outside-scope`. The fee is too, unless the Site's settings set `dunning.flags` `FeeTaxable` (owner,
  2026-12-07: a reminder fee is part of the consideration in Switzerland and Liechtenstein, damages in Germany
  and Austria): then Core calculates and records the fee's tax itself (`src/lib/billing/dunning-tax.ts`, the
  engine behind `taxes:v1`) with the profile, customer, tax id handling, basis and currency of the tax the
  invoice recorded, under the grant of the consumer that recorded it, as one line of the invoice's largest
  line's tax category -- before the reminder is written, since a tax service cannot be asked inside Core's
  transaction. Where the reminder is then not written (the invoice paid, written off, voided or credited in
  between, the level no longer due, the write failing), Core reverses that transaction in full in the same
  run; what it cannot reverse then, the next run does (every recorded fee tax no document carries and nothing
  reverses, an hour old: derived from the ledger, no mark of its own). No recorded tax stays without its
  document; a later attempt records anew. The reminder names that transaction (`taxTransactionId`,
  never the invoice's) and prints what the calculation answered (rate and taxability of the fee line,
  `totals.taxes`): taxable, or zero-rated, reverse charge, not registered, outside-scope. An invoice that
  recorded no tax leaves the fee `outside-scope`. Written off by staff, the fee's tax is reversed by Core for
  its unpaid part (the write-off's answer says where that was refused; asking again retries it); a Core reminder
  withdrawn as incomplete has it reversed in full.
  It is rendered by the Site's renderer and delivered like every document (the level's channel where set).
  Its own lines are settled, written off or withdrawn by staff only: `billing:v1` refuses the issuer.
  Settings and the dunning list: `GET`/`PUT /api/site/accounting/billing-settings` (Accounting > Settings: read and changed by an Accountant at Manager on `@phis/server/core:accounting` and by the Admin, AUTHORIZATION.md "Core ladders";
  `phis.billing_settings`), `GET /api/site/accounting/dunning`. Per-country values are only proposed.
  The settings also carry `dueDays` (0 to 90, 30 until saved, the range `payments:v1` accepts): the Site's payment term for
  invoices, set under Accounting > Settings > Billing settings ("Payment term (days)"). Issuers read it through `billing:v1` `terms()` (`{ dueDays }`).
- **Preview.** `preview` renders what `issue` would store now, checked as `issue` checks it (without the
  idempotency key, file and own number, which it refuses, and without requiring the recorded tax), through a
  renderer whose recorded and current probe declare `PhisBillingRendererFlag.Preview`, with
  `PhisBillingRenderInputFlag.Preview` and `number: null`; the content -- its payment part included -- is
  handed as the issuer gave it. Nothing is written: the checks run in a transaction that is rolled back, no
  number is taken, no event, no file. A renderer that fails refuses the call (`unavailable`).
- **Settlements and write-off.** `paymentState` is derived, never set: from the total, `creditedMinor`, the
  settlements and a write-off -- `paid` once the settlements reach what credit notes leave (a fully credited
  invoice at once), `partially-paid`, `open`, or `written-off`; `at` the latest settlement's or the
  write-off's moment, the issue while nothing happened. `issue` may carry the first settlement (`settlement`, an invoice paid at issue: same transaction, so the render prints "paid"). `recordSettlement` (issuer only) appends one receipt
  of money (`payment` -- any payment through `payments:v1`, card, TWINT or another method -- exactly with the
  payment of the sale it came through; `transfer`, `cash`,
  `offset`, `other`), at most 100, never past what is open, never on a written-off document; idempotent per
  document on its key. `writeOff` (issuer only) gives up what is open of a document that is not paid; Core
  reverses no tax -- an issuer whose settings reduce the tax for a bad debt calls `taxes.reverse` itself.
  `recordedBy` on either is refused where it is not the acting user's own subject. Both emit
  `billing-document.changed`.
- **Recorded by hand.** Admin and Accountant record a receipt of money and write a document off in
  Accounting (`POST /api/site/accounting/billing-documents/:id/settlements` and `.../write-off`, the guard of
  the other Accounting billing routes; owner, 2026-12-06), for any merchant document of the Site, as the issuer
  would through `billing:v1`, with the acting person as `recordedBy`. A settlement takes `at` as a day
  (`YYYY-MM-DD`, its start in the Site's time zone) or an instant, never in the future, `amount`
  (`{ currency, minor }` as the `money` Form field holds it, in the document's currency -- another is refused),
  `method` (`transfer`, `cash`, `offset`, `other`; `payment` is refused -- a settlement by payment comes with its
  payment), `reference` (at most 255; `""` is none) and `idempotencyKey`; a write-off `reason` (1 to 500) and
  `idempotencyKey`, written
  off now (the key is kept, `written_off_key`, so a repeat answers the document as it stands). Core reverses no
  tax on a write-off: the issuer, told by `billing-document.changed`, reverses it where its settings reduce the
  tax for a bad debt. Where a settlement pays an `available` invoice of a subscription period under the
  collection mode `invoice`, the same request settles the period through `payments:v1` `settlePeriodByDocument`,
  under the subscription's consumer and its grant (`subscription-cancel`), keyed by the invoice; the answer
  `{ document, period, periodRefusal }` names the settled period, or why settling it was refused while the
  settlement stands -- the same request repeated settles it then. Accounting's answers (the list, the detail,
  these two) carry `recordedByName` on each settlement and on the write-off: the display name of the member
  `recordedBy` names, `null` where it names nobody or nobody who is still a member.
- **Open and overdue.** `list` filters by `paymentStates`, `dueBefore`/`dueAfter` (`dueAt`, the copy of
  `content.payment.dueAt`), `issuedFrom`/`issuedTo`, `number` (exact), `correctsId` (the credit notes and
  reminders of one invoice) and `issuerAddonId`; what is overdue is `paymentStates: ["open", "partially-paid"]`
  with `dueBefore` now. Accounting's list keeps its `paymentState` query parameter.
- **A subscription period's invoice.** Under the collection mode `invoice` (`payments:v1`) the period's
  `documentId` is the newest `available` merchant invoice naming that subscription period that is not fully
  credited, and its grace counts from that invoice's due date. Billing tells payments in the transaction that
  changes such an invoice -- it became available (`attachFile`), was voided, or its credit notes reached its
  total or no longer do -- by `syncPhisPaymentSubscriptionPeriodDocument` (src/db/payment-subscriptions.mts),
  which re-links the open period and does nothing under another mode. Settling the period stays the
  consumer's call: `settlePeriodByDocument`, once the invoice is `paid`, checked against the stored document
  (an `available` invoice of that subscription period, of the consumer's sale, in the period's currency,
  `paymentState.at` the `at` given).
- **Pay online.** The person's own list (`/api/site/account/billing-documents`) answers `payPath` for an
  `available`, `open` or `partially-paid` document whose `payRoute` is still one of its installed issuer's
  `GET` `site-user` routes without a path parameter: `/api/v1/addons/<scope>/<name>/<path>?documentId=<id>`.
  The route answers with the checkout it starts. Everywhere else `payPath` is `null`.
- **The person's own document.** `GET /api/site/account/billing-documents/{id}` answers one of the signed-in
  person's own documents, by the list's rule (never a detached one; `404` for any other), as its list row with
  the structured `content`: lines, totals and `content.payment` (due date, IBAN and BIC, reference type and
  reference, the payment code's scheme and payload), so the App page shows how to pay an open invoice. Read-only.
- **Reading the file back.** `readFile` streams the stored file of an `available` document, as stored, to the
  Add-on that issued it or whose sale it documents, without an acting user (a job resends it or attaches it to
  a mail); `null` for anybody else and for a document without a file.
- **Number series.** Defined in Accounting > Settings by an Accountant at Manager on `@phis/server/core:accounting` or the Admin (`/api/site/accounting/billing-series`) or
  by `phis billing series`. The template is literal text (`A-Z a-z 0-9 - _ / .`), exactly one serial `{x…}`
  whose number of `x` is a minimum width that keeps counting past it, and at most once each `{YYYY}`, `{YY}`
  and `{MM}` (the issue date in the Site's time zone; a month never resets). `reset: "yearly"` needs a year in
  the template; the number at the serial's minimum width fits 40 characters. Once a series numbered a
  document (`Used`) its key, template and reset never change and its kinds only grow; a new template is a new
  series of the same key that closes the old one in the same step (`replaces`). At most one open series per key.
  A template any series of the Site has numbered by before goes on behind the highest number it gave, per
  counter period, so a prefix can be switched away from and back to without a number appearing twice; the
  preview shows that number. A series without a reset counted all its years as one: a yearly series that follows
  it goes on behind it in each year it numbered in.
- **Customer numbers** (owner 2026-12-16, for 0.15). The key `customer` (`PHIS_BILLING_CUSTOMER_NUMBER_SERIES_KEY`)
  is the Site's customer number series: the same template, counter, `Used` and versioning, but it numbers
  people, not documents -- no kinds, no sources (`invalid_input` otherwise; a database check holds `kinds = 0`
  exactly for it), nothing is issued from it, and no Add-on lists it. A person is given a number once
  (`assignPhisCustomerNumber`, `src/lib/customer-number.ts`) and keeps it in `site_customer_numbers`: when
  their membership is created, by every road that creates one (registration, an admin's or the CLI's member
  add, a Team join, a first sign-in on the Site, `phis site admin`), and when an invoice is issued to them
  before they have one -- each in that transaction, under the series key's lock (the one replacing the series
  takes) and the counter row's, so a rollback leaves no gap and two people never share a number. The year and
  month are those of the day the number is given, in the Site's time zone. A new template numbers only those
  without one; a number another person holds (an earlier template rendering the same text) is passed over.
  Without an open series nobody is given one and every reader answers `null`; no GET route gives one. `phis
  site add` starts a Site with `<KEY>-{YY}{xxxxx}`, yearly; members who joined before a Site had a series are
  numbered by `phis site customer-numbers assign --key <site> [--dry-run]`, in the order they joined, which
  the operator runs. The number is read, never derived: by the billing documents above, the `users:v1` field
  `customerNumber`, `GET /api/v1/auth/me`, `GET /api/site/admin/users` (each row, and `?userId=`),
  `GET /api/site/members/{userId}/file` and the registration answer; the searches of the user list, the
  members picker and the grant candidates find its holder by it -- upper case, hyphens dropped, an equality
  over `site_customer_numbers_search_idx`.
- **Access.** The person reads and opens their own documents, never a detached one; Admin and Accountant
  (the Site roles, kept apart from the Site access `accounting`) every document of the
  Site; a Supporter the list of an open ticket's requester (`/api/site/support/tickets/:id/billing-documents`),
  without content and without opening; a Maintainer nothing. An Add-on reads what it issued and what documents
  its own sales; across issuers by `subject` only for an acting person who is that subject, or Admin or
  Accountant; it opens a file only through `open`, for an acting person who may open it.
- **Opening.** `open` answers a signed address on the Site's origin (`/api/site/billing-documents/:id/file`),
  for one document and one disposition, valid 300 seconds by default and at most 900, served
  `Cache-Control: private, no-store`. The signature is an HMAC under the installation's
  `auth.transactionEncryptionKey`, which no Site runtime holds. A document not `available` is refused.
- **Storage.** Core's own private store on the Site's Storage Provider, in a folder of its own inside the Site's
  folder, sorted by year (owner, 2026-12-06): `sites/<site>/billing/<year>/<name>.pdf` (`sites` is Core's
  `storageKeyPrefix`) -- `<year>` the issue's in the Site's time zone,
  `<name>` the document's number in lower case, as a Storage Provider keeps a key (`re-2026-0001.pdf`),
  `.rendered.pdf` for a file Core rendered, `.html` for a Provider's HTML archive. A number that is not a file
  name as it stands (`RE/2026/0001`) or that another document of the Site also carries (in any case) is made one
  and followed by `_<id>` (`re-2026-0001_<id>.pdf`), so no two documents share an object; a document without a
  number is named by its id. The key is derived once, when
  the file is stored, and kept with the document. Never a Media Space's and never an Add-on's (`addons/`):
  the Media library keeps its assets flat in `sites/<site>/` (32 hex digits, `.__variants/`, `.meta.json`), so
  `billing` is no asset id, and no Media sweep, upload-temp cleanup or `phis maintain` task lists that folder by
  prefix (they go by database rows; the staging folder is `sites/uploads-temp/<site>/`). With a quota of its own (`phis site set --billing-quota-bytes/--billing-quota-objects`; none by
  default).
- **Retention.** `retainUntil` is the end of the calendar year of the issue (in the Site's time zone) plus the
  Site's retention period, for every issuer: ten years unless the operator sets another for the Site's law
  (`phis site set --billing-retention-years`, 1 to 30; OR art. 958f and MWSTG art. 70: ten, Germany: eight).
  A document keeps the end it was issued with. The daily job `billing.documents.retain` removes the file and
  then the record. Deleting a person's account detaches their documents (`Detached`, subject gone)
  in the same transaction; staff reach them through the sale's reference. A Site purge removes them with it.
- **Events.** `billing-document.changed` (issued, available, voided, credited, a settlement recorded, written
  off, gone out, dunning ended, given up) reaches the document's source Add-on and, where different, its consumer Add-on, where they declare the
  handler; it carries no state.

## References

- [Commerce and Payments direction](./design/COMMERCE_AND_PAYMENTS.md)
- [Server Add-on contract](./SERVER_ADDONS.md)
- [Authentication](./AUTHENTICATION.md) and [Authorization](./AUTHORIZATION.md)
- [Stripe idempotent requests](https://docs.stripe.com/api/idempotent_requests)
- [Stripe authorization and capture](https://docs.stripe.com/payments/place-a-hold-on-a-payment-method)
- [Stripe checkout confirmation](https://docs.stripe.com/checkout/fulfillment?payment-ui=stripe-hosted)
- [PayPal idempotency](https://developer.paypal.com/api/rest/reference/idempotency/)
- [PayPal Orders API](https://developer.paypal.com/api/orders/v2)
- [Mollie payment observation](https://docs.mollie.com/reference/get-payment)
