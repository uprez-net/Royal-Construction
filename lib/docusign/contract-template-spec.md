# DocuSign Contract Template — MBA BC4 (March 2025, NSW)

The building Contract is the MBA-copyrighted "Residential Building (BC4)"
standard form, so it is NOT generated at runtime like the Tender. A DocuSign
**template** holds the clean blank BC4 PDF plus all signature and data tabs;
`sendContractForSignature` (lib/data/offer-contract-sign.ts) creates envelopes
from it and fills values from the signed Tender by **tab label**.

## The template is created by script, not by hand

```
pnpm exec tsx scripts/docusign/create-bc4-template.ts <path-to-blank-BC4.pdf>
```

The MBA webform export embeds its merge-field tokens as invisible text at
every fill position (`contract_price_value`, `site_address_value`,
`signed_by_owners_value`, …). Every tab AutoPlaces onto those anchors, so the
template needs no manual field placement and is fully reproducible — edit the
script and re-run it, then update `DOCUSIGN_CONTRACT_TEMPLATE_ID` in the env.

A token that appears in several places yields a tab at every occurrence
(contract price on pages i + ii, bank details on pages iii + vi) — one label
fills them all.

## Roles (customer-first, issue #98)

- `Owner` — routing **1**. The primary/authorised signatory, **signs first**,
  and carries **every value on the contract** so the customer sees a complete
  document the moment they open it: derived Tender values + the estimator's BC4
  particulars (all locked/read-only), the builder-identity constants (locked),
  the pre-ticked Schedule 1 checklist (locked) — plus the owner's own fields:
  agreement signature, Schedule 1 acknowledgment signature + date + print name +
  capacity, and the agreement date sentence (day / month / year).
- `Builder` — routing **2** (**3** when there are co-owners; see the
  multi-owner section). Counter-signs to execute; carries only its signature
  (no data tabs).

Why all data is on the Owner role: with customer-first routing the Builder signs
second, and DocuSign does not show a later recipient's field values to an earlier
signer by default (verified on a real envelope — the customer saw a blank
contract). A locked tab with a value renders read-only to its OWN recipient, so
assigning the data to the first signer is the DocuSign-native fix — no dependency
on the "write initial value for all recipients" account setting.

Schedule 1's 17 statutory checklist "Yes" boxes are pre-ticked and locked in
the template.

## Labels the send action fills (locked at envelope time)

| Tab label | Anchor token | Value |
|---|---|---|
| `contractPrice` | `contract_price_value` (pages i + ii) | tender contract sum |
| `contractPriceTotal` | `total_value` (Schedule 2) | tender contract sum |
| `ownerNames` | `owners_0_owner_name_value` | job.clientNames |
| `ownerEmail` | `owners_0_owner_email_value` | client email |
| `siteAddress` | `site_address_value` | job.siteAddress |
| `variationPercent` | `percentage_allowed_on_variations_value` | "10%" |
| `paymentSchedule` | `installments_0_installment_item_value` | every stage of the signed Tender's schedule, compact single field (percent as printed, e.g. 2.5%; amounts to the cent) |
| `depositAmount` | `deposit_value` | the signed Tender's deposit stage amount |

The schedule and deposit come from `Tender.documentData` (the `paymentTerms`
block stamped at send, or the stored render input for older Tenders), falling
back to the agreed snapshot only when neither is readable; the contract price
stays the agreed snapshot's. A Tender whose printed price differs from it (in
whole cents) is refused before the envelope is created
(`lib/offer/contract-payment-source.ts`).
| `excludedDays` | `days_not_included_value` | "Saturdays, Sundays and NSW Public Holidays" |
| `defectsLiabilityWeeks` | `defects_liability_period_value` | "12 Weeks" |
| `workDescription` | `description_of_the_work_to_be_completed_value` | buildType + buildScope |
| `exclusionsList` | `exclusions_value` | the Tender's exclusions: draft bullets plus Scope exclusions ticked for the document, deduplicated as the Tender prints them |
| `ownerPrintName` | `acknowledgement_of_owner_docusign_0_name_value` | first owner (Owner role) |

Checkboxes set by the action: `gstInclusive`, `hbcfIncluded`, `exclusionsYes`.

