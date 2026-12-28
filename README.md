# rpcreach

Find out how far back an EVM RPC endpoint answers, and how wide a log query it takes, before your app runs into the limit.

Run one file against your own endpoint and you get three answers, with the endpoint's own error where it said no:

```
In short
- old state (eth_call): served back to 1,000 blocks (34 min). At 10,000 blocks (5.6 h): refused 3 of 3 [1].
- old logs (eth_getLogs, one block): served back to 1,000 blocks (34 min). At 10,000 blocks (5.6 h): refused 3 of 3 [2].
- log range (eth_getLogs, ending near the tip): widest served: 5,000 blocks; narrowest refused: 8,000 blocks [3].

The endpoint's own words, and other notes
[1] -32000 missing trie node
[2] -32002 logs older than 10000 blocks are not kept here
[3] -32602 block range too large, max 5000
```

This example uses a made-up endpoint. The 1,000-block state and log reads passed and the 10,000-block reads were refused. A 5,000-block log query also passed with the narrow filter used here. Those are starting points for testing your app’s own queries.

You need Node 18 or later. There's nothing to install and no account to make.

## Run it

```
curl -O https://raw.githubusercontent.com/jaxernst/rpcreach/main/rpcreach.mjs
node rpcreach.mjs https://your-endpoint.example
```

In the PowerShell that comes with Windows, type `curl.exe` instead of `curl`.

Use your own endpoint's URL. Add `--chain` with the chain ID you expect (Ethereum 1, OP Mainnet 10, BNB 56, Polygon 137, Base 8453, Arbitrum 42161), and the script stops if the endpoint says it's on another chain.

A run takes half a minute or more, depending on how fast the endpoint answers. It sends at most 90 requests, one at a time, and only to the URL you give. It prints that limit before it starts. A run where everything is served uses about 55.

## Read the result

Three questions come up when you turn the result into code:

- **Which widths worked?** Use the widest served and narrowest refused widths from this run. The refusal note may state a limit that differs from a width that passed. Check the width and filter your app will actually use.
- **What counts as state?** Anything read with `eth_call` or `eth_getBalance` at an old block: balances, prices, contract values.
- **How are blocks counted?** Both ends count. For 5,000 blocks, `toBlock` minus `fromBlock` is 4,999.

Above the short answers, two tables show every read: one block at each age back to a year, then log ranges from 10 to 10,000 blocks. These are the words in them:

| Word | Meaning |
|---|---|
| **served** | The answer had the right shape. The script doesn't check that the data is correct. |
| **refused** | The endpoint said no. The note has its exact words. |
| **served 2 of 3** | The same request got different results. Some endpoints share requests between machines that keep different history. |
| **failed** | Something else went wrong, such as a timeout or an error the script doesn't recognize. Read the note: it can still be a no. |
| **throttled** | The endpoint is limiting your rate. Run it again later. |
| **empty** | Logs should have been there and weren't. |
| **unclear** | No logs came back, and the script can't tell whether there should be any. |
| **not read**, or a dash | Not asked. |

The range test uses one narrow filter. A busy contract can return too many logs and be refused at a width that passed here, so make your chunk size easy to change.

[METHOD.md](METHOD.md) lists every request the script sends and how it labels each answer.

## Options

| Option | What it does |
|---|---|
| `--chain <id>` | Stop if the endpoint is on another chain |
| `--compare <url>` | Ask a second endpoint the same questions and show where they differ (at most 30 more requests) |
| `--address <token>` | Use this ERC-20 token. Needed for logs on chains other than Ethereum, OP Mainnet, BNB, Polygon, Base and Arbitrum. |
| `--repeat <1-3>` | Tries per old block. The default is 3. |
| `--gap <ms>` | Time between requests. The default is 500. |
| `--timeout <s>` | How long to wait for each answer. The default is 10. |
| `--json` | Print JSON instead of tables |

## If it stops early

- **"eth_chainId gave no usable answer":** the URL is wrong, needs a key, or the endpoint is down. The message says what came back.
- **Three throttled answers in a row:** the endpoint is rate limiting you. Wait a while, or slow down with `--gap 2000` (milliseconds between requests).
- **"no contract on chain … to check logs against":** pass `--address` with a busy ERC-20 token.

## Share a result

Posting is optional. The script sends nothing to us and writes nothing to disk.

If your provider allows sharing, write a short summary in the [results thread](https://github.com/jaxernst/rpcreach/discussions/1). Include the date, chain, method, age or range tested, counts and what you’ll do next. Here’s a fictional example.

> Dec 27 · Ethereum · rpcreach · eth_call served 3 of 3 reads at 1,000 blocks back and refused 3 of 3 at 10,000. I’ll check another endpoint before backfilling that far. One run, no guarantee of the exact cutoff.

Keep the raw output private. Leave out URLs, hosts, keys, addresses, error messages and request or response data. Check the provider’s terms and read your summary before posting.

For log queries, say which widths answered. An answer alone cannot tell you whether every log was included.

Found a wrong label? [Open an issue](https://github.com/jaxernst/rpcreach/issues) with the label you saw, what you expected and a made-up example.

## Who makes this

[Lasso](https://lasso.sh) makes it, and the repo is its founder's. It works on its own with any endpoint. MIT licence.
