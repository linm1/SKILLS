# Verification Protocol for Claims Found on X

Follow this whenever the answer will repeat a number, a benchmark or a "it works" claim taken from X posts.
The CLI ledger sorts who said what. Deciding whether it is true is your job.

## 1. Collect

1. Name the subject first: the claim's author (`--subject @handle`, repeatable) and their project (`--subject-url`).
   Without a resolved subject nobody can be classed as `third_party`.
2. Search at least three query variants: the product name, the claim's wording, and a problem or competitor phrasing.
3. Run with expansion and the ledger:

```bash
python3 scripts/fetch_x_post.py --search "<name>" --search "<claim wording>" --search "<variant>" \
  --snowball 1 --subject @author --subject-url https://github.com/owner/repo --compact
```

4. Add your native web search (`site:x.com/*/status/ <query>`, restricted to `x.com` if your tool supports domain
   filters) and pass any new URLs to the same command as positional arguments.

## 2. Mandatory negative counter-search

Run at least one search built to disprove the claim, even if the first results are all positive:
`"<name>" slower`, `"<name>" benchmark wrong`, `"<name>" doesn't work`, `"<name>" regression`, and read the
`context_hits[]` (HN threads, GitHub issues) for objections. Report what you searched and what came back,
including "nothing found".

## 3. Independent-source quota

A claim may be presented as corroborated only with **at least two sources that are not the subject**, of which
**at least one is an off-X artifact** you opened yourself (a repository, issue, gist, paper or release that shows
the measurement). Anything less is reported as the author's claim.

Never counted as sources: the subject, affiliated accounts, replies inside the subject's thread (thank-you replies
included), quote-posts, reposts, copy-pasted text, and bare repetitions of the subject's number. Note that the CLI's
raw `independent_source_count` cannot detect standalone copy-pasted originals across authors, so check originality
manually before counting a post toward the corroboration quota.

## 4. Tier and speaker on every number

Write every number with its tier and speaker, quoting `verbatim` exactly:

> "100x faster" (T1, first_party @author; 0 independent sources)

| Tier | Meaning in the ledger |
| :--- | :--- |
| `T0` | No occurrence has an established speaker role. |
| `T1` | Asserted or echoed; the claimant links no artifact and nobody independent repeats it. |
| `T2` | The claimant links an artifact of its own or the subject's, or an independent source counts without an artifact of its own. |
| `T3` | An independent source links an artifact that source owns (`owned_by: speaker`). The CLI stops here. |

`owned_by` is `subject` for a `--subject-url` artifact or a repository owner matching a subject handle, `speaker` when
the repository owner matches the posting handle, and `other` otherwise. Someone else's artifact never makes a repeat of
the subject's number independent.

Only you may call a claim confirmed, and only after opening the independent artifact and checking that it measures
the same thing (workload, baseline, hardware, version). Say that you did, and link it. A `T3` you have not opened
stays `T3`.

| `speaker_role` | Meaning |
| :--- | :--- |
| `first_party` | The subject, matched by author ID, with the conversation root established. |
| `affiliated` | Profile website or bio points at the subject, with author ID and root established. |
| `adjacent` | Replying in the subject's thread, or quoting or reposting the subject. |
| `third_party` | Root, author and profile all established, and none of the above. |
| `unknown` | Root, author or profile could not be established. Never upgrade this by guessing. |

`origin_status_id` is the subject's earliest statement of the number (otherwise the earliest post stating it), traced
back to the post it quotes or answers when that post already states it. If the subject is repeating a user's
measurement, credit the user (`origin_speaker_role`), not the subject. Claims cluster by value and unit. An occurrence counts as
independent only when the words around its number share a content word with the subject's earliest statement (and, for
posts older than that, or with no subject statement, with the earliest original post), so a differently worded real
reproduction can be missed (and adding an older original post when no subject statement exists can shift that fallback
anchor). Read each occurrence's `context` before treating two of them as the same measurement. A
range such as `5-10%` is one claim in the `10%` row, with `range_low: 5`.

Always report `community_note` next to the claim it sits on, and say when `text_truncated` is true.

## 5. Mandatory closing section: What I couldn't check

Every answer ends with a section titled **What I couldn't check**, built from `gap_ledger[]` and `blind_spots[]`:

- channels that were `blocked`, `budget_exhausted`, `error` or `unconfigured`;
- the unkeyed bound (without a keyed channel or SearXNG, nothing that indexes X directly ran, so counts are a lower bound);
- GitHub comment bodies, which are not read;
- replies and quote-posts that could not be listed;
- posts with `root_unknown`, `author_unknown`, `truncated_text` or `hydration_failed`;
- artifacts, linked pages, images or video you did not open.

If the list is long, summarize it; never drop it.
