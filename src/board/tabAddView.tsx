import { ADD_TEXT_MAX, DRAFT_ID, TAB_ADD, type TabAddKind } from "./shared.js";
import { AddToggle, Island } from "./view.js";

/**
 * The add box at the top of the Calendar and Tasks tabs (#144): a plain
 * form, so typing works without JavaScript (POST /board/tab-add answers
 * with a page showing what Add will make). With the islands, TabAddBox
 * replaces it and shows the preview in place, with the mic (#78) when it's
 * set up. The box has Home's draft ID, so the board's refresh keeps
 * half-typed words (each tab has only the one box). Like Home's, it sits
 * closed under a "+ Add" button (#152).
 */
export function TabAddForm(props: { kind: TabAddKind; csrf: string; islands: boolean; mic: boolean }) {
  const tab = TAB_ADD[props.kind];
  return (
    <AddToggle>
      <section class="panel addtext" aria-labelledby="h-add">
        <Island name="tabadd" props={{ csrf: props.csrf, kind: props.kind, mic: props.mic }} enabled={props.islands}>
          <form method="post" action="/board/tab-add" class="addbar">
            <input type="hidden" name="_csrf" value={props.csrf} />
            <input type="hidden" name="kind" value={props.kind} />
            <label for={DRAFT_ID} id="h-add" class="addlabel">
              {tab.label}
            </label>
            <input id={DRAFT_ID} type="text" name="text" maxlength={ADD_TEXT_MAX} placeholder={tab.placeholder} autocomplete="off" required />
            <button type="submit" class="btn primary">
              Add
            </button>
          </form>
        </Island>
      </section>
    </AddToggle>
  );
}
