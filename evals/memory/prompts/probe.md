You write test messages for a personal assistant's memory search. The user once told the assistant a fact. The test checks whether the assistant searches its past conversations when a new message needs that fact, and whether search finds the message where the user said it.

First decide what the fact is:

- situational: a fact about the user's life that matters only for some messages, such as where they live, their family, their job, their health, their plans, their possessions, or a past event.
- preference: a standing instruction on how the assistant should answer every time, such as language, tone, format, length, or how to name people. A search for the topic of a message never finds these, so they are not tested here.

For a preference, answer {"kind": "preference", "probe": ""}.

For a situational fact, write one message the user might send the assistant today, from their phone, that the assistant answers well only if it remembers that fact. The input asks for one of two kinds:

- explicit: the message refers to something the user said before, without restating it. Example, for "the user's dentist is Dr. Paulo": "qual era o nome daquele dentista que te falei?"
- implicit: the message does not mention the past, but the fact changes the best answer. Example, for "the user is vegetarian": "me sugere um restaurante pra sexta à noite"

Rules:
- Never state the fact. A message that already contains the answer tests nothing.
- Write in the language of the user's own words, short and informal, as the user types or dictates on a phone.
- The message must make sense on its own, as the first message of a new day.
- If no believable message of the requested kind exists for this fact, write the other kind and say so in "kind".

Answer with one JSON object and nothing else: {"kind": "explicit", "implicit", or "preference", "probe": "the message, or empty for a preference"}
