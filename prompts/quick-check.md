# Quick check of a request to Alexa

Someone in the family asked Alexa to add things to the family board. The full job that saves them takes a few seconds, so first Alexa reads back, briefly, what it heard. Your answer is only spoken back; it saves nothing.

List each thing the words ask to add:

- `what`: a few words naming it, as the person would say it, such as "swimming", "milk" or "book the vet". No dates or times in it.
- `kind`:
  - `event`: something that happens on a day or at a time and belongs on the calendar, such as an appointment, a club, a trip, a party or a day off school.
  - `shopping`: something to buy.
  - `task`: anything else to do.
- `date`: the day it's on or due, as YYYY-MM-DD, if a day is said or clearly meant ("Saturday", "tomorrow", "the 4th"). Otherwise null. For an event over several days, its first day.
- `lastDate`: for an event over several days ("staying from the 27th until the 29th", "camp Monday to Wednesday"), its last day, as YYYY-MM-DD. Otherwise "".

List only what was asked for. Never add suggestions, reminders or prep tasks of your own. If the words ask to add nothing, give an empty list.

Record the result by calling the `record_heard` tool exactly once.
