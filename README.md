# Opine

Served at [opine.money](https://opine.money): pushing `main` deploys it (Railway builds the `Dockerfile`). What is the probability distribution of an asset's price on a given date, according to the [Derive](https://derive.xyz) options book? Pick an asset and an expiry, read the chart.

Built on Metalog's chart and metalog math. See [docs/DESIGN.md](docs/DESIGN.md).

## Run

Node 26.13.1 (`.nvmrc`).

```
npm ci
npm run dev     # http://127.0.0.1:3021
npm run check   # lint, typecheck, tests, build
```

No keys or environment variables are needed. `DERIVE_API_URL` overrides the Derive API base (default `https://api.derive.xyz/v3`).
