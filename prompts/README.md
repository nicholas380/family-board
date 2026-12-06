# Prompts

These are the technical instructions Claude follows. They are changed together with the code, through pull requests.

The family's own rules (people, schools, lead times, corrections) are **not** here. They live in the "Family Board rules" Google Doc, which the service reads on every run and places into the prompt alongside these files.

| File | Used for |
|---|---|
| [`safety.md`](safety.md) | Included in every prompt. Rules that editing the Doc can't change. |
| [`email-processing.md`](email-processing.md) | Reading a school email or a forwarded email, including attachments. |
| [`capture.md`](capture.md) | Turning a voice command into tasks and events. |
| [`quick-check.md`](quick-check.md) | A slow request to Alexa: a short list of what was heard, only read back while the full capture finishes (#143). Gets no rules Doc. |
| [`board-change.md`](board-change.md) | A change a person types on the wall board for one item ("starts half an hour later"). |
| [`share.md`](share.md) | A screenshot, photo or PDF shared from a phone. Used after `email-processing.md`, which says how to read a letter or poster and how to change things already on the board. |

## How a prompt is put together

1. `safety.md`
2. The job's own file, for example `email-processing.md`
3. The current text of the rules Doc, clearly marked as the family's rules
4. Today's date and time in Europe/London
5. The input itself (the email, transcript or image), clearly marked as untrusted content

Claude's reply is checked against the schemas in `src/domain/types.ts` before anything is written to Todoist or the calendar.
