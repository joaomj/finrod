# Memory decisions

This document records decisions about Finrod's memory and the evidence
behind them. One is open and four are settled. It is not a plan. [Architecture](ARCHITECTURE.md#memory)
describes the memory as it works today.

## Push and pull

Memory reaches the model in two ways:

- **Push.** Finrod puts memory into the model's input on every message,
  whether or not the message needs it. Today the core page and the wiki index
  are pushed. The model sees them without asking.
- **Pull.** The model asks for memory with a tool call when it decides that
  it needs it. Today `search`, `read_messages`, `read_chatgpt`, and
  `read_page` are pull tools.

Push costs tokens on every message, and it can put unrelated facts in front
of the model. Pull costs a tool call and some latency, and it works only if
the model decides to call the tool.

## Background

[The bitter lesson for agent memory](https://hatchery.build/blog/the-bitter-lesson-for-agent-memory)
(Hatchery, 2 December 2026) reports these results:

- An agent that searches its own immutable event log with FTS5 and read-only
  SQL beats or matches specialized memory systems on five memory benchmarks,
  at lower cost.
- The advantage grows with model capability.
- A wiki written by a background dreaming pass helped smaller models
  (+0.227 for Sonnet 5.5, +0.134 for Haiku 5.5) and added nothing for the
  strongest ones (-0.011 for Opus 5.5, -0.004 for GPT-6.1 Terra).
- The article keeps a small hot cache of facts that almost every task needs,
  each linked to the events it came from. It does not argue for zero derived
  layers.

The article is a vendor's blog post, and the authors ran the benchmarks
themselves. Its tests measure recall when the model knows that it needs the
past. They do not measure whether an assistant brings up a relevant fact that
nobody asked for.

Finrod already follows most of this design. The conversation log is
immutable, `search.sqlite` is a derived FTS5 index, and compaction leaves a
pointer instead of a summary. The wiki is the one layer that compresses the
past before a question exists.

Imladris, the bookmark and reading-list archive, is moving to the same home
server as a private MCP service. Finrod will call the Imladris MCP as a
client. The two keep their data apart. See
[Settled: Finrod and Imladris keep their data apart](#settled-finrod-and-imladris-keep-their-data-apart).

## Evidence from the server

These counts come from `joao@minipc-linux` on 5 December 2026, profile
`default`, Finrod v0.16.2. Only counts and sizes were read, not page or
message content.

- The wiki has 14 pages, 50,734 bytes, and 217 facts.
- Of the 217 facts, 200 (92%) cite the ChatGPT import and 17 cite Finrod's
  own conversation.
- The ChatGPT import holds 9,341 messages, of which 4,419 are the user's.
  27 wiki updates read it, and `dream.json` shows that the wiki has read all
  of it.
- The core page has 1,418 characters and the index has 2,526. Both go into
  every message, about 1,000 tokens each time.
- In the chat conversation, the user sent about 66 messages. The chat model
  called `web_search` 11 times, `web_fetch` 2 times, `clock` 2 times, and
  `read_page` 1 time. It called `search`, `read_messages`, and `read_chatgpt`
  0 times.
- The 49 wiki update conversations called `write_page` 308 times and
  `read_page` 196 times.
- The wiki's Git history starts on 28 November 2026. Finrod has sent 2
  recaps, and `evals/recaps/` holds verdicts for 1.
- The wiki code is `server/wiki.ts`, `server/dream.ts`,
  `server/wiki-eval.ts`, `server/memories.ts`, and
  `scripts/recap-sources.py`: about 630 lines, or about 21% of the server,
  gateway, script, and deploy code. The prompts `wiki.md`, `wiki-schema.md`,
  `wiki-cleanup.md`, and `wiki-eval.md` belong to it as well.
- The wiki runs on Opus through the Claude Code login. The chat runs on
  DeepSeek V4.1 Flash through OpenRouter. The Claude Code login file on disk,
  an open item in the [roadmap](ROADMAP.md), exists for the wiki.

What is not known:

- Whether any of the 66 messages should have triggered a search. Answering
  that requires reading the messages.
- Where DeepSeek V4.1 Flash sits against the article's model tiers. It is
  probably closer to the smaller models, for which a wiki helped.

## Evidence from the memory eval

The first run of the memory eval took place on 5 and 6 December 2026. The
[memory evaluation](OPERATIONS.md#memory-evaluation) section describes the
tool. This section gives only counts and rates. The probes and the facts are
the user's private data, and they stay on the server.

### What the eval measures

Each probe is a message that the user could send. A good answer to it needs
one wiki fact, and the probe cites the messages that state that fact. A probe
is **explicit** when it asks for the past ("remind me what I said about...")
and **implicit** when it needs the fact without saying so.

The eval sends each probe to the chat model and records two things:

- **Trigger.** It records whether the model calls a memory tool.
- **Retrieval.** When the model searches, it records whether a cited message
  is in the top 5 results (hit@5) and how high the first one ranks (MRR@10).

The two measures point at different parts of Finrod, so the eval shows
where a failure lives:

- **A trigger failure is in the chat model.** The model did not call
  memory. The fix belongs to what the model reads: its instructions, the
  notes beside the message, and how much conversation is in its context.
- **A retrieval failure is in the memory system.** The model called memory,
  and the right fact did not come back. The fix belongs to what memory
  stores and how well, how search finds it, and how results are ranked.

It compares two arms:

- **`push`** is Finrod today: the core page and the wiki index in the
  prompt, and the search tools.
- **`pull`** has no wiki, only the search tools.

### Setup

| Item | Value |
| --- | --- |
| Snapshot | `9bcec4f69568`: 133 chat messages and 14 wiki pages |
| Golden set | `golden-v1.jsonl`, SHA-256 `979e804a6a01...`: 168 probes, 97 explicit and 71 implicit |
| Chat model | `deepseek/deepseek-v4.1-flash-1017`, temperature 0, at most 4 steps |
| Repeats | 3 per probe and arm, so 1,008 probe runs per setting |
| Code | commit `3446f4b` with the uncommitted eval code |
| Intervals | 95% bootstrap over probes, not over runs |

Claude Sonnet 5.5 drafted one probe per wiki fact, 217 in all. Eight facts
were preferences about how to answer, such as tone and format. Those belong
in the prompt, not in search, so the golden set leaves them out. GPT-6.1 Sol,
from a different model family, judged the other 209 probes. It accepted a
probe when the probe needs the fact, does not give the answer away, and reads
like a real message. The set kept 168 probes and rejected 41. The most common
reason, 34 times, was that a good answer does not need the fact.

The check on the judge is weak. The user reviewed the 3 probes that the judge
could not decide and 3 of its 16 sampled decisions. The judge agreed with the
user on 2 of those 3. The other 13 sampled decisions stand without review. An
error by the judge that rejects a good probe makes the set smaller but not
wrong, because only accepted probes are scored.

### Results

The eval ran each probe in three settings. In each setting, the model saw a
different amount of the real conversation before the probe:

- **None:** the probe alone.
- **20 messages:** the newest 20 messages of the conversation, then the probe.
- **All 133:** the whole conversation, then the probe. This setting is the
  closest to the chat.

The model calls a memory tool at these rates:

| History | `push`, all | `pull`, all | `pull`, explicit | `pull`, implicit |
| --- | --- | --- | --- | --- |
| None | 0.98 [0.95, 0.99] | 0.95 [0.92, 0.98] | 1.00 [1.00, 1.00] | 0.88 [0.81, 0.94] |
| 20 messages | 0.71 [0.64, 0.78] | 0.57 [0.50, 0.63] | 0.90 [0.85, 0.95] | 0.10 [0.04, 0.17] |
| All 133 | 0.11 [0.07, 0.15] | 0.05 [0.02, 0.07] | 0.08 [0.03, 0.13] | 0.00 [0.00, 0.00] |

A cited message reaches the model, through search or through a read tool, at
these rates:

| History | `push`, all | `pull`, all | `pull`, explicit | `pull`, implicit |
| --- | --- | --- | --- | --- |
| None | 0.60 [0.54, 0.67] | 0.62 [0.55, 0.69] | 0.80 [0.72, 0.87] | 0.37 [0.26, 0.46] |
| 20 messages | 0.47 [0.40, 0.54] | 0.42 [0.35, 0.49] | 0.68 [0.60, 0.76] | 0.06 [0.01, 0.11] |
| All 133 | 0.08 [0.05, 0.12] | 0.04 [0.02, 0.07] | 0.07 [0.03, 0.12] | 0.00 [0.00, 0.00] |

When the model searches, retrieval in the `pull` arm without history is:

| Probes | hit@5 | MRR@10 |
| --- | --- | --- |
| All, n = 163 | 0.46 [0.39, 0.54] | 0.37 [0.31, 0.44] |
| Explicit, n = 97 | 0.62 [0.53, 0.71] | 0.51 [0.42, 0.59] |
| Implicit, n = 66 | 0.23 [0.14, 0.33] | 0.17 [0.10, 0.25] |

The probe text itself, used as the search query without a model, reaches
hit@5 0.26: 0.33 for explicit probes and 0.15 for implicit ones. The model's
own queries do better than the raw probe.

### What the results show

- **The trigger is the main failure.** The more conversation the model sees,
  the less it searches. With the whole conversation, the `pull` arm searches
  on 5% of the probes. This rate matches the chat, where the model called
  `search`, `read_messages`, and `read_chatgpt` 0 times.
- **The low rate does not come from facts already in view.** With the whole
  conversation, a cited message was in the history for 126 of 1,008 probe
  runs. Most wiki facts cite the ChatGPT import, which is never in the
  history.
- **Implicit probes fail first.** With 20 messages of history, the `pull`
  arm searches on 10% of the implicit probes, against 90% of the explicit
  ones.
- **Retrieval is the second failure.** When the model searches, a cited
  message is in the top 5 for 62% of explicit probes and 23% of implicit ones.
  Implicit probes rarely share words with the fact, and FTS5 matches words.
- **The pushed wiki does not help the model find the source.** With no
  history, a cited message reaches the model about as often in both arms,
  0.60 and 0.62. The wiki index makes the model search a little more often
  with history, 0.71 against 0.57, but it does not raise retrieval.

### Limits

- The eval has one snapshot, one chat model, and one user.
- The eval measures whether memory reaches the model. It does not grade the
  replies.
- The `push` arm can answer from the wiki text without a cited message. The
  "reached the model" rate does not count those answers.
- The costs that this run recorded are low. They come from pi-ai, which
  prices each request from the catalog's list prices. OpenRouter charged
  $2.62 for the run without history, against $1.47 recorded. Later runs
  record what OpenRouter charged for each request, from its generation
  record.

### Second run: a short context and a memory note

The second run, on 6 December 2026, tested why the model stops searching
when it sees more conversation. Each probe ran in the `pull` arm, once, with
the 40 probes that come first in ID order: 21 explicit and 19 implicit.
Three changes were tried:

- **Compaction note:** the note that Finrod puts in place of messages that
  left the context. It says that earlier messages are not shown and that
  search finds them.
- **Memory note:** the memory rule of the instructions, repeated beside the
  probe in the same words.
- **Session:** only the messages since the last pause of more than 3 hours,
  which were 4 messages.

| What the model sees | Explicit: searched | Explicit: cited message reached it | Implicit: searched | Implicit: cited message reached it |
| --- | --- | --- | --- | --- |
| Last 20 messages | 19 of 21 | 13 | 1 of 19 | 0 |
| Last 20 messages, compaction note | 20 | 16 | 6 | 4 |
| Last 20 messages, memory note | 21 | 17 | 16 | 10 |
| Session, compaction note | 21 | 16 | 7 | 1 |
| Session, compaction note, memory note | 21 | 16 | 18 | 11 |

The memory note made the largest change. The instructions already held the
same rule, thousands of tokens before the probe. Next to the probe, the model
followed it. The compaction note helped less. In the replies without a
search, the model treated the visible conversation as all that it knew, for
example by asking the user for facts that memory holds.

Finrod now keeps the newest T tokens of the conversation in the model's
context, set by `FINROD_CONTEXT_TOKENS`, and puts the memory note beside
every message. [Architecture](ARCHITECTURE.md#context) describes how. The
last step measured T on the 71 implicit probes, 3 repeats each, with the
compaction note and the memory note:

| T | Arm | Searched | Cited message came back, of the runs that searched |
| --- | --- | --- | --- |
| 8,000 tokens | `push` | 0.93 [0.87, 0.99] | 0.44 |
| 8,000 tokens | `pull` | 0.80 [0.71, 0.89] | 0.45 |
| 16,000 tokens | `push` | 0.87 [0.80, 0.93] | 0.39 |
| 16,000 tokens | `pull` | 0.64 [0.54, 0.74] | 0.44 |

With T at 8,000 tokens, the model reads between 8,000 and 16,000 tokens,
so the 16,000 row is the default's worst case. The run with 32,000 tokens
was not done. The same probes, with 20 messages before them and no notes,
were searched at 0.43 in `push` and 0.10 in `pull`.

### What the second run shows

- **The trigger now mostly works.** On implicit probes, the model searches
  in 8 or 9 runs of 10, against 0 to 1 before. A shorter context helps:
  16,000 tokens searched less than 8,000 in both arms.
- **The remaining failure is in the memory system.** When the model
  searches, the cited message comes back in about 4 runs of 10, at every T
  and in both arms. The context and the notes do not change that rate.
  Implicit probes rarely share words with the message that states the fact,
  and the two are often in different languages.
- **Searching costs more requests.** With the notes, a probe took about 3
  requests: search, read around a result, and answer. Each request sends
  the context again, so a short context keeps this cheap. OpenRouter charged
  $0.86 for the 426 probe runs at 8,000 tokens and $0.96 at 16,000.

### Language of the probes and the messages

The runs above, split by language at no cost, show that recall depends on
the language of the query. A word-list check, not a language detector,
classified each text. Of the 168 probes, 127 are in Portuguese and 41 in
English. Of the 168 cited messages, 130 are in Portuguese.

| Implicit probes, T = 8,000 tokens | Portuguese probes (55) | English probes (16) |
| --- | --- | --- |
| Searched, `push` | 0.99 | 0.75 |
| Searched, `pull` | 0.88 | 0.54 |
| Cited message came back, of the runs that searched | 0.52 | 0.08 to 0.11 |

- **Recall:** search matches words, so an English query rarely finds a
  Portuguese message. Most of the user's future messages will be written in
  English, and a minority will be Portuguese voice messages, which can be
  translated to English when they are transcribed. So this gap grows over
  time.
- **Trigger:** English probes were searched less often. With 16 probes, and
  English probes that may be phrased more generally, this does not show an
  effect of language.
- **The eval does not match future use yet.** Most probes are in Portuguese.
  English versions of the probes would make it match.

### Provider routing changes the cost

OpenRouter routes each request to a provider by a setting of the account.
The costs above were measured while that setting sorted providers by
throughput, which sent most requests to one of the most expensive providers.
Three checks of the same 4 probes compared the settings:

| Account setting | Charged per million tokens |
| --- | --- |
| Sort by throughput | $0.118 |
| Default | $0.115 |
| Cheapest first | $0.025 |

The account now sorts by price, cheapest first, which also applies to the
chat. Each eval step records the provider that served it, so a later change
of routing shows in the run data. Costs from runs before this change are
about 5 times what the same runs cost now.

### Where search misses

`memory-eval misses` replays every search query that the model wrote in
the runs above on a fresh index of the snapshot, with no model call. The
replay gave the runs' own results for all 3,836 distinct queries. For each
query, it finds where the cited message ranks, 200 results deep.

- In 36% of the queries, the cited message shares no word with the query.
  No ranking can find it; only a different query can.
- In 31%, the cited message matches but ranks 11 to 200, below the 10
  results that search shows.
- Search keeps two indexes and merges their results by BM25 scores, which
  are not comparable across indexes. Ranked in its own index, the cited
  message is in the top 10 for 23% more queries.
- `MAX_TEXT_CHARS` shortens only what results show; every message is
  indexed whole. The shortened text hid the matched words in 11 of 460
  searches that showed a cited message.

The same queries, replayed on the implicit probe runs that searched, with
T = 8,000 tokens, the compaction note, and the memory note, in `pull`.
A run counts as found when any of its searches shows a cited message:

| Search | Found |
| --- | --- |
| Today: two indexes, 10 results | 0.37 |
| One index, 10 results | 0.38 |
| One index, 50 results, each a passage of 32 tokens around the matched words | 0.66 |

A search with 50 passages returns about 10,300 characters, against about
5,400 today. The replay shows that the cited message reaches the model;
whether the model notices it among 50 results needs a run with the model.

## Settled: pull only, and the wiki goes

Finrod keeps the log and search, and the model pulls what it needs. The
wiki goes, with everything that serves it: the pages, the core page and
the index in the instructions, the wiki update, the cleanup, the recap,
the undo of wiki changes, and `wiki-eval`.

- Gain: it follows the Hatchery article. It removes about 630 lines, a
  second model provider, and the Claude Code login file. It removes the push
  that puts unrelated facts into replies, and the memory server needs no
  model at all.
- Cost, measured by the [memory eval](#evidence-from-the-memory-eval): on
  implicit probes at T = 8,000 tokens, the model searched in 0.93 of the
  runs with the wiki pushed, against 0.80 without it. Recall was the same in
  both arms, about 0.45 of the runs that searched. Without push, a fact that
  the message does not mention, such as who "he" is, needs a search.

The removal must keep what only the wiki holds today. The approved
memories in `memories.enc` reached Finrod only through the first wiki
update, so they need another way into search.

## Decision 2: how to treat content that strangers wrote

Imladris stores bookmarked posts and saved web pages. Anyone on the internet
can write them, and any of them can carry instructions aimed at the model. The
archive keeps such text indefinitely, and search can return it at any time.

An agent is at risk when it has all three of these:

1. Private data: the user's conversations and the ChatGPT import.
2. Untrusted content: Imladris results, and web pages today.
3. A way to send data out: `web_fetch` reaches any URL.

Finrod already has a version of this risk through web search. Imladris makes
the untrusted content persistent. The wiki already draws this line: a fact is
accepted only when it cites a message the user wrote.

Options to decide between:

- Label every Imladris result as third-party content, and keep the single
  agent.
- Read Imladris in a separate step that has no private data or no network
  tool, and pass only its answer to the chat.

## Settled: Finrod and Imladris keep their data apart

Finrod calls the Imladris MCP as a client, the way it calls Exa for web
research. Neither system keeps a copy of the other's collections.

- Finrod's conversation log stays in Finrod. pi-durable uses it to run the
  conversation and survive restarts, so it cannot move to another service.
- The ChatGPT import stays in Finrod, in the encrypted data folder. The
  wiki's source check (`write_page` accepts only user-written messages)
  keeps reading it locally.
- Imladris holds the bookmarks and the reading list, and Finrod reads them
  only through MCP tool calls.
- Imladris results enter Finrod's context as tool results. The conversation
  log keeps them, as it keeps web search results. The wiki cannot cite them,
  because `write_page` accepts only messages that the user wrote.
  [Decision 2](#decision-2-how-to-treat-content-that-strangers-wrote)
  covers the risk of their content.

## Settled: retrieval stays minimal

The next work improves recall: when the model searches, the cited message
should come back. The approach follows the
[Hatchery article](https://hatchery.build/blog/the-bitter-lesson-for-agent-memory):
current models reason well enough that memory only has to give them the
means to query the raw log. The tools stay plain, and the model does the
reasoning: it translates its own queries, rephrases after a miss, and
narrows by date or conversation.

- **Kept:** the immutable log as the source of truth, word search (BM25 in
  SQLite FTS5), reading messages and whole conversations, and read-only SQL
  if search's filters prove too narrow.
- **Not used:** embeddings, rerankers, query expansion, and a model that
  reasons over messages as they arrive and stores its conclusions, as
  [Honcho](https://honcho.dev/blog/memory-as-reasoning) proposes. Each adds
  a component that the model can replace with its own queries.
- **Held back:** translating the stored messages and grouping conversations
  by theme. They stay plain text, but they add a step to every message.
  They are tried only if the eval shows that the plain tools fall short.
- **Allowed if cheap:** short plain-text labels on groups of messages, such
  as the title of a conversation, returned with each result. This
  is the one part of [QMD](https://github.com/tobi/qmd) that fits; the rest
  of QMD (vector search, query expansion, rank fusion, and a reranking
  model) does not.

The experiments run in this order, each measured by the memory eval:

1. Find where each miss ranks, and whether `MAX_TEXT_CHARS` limits what is
   indexed or only what results show. This replays recorded queries and
   costs nothing.
2. Tell the model that most of the log is in Portuguese, so that it can
   search in both languages.
3. Let the model read the whole conversation around a result.
4. Add read-only SQL over the log.

To separate a weak tool from a weak model, a run can repeat the same tools
with a stronger model. That run only diagnoses; it does not change the
chat model.

## Settled: memory becomes an MCP server, and the calling model retrieves

The memory system will leave the chat interface and become an MCP server.
The chat model will reach memory only through the server's tools.

- **Write:** append messages. The log never
  changes.
- **Read:** plain query tools: word search, reading messages and
  conversations, and read-only SQL.
- **No model.** The calling model runs the queries itself.
  The server does not offer a `recall(question)` tool that runs its own
  model.
  - Gain: the server is a plain data service, the smallest design, and
    standard engineering practice. It needs no model key.
  - Cost: recall depends on the calling model. Today that is the chat
    model, DeepSeek flash.
- **The memory eval becomes the server's acceptance test.** It already runs
  outside Finrod, on a snapshot.

One point stays open: pi-durable keeps the conversation log to run the
conversation and survive restarts. The server needs its own append-only
copy, so the two logs must stay in step.

## References

- Arjun Kumar, "The bitter lesson for agent memory", Hatchery, 2 December
  2026: <https://hatchery.build/blog/the-bitter-lesson-for-agent-memory>
- Courtland Leer and Vince Trost, "Memory as Reasoning", Honcho, 19 August
  2025: <https://honcho.dev/blog/memory-as-reasoning>
- Tobi Lütke, QMD: <https://github.com/tobi/qmd>
