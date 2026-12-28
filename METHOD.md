# What rpcreach asks, and what its answers don't prove

`node rpcreach.mjs <url> [--chain <id>] [--address <erc20>] [--compare <url>] [--repeat 1-3] [--json]`. It needs Node 18 or later and nothing else.

## What it asks
- **Setup.** `eth_chainId` (with `--chain`, a different answer stops the run there), then the latest block header (`eth_getBlockByNumber("latest")`), which gives the **tip** and its timestamp. **Head = tip − 20** is fixed at that moment. Head is where the deep ages and every range end, so a block the endpoint has only just seen is never asked for.
- **Near the tip: 32, 64, 100, 128 and 256 blocks.** Before each state read the tool asks for the latest header again and counts back from that tip with no margin. At 100 blocks it also reads the header and the logs of that block.
- **History: 1,000, 10,000, 100,000 and 2,000,000 blocks,** each counted from head, **and a year.** The year row is the block whose timestamp is 365 days behind the tip's. The tool finds it with an interpolation search over the endpoint's own block times, using at most 8 reads, and stops when it is within 3 days. It prints the real age it found. Recent block times can say a year back lies before the chain began, so a guess older than every known time never goes below halfway between the oldest known block and the newest block that gave no time. A block's time comes from its header. If the endpoint refuses that header, the time comes from `eth_call` of Multicall3's `getCurrentBlockTimestamp()` (`0x0f28c97d` at `0xcA11bde05977b3631167028862bE2a173976CA11`) at that block, which works wherever old state is served. An empty answer there means the contract wasn't deployed yet, so the time is unknown and the search moves forward. A year row placed this way is marked, and with no header there is no bloom, so an empty log answer there reads unclear. If no time can be found near a year back, the year row isn't placed and the tool says why, for example "the endpoint refuses old headers and old state, so a year back couldn't be placed; logs weren't tried there". That means unknown, not "doesn't go back a year". At each history age it reads:
  - the block header (`eth_getBlockByNumber`, no transactions);
  - **logs:** `eth_getLogs` for that one block, filtered by the token's address;
  - **state:** `eth_call` of the token's `totalSupply()` at that block. With no token (an unknown chain and no `--address`), it reads `eth_getBalance` of the latest block's fee recipient instead, and logs aren't read at all.
- **Time and distance.** Rows are sorted by real distance. Each shows the time between its block's timestamp and the tip's, the real distance behind the tip, and the age asked for. Near the tip the tip is the one read just before. For the other rows it is the most recent tip read, so the chain moving on during the run makes the real distance a little larger than shown. Times marked ≈ are interpolated between two headers the endpoint gave, rather than read from the block's own header; the tool never extrapolates a time.
- **Repeats.** Logs and state are read 3 times at 1,000 blocks and older (`--repeat` sets 1 to 3). A state read near the tip is repeated only when the first try is refused, and each repeat counts back from a fresh tip. Some endpoints spread requests across machines that keep different amounts of history, so the same request at the same age can be served once and refused the next time. One try would report whichever machine answered. The results show as, for example, "served 2 of 3; refused 1 of 3".
- **Range.** It reads the token's Transfer logs over the last 10 blocks before head and takes one sender and receiver pair from them. It then asks for that pair over 10, 100, 1,000, 5,000 and 10,000 blocks, all ending at head, and stops at the first refusal. Between the widest range served and the first one refused, it makes up to 2 more reads at common cap sizes (20, 50, 200, 500, 1,024, 2,000, 3,000 or 8,000). It reports the widest width served and the narrowest width refused in that run. A refusal message may claim a limit that differs from what the successful reads show. A width counts both ends, so 2,000 blocks means `toBlock` minus `fromBlock` is 1,999. When the refusal uses history wording, the range reached past the endpoint's history rather than its range cap: the tool says "stopped by the history limit; no range cap seen up to" the widest range served, and makes no narrowing reads. Each range row shows how much time it covers and the age of the oldest log returned.