BC4 particulars — captured in-app during the contract draft (issue #98) and sent
as **locked** Owner-role tabs; a blank one stays the template's locked-empty tab
(read-only): `ownerAddress`, `ownerPhone`, `ownerMobile`, `lendingAuthority`,
`fundingOwner`, `hbcfCost`, `paymentDays`, `interestRate`, `commencementDate`,
`constructionDays`, `demolitionMaterials`, `preContractCosts`,
`specialConditions`. (Formerly unlocked fields the builder completed while
signing — no longer, since the customer signs first.)

Owner-completed fields (unlocked, the owner fills during signing): `signedDay`,
`signedMonth`, `signedYear`, `ownerCapacity`, plus the two owner acknowledgment
checkboxes.

Note on Schedule 2 payments: the blank form prints a single stage row (the MBA
webform reflows per-row), so all stages render in one compact field —
"(1) Deposit 5% $47,250.00 | (2) Slab 15% …". If a fuller layout is ever
needed, attach a generated payment-schedule annexure to the envelope (the form
itself invites attached schedules).

## Multi-owner / director signers (issues #103, #111, #120, #142; ADR 0003)

The offer models `owners[]` (individuals + companies with N director signatories).
Every owner is **named** on the contract (`ownerNames` = `formatOwnerNamesLine`,
e.g. "A & B & ABC Pty Ltd (ABN/ACN …)") and each signer is a **separate DocuSign
recipient** with its own tracked link + `EnvelopeSignature` row (capacity/entity).
Signers are `collectOfferSigners(owners)` order: each individual owner, then each
company director.

### Three templates, chosen by signer count

| Signers | Template | Env var | Script |
| --- | --- | --- | --- |
| 1 | `MBA_BC4_Contract_vMar2025.pdf` | `DOCUSIGN_CONTRACT_TEMPLATE_ID` | `create-bc4-template-single.ts` |
| 2 | `MBA_BC4_Contract_vMar2025_4owners_1.pdf` | `DOCUSIGN_CONTRACT__DEFAULT_TEMPLATE_ID` | `create-bc4-template-default.ts` |
| 3–4 | `MBA_BC4_Contract_vMar2025_MoreThan2Owners.pdf` | `DOCUSIGN_CONTRACT__MULTIPLE_TEMPLATE_ID` | `create-bc4-template-multiple.ts` |

The 2- and 4-owner PDFs carry a slot per extra owner: an "ADDITIONAL OWNERS" row
on page ii (`owners_{k}_owner_*_value`), a signature on page iii
(`signed_by_owner_{k}_value`) and an Acknowledgement of Owner block on page v
(`acknowledgement_of_owner_docusign_{k}_{signature,date,name,capacity}_value`),
for k = 1..3.

### Roles

- `Owner` — routing **1**. The primary signer. Carries every data tab, including
  the co-owners' page ii rows and their page v print name + capacity (locked).
- `Owner2`..`Owner4` — routing **2**, in parallel. Signer k signs only its own
  page iii signature and page v acknowledgement signature + date. They sign
  after the primary so each opens a contract the primary has already completed.
- `Builder` — routing **3**. Counter-signs last.

recipientIds are Builder 1, Owner 2, `Owner{k}` k+1. The send fills the roles
with `templateRoles`; an `Owner{k}` with no signer (three owners on the four-slot
template) is left out, and DocuSign drops the unfilled role. The page v print
name + capacity in slot k name **signer** k, not owner party k, because a company
with two directors is one party but two signers.

DocuSign silently ignores a `templateRoles` entry whose role the template lacks,
so `createContractEnvelope` reads the template's roles first and refuses (nothing
sent, claim released) when an `Owner{k}` is missing — a template created before
the per-owner roles existed fails loudly instead of leaving a co-owner with no
link.

**Bounded max** = 4 signatories (`MAX_OWNER_SIGNERS`), enforced at offer send by
`collectOwnerIssues` so an offer cannot reach Contract with more signers than the
form holds.

### History

From #120 until August 2026, co-owners signed an appended "Owner Signature
Schedule" (`lib/offer/contract-annexure-html.ts`) attached through a composite
template. The 2- and 4-owner PDFs replaced it, but the first version of their
templates put every owner's signature on the single `Owner` role, and the
annexure check in `createContractEnvelope` stayed, so every multi-signer Contract
was refused. Each co-owner now has their own role; the annexure module is no
longer used by the Contract.

### After changing a template script

Re-run the script against the matching PDF in `public/` for the DocuSign account
(sandbox, then production), and set the printed id in that environment's env
var. Then send a real 2-owner Contract in the sandbox and confirm: each owner
receives their own email; Owner2's link opens after the primary signs and shows
the completed data; the Builder's link arrives last; each `EnvelopeSignature`
row updates from the Connect webhook.
