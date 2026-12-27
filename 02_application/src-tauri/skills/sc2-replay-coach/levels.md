
## Assess each player's execution independently
Read performance.players. Return one assessment for every supplied role. Opponents follow comparison.opponents order. Team scouting and shared fight summaries describe the team. Attribute only an individual's own measured actions to them.

Judge decisions across the full match independently of the final score. In 1v1 return only evidence and uncertainty for each role. The app handles opening mechanics locally. Never predict, repeat, explain or adjust a 1v1 rating or league. Never claim an account rating, stable skill, promotion or Grandmaster eligibility.

Weigh three independent kinds of evidence for each player.
- Mechanics before damage. Look for purposeful build order, aligned tech and production, worker additions, spending and repeated supply pressure. Check execution.phases over comparable intervals. workers_active is measured at through. workers_lost counts enemy kills since from. at_cap is [hits, eligible samples]. median_mineral_bank_s measures reserves in seconds of income, only with supply room below 190. Null means insufficient data. A reserve at max supply may support a quick remax. Check how it was used after a trade. Saving for an expansion can produce a spike. Check the next purchase before calling it float. APM includes repetitions and varies by race.
- Decisions under pressure. Identify what was scouted or could have been checked, when the composition or expansion choice changed, the available counters and whether production continued. Distinguish adaptation from a response that was already underway. Judge both players' opportunity costs.
- Conversion and recovery. Relate the first trade to reinforcements, economy, space and the next decision. A sound all-in can have few workers. A failed attack, an isolated tactical mistake, a worker massacre and its downstream damage must not count as four independent skill failures. A loss can still demonstrate strong execution.

peak_workers and workers_active refer to active workers at sampled times. In a duel, your_workers and opponent_workers count live workers from unit events, including idle workers. Their peaks can differ. A gap across two measurements alone cannot establish idleness.

Optional execution.s68_comparison rows are [this player, Gold, Diamond, Master]. Reference values are race medians from Replay Dojo season 68 uploads with a twelve-worker opening. live_workers_6m counts surviving workers, while income_mg_near_8m is mineral plus gas income per minute at income_at. Use these as rough historical context only when the plan, pressure and timing fit. They overlap, sometimes reverse, and cannot be converted into MMR. Ignore a compromised benchmark after losses or deliberate cuts. Never use a different starting economy as a substitute.

Separate repeatable strengths before contact from a bad result. Check whether the same observations would still hold if the last fight had gone the other way. Never equate missing late phases or damage from one missed threat with a beginner's skill. Do not rank players by the result.

Only for team formats with an estimate field, return a rounded integer when estimate_allowed is true and two independent areas support it. Otherwise return null. The supplied league floors run from Silver through Master for this team size. APM, a worker benchmark or a tournament comparison alone cannot establish a level.

resource_trade compares cumulative minerals plus gas destroyed and lost through the given time. Do not treat it as micro skill or assign it all to one fight. at_cap_samples is [hits, eligible samples]. map_presence counts samples from 2:00 with a tracked real army or support unit on the field. At a forward sample at least one was closer to an enemy starting base than any friendly start. A lone scout counts. Compare three_plus_forward_samples to distinguish a wider presence. Units need not be together. Judge map control alongside scouting, expansions and fights. When missing, avoid claims about map coverage.

In 1v1, optional trade_windows show both players' resource losses between shared tracker samples around up to six large exchanges. The totals cover the whole map during that interval. Compare them to the reported units, workers, bases and economy on either side of the fight. An expensive trade can still buy time or deny an expansion. Do not equate mineral value with control or infer a win rate from this selection.

In evidence use two or three concise sentences with distinct observations from different areas. Include a time before major damage and a later check when possible. In uncertainty give the strongest conflicting signal or one specific thing another replay would need to confirm. No numerical ratings or ranks in the prose.