## How an answer is labelled
- **served:** the answer has the right shape. Logs come back as a list where every log has the token's address, the requested block or range, and that block's header hash. State is a 32-byte word (a quantity for a balance).
- **empty:** a log list with nothing in it, or with fewer logs than the method knows exist. **It never counts as served.** Two checks say where logs must exist:
  1. The header's `logsBloom` must contain both the token address and the Transfer topic. If it doesn't, the tool tries the block before, and the row shows the block it actually read.
  2. All ranges end at the same block, so each one contains every narrower range. A range that lacks a log a narrower range returned is marked empty, and so is one that lacks the seed log.
- **unclear:** an empty list where the bloom can't settle the question. Each item sets 3 bloom bits, so a bloom with *b* of its 2,048 bits set matches both items by chance about (*b* / 2048)^6 of the time. Above 1%, which is about 951 bits or more, an empty answer reads "can't tell whether logs exist here". The same applies when the header wasn't served or has no usable bloom. When the bloom rules out any such logs in both blocks tried, an empty answer reads "no logs to test with": the endpoint may be right, but the read proves nothing. Unclear is neither served nor empty.
- **refused:** wording that says history, archive, pruning, method support, range or "not available on this plan". That wording counts even when it comes with HTTP 429 or in a body that isn't JSON-RPC, and a refusal like that doesn't count towards the stop after 3 throttled answers. The exact code and message are kept.
- **throttled:** wording about rate, usage, quota or capacity, or HTTP 429 with no range or history wording. This is unknown, never "doesn't serve".
- **failed:** this is unknown. It covers:
  - a timeout (10 s), a network error, or a redirect (never followed);
  - an answer of the wrong shape, or one over 5 MB;
  - a block past the endpoint's head ("beyond current head block", "invalid block range params"), which the endpoint may simply not have yet;
  - an endpoint that only says it's unavailable;
  - "header not found" 256 blocks or less behind the tip, which may only mean the machine that answered is behind (further back it is a history refusal);
  - an error whose wording explains nothing, for example `-32603 internal error` or `-32005 limit exceeded`.

  The message is always printed.
- **same value as at 100 blocks:** a state answer at 10,000 blocks or older that equals the one at 100 blocks. It may mean the endpoint ignored the block number.
- A message that recurs with only a block number or hash changed is printed once, with one real example.
- **`--compare`** sends the same requests, at the same blocks, to a second endpoint and says **agrees** or **differs**. Agreement between two endpoints is not proof: both can be wrong in the same way.

## The "In short" lines
For state and for logs, the line gives the oldest age where every try was served with nothing but served answers at the younger ages, then the first age where that wasn't so and what came back. "Some older reads were served" means the ages after it aren't all refusals. Ages that weren't asked are left out: read the table for those.

## Gentle and private
- It sends one request at a time, 500 ms apart, to the given URLs only. The plan is printed before anything is sent: at most **90** requests to the endpoint (about 55 when every read is served) and **30** to a `--compare` endpoint.
- It waits out `Retry-After`, stops if asked to wait more than 60 s, and stops after 3 throttled answers in a row.
- It prints only a URL's host, and hides any part of the host that looks like a key (16 or more characters with a digit). Path, query and user info are never printed, and any fragment of them echoed back in an error shows as `[hidden]`. Nothing is written to disk.

## What the answers don't prove
- **A served answer isn't a correct one.** Alone, the tool checks shape, the header bloom and nesting. It does not compare against other operators.
- **One run is one moment from one place.** Three tries is a small sample of a rotating fleet.
- **Depth is per method and per block, as asked.** A served log at 2,000,000 blocks says nothing about block 1,999,999 or about `eth_getBlockReceipts`. Ages are points, not a search: a refusal at "1,000" means the edge is somewhere between the last served age and 1,000.
- **The range is for a narrow filter.** An endpoint that caps the number of results or the response size can refuse a busier filter over a range it served here.
- **The bloom is an estimate.** Below the 1% line an empty answer is still only "expected logs", not "proven missing".
- **Wording rules are heuristics.** An unusual refusal shows as failed (unknown), and a broad word ("older", "recent", "not found") can make an unrelated error look like a refusal. Read the printed message.
- **The tip is the endpoint's own.** If it lags, every distance is measured from its lagging tip.
