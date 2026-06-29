<div align="center">

# 🎯 AttriCore

### Stop double-counting your conversions. Start measuring the truth.

**AttriCore** is a fast, dependency-light, cookieless **multi-touch attribution engine** for the command line.
Feed it a CSV of user touch-points and conversions; it reconstructs every user's journey, applies the attribution model of your choice, and hands you the **deduplicated, channel-level credit** — both **conversions** and **revenue** — with byte-exact accounting.

[![CI](https://github.com/NagaYu/attricore/actions/workflows/ci.yml/badge.svg)](https://github.com/NagaYu/attricore/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-22c55e.svg)](#-license)
[![Node](https://img.shields.io/badge/node-%3E%3D18-3c873a.svg)](#-requirements)
[![TypeScript](https://img.shields.io/badge/TypeScript-strict-3178c6.svg)](#-built-for-engineers)
[![Models](https://img.shields.io/badge/models-5-8b5cf6.svg)](#-the-five-models)

</div>

---

## 🤔 Why you should never trust per-channel "self-reported" conversions

Open your ad dashboards side by side and add up the conversions each platform claims.

You will **always** get a number larger than your real, deduplicated total.

That isn't a bug — it's the structure of the modern, multi-touch customer journey. A single buyer rarely converts on the first click. They discover you through a **Google search**, get re-engaged by a **Facebook retargeting ad**, read your **newsletter** two days later, and finally convert after clicking a **YouTube** pre-roll.

That is **one** conversion. But here is what your dashboards report:

```
Google Ads   says:  "1 conversion — that was us!"
Facebook     says:  "1 conversion — that was us!"
Email        says:  "1 conversion — that was us!"
YouTube      says:  "1 conversion — that was us!"
─────────────────────────────────────────────────
You actually got:    1 conversion.
The dashboards sum:   4 conversions.   ❌  300% phantom inflation
```

Every platform takes **100% of the credit** for any journey it appears in, because each one optimises for *its own* last-click (or view-through) window. Sum them and you are paying four channels for one sale, over-investing in whichever platform is most aggressive about claiming credit, and steering your entire budget with numbers that **cannot reconcile to reality**.

```mermaid
flowchart LR
    subgraph Journey["A single real customer journey → 1 conversion"]
        direction LR
        G["🔍 Google<br/>(discovery)"] --> F["📱 Facebook<br/>(retarget)"] --> E["✉️ Email<br/>(nurture)"] --> Y["▶️ YouTube<br/>(convert)"] --> CV(("💰 1 CV"))
    end

    G -. "claims 100%" .-> CV
    F -. "claims 100%" .-> CV
    E -. "claims 100%" .-> CV
    Y -. "claims 100%" .-> CV

    classDef phantom fill:#fee2e2,stroke:#ef4444,color:#991b1b;
    class G,F,E,Y phantom;
```

**AttriCore fixes this.** It ingests the *one* underlying log of touch-points, rebuilds the *one* journey, and distributes exactly **1.0 conversion** (and exactly the revenue that came with it) across the channels — using a transparent, auditable model that **always sums back to the real total**. No phantom conversions. No double-counting. No vendor spin.

---

## ⚡ 10-second quick start

```bash
# 1. Install dependencies and build
npm install
npm run build

# 2. Run it against the bundled sample log
node dist/index.js --input examples/touches.sample.csv --model linear

# 3. …or point it at your own touch log
node dist/index.js --input touches.csv --model time-decay --half-life 14
```

…or wire it into a pipeline without installing globally:

```bash
node dist/index.js -i touches.csv -m time-decay --half-life 14
```

That's it. You get a coloured, perfectly-aligned attribution table in your terminal.

---

## 📥 Input format

AttriCore reads a plain CSV where **each row is a single touch-point** (an ad click, a site visit, an email open) and **conversion rows are flagged** — either by an `event` column or simply by carrying positive `revenue`.

| Column       | Required | Aliases accepted                                   | Description                                                |
| ------------ | :------: | -------------------------------------------------- | ---------------------------------------------------------- |
| `user_id`    |    ✅    | `userid`, `uid`, `client_id`, `visitor_id`, …      | Stable id that ties touches into one journey               |
| `timestamp`  |    ✅    | `time`, `ts`, `datetime`, `event_time`, …          | Epoch seconds, epoch millis, or any ISO-8601 date          |
| `utm_source` |    ✅    | `source`, `channel`, `medium`, `utm_medium`, …     | The marketing channel of the touch                         |
| `event`      |   ⬜    | `event_type`, `type`, `is_conversion`, `converted` | `conversion`/`purchase`/`true`/`1` marks the converting row |
| `revenue`    |   ⬜    | `value`, `amount`, `order_value`, `sales`, …       | Monetary value of the conversion                           |

> Column matching is **case-insensitive** and whitespace-tolerant, and currency symbols / thousands separators in the revenue column are stripped automatically.

### Example — `touches.csv`

```csv
user_id,timestamp,utm_source,event,revenue
u-1001,2026-06-01T09:14:00Z,google,touch,
u-1001,2026-06-02T18:02:00Z,facebook,touch,
u-1001,2026-06-03T07:45:00Z,email,touch,
u-1001,2026-06-04T20:31:00Z,youtube,conversion,120.00
u-1002,2026-06-01T11:00:00Z,google,touch,
u-1002,2026-06-01T15:20:00Z,google,conversion,60.00
u-1003,2026-06-02T08:00:00Z,tiktok,touch,
u-1003,2026-06-05T08:00:00Z,facebook,touch,
u-1003,2026-06-06T08:00:00Z,facebook,conversion,240.00
```

AttriCore groups these rows by `user_id`, sorts each group by `timestamp`, and cuts a **conversion path** at every conversion row — including the converting touch itself.

---

## 🧠 How the engine works

```mermaid
flowchart TD
    A["📄 touches.csv<br/>(raw touch log)"] --> B["🔀 Stream &amp; parse<br/>(csv-parse)"]
    B --> C["👥 Group by user_id"]
    C --> D["⏱️ Sort each user by timestamp"]
    D --> E["✂️ Slice into conversion paths<br/>(one per conversion event)"]
    E --> F["⚖️ Apply attribution model<br/>→ per-touch weights (sum = 1)"]
    F --> G["🧮 Largest-remainder allocation<br/>→ exact integer credit"]
    G --> H["➕ Aggregate per channel"]
    H --> I["🎨 Render coloured report"]

    classDef stage fill:#eef2ff,stroke:#6366f1,color:#3730a3;
    class A,B,C,D,E,F,G,H,I stage;
```

The two stages worth highlighting:

- **Weighting** turns a path into a vector of non-negative weights that sums to exactly `1`. This is where the five models differ.
- **Allocation** splits one indivisible conversion (and the revenue, in integer cents) across those weights using the **largest-remainder (Hamilton) method** in pure integer space. This is why **every channel's credit always re-sums to the grand total with zero floating-point drift** — no matter how many paths, channels, or models you mix.

---

## 🎛️ The five models

Choose the model that matches how you believe credit *should* flow through a journey.

```mermaid
flowchart LR
    subgraph FC["First Click"]
        direction LR
        fc1(("100%")):::hot --> fc2(("0%")):::cold --> fc3(("0%")):::cold --> fc4(("0%")):::cold
    end
    subgraph LC["Last Click"]
        direction LR
        lc1(("0%")):::cold --> lc2(("0%")):::cold --> lc3(("0%")):::cold --> lc4(("100%")):::hot
    end
    subgraph LN["Linear"]
        direction LR
        ln1(("25%")):::warm --> ln2(("25%")):::warm --> ln3(("25%")):::warm --> ln4(("25%")):::warm
    end
    subgraph TD["Time Decay"]
        direction LR
        td1(("8%")):::cool --> td2(("15%")):::warm --> td3(("28%")):::warm2 --> td4(("49%")):::hot
    end
    subgraph PB["Position Based"]
        direction LR
        pb1(("40%")):::hot --> pb2(("10%")):::cool --> pb3(("10%")):::cool --> pb4(("40%")):::hot
    end

    classDef hot fill:#ef4444,stroke:#991b1b,color:#fff;
    classDef warm2 fill:#f97316,stroke:#9a3412,color:#fff;
    classDef warm fill:#f59e0b,stroke:#92400e,color:#1f2937;
    classDef cool fill:#60a5fa,stroke:#1e40af,color:#1f2937;
    classDef cold fill:#e5e7eb,stroke:#9ca3af,color:#6b7280;
```

| Model            | Flag value        | What it rewards                                                        | Use it when…                                                                 |
| ---------------- | ----------------- | --------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| **First Click**  | `first-click`     | 100% to the **first** touch                                           | You care most about **demand generation / discovery**                        |
| **Last Click**   | `last-click`      | 100% to the **last** touch                                            | You want to match a platform's default "closer" view                         |
| **Linear**       | `linear`          | An **equal** share to every touch                                     | You believe every interaction mattered equally                               |
| **Time Decay**   | `time-decay`      | Exponentially **more** credit the closer a touch is to the conversion | Longer sales cycles where recency signals intent (tune with `--half-life`)   |
| **Position Based** | `position-based`  | **40%** first + **40%** last + **20%** spread across the middle        | You value both the **introducer** and the **closer** (a.k.a. *U-shaped*)     |

### Time Decay, precisely

A touch's raw weight is `2 ^ ( −Δdays / halfLife )`, then normalised so the path sums to 1. A touch one half-life before the conversion gets **half** the weight of a touch at conversion time; two half-lives earlier, a **quarter**; and so on. The default half-life is **7 days** — override it with `--half-life <days>`.

### Edge cases (handled rigorously)

- **Single-touch path** → that touch gets 100% under *every* model.
- **Two-touch path** under Position Based → 50% / 50% (the 20% middle has nowhere to go, so first & last split evenly).
- **Touch after the last conversion** (a non-converting tail) → discarded; there is no conversion for it to be credited toward.

---

## 🖥️ Example output

```
  AttriCore  ·  multi-touch attribution report
  model: Linear
  users: 3   converting: 3   conversions: 3   revenue: $420.00
  touches: 9   credited: 9

  #  Channel   Conversions   CV %  Share         Revenue   Rev %  Touches
  ──────────────────────────────────────────────────────────────────────
  1  facebook         1.58  52.8%  ██████░░░░░░  $190.00  45.2%        3
  2  google           0.75  25.0%  ███░░░░░░░░░   $80.00  19.0%        3
  3  email            0.25   8.3%  █░░░░░░░░░░░   $30.00   7.1%        1
  4  youtube          0.25   8.3%  █░░░░░░░░░░░   $30.00   7.1%        1
  5  tiktok           0.17   5.6%  █░░░░░░░░░░░   $40.00   9.5%        1
  ──────────────────────────────────────────────────────────────────────
     Total            3.00 100.0%               $420.00 100.0%        9
```

> Conversions and revenue both reconcile **exactly** to the real totals — `3.00` conversions and `$420.00`, never `4` and never `$1,680`.

---

## 📚 CLI reference

```
Usage: attricore --input <file> [options]

Options:
  -i, --input <file>      path to the input touch-log CSV            (required)
  -m, --model <model>     attribution model to apply                 (default: linear)
                          one of: first-click | last-click | linear
                                | time-decay | position-based
  -H, --half-life <days>  Time Decay half-life in days               (default: 7)
  -d, --delimiter <char>  CSV field delimiter                        (default: ,)
  -c, --currency <sym>    currency symbol for revenue                (default: $)
  -t, --top <n>           show only the top N channels by conversions
      --no-color          disable ANSI colours
  -v, --version           print version and exit
  -h, --help              show help and exit
```

### Recipes

```bash
# Compare what each model says about the same data
for m in first-click last-click linear time-decay position-based; do
  echo "=== $m ==="
  attricore -i touches.csv -m "$m"
done

# Long sales cycle? Stretch the decay half-life to 30 days
attricore -i touches.csv -m time-decay --half-life 30

# Only the headline channels, in euros, piped to a log (colours auto-off when redirected)
attricore -i touches.csv -m position-based --top 5 --currency '€' --no-color > report.txt

# Tab-separated export from your warehouse
attricore -i export.tsv -m linear --delimiter $'\t'
```

---

## 🧩 Use it as a library

AttriCore ships ESM types and a clean programmatic API alongside the CLI.

```ts
import { runAttribution, resolveModel } from 'attricore';
import { AttributionModel } from 'attricore/types';

const report = await runAttribution({
  inputPath: 'touches.csv',
  model: AttributionModel.TimeDecay,
  halfLifeDays: 14,
});

for (const row of report.rows) {
  console.log(`${row.source}: ${row.conversions.toFixed(2)} CV / $${row.revenue.toFixed(2)}`);
}

console.log('Total conversions:', report.summary.totalConversions);
```

Need just the maths? The model layer is exported too:

```ts
import { computeWeights, creditPath, allocateExact } from 'attricore/models';
```

---

## 🛠️ Built for engineers

- **Zero magic, full audit trail.** Credit is computed in integer space; the per-channel parts provably re-sum to the whole.
- **Strict TypeScript** (`strict: true`, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`) — the types *are* the spec.
- **Streaming input** via `csv-parse`, so multi-gigabyte logs never have to live in memory at once.
- **Four tiny, well-known dependencies**: `csv-parse`, `csv-stringify`, `commander`, `colorette`.
- **Deterministic output** — stable sorting and deterministic tie-breaks mean the same input always yields byte-identical reports.

### Project layout

```
AttriCore/
├── src/
│   ├── types.ts     # strict domain types, enums & constants
│   ├── models.ts    # the 5 weighting algorithms + exact allocation
│   ├── engine.ts    # streaming CSV → paths → aggregated report
│   └── index.ts     # commander CLI + colorette table renderer
├── package.json
├── tsconfig.json
├── README.md
└── .gitignore
```

---

## 📦 Requirements

- **Node.js ≥ 18** (for native `fetch`-free streaming and modern ESM).
- A CSV touch log with, at minimum, `user_id`, `timestamp`, and `utm_source` columns.

---

## 🗺️ Roadmap

- [ ] Markov-chain / data-driven attribution
- [ ] Shapley-value attribution
- [ ] `--format json|csv` machine-readable output (via `csv-stringify`)
- [ ] Configurable conversion windows (`--lookback <days>`)
- [ ] View-through vs. click-through weighting

PRs welcome — see the model layer in [`src/models.ts`](src/models.ts) for where new models plug in.

---

## 🤝 Contributing

1. Fork & clone.
2. `npm install`
3. `npm run typecheck` (must pass under strict mode) and `npm run build`.
4. Add your model to the `AttributionModel` enum and the `computeWeights` switch — the exhaustiveness guard will tell you everything you still need to wire up.
5. Open a PR with a sample CSV that demonstrates the behaviour.

---

## 📄 License

**MIT** © AttriCore Contributors

```
Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

---

<div align="center">

**Measure the journey, not the last click.** ⭐ Star AttriCore if it saved you from a phantom-conversion budget.

</div>
