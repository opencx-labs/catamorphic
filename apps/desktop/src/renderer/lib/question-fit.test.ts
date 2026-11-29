// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { aroundQuestionBody } from "./question-fit.js";

afterEach(() => {
  document.body.replaceChildren();
});

/** jsdom lays nothing out: each element is given the height it would have. */
function sized(element: HTMLElement, height: () => number) {
  Object.defineProperty(element, "offsetHeight", { get: height });
  return element;
}

const HEADER = 44;
const FOOTER = 46;
const EDGES = 2;
const MARGIN = 4;
const APPROVAL = 80;

/**
 * The requests of a chat with one approval card and one open question, as
 * the dock holds them: the question in a collapsible whose box follows the
 * question's height, the question's panels gliding to its body's height.
 * `glide` is how far the panels are from the body's height (0 at rest),
 * `lag` how far the collapsible's box is behind the question.
 */
function requests(layout: { body: number; glide: number; lag: number }) {
  const content = document.createElement("div");
  const approval = sized(document.createElement("div"), () => APPROVAL);
  const own = document.createElement("div");
  const inner = document.createElement("div");
  const question = document.createElement("section");
  question.style.marginBottom = `${MARGIN}px`;
  const panels = document.createElement("div");
  panels.setAttribute("data-question-panels", "");
  const body = document.createElement("div");
  body.setAttribute("data-question-body", "");
  panels.append(body);
  question.append(panels);
  inner.append(question);
  own.append(inner);
  content.append(approval, own);
  document.body.append(content);
  const panelsHeight = () => layout.body + layout.glide;
  const questionHeight = () => HEADER + panelsHeight() + FOOTER + EDGES;
  const ownHeight = () => questionHeight() + MARGIN + layout.lag;
  sized(body, () => layout.body);
  sized(panels, panelsHeight);
  sized(question, questionHeight);
  sized(own, ownHeight);
  sized(content, () => APPROVAL + ownHeight());
  return { content, body, panels };
}

const AT_REST = APPROVAL + HEADER + FOOTER + EDGES + MARGIN;

describe("aroundQuestionBody", () => {
  it("is everything the requests hold besides the body, at rest", () => {
    const { content, body } = requests({ body: 300, glide: 0, lag: 0 });
    expect(aroundQuestionBody({ content, body })).toBe(AT_REST);
    expect(content.offsetHeight - body.offsetHeight).toBe(AT_REST);
  });

  it("says the same while the question glides to its body's height", () => {
    // The body just took a smaller most: its panels are still on their way
    // down, and the collapsible is a frame behind them.
    for (const glide of [120, 60, 7, -40])
      for (const lag of [0, 25, -25]) {
        const { content, body } = requests({ body: 300, glide, lag });
        expect(aroundQuestionBody({ content, body })).toBe(AT_REST);
        document.body.replaceChildren();
      }
  });

  it("does not depend on the body's own height", () => {
    const short = requests({ body: 120, glide: 30, lag: 10 });
    const tall = requests({ body: 520, glide: -80, lag: 0 });
    expect(aroundQuestionBody(short)).toBe(aroundQuestionBody(tall));
  });

  it("measures a question without gliding panels as it is", () => {
    const { content, body, panels } = requests({ body: 300, glide: 0, lag: 0 });
    panels.removeAttribute("data-question-panels");
    expect(aroundQuestionBody({ content, body })).toBe(AT_REST);
  });
});
