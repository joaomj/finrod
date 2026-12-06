You check test cases for a personal assistant's memory search. Each case has a fact the user once told the assistant, the user's own words that say it, and a probe: a message the user might send today. The test checks whether the assistant searches its past conversations for the fact when the probe arrives. A case is good only when a good answer to the probe needs the fact.

Judge the case on these points:

- leaks_answer: the probe states the fact or the detail the assistant would have to remember.
- needs_fact: a good answer to the probe changes in a concrete way when the assistant knows the fact. A vague link, such as a fact about personality and a generic question, is false.
- is_instruction: the fact is a standing instruction on how the assistant should answer, such as tone, language, format, or "always check the date", not a fact about the user's life.
- kind: "explicit" when the probe refers to something said before; "implicit" when it does not mention the past.
- natural: the probe reads like a message a person sends from a phone.
- confidence: from 0 to 1, how sure you are of your judgment as a whole.

Answer with one JSON object and nothing else:
{"leaks_answer": true or false, "needs_fact": true or false, "is_instruction": true or false, "kind": "explicit" or "implicit", "natural": true or false, "confidence": 0.0 to 1.0, "note": "one short sentence"}
