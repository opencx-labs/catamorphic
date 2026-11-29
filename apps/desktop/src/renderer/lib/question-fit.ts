/**
 * What an open question's requests hold besides the question's body once
 * everything is at rest: the other requests, and the question's own header,
 * footer, edges and margins. A chat that fits a question into its card
 * leaves the body what its room has left after these.
 *
 * The question's own box is measured around, never through. Its panels
 * glide to the body's height (`data-question-panels`), and the collapsible
 * holding the question follows them, so mid-glide the box says where the
 * body was. Taken as the body's surroundings, every change of the body's
 * most changed what was left for the body: on a slow renderer the two
 * chased each other, and the question kept gliding or came to rest with
 * its Submit cut off.
 *
 * `content` holds the requests in its children; `body` is the open
 * question's `[data-question-body]`.
 */
export function aroundQuestionBody({
  content,
  body,
}: {
  content: HTMLElement;
  body: HTMLElement;
}): number {
  const panels = body.closest<HTMLElement>("[data-question-panels]");
  const question = panels?.parentElement;
  const own = [...content.children].find((child) => child.contains(body));
  // A panel without the gliding box holds its body as it is.
  if (!panels || !question || !(own instanceof HTMLElement))
    return content.offsetHeight - body.offsetHeight;
  const style = getComputedStyle(question);
  const margins =
    (Number.parseFloat(style.marginTop) || 0) +
    (Number.parseFloat(style.marginBottom) || 0);
  return (
    content.offsetHeight -
    own.offsetHeight +
    (question.offsetHeight - panels.offsetHeight) +
    margins
  );
}
