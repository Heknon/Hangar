# Pricing and currencies

This page covers two things: what Hangar's hosted service charges, and how Hangar estimates and records what your environments cost on your own providers.

## Plans

Self-hosted Hangar is free and complete: MIT licensed, no license key, no seat limit and no feature held back. It never calls a payment provider.

The hosted service is a free beta. Every account gets the Team features, nothing asks for a card, and quotas still apply. When payments start, org owners get at least 30 days' notice by email and in the console first.

The planned prices once the beta ends:

| | Personal | Team |
| --- | --- | --- |
| Price | Free | $5 per seat per month, or $4 per seat per month billed yearly |
| People | One | One or more |
| Hosted snapshot storage | 1 GB | 25 GB per seat, pooled across the org |
| Webhook endpoints | 2 | No limit |
| Sharing, org networks, zones and approvals | No | Yes |
| Team cost dashboards, budgets and caps | No | Yes |
| SSO and audit log export | No | Yes |

Hangar charges for team features, never for usage. Environments run in your own cloud accounts and on your own machines, and you pay those providers directly. Hangar adds nothing to their prices. Losing a paid plan never stops, deletes or locks a running environment; team features stop accepting new actions.

## Cost estimates

Before `hangar new` creates anything, it prints what the environment is estimated to cost an hour on the provider it picked. `hangar spec` shows the same for every provider you can use, without creating anything.

An estimate comes from the first of these sources that can price the spec, in the order the operator's policy lists them:

- **live**: the cloud's own price list, fetched and cached for a day. AWS and Hetzner have one.
- **bundled**: sample prices shipped with Hangar, labelled "sample prices as of 2026-11-01". They cover AWS in us-east-1, us-west-2, eu-west-1, eu-central-1 and ap-southeast-1, and Hetzner in fsn1, nbg1, hel1, ash, hil and sin. They need no network, so an air-gapped broker shows them.
- **ratecard**: the operator's own rates per CPU-hour, GB of memory per hour and GB of disk per month, for Docker, SSH and Kubernetes capacity a team charges back for.

Every amount says which source priced it. An environment nothing can price says why instead of showing zero.

A rate card in `policy.yaml`:

```yaml
# policy.yaml
cost:
  currency: USD
  sources: [live, bundled, ratecard]
  ratecards:
    - name: Platform team chargeback, 2026
      providers: ["k8s-*", "local"]
      cpuHourly: 0.012
      memoryGbHourly: 0.004
      diskGbMonthly: 0.08
```

## Accrued cost

Hangar records each environment's states over time, with the rate that applied in each: compute and disk while it runs, the pause level's rate while it is paused, snapshot storage while it is archived. What an environment has cost so far is the sum of those intervals.

```sh
hangar cost
hangar cost my-app
```

`hangar cost` shows this month by environment, provider and template, with a forecast at today's rates to the month's end. With an environment's name it shows that environment's ledger, one line per state. Where the operator connects AWS billing, what AWS billed is shown next to the estimate.

## Budgets

A budget is a monthly amount for you, an org or a template. It warns at thresholds (50%, 80% and 100% by default) in the console and through the `budget.warning` webhook event. With a hard cap, new environments and resumes in its scope are refused once it is used up; running environments keep running unless policy says to pause them.

```sh
hangar budget set user 200 --thresholds 50,90
hangar budget list
```

## Currencies

Hangar keeps amounts in one currency, US dollars unless the operator's policy sets another. A provider that prices in another currency, as Hetzner does in euros, is converted when its price is read, and the estimate keeps the original amount, the rate and its date.

You can see amounts in another currency. Hangar converts them for display only and marks them with `≈`; budgets, the ledger, reports and `--json` output stay in the stored currency.

```sh
hangar currency set EUR
hangar cost --currency GBP
```

An org's admins can set the org's currency with `hangar currency set <code> --org <slug>`, and it applies when you look at the org's amounts.

The rates come from `cost.exchangeRates` in `broker.yaml`:

| Setting | Where the rates come from |
| --- | --- |
| `ecb` (the default) | The European Central Bank's daily reference rates, fetched at most once a day. |
| `fixed` | Rates you set, with the date they are from. Use this on an air-gapped broker. |
| `none` | No conversion. Estimates in another currency stay unpriced. |

```yaml
# broker.yaml
cost:
  exchangeRates:
    source: fixed
    asOf: "2026-11-28"
    perUsd: { EUR: 0.94, GBP: 0.79 }
```
